'use strict';
/**
 * Provedores de chat/embedding (APIs OpenAI-compatíveis).
 *
 * Cadeia de chat com fallback automático: se o provedor primário (NVIDIA NIM)
 * falhar ANTES do primeiro token, o app tenta o próximo provedor com
 * credenciais, na ordem: Cloudflare Workers AI → Groq → OpenRouter → Gemini.
 * Depois que um único token foi entregue ao usuário, NÃO troca de provedor
 * (evita texto duplicado).
 *
 * Embeddings continuam apenas na NIM (trocar de modelo mudaria o espaço
 * vetorial e corromperia a memória RAG).
 *
 * Sem dependências externas: usa fetch nativo do Node.
 */

const fs = require('node:fs');
const path = require('node:path');
const log = require('./logger');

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
    else {
      // Ignora comentário na mesma linha ("valor   # comentário"): sem isto,
      // um número seguido de # vira NaN e a configuração some.
      const ci = v.search(/\s#/);
      if (ci >= 0) v = v.slice(0, ci).trim();
    }
    if (!(k in process.env)) process.env[k] = v; // env real do SO tem prioridade
  }
}

const BASE_URL = (process.env.NIM_BASE_URL || 'https://integrate.api.nvidia.com/v1').replace(/\/+$/, '');
const API_KEY = process.env.NIM_API_KEY || '';
const CHAT_MODEL = process.env.CHAT_MODEL || 'nvidia/nemotron-3-ultra-550b-a55b';
const EMBED_MODEL = process.env.EMBED_MODEL || 'nvidia/nemotron-3.5-embed-1b';
const REQUEST_TIMEOUT_MS = Number(process.env.NIM_TIMEOUT_MS || 60000);
const RETRY_WAIT_MS = Number(process.env.CHAT_RETRY_WAIT_MS || 8000);
// Embeddings (RAG): timeout próprio e curto — um embed preso não pode segurar
// o turno por 60s. Se estourar, o RAG degrada e a conversa segue sem memórias.
const EMBED_TIMEOUT_MS = Number(process.env.EMBED_TIMEOUT_MS || 15000);

// Modelos híbridos "pensam" antes de responder: os reasoning_tokens comem a cota
// de max_tokens e podem cortar a resposta no meio. Desligado por padrão;
// THINKING=on no .env reativa o raciocínio explícito.
const THINKING_ENABLED = String(process.env.THINKING || 'off').toLowerCase() === 'on';
const DEFAULT_MAX_TOKENS = Number(process.env.CHAT_MAX_TOKENS || 4096);

// Fallback de chat: ligado por padrão (desligue com CHAT_FALLBACK=off).
// Tempo máximo SEM nenhum token do provedor de fallback antes de tentar o
// próximo (25s por padrão) — nada de esperar 3 minutos por quem está fora.
const FALLBACK_ENABLED = !['0', 'false', 'off'].includes(String(process.env.CHAT_FALLBACK || 'on').toLowerCase());
const FIRST_TOKEN_TIMEOUT_MS = Number(process.env.CHAT_FIRST_TOKEN_TIMEOUT_MS || 5000);
// Timeout de primeiro token dedicado ao provedor LOCAL (Unsloth/Ollama no
// próprio servidor): o load frio de um modelo pode levar dezenas de segundos,
// então o relógio curto de nuvem não vale para ele.
const FIRST_TOKEN_TIMEOUT_LOCAL_MS = Number(process.env.CHAT_FIRST_TOKEN_TIMEOUT_LOCAL_MS || FIRST_TOKEN_TIMEOUT_MS);
// Request TOTAL dedicado ao LOCAL: com prompts longos o prefill na CPU leva
// dezenas de segundos e o timer global de 60s cortava a resposta no meio do
// stream. Local é o último recurso; esperar mais por ele é aceitável.
const LOCAL_REQUEST_TIMEOUT_MS = Number(process.env.LOCAL_REQUEST_TIMEOUT_MS || 240000);

// Cooldown por provedor: depois de 429/5xx/timeout, o provedor sai da cadeia
// por alguns minutos em vez de queimar o relógio de primeiro token a cada
// turno — é o que salva o app nos horários de pico (ex.: almoço 11h–13h).
// Desligue com CHAT_PROVIDER_COOLDOWN_MS=0.
const PROVIDER_COOLDOWN_MS = Number(process.env.CHAT_PROVIDER_COOLDOWN_MS || 300000);
const providerCooldown = new Map(); // nome -> timestamp (ms) até quando ignora

