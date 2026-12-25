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
 *  5. Pontos automáticos — a cada MEM_POINTS_EVERY mensagens novas, os pontos
 *                        importantes são extraídos e viram fatos, mesmo antes
 *                        de qualquer compactação.
 *
 * Orçamento de tokens (configurável no .env):
 *  MAX_CONTEXT_TOKENS  -> limite total do prompt montado (padrão 12000)
 *  Compactação dispara quando tokens_used > 80% desse limite.
 *  MEM_POINTS_EVERY    -> mensagens entre extrações automáticas de pontos (padrão 6)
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
const POINTS_EVERY = Number(process.env.MEM_POINTS_EVERY || 6); // mensagens entre extrações automáticas de pontos

/** Estimativa de tokens (~3,5 chars/token em português; superestima de propósito). */
function estimateTokens(text) {
  if (!text) return 0;
  return Math.ceil(text.length / 3.5);
}

/** Normaliza um fato para comparação tolerante (minúsculas, sem acento/pontuação). */
function normFact(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();
}

/** Conjunto de fatos normalizados de uma conversa (para deduplicar). */
function loadFactSet(conversationId) {
  return new Set(
    db.prepare('SELECT fact FROM facts WHERE conversation_id = ?').all(conversationId)
      .map((r) => normFact(r.fact))
      .filter(Boolean)
  );
}

/** Fato repetido? Exato, contido ou contendo outro já salvo — em conversas
 *  longas o modelo tende a reformular o mesmo ponto e inflar a memória. */
