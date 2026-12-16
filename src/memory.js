'use strict';
/**
 * Pipeline de memória anti-esquecimento.
 *
 * Camadas (da mais volátil à mais durável):
 *  1. Janela verbatim  — últimas N mensagens preservadas integralmente;
 *  2. Resumo rolante   — quando o contexto enche, a parte antiga é compactada
 *                        num resumo progressivo (gerado pelo próprio modelo);
 *  3. RAG vetorial     — TODAS as mensagens ganham um embedding; a cada turno
 *                        recuperamos as passagens mais relevantes do passado;
 *  4. Fatos            — fatos notáveis extraídos na compactação ("o usuário
 *                        se chama X", "o evento Y aconteceu").
 *
 * Orçamento de tokens (configurável no .env):
 *  MAX_CONTEXT_TOKENS  -> limite total do prompt montado (padrão 12000)
 *  Compactação dispara quando tokens_used > 80% desse limite.
 */

const { db } = require('./db');
const nim = require('./nim');
const { buildSystemPrompt } = require('./prompts');

const WINDOW_SIZE = Number(process.env.MEM_WINDOW || 16);      // mensagens verbatim
const RAG_TOP_K = Number(process.env.MEM_RAG_K || 6);          // memórias recuperadas
const MAX_FACTS = Number(process.env.MEM_MAX_FACTS || 30);     // fatos injetados
const MAX_CONTEXT_TOKENS = Number(process.env.MAX_CONTEXT_TOKENS || 12000);
const COMPACT_TRIGGER = 0.8;                                    // 80% do orçamento
const MIN_MSGS_TO_COMPACT = 6;                                  // mínimo p/ valer a pena

/** Estimativa de tokens (~3,5 chars/token em português; superestima de propósito). */
function estimateTokens(text) {
  if (!text) return 0;
  return Math.ceil(text.length / 3.5);
}