function inCooldown(name) {
  const until = providerCooldown.get(name);
  if (!until) return false;
  if (Date.now() >= until) {
    providerCooldown.delete(name);
    return false;
  }
  return true;
}
function coolProvider(name) {
  if (name && name !== 'todas' && PROVIDER_COOLDOWN_MS > 0) providerCooldown.set(name, Date.now() + PROVIDER_COOLDOWN_MS);
}
function clearCooldown(name) {
  providerCooldown.delete(name);
}

function hasKey() {
  return API_KEY.startsWith('nvapi-') && API_KEY.length > 20;
}

function makeError(message, status, provider) {
  const e = new Error(message);
  e.status = status || 502;
  e.provider = provider || 'nvidia';
  return e;
}

/** Constrói a cadeia de provedores de chat que TÊM credenciais, em ordem. */
function buildChatChain() {
  const chain = [];
  // NVIDIA NIM saiu da cadeia de chat (pedido do usuário, 2026-12-23): o
  // nemotron-3-ultra-550b-a55b não é mais o primário. A chave NIM continua
  // existindo só para embeddings (EMBED_MODEL), caso LOCAL_EMBED não exista.
  // Cloudflare Workers AI (mesma conta já usada para gerar capas)
  const cfToken = String(process.env.CLOUDFLARE_AI_TOKEN || '').trim();
  const cfAccount = String(process.env.CLOUDFLARE_ACCOUNT_ID || '').trim();
  if (cfToken && cfAccount) {
    const cfBase = (process.env.CLOUDFLARE_BASE || 'https://api.cloudflare.com/client/v4').replace(/\/+$/, '');
    chain.push({
      name: 'cloudflare',
      baseUrl: `${cfBase}/accounts/${cfAccount}/ai/v1`,
      apiKey: cfToken,
      model: String(process.env.CF_CHAT_MODEL || '@cf/meta/llama-3.3-70b-instruct-fp8-fast').trim(),
    });
  }
  // Groq — gratuitos e muito rápidos (llama-3.3-70b)
  const groqKey = String(process.env.GROQ_API_KEY || '').trim();
  if (groqKey) {
    chain.push({
      name: 'groq',
      baseUrl: (process.env.GROQ_BASE || 'https://api.groq.com/openai/v1').replace(/\/+$/, ''),
      apiKey: groqKey,
      model: String(process.env.GROQ_MODEL || 'openai/gpt-oss-120b').trim(),
    });
  }
  // OpenRouter — uma chave, centenas de modelos (inclusive gratuitos ":free")
  const orKey = String(process.env.OPENROUTER_API_KEY || '').trim();
  if (orKey) {
    chain.push({
      name: 'openrouter',
      baseUrl: (process.env.OPENROUTER_BASE || 'https://openrouter.ai/api/v1').replace(/\/+$/, ''),
      apiKey: orKey,
      model: String(process.env.OPENROUTER_MODEL || 'nvidia/nemotron-3.5-lightning:free').trim(),
    });
  }
  // Gemini — texto via endpoint OpenAI-compatível do Google
  const gemKey = String(process.env.GEMINI_API_KEY || '').trim();
  if (gemKey) {
    chain.push({
      name: 'gemini',
      baseUrl: (process.env.GEMINI_CHAT_BASE || 'https://generativelanguage.googleapis.com/v1beta/openai').replace(/\/+$/, ''),
      apiKey: gemKey,
      model: String(process.env.GEMINI_CHAT_MODEL || 'gemini-2.5-flash').trim(),
    });
  }
  // Local (Ollama/llama.cpp) — ÚLTIMO recurso, roda no próprio servidor.
  // Só entra na cadeia se LOCAL_BASE_URL estiver definido; assim fica desligado
  // por padrão e não interfere quando os provedores de nuvem estão saudáveis.
  const localBase = String(process.env.LOCAL_BASE_URL || '').trim();
  if (localBase) {
    chain.push({
      name: 'local',
      baseUrl: localBase.replace(/\/+$/, ''),
      apiKey: String(process.env.LOCAL_API_KEY || 'ollama').trim() || 'ollama',
      model: String(process.env.LOCAL_MODEL || 'llama3.2:1b').trim(),
    });
  }
  return chain;
}

