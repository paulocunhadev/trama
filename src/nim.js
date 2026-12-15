'use strict';
/**
 * Cliente NVIDIA NIM (API OpenAI-compatível)
 * https://build.nvidia.com  ->  https://integrate.api.nvidia.com/v1
 *
 * Sem dependências externas: usa fetch nativo do Node.
 */

const fs = require('node:fs');
const path = require('node:path');

// ---------- Carrega .env da raiz do projeto ----------
const envPath = path.join(__dirname, '..', '.env');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq < 0) continue;
    const k = t.slice(0, eq).trim();
    let v = t.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (!(k in process.env)) process.env[k] = v; // env real do SO tem prioridade
  }
}

const BASE_URL = (process.env.NIM_BASE_URL || 'https://integrate.api.nvidia.com/v1').replace(/\/+$/, '');
const API_KEY = process.env.NIM_API_KEY || '';
const CHAT_MODEL = process.env.CHAT_MODEL || 'nvidia/nemotron-3-ultra-550b-a55b';
const EMBED_MODEL = process.env.EMBED_MODEL || 'nvidia/nemotron-3.5-embed-1b';
const REQUEST_TIMEOUT_MS = Number(process.env.NIM_TIMEOUT_MS || 180000);

// Modelos híbridos "pensam" antes de responder: os reasoning_tokens comem a cota
// de max_tokens e podem cortar a resposta no meio. Desligado por padrão;
// THINKING=on no .env reativa o raciocínio explícito.
const THINKING_ENABLED = String(process.env.THINKING || 'off').toLowerCase() === 'on';
const DEFAULT_MAX_TOKENS = Number(process.env.CHAT_MAX_TOKENS || 4096);

function hasKey() {
  return API_KEY.startsWith('nvapi-') && API_KEY.length > 20;
}

function makeError(message, status) {
  const e = new Error(message);
  e.status = status || 502;
  return e;
}

/**
 * Faz uma requisição à API NIM.
 * stream=false -> retorna o JSON completo.
 * stream=true  -> consome o SSE e chama onDelta(texto) a cada fragmento;
 *                 retorna { content, usage, finish }.
 */