function cosineSimilarity(a, b) {
  let dot = 0, na = 0, nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (!na || !nb) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** Embedda um texto e grava na tabela de embeddings. */
async function embedAndStore(conversationId, messageId, text) {
  const trimmed = text.trim();
  if (!trimmed) return;
  try {
    const [vec] = await nim.embed([trimmed], { inputType: 'passage' });
    if (!vec) return;
    db.prepare('INSERT INTO embeddings (conversation_id, message_id, text, vector) VALUES (?, ?, ?, ?)')
      .run(conversationId, messageId, trimmed.slice(0, 2000), Buffer.from(Float32Array.from(vec).buffer));
  } catch (err) {
    // Embedding é best-effort: se a API falhar, a conversa continua funcionando.
    console.error('[memory] falha ao embeddar mensagem:', err.message);
  }
}

/** Busca as memórias mais relevantes (excluindo as que já estão na janela verbatim). */
function searchMemories(conversationId, queryVec, excludeMessageIds, k) {
  const rows = db.prepare(
    'SELECT id, message_id, text, vector FROM embeddings WHERE conversation_id = ?'
  ).all(conversationId);

  const scored = [];
  for (const row of rows) {
    if (row.message_id != null && excludeMessageIds.has(row.message_id)) continue;
    const vec = new Float32Array(row.vector.buffer, row.vector.byteOffset, row.vector.length / 4);
    const score = cosineSimilarity(queryVec, Array.from(vec));
    scored.push({ id: row.id, text: row.text, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.filter((s) => s.score > 0.25).slice(0, k); // corte de relevância mínima
}

/**
 * Monta o contexto completo de um turno:
 *  - salva a mensagem do usuário + embedding
 *  - recupera fatos, resumo e memórias relevantes
 *  - devolve o array de mensagens pronto para a API
 */
async function buildTurnMessages(conversationId, character, userName, userText, signal, userBio, regen = false) {
  const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(conversationId);
  if (!conv) throw Object.assign(new Error('Conversa não encontrada.'), { status: 404 });

  // 1) Salva a mensagem do usuário (exceto em "regerar": a última já está no banco)
  let embedPromise = Promise.resolve();
  let userMsgId = null;
  if (!regen) {
    const info = db.prepare('INSERT INTO messages (conversation_id, role, content) VALUES (?, ?, ?)')
      .run(conversationId, 'user', userText);
    userMsgId = Number(info.lastInsertRowid);
    db.prepare("UPDATE conversations SET updated_at = datetime('now') WHERE id = ?").run(conversationId);
    // 2) Embedda a mensagem do usuário (best-effort, em paralelo com o resto)
    embedPromise = embedAndStore(conversationId, userMsgId, userText);
  }

  // 3) Janela verbatim (últimas N mensagens, incluindo a que acabou de chegar)
  const recent = db.prepare(
    'SELECT id, role, content FROM messages WHERE conversation_id = ? ORDER BY id DESC LIMIT ?'
  ).all(conversationId, WINDOW_SIZE).reverse();
  const recentIds = new Set(recent.map((m) => m.id));

  // 4) Fatos + resumo
  const facts = db.prepare(
    'SELECT fact FROM facts WHERE conversation_id = ? ORDER BY id DESC LIMIT ?'
  ).all(conversationId, MAX_FACTS).map((r) => r.fact);

  // 5) RAG: memórias relevantes do passado
  let memories = [];
  try {
    const [qvec] = await nim.embed([userText], { inputType: 'query' });
    if (qvec) memories = searchMemories(conversationId, qvec, recentIds, RAG_TOP_K);
  } catch (err) {
    console.error('[memory] RAG indisponível:', err.message);
  }
  if (memories.length) {
    console.log(`[memory] conv ${conversationId}: ${memories.length} memórias recuperadas via RAG (melhor score ${memories[0].score.toFixed(3)}).`);
  }

  await embedPromise; // garante que o embedding do turno anterior ficou gravado

  // 6) Monta as mensagens para a API
  const systemPrompt = buildSystemPrompt({
    character,
    userName,
    userBio,
    facts,
    summary: conv.summary,
    memories: memories.map((m) => m.text),
  });

  const apiMessages = [{ role: 'system', content: systemPrompt }];
  for (const m of recent) {
    apiMessages.push({ role: m.role, content: m.content });
  }

  // 7) Orçamento: estima o custo do contexto atual
  const tokensUsed =
    estimateTokens(systemPrompt) +
    recent.reduce((acc, m) => acc + estimateTokens(m.content), 0);
  db.prepare('UPDATE conversations SET tokens_used = ? WHERE id = ?').run(tokensUsed, conversationId);

  return { apiMessages, recentIds, tokensUsed, conv, userMsgId };
}

/** Salva a resposta do personagem no banco (síncrono e rápido). Retorna o id da mensagem. */
function saveReply(conversationId, assistantText) {
  const info = db.prepare('INSERT INTO messages (conversation_id, role, content) VALUES (?, ?, ?)')
    .run(conversationId, 'assistant', assistantText);
  db.prepare("UPDATE conversations SET updated_at = datetime('now') WHERE id = ?").run(conversationId);
  return Number(info.lastInsertRowid);
}

/**
 * Processa a memória em SEGUNDO PLANO (não bloqueia o chat):
 *  - embedding da resposta (best-effort);
 *  - se o contexto estourou o gatilho, compacta as mensagens antigas
 *    num resumo rolante + extrai fatos.
 * Retorna { compacted: boolean }; erros são logados, nunca lançados.
 */
async function processReplyMemory(conversationId, assistantMsgId, assistantText) {
  try {
    // Embedda a resposta (best-effort)
    await embedAndStore(conversationId, assistantMsgId, assistantText);

    const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(conversationId);
    if (!conv) return { compacted: false };

  // Mensagens mais antigas que a janela verbatim e ainda não resumidas
  const windowStartRow = db.prepare(
    'SELECT MIN(id) AS first_id FROM (SELECT id FROM messages WHERE conversation_id = ? ORDER BY id DESC LIMIT ?)'
  ).get(conversationId, WINDOW_SIZE);
  const windowFirstId = windowStartRow ? windowStartRow.first_id : 0;

  const toCompact = db.prepare(
    'SELECT id, role, content FROM messages WHERE conversation_id = ? AND id > ? AND id < ? ORDER BY id'
  ).all(conversationId, conv.summary_upto_id, windowFirstId);

  const trigger = MAX_CONTEXT_TOKENS * COMPACT_TRIGGER;
  if (toCompact.length >= MIN_MSGS_TO_COMPACT && conv.tokens_used > trigger) {
    try {
      await compact(conv, toCompact);
      return { compacted: true };
    } catch (err) {
      console.error('[memory] compactação falhou (seguindo em frente):', err.message);
      return { compacted: false };
    }
  }
  return { compacted: false };
  } catch (err) {
    console.error('[memory] erro ao processar memória:', err.message);
    return { compacted: false };
  }
}

/** Resume as mensagens antigas no resumo rolante + extrai fatos. */
async function compact(conv, toCompact) {
  const transcript = toCompact
    .map((m) => `${m.role === 'user' ? 'USUÁRIO' : 'PERSONAGEM'}: ${m.content}`)
    .join('\n\n');

  const prompt = [
    {
      role: 'system',
      content:
        'Você é o sistema de memória de um jogo de roleplay. Sua função é compactar conversas antigas ' +
        'sem perder informação importante. Responda SEMPRE e SOMENTE com um JSON válido, sem markdown, ' +
        'no formato: {"resumo": "...", "fatos": ["...", "..."]}',
    },
    {
      role: 'user',
      content:
        (conv.summary ? `RESUMO ANTERIOR DA CONVERSA:\n${conv.summary}\n\n` : '') +
        `TRECHOS NOVOS A COMPACTAR:\n${transcript}\n\n` +
        'Produza um resumo único e atualizado (máx. 800 tokens) preservando: eventos, decisões, ' +
        'promessas, segredos revelados, mudanças de relacionamento e estado emocional dos personagens. ' +
        'Também liste fatos objetivos e duráveis (nomes, lugares, eventos, preferências) como frases curtas. ' +
        'Escreva em português.',
    },
  ];

  const out = await nim.chat(prompt, { temperature: 0.3, maxTokens: 1200 });
  const raw = (out.content || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');

  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    const m = raw.match(/\{[\s\S]*\}/);
    if (m) {
      try { parsed = JSON.parse(m[0]); } catch { /* ignora */ }
    }
  }
  if (!parsed || typeof parsed.resumo !== 'string' || !parsed.resumo.trim()) {
    throw new Error('resposta de compactação em formato inválido');
  }

  const lastId = toCompact[toCompact.length - 1].id;
  db.prepare('UPDATE conversations SET summary = ?, summary_upto_id = ? WHERE id = ?')
    .run(parsed.resumo.trim(), lastId, conv.id);

  const facts = Array.isArray(parsed.fatos) ? parsed.fatos.filter((f) => typeof f === 'string' && f.trim()) : [];
  const insFact = db.prepare('INSERT INTO facts (conversation_id, fact) VALUES (?, ?)');
  for (const f of facts.slice(0, 10)) {
    // evita duplicatas exatas
    const dup = db.prepare('SELECT 1 FROM facts WHERE conversation_id = ? AND fact = ?').get(conv.id, f.trim());
    if (!dup) insFact.run(conv.id, f.trim());
  }
  console.log(`[memory] conversa ${conv.id} compactada: ${toCompact.length} mensagens -> resumo (${facts.length} fatos novos).`);
}

module.exports = { buildTurnMessages, saveReply, processReplyMemory, estimateTokens, embedAndStore, WINDOW_SIZE, MAX_CONTEXT_TOKENS };