/** Nomes dos provedores de chat configurados (diagnóstico, sem chaves). */
function chatProviders() {
  return buildChatChain().map((p) => p.name);
}

/** Provedores configurados com o modelo atual (para o seletor da UI). */
function engines() {
  return buildChatChain().map((p) => ({ name: p.name, model: p.model }));
}

/**
 * Requisição OpenAI-compatível genérica.
 * stream=false -> retorna o JSON completo.
 * stream=true  -> consome o SSE e chama onDelta(texto) a cada fragmento;
 *                 retorna { content, usage, finish }.
 *
 * Regras de resiliência:
 *  - provedor primário sem fallback: tenta até 3x em 429/5xx (comportamento antigo);
 *  - com fallback disponível: falha rápido (o próximo provedor resolve mais rápido);
 *  - todo provedor (inclusive o primário): se não chegar NENHUM token em
 *    FIRST_TOKEN_TIMEOUT_MS, desiste e deixa o chamador tentar o próximo.
 */
async function providerRequest(prov, pathname, body, opts = {}) {
  const { stream = false, onDelta, signal, timeoutMs } = opts;
  const ftTimeoutMs = prov.name === 'local' ? FIRST_TOKEN_TIMEOUT_LOCAL_MS : FIRST_TOKEN_TIMEOUT_MS;
  const chain = buildChatChain();
  const hasFallback = FALLBACK_ENABLED && chain.length > 1;
  const RETRYABLE = new Set([429, 502, 503, 504]);
  const MAX_RETRIES = prov.primary && !hasFallback ? 2 : 0;

  let ctrl = null;
  let timer = null;
  let firstTokenTimer = null;
  let res = null;
  const headers = {
    Authorization: `Bearer ${prov.apiKey}`,
    'Content-Type': 'application/json',
    Accept: stream ? 'text/event-stream' : 'application/json',
  };
  if (prov.name === 'openrouter') {
    headers['X-Title'] = 'Trama'; // identificação exigida/amigável do OpenRouter
  }
  // Em falhas de chat por limite/timeout/5xx, coloca o provedor em cooldown
  // (embeddings não esfriam a cadeia de chat).
  const cool = () => {
    if (pathname.endsWith('/chat/completions')) coolProvider(prov.name);
  };

  for (let attempt = 0; ; attempt++) {
    if (signal && signal.aborted) throw makeError('Conexão cancelada.', 499, prov.name);
    ctrl = new AbortController();
    timer = setTimeout(() => ctrl.abort(), timeoutMs || (prov.name === 'local' ? LOCAL_REQUEST_TIMEOUT_MS : REQUEST_TIMEOUT_MS));
    // No stream, o relógio de primeiro token vale desde o INÍCIO da conexão:
    // se o provedor travar antes de mandar cabeçalhos, o cascata já avança.
    if (firstTokenTimer) { clearTimeout(firstTokenTimer); firstTokenTimer = null; }
    if (stream && ftTimeoutMs > 0) {
      firstTokenTimer = setTimeout(() => ctrl.abort(), ftTimeoutMs);
    }
    if (signal) signal.addEventListener('abort', () => ctrl.abort(), { once: true });

    try {
      res = await fetch(prov.baseUrl + pathname, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      if (firstTokenTimer) { clearTimeout(firstTokenTimer); firstTokenTimer = null; }
      if (err.name === 'AbortError') { cool(); throw makeError(`Tempo esgotado ou conexão cancelada com ${prov.name}.`, 504, prov.name); }
      cool();
      throw makeError(`Falha de conexão com ${prov.name}: ${err.message}`, 502, prov.name);
    }

    if (res.ok) break; // o timer segue ativo e cobre a leitura do stream (limpo no finally)

    let detail = '';
    try {
      const j = await res.json();
      detail = (j.error && j.error.message) || j.detail || JSON.stringify(j).slice(0, 250);
    } catch { /* corpo não-JSON */ }

    if (RETRYABLE.has(res.status) && attempt < MAX_RETRIES) {
      const waitMs = RETRY_WAIT_MS * (attempt + 1); // 8s, depois 16s
      log.warn('chat', `${prov.name} respondeu ${res.status} — nova tentativa em ${waitMs / 1000}s (${attempt + 1}/${MAX_RETRIES})`);
      clearTimeout(timer);
      await new Promise((r) => setTimeout(r, waitMs));
      continue;
    }

    clearTimeout(timer);
    if (res.status === 401) throw makeError(`Chave do provedor ${prov.name} rejeitada (401).`, 500, prov.name);
    if (res.status === 429) { cool(); throw makeError(`Limite de requisições do provedor ${prov.name} atingido (429).`, 429, prov.name); }
    if (RETRYABLE.has(res.status) || res.status >= 500) cool();
    throw makeError(`${prov.name} respondeu ${res.status}${detail ? ': ' + detail : ''}`, 502, prov.name);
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
    // O relógio de primeiro token já corre desde o início da conexão (armado
    // no loop acima); aqui só seguimos lendo até o primeiro delta ou abort.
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
              if (firstTokenTimer) { clearTimeout(firstTokenTimer); firstTokenTimer = null; }
              full += piece;
              if (onDelta) onDelta(piece);
            }
          }
        } catch { /* fragmento incompleto: ignora */ }
      }
    }
    return { content: full, usage, finish };
  } catch (err) {
    // Abort do tempo de primeiro token -> erro distinguível (não era o usuário)
    if (err.name === 'AbortError' && ftTimeoutMs > 0 && (!signal || !signal.aborted)) {
      cool();
      throw makeError(`${prov.name} não entregou nenhum token em ${Math.round(ftTimeoutMs / 1000)}s.`, 504, prov.name);
    }
    if (!signal || !signal.aborted) cool(); // falha de rede/5xx, não foi o usuário
    throw makeError(`Erro no stream do provedor ${prov.name}: ${err.message}`, 502, prov.name);
  } finally {
    clearTimeout(timer);
    if (firstTokenTimer) clearTimeout(firstTokenTimer);
  }
}

