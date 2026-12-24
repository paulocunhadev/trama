'use strict';
/**
 * Gera o dataset de treino do Trama (ShareGPT, PT-BR puro, estilo "companhia
 * de personagem" tipo Emochi): conversas sintéticas entre o usuário e cada
 * personagem, com o system prompt idêntico ao runtime (src/prompts.js).
 *
 * Uso: node scripts/build-dataset.mjs [nCharacters]
 * Sai: dataset/trama-rp-ptbr-v1.json (array ShareGPT) + estatísticas no console.
 */
import { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { buildSystemPrompt } = require('../src/prompts.js');

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ENV = Object.fromEntries(
  readFileSync(join(ROOT, '.env'), 'utf8')
    .split('\n')
    .filter((l) => /^[A-Z_]+=/i.test(l.trim()))
    .map((l) => {
      const i = l.indexOf('=');
      return [l.slice(0, i).trim(), l.slice(i + 1).split('#')[0].trim()];
    })
);
const GROQ_KEY = ENV.GROQ_API_KEY;
const GROQ_MODEL = ENV.GROQ_MODEL || 'qwen/qwen3.8-27b';
const CF_ACCOUNT = ENV.CLOUDFLARE_ACCOUNT_ID;
const CF_TOKEN = ENV.CLOUDFLARE_AI_TOKEN;
const CF_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
const OR_KEY = ENV.OPENROUTER_API_KEY;
const OR_MODEL = ENV.OPENROUTER_MODEL;

const USER_NAME = 'Alex';

// Filtros de rejeição (re-tentativa quando disparam).
const LEAK_RE = /\b(starting|exactly|district|okay|the|and|with|what|who|this|that|have|has|will|just|like|night|day|man|thing|something|nothing|please|sorry|hello|good|great|really|very|always|never|here|where|when|how|why|you|your|his|her|was|were|is|are|but|not|yes|maybe)\b/i;
const META_RE = /(resumo|mem[óo]ria|contexto|assistente|modelo de ia|como uma ia|linguagem natural)/i;

function validAssistant(t) {
  if (typeof t !== 'string') return false;
  const s = t.trim();
  if (s.length < 60 || s.length > 1000) return false;
  if (LEAK_RE.test(s)) return false;
  if (META_RE.test(s)) return false;
  return true;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const timed = async (fn, ms = 90000) => {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  try {
    return await fn(ac.signal);
  } finally {
    clearTimeout(t);
  }
};

async function postCF(messages) {
  const r = await timed((signal) =>
    fetch(`https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT}/ai/run/${CF_MODEL}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${CF_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages, max_tokens: 3000 }),
      signal,
    })
  );
  if (!r.ok) throw new Error(`cf ${r.status}`);
  const j = await r.json();
  if (!j.success) throw new Error('cf: ' + JSON.stringify(j.errors || []).slice(0, 120));
  const resp =
    (j.result && typeof j.result.response === 'string' && j.result.response) ||
    (j.result && j.result.choices && j.result.choices[0] && j.result.choices[0].message && j.result.choices[0].message.content) ||
    null;
  if (typeof resp !== 'string') throw new Error('cf: resposta sem texto');
  return resp;
}

async function postOR(messages, json) {
  const body = { model: OR_MODEL, temperature: 0.9, max_tokens: 3000, messages };
  if (json) body.response_format = { type: 'json_object' };
  const r = await timed((signal) =>
    fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${OR_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    })
  );
  if (!r.ok) throw new Error(`or ${r.status}`);
  const c = (await r.json()).choices?.[0]?.message?.content;
  if (typeof c !== 'string') throw new Error('or: content nulo');
  return c;
}

async function postGroq(messages, json) {
  const body = { model: GROQ_MODEL, temperature: 0.9, max_tokens: 3000, messages };
  if (json) body.response_format = { type: 'json_object' };
  const r = await timed((signal) =>
    fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${GROQ_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    })
  );
  if (!r.ok) throw new Error(`groq ${r.status}`);
  const c = (await r.json()).choices?.[0]?.message?.content;
  if (typeof c !== 'string') throw new Error('groq: content nulo');
  return c;
}

// Síntese com provedores em cadeia (CF → OpenRouter → groq) e backoff para 429.
async function complete(system, user, { json = true } = {}) {
  const messages = [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
  const providers = [];
  if (CF_ACCOUNT && CF_TOKEN) providers.push(['cf', () => postCF(messages)]);
  if (OR_KEY) providers.push(['or', () => postOR(messages, json)]);
  if (GROQ_KEY) providers.push(['groq', () => postGroq(messages, json)]);
  let lastErr = new Error('nenhum provedor configurado');
  for (let attempt = 0; attempt < 5; attempt++) {
    for (const [name, fn] of providers) {
      try {
        let txt = await fn();
        const fence = txt.match(/```(?:json)?\s*([\s\S]*?)```/);
        if (fence) txt = fence[1];
        const a = txt.indexOf('{');
        const b = txt.lastIndexOf('}');
        if (a < 0) throw new Error('sem JSON');
        return JSON.parse(txt.slice(a, b + 1));
      } catch (e) {
        lastErr = e;
        console.error(`  ${name} falhou: ${String(e.message).slice(0, 80)}`);
        await sleep(3000);
      }
    }
  }
  throw lastErr;
}

const CARD_FIELDS = ['name', 'tagline', 'genre', 'era', 'persona', 'scenario', 'greeting', 'appearance', 'age'];

async function premisesFor(card) {
  const sys = 'Você desenha cenas de roleplay em português brasileiro. Responda SOMENTE JSON.';
  const out = await complete(sys, `Personagem: ${JSON.stringify(Object.fromEntries(CARD_FIELDS.map((f) => [f, card[f]])))}

Proponha 2 premissas curtas (uma frase cada) para os PRIMEIROS encontros do usuário com esse personagem. Cada premissa deve situar um lugar, hora e motivo concreto do encontro, coerente com gênero e época. Sem nomes próprios do usuário.
JSON: {"premises": ["...", "..."]}`);
  return (out.premises || []).filter((p) => typeof p === 'string' && p.length > 10).slice(0, 2);
}

async function conversationFor(card, premise, systemPrompt) {
  const sys = [
    'Você escreve conversas de roleplay imersivo em português brasileiro, no estilo de apps de companheiros de personagem: voz forte do personagem, abertura que já começa "no meio" da cena, emoção concreta, sem preâmbulos de narrador.',
    'Responda SOMENTE um JSON válido.',
  ].join(' ');
  const rules = `
Escreva UMA conversa completa entre o USUÁRIO (uma pessoa comum, ${USER_NAME}) e a PERSONAGEM abaixo, com 6 a 8 trocas (user/assistant).

REGRAS OBRIGATÓRIAS para cada resposta da personagem (campo "assistant"):
- Português brasileiro puro; NUNCA palavras ou trechos em inglês.
- A PRIMEIRA resposta é a abertura: comece direto na voz/ação da personagem, sem linha de ambientação genérica, sem saudação de assistente.
- Nunca narre ações, falas ou decisões do usuário; só o que a personagem e o mundo fazem.
- 1 a 3 parágrafos, prosa corrida e coesa; *asteriscos* só para ações físicas curtas.
- Mantenha a personalidade definida (inclusive os defeitos); não amolece para agradar.
- Termine cada resposta deixando espaço para o usuário responder (pergunta, gesto, cena aberta).
- Varie imagens e vocabulário entre as respostas; não repita as mesmas frases.
- Nunca cite "resumo", "memória", "contexto" nem mencione ser IA.

Os campos "user" devem ser ações e falas naturais do usuário em PT-BR (ações entre *asteriscos*, falas diretas), conduzindo a cena conforme a premissa e evoluindo com emoção e conflito leve.

PERSONAGEM (ficha):
${JSON.stringify(Object.fromEntries(CARD_FIELDS.map((f) => [f, card[f]])))}

PREMISSA DO PRIMEIRO ENCONTRO: ${premise}

Formato exato: {"turns": [{"user": "...", "assistant": "..."}, ...]}`;
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const out = await complete(sys, rules);
      const turns = out.turns;
      if (!Array.isArray(turns) || turns.length < 5 || turns.length > 9) throw new Error('turns fora do tamanho');
      const clean = [];
      for (const t of turns) {
        const u = String(t.user || '').trim();
        const a = String(t.assistant || '').trim();
        if (!u || !validAssistant(a)) throw new Error('turno inválido (tamanho/vazamento/meta)');
        clean.push({ user: u, assistant: a });
      }
      return clean;
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

const main = async () => {
  const db = new DatabaseSync(join(ROOT, 'data', 'trama.db'), { readOnly: true });
  const chars = db.prepare("SELECT * FROM characters WHERE persona IS NOT NULL AND persona != '' ORDER BY id").all();
  const out = [];
  let kept = 0;
  let dropped = 0;
  const dest = join(ROOT, 'dataset', 'trama-rp-ptbr-v1.json');
  mkdirSync(dirname(dest), { recursive: true });
  const save = () => writeFileSync(dest, JSON.stringify(out, null, 1));
  for (const card of chars) {
    let systemPrompt;
    try {
      systemPrompt = buildSystemPrompt({ character: card, cast: null, userName: USER_NAME, userBio: '', facts: [], summary: '', memories: [] });
    } catch {
      dropped++;
      console.log(`- ${card.name}: sem ficha utilizável, pulado`);
      continue;
    }
    let premises = [];
    try {
      premises = await premisesFor(card);
    } catch (e) {
      console.log(`- ${card.name}: premissas falharam (${e.message}), pulado`);
      dropped++;
      continue;
    }
    for (const premise of premises) {
      try {
        const turns = await conversationFor(card, premise, systemPrompt);
        out.push({
          conversations: [
            { from: 'system', value: systemPrompt },
            ...turns.flatMap((t) => [
              { from: 'human', value: t.user },
              { from: 'gpt', value: t.assistant },
            ]),
          ],
        });
        kept++;
        save();
        console.log(`+ ${card.name} | ${turns.length} trocas | ${out.length} conversas`);
      } catch (e) {
        dropped++;
        console.log(`- ${card.name}: conversa rejeitada (${e.message})`);
      }
    }
    await new Promise((r) => setTimeout(r, 1200)); // respeito ao rate limit do groq
  }
  save();
  console.log(`\nOK: ${kept} conversas, ${dropped} descartes → dataset/trama-rp-ptbr-v1.json`);
};

main().catch((e) => {
  console.error('FALHOU:', e.message);
  process.exit(1);
});