async function nimRequest(pathname, body, opts = {}) {
  const { stream = false, onDelta, signal } = opts;
  if (!hasKey()) {
    throw makeError('NIM_API_KEY ausente ou inválida. Cole sua chave nvapi-... no arquivo .env e reinicie o servidor.', 500);
  }

  // A cota gratuita da NIM pode limitar requisições (429) ou ter falha
  // passageira (502/503/504): tenta de novo até 2 vezes, com pausa, antes
  // de desistir. O retry só acontece ANTES de o stream começar (nunca
  // duplica conteúdo já entregue).
  const RETRYABLE = new Set([429, 502, 503, 504]);
  const MAX_RETRIES = 2;
  let ctrl = null;
  let timer = null;
  let res = null;

  for (let attempt = 0; ; attempt++) {
    if (signal && signal.aborted) throw makeError('Conexão cancelada.', 499);
    ctrl = new AbortController();
    timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
    if (signal) signal.addEventListener('abort', () => ctrl.abort(), { once: true });

    try {
      res = await fetch(BASE_URL + pathname, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${API_KEY}`,
          'Content-Type': 'application/json',
          Accept: stream ? 'text/event-stream' : 'application/json',
        },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      if (err.name === 'AbortError') throw makeError('Tempo esgotado ou conexão cancelada com a NIM.', 504);
      throw makeError('Falha de conexão com a API NIM: ' + err.message, 502);
    }

    if (res.ok) break; // o timer segue ativo e cobre a leitura do stream (limpo no finally)

    let detail = '';
    try {
      const j = await res.json();
      detail = (j.error && j.error.message) || j.detail || JSON.stringify(j).slice(0, 250);
    } catch { /* corpo não-JSON */ }

    if (RETRYABLE.has(res.status) && attempt < MAX_RETRIES) {
      const waitMs = (attempt + 1) * 8000; // 8s, depois 16s
      console.warn(`[nim] NIM respondeu ${res.status} — nova tentativa em ${waitMs / 1000}s (${attempt + 1}/${MAX_RETRIES})`);
      clearTimeout(timer);
      await new Promise((r) => setTimeout(r, waitMs));
      continue;
    }

    clearTimeout(timer);
    if (res.status === 401) throw makeError('Chave NIM rejeitada (401). Verifique a chave no .env.', 500);
    if (res.status === 429) throw makeError('Limite de requisições da NIM atingido (429). Aguarde ~1 minuto e tente de novo.', 429);
    throw makeError(`NIM respondeu ${res.status}${detail ? ': ' + detail : ''}`, 502);
  }

  if (!stream) {
    try {
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  // ---- Stream SSE ----
  try {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let full = '';
    let usage = null;
    let finish = null;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        try {
          const obj = JSON.parse(payload);
          if (obj.usage) usage = obj.usage;
          const choice = obj.choices && obj.choices[0];
          if (choice) {
            if (choice.finish_reason) finish = choice.finish_reason;
            const piece = choice.delta && choice.delta.content;
            if (piece) {
              full += piece;
              if (onDelta) onDelta(piece);
            }
          }
        } catch { /* fragmento incompleto: ignora */ }
      }
    }
    return { content: full, usage, finish };
  } finally {
    clearTimeout(timer);
  }
}

/** Chat não-streaming. Retorna { content, reasoning, usage, finish }. */
async function chat(messages, opts = {}) {
  const body = {
    model: opts.model || CHAT_MODEL,
    messages,
    temperature: opts.temperature != null ? opts.temperature : 0.9,
    max_tokens: opts.maxTokens != null ? opts.maxTokens : DEFAULT_MAX_TOKENS,
    stream: false,
  };
  if (opts.topP != null) body.top_p = opts.topP;
  if (!THINKING_ENABLED) body.chat_template_kwargs = { enable_thinking: false };
  const j = await nimRequest('/chat/completions', body);
  const choice = (j.choices && j.choices[0]) || {};
  return {
    content: (choice.message && choice.message.content) || '',
    reasoning: (choice.message && choice.message.reasoning_content) || null,
    usage: j.usage || null,
    finish: choice.finish_reason,
  };
}

/** Chat com streaming. onDelta(texto) recebe cada fragmento. Retorna { content, usage, finish }. */
async function chatStream(messages, opts = {}) {
  const body = {
    model: opts.model || CHAT_MODEL,
    messages,
    temperature: opts.temperature != null ? opts.temperature : 0.9,
    max_tokens: opts.maxTokens != null ? opts.maxTokens : DEFAULT_MAX_TOKENS,
    stream: true,
    stream_options: { include_usage: true },
  };
  if (opts.topP != null) body.top_p = opts.topP;
  if (!THINKING_ENABLED) body.chat_template_kwargs = { enable_thinking: false };
  return nimRequest('/chat/completions', body, { stream: true, onDelta: opts.onDelta, signal: opts.signal });
}

/** Embeddings: lista de textos -> lista de vetores (na mesma ordem).
 *  opts.inputType: 'query' (pergunta de busca) ou 'passage' (texto armazenado).
 *  Modelos assimétricos da NIM exigem input_type. */
async function embed(texts, opts = {}) {
  const body = { model: EMBED_MODEL, input: texts };
  if (opts.inputType) body.input_type = opts.inputType;
  const j = await nimRequest('/embeddings', body);
  const data = (j.data || []).slice().sort((a, b) => (a.index || 0) - (b.index || 0));
  return data.map((d) => d.embedding);
}

/** Lista os modelos disponíveis na conta (pode falhar silenciosamente). */
async function listModels() {
  if (!hasKey()) return [];
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 30000);
  try {
    const res = await fetch(BASE_URL + '/models', {
      headers: { Authorization: `Bearer ${API_KEY}` },
      signal: ctrl.signal,
    });
    if (!res.ok) return [];
    const j = await res.json();
    return (j.data || []).map((m) => m.id).sort();
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { chat, chatStream, embed, listModels, hasKey, CHAT_MODEL, EMBED_MODEL, BASE_URL };