/**
 * Normaliza o array de mensagens para backends estritos (llama-server do
 * Unsloth rejeita com 400 "conversation roles must alternate..." quando há
 * papéis repetidos em sequência ou mais de um system). Um único system no
 * topo; papéis iguais consecutivos são FUNDIDOS (nunca descartados), então a
 * semântica do turno não muda. Provedores de nuvem aceitam este formato sem
 * alteração de comportamento.
 */
function sanitizeMessages(messages) {
  if (!Array.isArray(messages)) return messages;
  const systems = messages
    .filter((m) => m && m.role === 'system')
    .map((m) => String(m.content ?? ''))
    .filter((c) => c);
  const rest = messages.filter((m) => m && m.role !== 'system');
  const out = [];
  if (systems.length) out.push({ role: 'system', content: systems.join('\n\n') });
  for (const m of rest) {
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    const content = String(m.content ?? '');
    const prev = out[out.length - 1];
    if (prev && prev.role === role) prev.content = prev.content ? `${prev.content}\n\n${content}` : content;
    else out.push({ role, content });
  }
  // llama-server exige que o primeiro turno depois do system seja do usuário;
  // um assistant na cabeça (corte de orçamento da janela ou histórico antigo)
  // devolve 400 "roles must alternate" — descartá-lo mantém o turno válido.
  if (out.length > 1 && out[0].role === 'system' && out[1].role === 'assistant') out.splice(1, 1);
  return out;
}

function buildChatBody(prov, messages, opts) {
  const body = {
    model: opts.model || prov.model,
    messages: sanitizeMessages(messages),
    temperature: opts.temperature != null ? opts.temperature : 0.9,
    max_tokens: opts.maxTokens != null ? opts.maxTokens : DEFAULT_MAX_TOKENS,
  };
  // Penalties anti-repetição: modelos fracos/gratuitos em loop literal de
  // frases e imagens entre turnos. Modestos, para não matar a criatividade.
  // Chamadas internas de memória (compactação/pontos) passam penalty:false —
  // nelas o formato JSON importa mais que a variedade.
  // O endpoint OpenAI-compatível do Gemini rejeita campos desconhecidos com 400
  // ("Unknown name frequency_penalty"), então o penalty fica fora para o Gemini.
  if (opts.penalty !== false && prov.name !== 'gemini') {
    body.frequency_penalty = Number(process.env.CHAT_FREQUENCY_PENALTY ?? 0.3);
    body.presence_penalty = Number(process.env.CHAT_PRESENCE_PENALTY ?? 0.3);
  }
  if (opts.topP != null) body.top_p = opts.topP;
  // Parâmetro específico da NIM: desliga o "pensamento" dos modelos híbridos
  if (prov.name === 'nvidia' && !THINKING_ENABLED) body.chat_template_kwargs = { enable_thinking: false };
  return body;
}