function isNearDuplicate(text, set) {
  const a = normFact(text);
  if (!a) return true;
  if (set.has(a)) return true;
  for (const e of set) if (e.includes(a) || a.includes(e)) return true;
  return false;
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
  // Respostas da própria personagem NÃO são memórias: re-injetá-las como
  // "MEMÓRIAS RELEVANTES DE ANTES" faz o modelo copiar o que já disse
  // (loop verbatim de frases/imagens entre turnos). Só o lado do usuário
  // (e fatos/resumo) entra no RAG.
  const rows = db.prepare(
    "SELECT e.id, e.message_id, e.text, e.vector FROM embeddings e LEFT JOIN messages m ON m.id = e.message_id WHERE e.conversation_id = ? AND (m.role IS NULL OR m.role != 'assistant')"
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
async function buildTurnMessages(conversationId, character, userName, userText, signal, userBio, regen = false, retry = false) {
  const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(conversationId);
  if (!conv) throw Object.assign(new Error('Conversa não encontrada.'), { status: 404 });

  // Elenco da cena: quando a conversa reúne vários personagens, o prompt
  // passa a interpretá-los todos. Conversas antigas (sem linhas de elenco)
  // caem no comportamento de personagem único.
  const cast = db.prepare(
    'SELECT c.* FROM conversation_cast k JOIN characters c ON c.id = k.character_id WHERE k.conversation_id = ? ORDER BY (c.id = ?) DESC, k.rowid'
  ).all(conversationId, conv.character_id);

  // 1) Salva a mensagem do usuário (exceto em "regerar": a última já está no banco)
  let embedPromise = Promise.resolve();
  let userMsgId = null;
  let droppedPartials = 0;
  if (!regen) {
    if (retry) {
      // Reenvio explícito após queda de conexão: REFÁZ o último turno. Se a
      // última mensagem do usuário tem este mesmo texto, reaproveita a linha
      // e apaga qualquer resposta parcial gerada depois dela — sem isso, o
      // reenvio inseria o usuário de novo e o histórico duplicava/mudava.
      const lastUser = db.prepare(
        "SELECT id, content FROM messages WHERE conversation_id = ? AND role = 'user' ORDER BY id DESC LIMIT 1"
      ).get(conversationId);
      if (lastUser && lastUser.content === userText) {
        userMsgId = lastUser.id;
        const partials = db.prepare(
          "SELECT id FROM messages WHERE conversation_id = ? AND role = 'assistant' AND id > ?"
        ).all(conversationId, lastUser.id);
        droppedPartials = partials.length;
        for (const r of partials) {
          db.prepare('DELETE FROM embeddings WHERE message_id = ?').run(r.id);
          db.prepare('DELETE FROM messages WHERE id = ?').run(r.id);
        }
        if (partials.length) {
          console.log(`[memory] reenvio (conv ${conversationId}): ${partials.length} resposta(s) parcial(is) descartada(s) para refazer o turno.`);
        }
      } else {
        const info = db.prepare('INSERT INTO messages (conversation_id, role, content) VALUES (?, ?, ?)')
          .run(conversationId, 'user', userText);
        userMsgId = Number(info.lastInsertRowid);
        embedPromise = embedAndStore(conversationId, userMsgId, userText);
      }
    } else {
      // Sem marca de reenvio (clientes antigos): reaproveita apenas quando a
      // última mensagem da conversa é exatamente esta do usuário.
      const lastMsg = db.prepare(
        'SELECT id, role, content FROM messages WHERE conversation_id = ? ORDER BY id DESC LIMIT 1'
      ).get(conversationId);
      if (lastMsg && lastMsg.role === 'user' && lastMsg.content === userText) {
        userMsgId = lastMsg.id;
      } else {
        const info = db.prepare('INSERT INTO messages (conversation_id, role, content) VALUES (?, ?, ?)')
          .run(conversationId, 'user', userText);
        userMsgId = Number(info.lastInsertRowid);
        // 2) Embedda a mensagem do usuário (best-effort, em paralelo com o resto)
        embedPromise = embedAndStore(conversationId, userMsgId, userText);
      }
    }
    db.prepare("UPDATE conversations SET updated_at = datetime('now') WHERE id = ?").run(conversationId);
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

  // 6) Monta as mensagens para a API, com orçamento DURO no build: enquanto o
  //    contexto estourar MAX_CONTEXT_TOKENS, corta-se peso na ordem do menos
  //    doloroso para o mais (memórias RAG → fatos antigos → janela verbatim →
  //    exemplos da ficha → resumo encurtado). Sem isso, um prompt gigante
  //    travava TODOS os provedores com 413 e a compactação (que só roda após
  //    resposta com sucesso) nunca conseguia agir.
  let factsUse = facts;
  let memoriesUse = memories.map((m) => m.text);
  let recentUse = recent;
  let charUse = character;
  let summaryUse = conv.summary;
  const estTotal = () =>
    estimateTokens(
      buildSystemPrompt({ character: charUse, cast, userName, userBio, facts: factsUse, summary: summaryUse, memories: memoriesUse })
    ) + recentUse.reduce((acc, m) => acc + estimateTokens(m.content), 0);

  let tokensUsed = estTotal();
  if (tokensUsed > MAX_CONTEXT_TOKENS) {
    memoriesUse = [];
    tokensUsed = estTotal();
  }
  while (tokensUsed > MAX_CONTEXT_TOKENS && factsUse.length > 5) {
    factsUse = factsUse.slice(0, Math.ceil(factsUse.length / 2));
    tokensUsed = estTotal();
  }
  while (tokensUsed > MAX_CONTEXT_TOKENS && recentUse.length > 4) {
    recentUse = recentUse.slice(1);
    tokensUsed = estTotal();
  }
  while (tokensUsed > MAX_CONTEXT_TOKENS && charUse.examples) {
    charUse = { ...charUse, examples: '' };
    tokensUsed = estTotal();
  }
  while (tokensUsed > MAX_CONTEXT_TOKENS && summaryUse && summaryUse.length > 1200) {
    summaryUse = summaryUse.slice(0, 1200);
    tokensUsed = estTotal();
  }

  const systemPrompt = buildSystemPrompt({
    character: charUse,
    cast,
    userName,
    userBio,
    facts: factsUse,
    summary: summaryUse,
    memories: memoriesUse,
  });

  const apiMessages = [{ role: 'system', content: systemPrompt }];
  for (const m of recentUse) {
    apiMessages.push({ role: m.role, content: m.content });
  }

  // 7) Registra o custo estimado (dispara compactação no pós-resposta).
  db.prepare('UPDATE conversations SET tokens_used = ? WHERE id = ?').run(tokensUsed, conversationId);

  return { apiMessages, recentIds, tokensUsed, conv, userMsgId, droppedPartials };
}

/** Salva a resposta do personagem no banco (síncrono e rápido). Retorna o id da mensagem. */
function saveReply(conversationId, assistantText, meta = {}) {
  const info = db.prepare('INSERT INTO messages (conversation_id, role, content, model, tps) VALUES (?, ?, ?, ?, ?)')
    .run(conversationId, 'assistant', assistantText, String(meta.model || ''), Number(meta.tps) || 0);
  db.prepare("UPDATE conversations SET updated_at = datetime('now') WHERE id = ?").run(conversationId);
  return Number(info.lastInsertRowid);
}

/**
 * Salvamento automático dos pontos importantes: a cada POINTS_EVERY mensagens
 * novas, extrai eventos/decisões/promessas/secrets ainda não registrados e os
 * grava como fatos (que já são injetados no prompt). Leve e independente da
 * compactação — a conversa lembra mesmo enquanto ainda é curta.
 * Retorna { extracted: number }; erros são lançados para o chamador logar.
 */
async function extractKeyPoints(conv) {
  // Cobre só o que ainda não foi extraído nem já está no resumo rolante.
  const from = Math.max(conv.points_upto_id || 0, conv.summary_upto_id || 0);
  const rows = db.prepare(
    'SELECT id, role, content FROM messages WHERE conversation_id = ? AND id > ? ORDER BY id'
  ).all(conv.id, from);
  if (rows.length < POINTS_EVERY) return { extracted: 0 };
  const lastId = rows[rows.length - 1].id;

  const transcript = rows
    .map((m) => `${m.role === 'user' ? 'USUÁRIO' : 'PERSONAGEM'}: ${m.content}`)
    .join('\n\n');

  const prompt = [
    {
      role: 'system',
      content:
        'Você é o sistema de memória de um jogo de roleplay interativo. Da conversa recebida, liste APENAS ' +
        'os pontos importantes que não podem ser esquecidos: eventos, decisões, promessas, segredos revelados, ' +
        'mudanças de relacionamento, nomes e lugares. Ignore conversa fiada e saudações. ' +
        'Responda SEMPRE e SOMENTE com um JSON válido, sem markdown, no formato: {"pontos": ["...", "..."]}. ' +
        'Cada ponto é uma frase curta e objetiva em português. Se não houver nada que valha a pena lembrar, ' +
        'responda {"pontos": []}.',
    },
    { role: 'user', content: `TRECHO DA CONVERSA:\n${transcript}` },
  ];

  const out = await nim.chat(prompt, { temperature: 0.2, maxTokens: 600, penalty: false });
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

  // Avança o marcador MESMO sem pontos (ou com formato inválido): o mesmo
  // trecho não deve ser extraído de novo no próximo turno.
  db.prepare('UPDATE conversations SET points_upto_id = ? WHERE id = ?').run(lastId, conv.id);

  if (!parsed || !Array.isArray(parsed.pontos)) return { extracted: 0 };
  const existing = loadFactSet(conv.id);
  const insFact = db.prepare('INSERT INTO facts (conversation_id, fact) VALUES (?, ?)');
  let extracted = 0;
  for (const f of parsed.pontos) {
    if (typeof f !== 'string' || !f.trim()) continue;
    if (isNearDuplicate(f, existing)) continue; // evita repetição (inclusive quase-idêntica)
    existing.add(normFact(f));
    insFact.run(conv.id, f.trim());
    extracted += 1;
    if (extracted >= 5) break; // no máximo 5 pontos por lote
  }
  if (extracted) console.log(`[memory] conv ${conv.id}: ${extracted} ponto(s) importante(s) salvo(s) automaticamente.`);
  return { extracted };
}

/**
 * Processa a memória em SEGUNDO PLANO (não bloqueia o chat):
 *  - embedding da resposta (best-effort);
 *  - se o contexto estourou o gatilho, compacta as mensagens antigas
 *    num resumo rolante + extrai fatos.
 *  - a cada MEM_POINTS_EVERY mensagens novas, extrai e salva automaticamente
 *    os pontos importantes da conversa (como fatos).
 * Retorna { compacted: boolean }; erros são logados, nunca lançados.
 */
async function processReplyMemory(conversationId, assistantMsgId, assistantText) {
  try {
    // A resposta NÃO é embeddada de propósito: texto do próprio modelo não é
    // memória (ver searchMemories). Embeddar só alimentaria o loop de repetição.

    const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(conversationId);
    if (!conv) return { compacted: false };

    // Pontos importantes automáticos (leve; independente da compactação)
    try {
      await extractKeyPoints(conv);
    } catch (err) {
      console.error('[memory] extração de pontos falhou (seguindo em frente):', err.message);
    }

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
        'O resumo deve ser PROSA CORRIDA coesa (2 a 4 parágrafos), nunca lista de tópicos, e terminar ' +
        'citando os fios em aberto (promessas, ameaças e decisões pendentes). ' +
        'Também liste fatos objetivos e duráveis (nomes, lugares, eventos, preferências) como frases curtas. ' +
        'Escreva em português.',
    },
  ];

  const out = await nim.chat(prompt, { temperature: 0.3, maxTokens: 1200, penalty: false });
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
  const existing = loadFactSet(conv.id);
  for (const f of facts.slice(0, 10)) {
    // evita duplicatas exatas E quase-idênticas (o modelo reformula o mesmo fato)
    if (isNearDuplicate(f, existing)) continue;
    existing.add(normFact(f));
    insFact.run(conv.id, f.trim());
  }
  console.log(`[memory] conversa ${conv.id} compactada: ${toCompact.length} mensagens -> resumo (${facts.length} fatos novos).`);
}

module.exports = { buildTurnMessages, saveReply, processReplyMemory, estimateTokens, embedAndStore, WINDOW_SIZE, MAX_CONTEXT_TOKENS };