/**
 * Anexa ao resultado a identidade de quem respondeu: nome do provedor, modelo
 * usado, se o usuário tinha escolhido um provedor e se a cascata precisou
 * trocar no caminho. O servidor repassa isso ao cliente, que mostra um toast
 * quando o provedor/modelo muda entre turnos ou quando houve fallback.
 */
function withIdentity(out, prov, body, prefer, fellBack) {
  return {
    ...(out && typeof out === 'object' ? out : {}),
    provider: prov.name,
    providerModel: (body && body.model) || prov.model,
    requested: prefer || null,
    fellBack: !!fellBack,
  };
}

/**
 * Executa a operação de chat passando pelos provedores da cadeia.
 * `run(prov, body)` devolve a promessa do provedor específico.
 * Troca de provedor só antes do primeiro token entregue (flag delivered).
 */
async function withChatFallback(run, messages, opts, bodyFor) {
  const chain = buildChatChain();
  if (!chain.length) {
    throw makeError('Nenhum provedor de chat configurado. Verifique as chaves no arquivo .env e reinicie o servidor.', 500, 'none');
  }
  let delivered = false;
  const wrappedOpts = opts.onDelta || opts.stream
    ? { ...opts, onDelta: opts.onDelta ? (p) => { delivered = true; opts.onDelta(p); } : undefined }
    : opts;
  if (!FALLBACK_ENABLED) {
    if (opts.model) {
      // Modelo pedido explicitamente: só na NIM (sem fallback silencioso)
      const only = { name: 'nvidia', primary: true, baseUrl: BASE_URL, apiKey: API_KEY, model: opts.model };
      if (!hasKey()) throw makeError('NIM_API_KEY ausente ou inválida.', 500, 'nvidia');
      const body = bodyFor(only);
      return withIdentity(await run(only, body, wrappedOpts), only, body, opts.prefer, false);
    }
    const body = bodyFor(chain[0]);
    return withIdentity(await run(chain[0], body, wrappedOpts), chain[0], body, opts.prefer, false);
  }
  const failures = [];
  // Provedores em cooldown vão para o fim: em horário de pico o app escolhe
  // primeiro quem está vivo, em vez de queimar o relógio com quem está lotado.
  let ordered = [...chain.filter((p) => !inCooldown(p.name)), ...chain.filter((p) => inCooldown(p.name))];
  // Se o usuário escolheu um provedor/modelo, ele vai para o TOPO da cadeia;
  // os demais continuam como fallback caso o escolhido falhe.
  const prefer = String(opts.prefer || '').trim();
  if (prefer) {
    const pi = ordered.findIndex((p) => p.name === prefer);
    if (pi > 0) ordered = [ordered[pi], ...ordered.slice(0, pi), ...ordered.slice(pi + 1)];
  }
  // Tempo por provedor: ajuda a ver exatamente onde o tempo está Indo quando a
  // resposta demora (ex.: "nvidia 5.0s✗ → cloudflare 1.2s✓").
  const attempts = [];
  const fmt = (a) => `${a.name} ${(a.ms / 1000).toFixed(1)}s${a.ok ? '✓' : '✗'}`;
  for (let i = 0; i < ordered.length; i++) {
    const prov = ordered[i];
    const t0 = Date.now();
    try {
      const body = bodyFor(prov);
      const out = await run(prov, body, wrappedOpts);
      clearCooldown(prov.name); // sucesso: o provedor voltou a ficar saudável
      attempts.push({ name: prov.name, ms: Date.now() - t0, ok: true });
      log.info('chat', `resposta via ${attempts.map(fmt).join(' → ')}`);
      // Identidade de quem respondeu: o servidor repassa ao cliente, que mostra
      // um toast quando o provedor/modelo muda ou quando houve fallback.
      return withIdentity(out, prov, body, prefer, attempts.some((a) => !a.ok));
    } catch (err) {
      const ms = Date.now() - t0;
      attempts.push({ name: prov.name, ms, ok: false });
      if (delivered) throw err; // conteúdo já entregue: não pode trocar de provedor
      failures.push(`${prov.name}: ${err.message}`);
      // 400 "DEGRADED function" é instabilidade do lado da NVIDIA: coloca o
      // provedor em cooldown para não queimar uma requisição (e um WARN) a
      // cada mensagem durante a janela degradada. Quando ela se recupera o
      // cooldown expira e ela volta a ser usada normalmente.
      if (err.status === 400 && /DEGRADED/i.test(String(err.message))) coolProvider(prov.name);
      const next = ordered[i + 1];
      if (next) {
        log.warn('chat', `${prov.name} falhou em ${(ms / 1000).toFixed(1)}s — tentando o provedor ${next.name}`, err.message);
      }
    }
  }
  log.warn('chat', `nenhum provedor respondeu: ${attempts.map(fmt).join(' → ')}`);
  throw makeError(
    `Nenhum provedor de chat respondeu. Última falha: ${failures[failures.length - 1] || 'desconhecida'}`,
    502, 'todas'
  );
}

/** Chat não-streaming. Retorna { content, reasoning, usage, finish }. */
async function chat(messages, opts = {}) {
  return withChatFallback(async (prov, body) => {
    const j = await providerRequest(prov, '/chat/completions', { ...body, stream: false }, { signal: opts.signal });
    const choice = (j.choices && j.choices[0]) || {};
    return {
      content: (choice.message && choice.message.content) || '',
      reasoning: (choice.message && choice.message.reasoning_content) || null,
      usage: j.usage || null,
      finish: choice.finish_reason,
    };
  }, messages, opts, (prov) => buildChatBody(prov, messages, opts));
}

/** Chat com streaming. onDelta(texto) recebe cada fragmento. Retorna { content, usage, finish }. */
async function chatStream(messages, opts = {}) {
  return withChatFallback(async (prov, body, o) => {
    const streamBody = { ...body, stream: true };
    if (prov.name !== 'openrouter') streamBody.stream_options = { include_usage: true };
    return providerRequest(prov, '/chat/completions', streamBody, {
      stream: true,
      onDelta: o.onDelta,
      signal: o.signal,
    });
  }, messages, opts, (prov) => buildChatBody(prov, messages, opts));
}

/** Embeddings: lista de textos -> lista de vetores (na mesma ordem).
 *  opts.inputType: 'query' (pergunta de busca) ou 'passage' (texto armazenado).
 *  Modelos assimétricos da NIM exigem input_type.
 *  SEM fallback: trocar de modelo de embedding mudaria o espaço vetorial. */
async function embed(texts, opts = {}) {
  // LOCAL_EMBED_MODEL fixa o provedor local (Studio) para embeddings; sem ele,
  // usa a NIM. Timeout próprio (EMBED_TIMEOUT_MS): um embed preso nunca segura
  // o turno — o RAG degrada e a conversa segue sem memórias recuperadas.
  const localEmbedModel = String(process.env.LOCAL_EMBED_MODEL || '').trim();
  const localEmbedBase = String(process.env.LOCAL_EMBED_BASE_URL || process.env.LOCAL_BASE_URL || '').trim().replace(/\/+$/, '');
  const useLocal = Boolean(localEmbedModel) && Boolean(localEmbedBase);
  const body = { model: useLocal ? localEmbedModel : EMBED_MODEL, input: texts };
  if (opts.inputType) body.input_type = opts.inputType;
  const prov = useLocal
    ? { name: 'local', baseUrl: localEmbedBase, apiKey: String(process.env.LOCAL_EMBED_API_KEY || process.env.LOCAL_API_KEY || 'ollama').trim() || 'ollama', model: localEmbedModel }
    : { name: 'nvidia', primary: true, baseUrl: BASE_URL, apiKey: API_KEY, model: EMBED_MODEL };
  const j = await providerRequest(prov, '/embeddings', body, { signal: opts.signal, timeoutMs: EMBED_TIMEOUT_MS });
  const data = (j.data || []).slice().sort((a, b) => (a.index || 0) - (b.index || 0));
  return data.map((d) => d.embedding);
}

/** Lista os modelos disponíveis na conta NIM (pode falhar silenciosamente). */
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

module.exports = {
  chat,
  chatStream,
  embed,
  listModels,
  hasKey,
  chatProviders,
  engines,
  sanitizeMessages,
  CHAT_MODEL,
  EMBED_MODEL,
  BASE_URL,
  FIRST_TOKEN_TIMEOUT_MS,
};