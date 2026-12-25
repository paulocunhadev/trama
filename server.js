'use strict';
/**
 * Trama — servidor HTTP (zero dependências).
 *
 * API pública:
 *   GET  /api/health               status + modelos configurados
 *   POST /api/auth/register        { username, password } -> cria conta (a 1ª vira admin)
 *   POST /api/auth/login           { username, password } -> sessão (cookie HttpOnly)
 *   POST /api/auth/logout          encerra a sessão
 *   GET  /covers/<arquivo>         imagem de capa de personagem (pública)
 *
 * API autenticada (cookie de sessão):
 *   GET  /api/auth/me                   conta atual
 *   GET  /api/models                    modelos disponíveis na sua conta NIM
 *   GET  /api/characters                lista personagens (+message_count)
 *   GET  /api/conversations?characterId=  conversas próprias (+ antigas sem dono)
 *   POST /api/conversations             { characterId } -> cria (dona: conta logada)
 *   GET  /api/conversations/:id/messages  histórico
 *   POST /api/conversations/:id/messages  { content } -> SSE com a resposta
 *
 * API admin (somente role 'admin'):
 *   POST   /api/characters              cria personagem
 *   PUT    /api/characters/:id          edita personagem
 *   DELETE /api/characters/:id          apaga personagem (e suas conversas/memórias/capa)
 *   POST   /api/characters/:id/cover    { image: "data:image/...;base64,..." } define a capa
 *   DELETE /api/characters/:id/cover    remove a capa
 *
 * UI:  GET /  -> public/index.html
 */

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const nim = require('./src/nim');
const { db } = require('./src/db');
const memory = require('./src/memory');
const auth = require('./src/auth');
const polish = require('./src/polish');
const log = require('./src/logger');
const dice = require('./src/dice');
const rules = require('./src/rules');

const PORT = Number(process.env.PORT || 3000);
// 0.0.0.0 = acessível na rede local (celular/tablet no mesmo Wi-Fi).
// Para fechar só no computador, defina HOST=127.0.0.1 no .env.
const HOST = process.env.HOST || '0.0.0.0';
// Publicação atrás de proxy HTTPS (ex.: Caddy): COOKIE_SECURE=1 no .env
// faz o cookie de sessão trafegar somente em conexões seguras.
const COOKIE_SECURE = ['1', 'true', 'on'].includes(String(process.env.COOKIE_SECURE || '').toLowerCase());
// Se REGISTER_CODE estiver definido no .env, o cadastro passa a exigir esse código
// (mantém o servidor público restrito a quem você convidar).
const REGISTER_CODE = String(process.env.REGISTER_CODE || '').trim();
const PUBLIC_DIR = path.join(__dirname, 'public');
const COVERS_DIR = path.join(__dirname, 'data', 'covers');
fs.mkdirSync(COVERS_DIR, { recursive: true });

// ---------- rate limit de login (anti força-bruta) ----------
// Janela deslizante simples por usuário+IP: após LOGIN_MAX falhas em
// LOGIN_WINDOW_MS, devolve 429 até a janela expirar. Em memória: reiniciar
// o servidor zera os contadores, o que é aceitável para duas contas caseiras.
const LOGIN_WINDOW_MS = Number(process.env.LOGIN_WINDOW_MS || 10 * 60 * 1000);
const LOGIN_MAX = Number(process.env.LOGIN_MAX || 8);
const loginAttempts = new Map(); // "usuário|ip" -> { n, first }
function loginBlocked(key) {
  const now = Date.now();
  const rec = loginAttempts.get(key);
  if (!rec || now - rec.first > LOGIN_WINDOW_MS) {
    loginAttempts.set(key, { n: 1, first: now });
    if (loginAttempts.size > 5000) { // poda defensiva
      for (const [k, v] of loginAttempts) if (now - v.first > LOGIN_WINDOW_MS) loginAttempts.delete(k);
    }
    return false;
  }
  rec.n++;
  return rec.n > LOGIN_MAX;
}
function loginNote(key) { loginAttempts.delete(key); }

// ---------- helpers ----------

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req, limitBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limitBytes) {
        reject(Object.assign(new Error('Corpo da requisição muito grande.'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(Object.assign(new Error('JSON inválido.'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(res, filePath, contentType) {
  fs.readFile(filePath, (err, data) => {
    if (err) {
      sendJson(res, 404, { error: 'não encontrado' });
      return;
    }
    res.writeHead(200, { 'Content-Type': contentType, 'Content-Length': data.length, 'Cache-Control': 'no-store' });
    res.end(data);
  });
}

function setSessionCookie(res, token) {
  res.setHeader(
    'Set-Cookie',
    `${auth.COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Strict${COOKIE_SECURE ? '; Secure' : ''}; Max-Age=${Math.floor(auth.SESSION_TTL_MS / 1000)}`
  );
}

function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', `${auth.COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict${COOKIE_SECURE ? '; Secure' : ''}; Max-Age=0`);
}

// ---------- capas (imagens dos personagens) ----------

const IMAGE_TYPES = [
  { ext: 'png', test: (b) => b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
  { ext: 'jpg', test: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { ext: 'gif', test: (b) => b.length > 6 && b.slice(0, 6).toString('ascii') === 'GIF8' },
  { ext: 'webp', test: (b) => b.length > 12 && b.slice(0, 4).toString('ascii') === 'RIFF' && b.slice(8, 12).toString('ascii') === 'WEBP' },
];

function detectImageExt(buf) {
  for (const t of IMAGE_TYPES) if (t.test(buf)) return t.ext;
  return null;
}

function removeCoverFile(url) {
  if (!url || !url.startsWith('/covers/')) return;
  const file = path.basename(url);
  if (!file || file.includes('..')) return;
  fs.rm(path.join(COVERS_DIR, file), { force: true }, () => {});
}

function setCover(res, charId, dataUrl) {
  const m = /^data:image\/(?:png|jpe?g|gif|webp);base64,([A-Za-z0-9+/=\s]+)$/.exec(String(dataUrl || ''));
  if (!m) return sendJson(res, 400, { error: 'Imagem inválida — envie um data URL PNG, JPG, GIF ou WebP.' });
  const buf = Buffer.from(m[1].replace(/\s+/g, ''), 'base64');
  if (!buf.length) return sendJson(res, 400, { error: 'Imagem vazia.' });
  if (buf.length > 5 * 1024 * 1024) return sendJson(res, 400, { error: 'Imagem muito grande (máximo 5 MB).' });
  const ext = detectImageExt(buf);
  if (!ext) return sendJson(res, 400, { error: 'Não reconheci o formato — use PNG, JPG, GIF ou WebP.' });

  const character = qCharacter.get(charId);
  if (!character) return sendJson(res, 404, { error: 'Personagem não encontrado.' });

  removeCoverFile(character.cover_image);
  const file = `cover-${charId}-${crypto.randomBytes(4).toString('hex')}.${ext}`;
  fs.writeFileSync(path.join(COVERS_DIR, file), buf);
  db.prepare('UPDATE characters SET cover_image = ? WHERE id = ?').run('/covers/' + file, charId);
  return sendJson(res, 200, qCharacter.get(charId));
}

// ---------- geração de capa por descrição ----------

// Estilo visual das capas (anime por padrão; troque no .env se quiser,
// ex.: IMAGE_STYLE=digital painting, oil painting, watercolor...).
const IMAGE_STYLE = String(process.env.IMAGE_STYLE || 'anime style, cel shading, vibrant colors, high quality key visual').trim();

// {{user}} na ficha (cenário, saudação...) é substituído pelo nome do
// usuário na história — ex.: "quando conheceu {{user}}, ..." vira o nome real.
const USER_TOKEN = /\{\{\s*user\s*\}\}/gi;
function fillUser(text, name) {
  return String(text || '').replace(USER_TOKEN, String(name || 'Você').trim() || 'Você');
}

/** Compõe o prompt visual a partir da ficha do personagem. */
function buildImagePrompt(name, tagline, genre, era, age, appearance, persona) {
  const bits = [
    `anime style character portrait of ${name}`,
    String(tagline || '').trim(),
    age ? `aged ${age}` : '',
    appearance ? `appearance: ${String(appearance).slice(0, 300)}` : '',
    genre ? `${genre} genre` : '',
    era ? `setting in the ${era}` : '',
    String(persona || '').slice(0, 400),
    `${IMAGE_STYLE}, detailed portrait, no text, no watermark`,
  ];
  return bits.filter(Boolean).join(', ');
}

/**
 * Gera a imagem com um provedor específico.
 * Padrão: Cloudflare (exige CLOUDFLARE_ACCOUNT_ID e CLOUDFLARE_AI_TOKEN).
 * Outros valores possíveis para IMAGE_PROVIDER: gemini, pollinations
 * (esta última marca as imagens com "pollinations.ai" e ficou fora da
 * cadeia de fallback).
 *  - IMAGE_PROVIDER=gemini exige GEMINI_API_KEY (chave do Google AI Studio,
 *    tem camada gratuita com limite diário de imagens).
 * POLLINATIONS_BASE / GEMINI_BASE permite apontar a um espelho/local (testes).
 * `secondAttempt` dá variety ao Pollinations trocando o modelo na 2ª tentativa.
 */
async function generateWithProvider(provider, prompt, secondAttempt = false) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 120000);
  try {
    if (provider === 'gemini') {
      const key = process.env.GEMINI_API_KEY || '';
      if (!key) throw new Error('defina GEMINI_API_KEY (chave do Google AI Studio) no .env.');
      const model = process.env.GEMINI_IMAGE_MODEL || 'gemini-2.5-flash-image';
      const base = (process.env.GEMINI_BASE || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
      const r = await fetch(`${base}/models/${model}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { responseModalities: ['TEXT', 'IMAGE'] },
        }),
        signal: ctrl.signal,
      });
      if (!r.ok) {
        let detail = '';
        try { const j = await r.json(); detail = (j.error && j.error.message) || ''; } catch { /* corpo não-JSON */ }
        throw new Error(`Gemini HTTP ${r.status}${detail ? ': ' + detail : ''}`);
      }
      const j = await r.json();
      const parts = (j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || [];
      const img = parts.find((pt) => pt.inlineData && pt.inlineData.data);
      if (!img) throw new Error('o Gemini respondeu sem imagem (limite diário atingido? prompt bloqueado?).');
      return `data:${img.inlineData.mimeType || 'image/png'};base64,${img.inlineData.data}`;
    }
    if (provider === 'cloudflare') {
      const token = process.env.CLOUDFLARE_AI_TOKEN;
      const account = process.env.CLOUDFLARE_ACCOUNT_ID;
      if (!token || !account) throw new Error('defina CLOUDFLARE_AI_TOKEN e CLOUDFLARE_ACCOUNT_ID.');
      const r = await fetch(
        `https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/@cf/black-forest-labs/flux-1-schnell`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ prompt }),
          signal: ctrl.signal,
        }
      );
      if (!r.ok) throw new Error('Cloudflare HTTP ' + r.status);
      const j = await r.json();
      const b64 = j && j.result && j.result.image;
      if (!b64) throw new Error('resposta inesperada do Cloudflare.');
      return 'data:image/jpeg;base64,' + b64;
    }
    const base = process.env.POLLINATIONS_BASE || 'https://image.pollinations.ai/prompt';
    const extra = secondAttempt ? '&model=flux' : '';
    const url = `${base}/${encodeURIComponent(prompt)}?width=768&height=768&nologo=true${extra}`;
    const r = await fetch(url, { signal: ctrl.signal });
    if (!r.ok) throw new Error('Pollinations HTTP ' + r.status);
    const buf = Buffer.from(await r.arrayBuffer());
    const ext = detectImageExt(buf);
    if (!ext) throw new Error('o provedor não retornou uma imagem reconhecida.');
    return `data:image/${ext};base64,` + buf.toString('base64');
  } finally {
    clearTimeout(timer);
  }
}

/** Um provedor está utilizável? (credenciais presentes quando exigidas) */
function providerUsable(provider) {
  if (provider === 'gemini') return Boolean(process.env.GEMINI_API_KEY);
  if (provider === 'cloudflare') return Boolean(process.env.CLOUDFLARE_AI_TOKEN && process.env.CLOUDFLARE_ACCOUNT_ID);
  return true; // pollinations não exige credenciais
}

/**
 * Gera a capa com resiliência: tenta o provedor configurado (IMAGE_PROVIDER,
 * padrão cloudflare) até 2 vezes; se continuar indisponível, cai para os demais
 * provedores que tenham credenciais, na ordem cloudflare → gemini.
 * O Pollinations foi REMOVIDO da cadeia: a versão gratuita passou a marcar
 * as imagens com "pollinations.ai", o que contraria a exigência de capas
 * limpas geradas pelo Cloudflare.
 */
async function generateCoverImage(prompt, preferred) {
  const configured = (process.env.IMAGE_PROVIDER || 'cloudflare').toLowerCase();
  const order = ['cloudflare', 'gemini'];
  // O usuário pode escolher o provedor por geração (UI); o escolhido vai para
  // o topo da cadeia e o restante segue como fallback. Pollinations só entra
  // se for escolhido explicitamente (marcam a imagem com "pollinations.ai").
  const known = ['cloudflare', 'gemini', 'pollinations'];
  const pref = known.includes(String(preferred || '').toLowerCase()) ? String(preferred).toLowerCase() : configured;
  const chain = [pref, ...order.filter((p) => p !== pref)];
  const errors = [];
  for (const provider of chain) {
    if (!providerUsable(provider)) {
      errors.push(`${provider}: sem credenciais`);
      continue;
    }
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        return await generateWithProvider(provider, prompt, attempt === 2);
      } catch (err) {
        errors.push(`${provider} (tentativa ${attempt}): ${err.message}`);
        log.warn('cover', `${provider} falhou (tentativa ${attempt})`, err.message);
      }
    }
  }
  throw new Error('nenhum provedor de imagem respondeu. Última falha: ' + (errors[errors.length - 1] || 'desconhecida'));
}

// ---------- consultas ----------

/** Quem pode gerenciar um personagem: o admin sempre; o usuário dono,
 *  quando a ficha tem dono (fichas legadas sem dono são do admin). */
function canManageCharacter(character, user, isAdmin) {
  if (isAdmin) return true;
  return character.user_id !== null && character.user_id === user.id;
}

const qCharacters = db.prepare(`
  SELECT ch.*,
         (SELECT COUNT(*) FROM messages m JOIN conversations cv ON cv.id = m.conversation_id
           WHERE cv.character_id = ch.id) AS message_count,
         EXISTS(SELECT 1 FROM favorites f WHERE f.character_id = ch.id AND f.user_id = ?) AS favorite
  FROM characters ch ORDER BY ch.id
`);
const qCharacter = db.prepare('SELECT * FROM characters WHERE id = ?');
const qConvList = db.prepare(`
  SELECT c.*, ch.name AS character_name, ch.tagline AS character_tagline, ch.cover_image AS character_cover,
         ch.scenario AS character_scenario,
         (SELECT content FROM messages m WHERE m.conversation_id = c.id ORDER BY m.id DESC LIMIT 1) AS last_message
  FROM conversations c JOIN characters ch ON ch.id = c.character_id
  WHERE (? IS NULL OR c.character_id = ?)
    AND (c.user_id = ? OR c.user_id IS NULL)
  ORDER BY c.updated_at DESC, c.id DESC
`);
const qConv = db.prepare('SELECT * FROM conversations WHERE id = ?');
const qCastConv = db.prepare(
  'SELECT c.* FROM conversation_cast k JOIN characters c ON c.id = k.character_id WHERE k.conversation_id = ? ORDER BY (c.id = ?) DESC, k.rowid'
);
const qMessages = db.prepare('SELECT id, role, content, created_at, model, tps FROM messages WHERE conversation_id = ? ORDER BY id');
const qUserByName = db.prepare('SELECT * FROM users WHERE username = ?');
const qUserCount = db.prepare('SELECT COUNT(*) AS n FROM users');
const insUser = db.prepare("INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)");

// ---------- contas / sessão ----------

function currentUser(req) {
  return auth.getUserBySession(db, req);
}

function startSession(res, user) {
  const { token } = auth.createSession(db, user.id);
  setSessionCookie(res, token);
}

// ---------- SSE do chat ----------

async function handleChatStream(req, res, convId, user) {
  const conv = qConv.get(convId);
  if (!conv) return sendJson(res, 404, { error: 'Conversa não encontrada.' });
  if (conv.user_id !== null && conv.user_id !== user.id) {
    return sendJson(res, 403, { error: 'Esta conversa pertence a outra conta.' });
  }
  const character = qCharacter.get(conv.character_id);
  if (!character) return sendJson(res, 404, { error: 'Personagem não encontrado.' });

  let body;
  try {
    body = await readBody(req);
  } catch (err) {
    return sendJson(res, err.status || 400, { error: err.message });
  }
  const userText = String(body.content || '').trim();
  if (!userText) return sendJson(res, 400, { error: 'Mensagem vazia.' });
  // Resíduo de clientes antigos com bug no botão de enviar: o evento de
  // clique virava texto. Nunca deixa esse lixo chegar à IA.
  if (userText === '{}' || userText === '[object Object]' || userText === 'null' || userText === 'undefined') {
    return sendJson(res, 400, { error: 'Mensagem inválida.' });
  }
  if (userText.length > 8000) return sendJson(res, 400, { error: 'Mensagem muito longa (máx. 8000 caracteres).' });

  // Turno novo substitui qualquer retentativa automática pendente desta
  // conversa: sem isto, uma fila antiga ainda poderia gravar uma resposta
  // fora de ordem depois da nova (a "mensagem duplicada" no histórico).
  db.prepare('DELETE FROM pending_replies WHERE conversation_id = ?').run(convId);

  // Prepara headers SSE + controle de abort (desconexão do cliente)
  const { sse, abort } = openSse(req, res);

  let apiMessages = null;
  try {
    // 1) Monta contexto com memória (persona + fatos + resumo + RAG + janela)
    const built = await memory.buildTurnMessages(
      convId, character, conv.user_name, userText, abort.signal, user.bio, false, body.retry === true
    );
    apiMessages = built.apiMessages;
    const { tokensUsed, userMsgId, droppedPartials } = built;
    // Reenvio que descartou resposta parcial: avisa o cliente para tirar a
    // bolha velha da tela (o banco já não a tem, senão diverge no refresh).
    if (body.retry === true && droppedPartials > 0) sse({ type: 'reset' });
    // 2) Stream + polidor + salvamento + memória em segundo plano
    await streamReply(res, sse, abort, convId, apiMessages, tokensUsed, { user_message_id: userMsgId }, null, body.prefer);
  } catch (err) {
    log.error('chat', `conversa ${convId}: ${err.message}`);
    // Horário de pico / todos os provedores fora: em vez de mandar a pessoa
    // reenviar, o turno entra na fila e o servidor tenta sozinho (fila automática).
    const retryable = [429, 502, 503, 504].includes(err.status) || /Nenhum provedor/i.test(String(err.message || ''));
    // err.delivered: parte da resposta já chegou à tela e ficou salva — uma
    // retentativa automática agora só duplicaria a resposta.
    if (apiMessages && retryable && !isAbortError(err) && !err.delivered) {
      const maxId = db.prepare('SELECT MAX(id) AS m FROM messages WHERE conversation_id = ?').get(convId).m || 0;
      try {
        db.prepare('INSERT INTO pending_replies (conversation_id, api_messages, attempts, next_attempt_at, created_at, last_error) VALUES (?,?,?,?,?,?)')
          .run(convId, JSON.stringify(apiMessages), 0, Date.now() + 5000, Date.now(), String(err.message || '').slice(0, 200));
      } catch (e) {
        log.error('queue', `não conseguiu enfileirar conversa ${convId}: ${e.message}`);
      }
      if (!res.writableEnded) {
        sse({ type: 'queued', message: 'Os servidores estão lotados. Sua mensagem entrou na fila: vamos tentar de novo automaticamente e avisar quando a resposta sair.', last_message_id: maxId });
        res.end();
      }
      return;
    }
    if (!res.writableEnded) {
      sse({ type: 'error', message: err.message || 'Erro interno.' });
      res.end();
    }
  }
}

// Abre a conexão SSE e devolve o helper de escrita + o abort do cliente
function openSse(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  const sse = (obj) => {
    if (res.writableEnded || res.destroyed) return;
    res.write(`data: ${JSON.stringify(obj)}\n\n`);
  };
  const abort = new AbortController();
  req.on('close', () => abort.abort());
  return { sse, abort };
}

function isAbortError(err) {
  return !!err && (err.status === 499 || err.name === 'AbortError' || /cancelada|abort/i.test(String(err.message || '')));
}

/**
 * Correia-shared do chat: faz o streaming da resposta, aplica o polidor
 * condicional, salva e dispara a memória em segundo plano. Usada tanto pelo
 * envio normal quanto pelo "regerar". Se o cliente parar no meio (abort),
 * o parcial gerado é salvo para a história continuar de onde parou.
 */
async function streamReply(res, sse, abort, convId, apiMessages, tokensUsed, doneMeta = {}, append = null, prefer = null) {
  let full = '';
  let firstDeltaAt = 0; // para medir tok/s de geração (do 1º token ao fim)
  // Keep-alive da conexão SSE: um comentário a cada 15s evita que proxies
  // reversos (nginx etc.) ou redes instáveis fechem a conexão durante
  // silêncios longos (ex.: modelo "pensando" antes do primeiro token).
  const keepalive = setInterval(() => {
    if (res.writableEnded || res.destroyed) return;
    try { res.write(': ping\n\n'); } catch { /* conexão já morreu */ }
  }, 15000);
  try {
    const result = await nim.chatStream(apiMessages, {
      temperature: Number(process.env.CHAT_TEMPERATURE || 0.9),
      maxTokens: Number(process.env.CHAT_MAX_TOKENS || 4096),
      topP: Number(process.env.CHAT_TOP_P || 0.95),
      signal: abort.signal,
      prefer: prefer || undefined,
      onDelta: (piece) => {
        if (!firstDeltaAt) firstDeltaAt = Date.now();
        full += piece;
        if (!res.writableEnded) sse({ type: 'token', text: piece });
      },
    });
    if (!full && result.content) full = result.content;

    // Identidade de quem respondeu + velocidade de geração, para a bolha
    // mostrar "modelo · tok/s" ao lado do nome do personagem.
    const replyModel = result.providerModel || null;
    const compTok = (result.usage && (result.usage.completion_tokens || result.usage.output_tokens)) || 0;
    const genSec = firstDeltaAt ? (Date.now() - firstDeltaAt) / 1000 : 0;
    const tps = genSec > 0 && compTok > 0 ? Math.round((compTok / genSec) * 10) / 10 : 0;

    // Avisa o cliente quem realmente respondeu este turno: a UI mostra um
    // toast quando o provedor/modelo troca entre turnos ou quando a cascata
    // precisou cair no próximo provedor (fallback).
    if (result.provider && !res.writableEnded) {
      sse({
        type: 'provider',
        provider: result.provider,
        model: result.providerModel || null,
        requested: result.requested || null,
        fell_back: !!result.fellBack,
      });
    }

    // Polidor condicional: só quando o detector de fragmentação dispara,
    // uma passada de reescrita converte o texto em prosa corrida. A resposta
    // original já foi exibida em streaming; neste caso enviamos um evento
    // "replace" e o cliente troca o conteúdo da bolha. Se a passada falhar
    // (cota, timeout), o texto original é mantido — nunca há perda.
    // No "continuar", o polidor julga e reescreve o texto COMBINADO
    // (prefixo já salvo + continuação), para não quebrar a prosa existente.
    const textToPolish = append ? append.prefix + full : full;
    // No modo continuar, o texto salvo é o COMBINADO (prefixo + continuação);
    // se o polidor reescrever, ele já devolve o texto completo combinado.
    let finalText = textToPolish;
    if (polish.ENABLED && polish.needsPolish(textToPolish)) {
      try {
        const polished = await polish.polishReply(textToPolish);
        if (polished && polished !== textToPolish) {
          finalText = polished;
          if (!res.writableEnded) sse({ type: 'replace', text: polished });
        }
      } catch (err) {
        log.warn('polish', 'falhou na reescrita, mantendo texto original', err.message);
      }
    }

    // Salva a resposta e finaliza o stream. Em modo "continuar", anexa ao
    // fim da mensagem existente em vez de criar uma nova.
    let assistantMsgId;
    if (append) {
      db.prepare('UPDATE messages SET content = ?, model = ?, tps = ? WHERE id = ?').run(finalText, replyModel || '', tps, append.id);
      assistantMsgId = append.id;
    } else {
      assistantMsgId = memory.saveReply(convId, finalText, { model: replyModel, tps });
    }
    if (!res.writableEnded) {
      sse({
        type: 'done',
        finish: result.finish || null,
        tokens: (result.usage && result.usage.total_tokens) || null,
        context_tokens: tokensUsed,
        message_id: assistantMsgId,
        model: replyModel,
        tps: tps || null,
        ...doneMeta,
      });
      res.end();
    }

    // Memória em segundo plano (embedding + possível compactação):
    // não atrasa o "done" nem o próximo turno do usuário.
    memory.processReplyMemory(convId, assistantMsgId, finalText).catch((err) =>
      log.error('memory', `erro em segundo plano (conversa ${convId})`, err.message)
    );
  } catch (err) {
    const aborted = isAbortError(err);
    // Cliente parou no meio OU o provedor quebrou no meio do stream: em
    // qualquer caso preserva o parcial gerado — o histórico passa a bater
    // com o que a pessoa já viu na tela.
    const hadPartial = !!(full && full.trim());
    if (hadPartial) {
      try {
        if (append) {
          const merged = append.prefix + full.trim();
          db.prepare('UPDATE messages SET content = ? WHERE id = ?').run(merged, append.id);
          memory.processReplyMemory(convId, append.id, merged).catch(() => {});
        } else {
          const id = memory.saveReply(convId, full.trim());
          memory.processReplyMemory(convId, id, full.trim()).catch(() => {});
        }
      } catch (e) {
        log.error('chat', `erro ao salvar parcial (conversa ${convId})`, e.message);
      }
    }
    if (aborted) return;
    // Já entregamos tokens ao cliente: marcar como entregue para o chamador
    // NÃO enfileirar uma retentativa completa — sem isso, a fila gerava uma
    // segunda resposta por cima da parcial (mensagem duplicada).
    if (hadPartial) err.delivered = true;
    throw err;
  } finally {
    clearInterval(keepalive);
  }
}

// ---------- fila de retentativa automática (horário de pico) ----------
// Quando todos os provedores falham num turno, handleChatStream enfileira o
// turno em pending_replies. Este worker pega as linhas vencidas e tenta gerar
// a resposta de novo (sem streaming) até responder ou esgotar as tentativas.
const PENDING_MAX_ATTEMPTS = Number(process.env.CHAT_QUEUE_MAX_ATTEMPTS || 10);
const PENDING_BACKOFF_MS = Number(process.env.CHAT_QUEUE_BACKOFF_MS || 90000);

async function runPendingRow(row) {
  let messages;
  try { messages = JSON.parse(row.api_messages); }
  catch { db.prepare('DELETE FROM pending_replies WHERE id = ?').run(row.id); return; }
  // Segurança contra resposta fora de ordem: a fila só grava se a última
  // mensagem da conversa ainda é a do usuário que originou o turno. Se a
  // pessoa já seguiu em frente, a retentativa antiga é descartada — sem
  // isso ela gravaria uma resposta duplicada fora de ordem no histórico.
  const lastMsg = db.prepare(
    'SELECT role FROM messages WHERE conversation_id = ? ORDER BY id DESC LIMIT 1'
  ).get(row.conversation_id);
  if (!lastMsg || lastMsg.role !== 'user') {
    db.prepare('DELETE FROM pending_replies WHERE id = ?').run(row.id);
    log.info('queue', `conversa ${row.conversation_id}: retentativa descartada (a conversa já avançou)`);
    return;
  }
  try {
    const result = await nim.chat(messages, {
      temperature: Number(process.env.CHAT_TEMPERATURE || 0.9),
      maxTokens: Number(process.env.CHAT_MAX_TOKENS || 4096),
      topP: Number(process.env.CHAT_TOP_P || 0.95),
    });
    let text = String((result && result.content) || '').trim();
    if (!text) throw new Error('resposta vazia');
    if (polish.ENABLED && polish.needsPolish(text)) {
      try { const p2 = await polish.polishReply(text); if (p2) text = p2; }
      catch (e) { log.warn('polish', 'falhou na reescrita da fila, mantendo texto', e.message); }
    }
    const id = memory.saveReply(row.conversation_id, text);
    memory.processReplyMemory(row.conversation_id, id, text).catch(() => {});
    db.prepare('DELETE FROM pending_replies WHERE id = ?').run(row.id);
    log.info('queue', `conversa ${row.conversation_id}: retentativa respondeu na ${(row.attempts + 1)}ª tentativa`);
  } catch (err) {
    const attempts = row.attempts + 1;
    if (attempts >= PENDING_MAX_ATTEMPTS) {
      db.prepare('DELETE FROM pending_replies WHERE id = ?').run(row.id);
      log.warn('queue', `conversa ${row.conversation_id}: esgotou ${attempts} tentativas (${err.message})`);
      return;
    }
    const next = Date.now() + Math.min(PENDING_BACKOFF_MS * attempts, 300000);
    db.prepare('UPDATE pending_replies SET attempts = ?, next_attempt_at = ?, last_error = ? WHERE id = ?')
      .run(attempts, next, String(err.message || '').slice(0, 200), row.id);
  }
}

async function drainPendingQueue() {
  // Uma conversa só tem UMA retentativa pendente de cada vez: se existirem
  // linhas antigas da mesma conversa (o usuário mandou outra mensagem e o
  // turno anterior ainda está na fila), as mais antigas são descartadas.
  db.prepare(`
    DELETE FROM pending_replies
    WHERE id NOT IN (SELECT MAX(id) FROM pending_replies GROUP BY conversation_id)
  `).run();
  const rows = db.prepare('SELECT * FROM pending_replies WHERE next_attempt_at <= ? ORDER BY next_attempt_at').all(Date.now());
  for (const row of rows) {
    try { await runPendingRow(row); }
    catch (e) { log.error('queue', `erro inesperado na fila: ${e.message}`); }
  }
}
// A cada 30s pega as tentativas vencidas; também roda logo após subir.
setInterval(() => { drainPendingQueue().catch(() => {}); }, 30000);
setTimeout(() => { drainPendingQueue().catch(() => {}); }, 5000);

// ---------- rotas ----------

const server = http.createServer(async (req, res) => {
  // Se o cliente desconectar (aba fechada, tela do celular apagada, rede),
  // escrever no socket morto não pode derrubar o servidor: engolir o erro.
  res.on('error', () => {});

  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch {
    return sendJson(res, 400, { error: 'Requisição inválida.' });
  }
  const p = url.pathname;

  try {
    // ---- estático ----
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      return serveStatic(res, path.join(PUBLIC_DIR, 'index.html'), 'text/html; charset=utf-8');
    }
    // Página de logs (acesso de dados fica no /api/admin/logs, que exige admin)
    if (req.method === 'GET' && p === '/admin') {
      return serveStatic(res, path.join(PUBLIC_DIR, 'admin.html'), 'text/html; charset=utf-8');
    }
    // Modo campanha solo (RPG de mesa) — página e API separadas do chat.
    if (req.method === 'GET' && p === '/campaign') {
      return serveStatic(res, path.join(PUBLIC_DIR, 'campaign.html'), 'text/html; charset=utf-8');
    }
    // PWA: manifesto e service worker (instalável na tela inicial do celular)
    if (req.method === 'GET' && p === '/manifest.webmanifest') {
      return serveStatic(res, path.join(PUBLIC_DIR, 'manifest.webmanifest'), 'application/manifest+json; charset=utf-8');
    }
    if (req.method === 'GET' && p === '/sw.js') {
      return serveStatic(res, path.join(PUBLIC_DIR, 'sw.js'), 'application/javascript; charset=utf-8');
    }

    // ---- capas (imagens) ----
    if (req.method === 'GET' && p.startsWith('/covers/')) {
      const file = path.basename(p);
      if (!file || file.includes('..')) return sendJson(res, 400, { error: 'nome inválido' });
      fs.readFile(path.join(COVERS_DIR, file), (err, data) => {
        if (err) return sendJson(res, 404, { error: 'imagem não encontrada' });
        const ext = path.extname(file).slice(1);
        const type = ext === 'png' ? 'image/png' : ext === 'gif' ? 'image/gif' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
        res.writeHead(200, { 'Content-Type': type, 'Content-Length': data.length, 'Cache-Control': 'public, max-age=86400' });
        res.end(data);
      });
      return;
    }

    // ---- API pública ----
    if (p === '/api/health' && req.method === 'GET') {
      return sendJson(res, 200, {
        ok: true,
        key_configured: nim.hasKey(),
        chat_model: nim.CHAT_MODEL,
        embed_model: nim.EMBED_MODEL,
        base_url: nim.BASE_URL,
        register_code_required: Boolean(REGISTER_CODE),
        first_token_timeout_s: nim.FIRST_TOKEN_TIMEOUT_MS ? Math.round(nim.FIRST_TOKEN_TIMEOUT_MS / 1000) : null,
      });
    }

    if (p === '/api/auth/register' && req.method === 'POST') {
      const body = await readBody(req);
      const username = String(body.username || '').trim().toLowerCase();
      const password = String(body.password || '');
      if (!/^[\p{L}0-9._\- ]{2,30}$/u.test(username)) {
        return sendJson(res, 400, { error: 'Usuário: 2 a 30 caracteres (letras, números, espaço, ponto, hífen ou underline).' });
      }
      if (password.length < 6) return sendJson(res, 400, { error: 'A senha precisa de pelo menos 6 caracteres.' });
      if (REGISTER_CODE && String(body.registerCode || '').trim() !== REGISTER_CODE) {
        return sendJson(res, 403, { error: 'Código de cadastro incorreto.' });
      }
      if (qUserByName.get(username)) return sendJson(res, 409, { error: 'Este nome de usuário já existe.' });

      const isFirst = qUserCount.get().n === 0;
      const role = isFirst ? 'admin' : 'user';
      let info;
      try {
        info = insUser.run(username, auth.hashPassword(password), role);
      } catch (err) {
        if (String(err.message).includes('UNIQUE')) return sendJson(res, 409, { error: 'Este nome de usuário já existe.' });
        throw err;
      }
      const user = { id: Number(info.lastInsertRowid), username, role };
      log.info('auth', `conta criada: ${username}${role === 'admin' ? ' (admin)' : ''}`);
      startSession(res, user);
      return sendJson(res, 201, user);
    }

    if (p === '/api/auth/login' && req.method === 'POST') {
      const body = await readBody(req);
      const username = String(body.username || '').trim().toLowerCase();
      const password = String(body.password || '');
      // Anti força-bruta: conta por usuário+IP; só zera com login válido.
      const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
      const ip = fwd || (req.socket && req.socket.remoteAddress) || '?';
      const key = `${username}|${ip}`;
      if (loginBlocked(key)) {
        log.warn('auth', `login bloqueado por excesso de tentativas: "${username}" de ${ip}`);
        return sendJson(res, 429, { error: 'Muitas tentativas em pouco tempo. Aguarde alguns minutos e tente de novo.' });
      }
      const row = qUserByName.get(username);
      if (!row || !auth.verifyPassword(password, row.password_hash)) {
        log.warn('auth', `login falhou para "${username}"`);
        return sendJson(res, 401, { error: 'Usuário ou senha incorretos.' });
      }
      loginNote(key);
      const user = { id: row.id, username: row.username, role: row.role };
      log.info('auth', `login: ${username}`);
      startSession(res, user);
      return sendJson(res, 200, user);
    }

    if (p === '/api/auth/logout' && req.method === 'POST') {
      auth.destroySession(db, req);
      clearSessionCookie(res);
      return sendJson(res, 200, { ok: true });
    }

    if (p === '/api/auth/me' && req.method === 'GET') {
      const user = currentUser(req);
      if (!user) return sendJson(res, 401, { error: 'Não autenticado.' });
      return sendJson(res, 200, user);
    }

    // ---- a partir daqui tudo exige login ----
    const user = currentUser(req);
    if (!user) return sendJson(res, 401, { error: 'Não autenticado.' });
    const isAdmin = user.role === 'admin';

    // GET /api/chat/engines — provedores/modelos configurados (seletor da UI).
    if (p === '/api/chat/engines' && req.method === 'GET') {
      const LABELS = {
        nvidia: 'NVIDIA NIM', cloudflare: 'Cloudflare', groq: 'Groq',
        openrouter: 'OpenRouter', gemini: 'Gemini', local: 'Local (Ollama)',
      };
      return sendJson(res, 200, {
        engines: nim.engines().map((e) => ({ name: e.name, model: e.model, label: LABELS[e.name] || e.name })),
      });
    }

    // GET /api/admin/logs — visor de logs (só administradores).
    // Filtros opcionais: ?level=info|warn|error &category=chat&limit=200
    if (p === '/api/admin/logs' && req.method === 'GET') {
      if (!isAdmin) return sendJson(res, 403, { error: 'Somente administradores podem ver os logs.' });
      const limit = Math.min(Number(url.searchParams.get('limit')) || 200, 500);
      const level = url.searchParams.get('level') || '';
      const category = url.searchParams.get('category') || '';
      log.info('admin', `visor de logs consultado por ${user.username}`);
      return sendJson(res, 200, {
        entries: log.recent(limit, {
          level: level || undefined,
          category: category || undefined,
        }),
        stats: log.stats(),
        categories: log.categories(),
        server_time: new Date().toISOString(),
      });
    }

    // GET /api/admin/conversations — conversas dos usuários (só admin).
    // Filtro opcional ?user=<nome> casa com username, display_name ou o nome
    // usado na conversa. Somente leitura: o admin não edita aqui.
    if (p === '/api/admin/conversations' && req.method === 'GET') {
      if (!isAdmin) return sendJson(res, 403, { error: 'Somente administradores podem ver as conversas.' });
      const q = (url.searchParams.get('user') || '').trim().toLowerCase();
      const rows = db.prepare(`
        SELECT c.id, c.user_name, c.tokens_used, c.updated_at,
               ch.name AS char_name,
               u.username, u.display_name,
               (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS msgs
        FROM conversations c
        LEFT JOIN characters ch ON ch.id = c.character_id
        LEFT JOIN users u ON u.id = c.user_id
        ORDER BY c.updated_at DESC, c.id DESC
        LIMIT 500
      `).all();
      const filtered = q ? rows.filter((r) =>
        String(r.username || '').toLowerCase().includes(q) ||
        String(r.display_name || '').toLowerCase().includes(q) ||
        String(r.user_name || '').toLowerCase().includes(q)) : rows;
      return sendJson(res, 200, { conversations: filtered });
    }

    // GET /api/admin/conversations/:id/messages — mensagens p/ leitura (só admin).
    const admMsgM = p.match(/^\/api\/admin\/conversations\/(\d+)\/messages$/);
    if (admMsgM && req.method === 'GET') {
      if (!isAdmin) return sendJson(res, 403, { error: 'Somente administradores podem ver as mensagens.' });
      const msgs = db.prepare('SELECT id, role, content, created_at FROM messages WHERE conversation_id = ? ORDER BY id')
        .all(Number(admMsgM[1]));
      return sendJson(res, 200, { messages: msgs });
    }

    // PUT /api/profile — customiza o perfil: nome de personagem (como a
    // personagem te chama) e bio (quem você interpreta na história).
    if (p === '/api/profile' && req.method === 'PUT') {
      const body = await readBody(req);
      const displayName = String(body.displayName || '').trim().slice(0, 60);
      const bio = String(body.bio || '').trim().slice(0, 600);
      db.prepare('UPDATE users SET display_name = ?, bio = ? WHERE id = ?').run(displayName, bio, user.id);
      // sincroniza o nome nas suas conversas — é ele que o prompt usa
      db.prepare('UPDATE conversations SET user_name = ? WHERE user_id = ?')
        .run(displayName || user.username, user.id);
      return sendJson(res, 200, { id: user.id, username: user.username, role: user.role, display_name: displayName, bio });
    }

    if (p === '/api/models' && req.method === 'GET') {
      return sendJson(res, 200, { models: await nim.listModels() });
    }

    // GET /api/chat/status — cadeia de provedores configurada (para o badge
    // do cabeçalho do chat; só nomes, nenhuma credencial).
    if (p === '/api/chat/status' && req.method === 'GET') {
      const providers = nim.chatProviders();
      return sendJson(res, 200, {
        providers,
        primary: providers[0] || null,
        fallback_on: providers.length > 1,
        chat_model: nim.CHAT_MODEL,
      });
    }

    if (p === '/api/characters' && req.method === 'GET') {
      return sendJson(res, 200, { characters: qCharacters.all(user.id) });
    }

    // POST /api/characters/:id/favorite — alterna⭐ (favorito por conta)
    const favM = p.match(/^\/api\/characters\/(\d+)\/favorite$/);
    if (favM && req.method === 'POST') {
      const charId = Number(favM[1]);
      if (!qCharacter.get(charId)) return sendJson(res, 404, { error: 'Personagem não encontrado.' });
      const exists = db.prepare('SELECT 1 AS x FROM favorites WHERE user_id = ? AND character_id = ?').get(user.id, charId);
      if (exists) {
        db.prepare('DELETE FROM favorites WHERE user_id = ? AND character_id = ?').run(user.id, charId);
        return sendJson(res, 200, { favorite: false });
      }
      db.prepare('INSERT INTO favorites (user_id, character_id) VALUES (?, ?)').run(user.id, charId);
      return sendJson(res, 200, { favorite: true });
    }

    if (p === '/api/characters' && req.method === 'POST') {
      // Qualquer conta logada pode criar personagem; a ficha fica com o criador.
      // Ficha grande (persona 6k etc.) cabe folgado em 256 KB.
      const body = await readBody(req, 256 * 1024);
      const name = String(body.name || '').trim();
      const persona = String(body.persona || '').trim();
      if (!name || !persona) return sendJson(res, 400, { error: 'Campos obrigatórios: name, persona.' });
      const info = db.prepare(
        'INSERT INTO characters (name, tagline, genre, era, persona, scenario, greeting, examples, age, appearance, user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(
        name.slice(0, 120),
        String(body.tagline || '').slice(0, 300),
        String(body.genre || '').slice(0, 60),
        String(body.era || '').slice(0, 200),
        persona.slice(0, 6000),
        String(body.scenario || '').slice(0, 2000),
        String(body.greeting || '').slice(0, 2000),
        String(body.examples || '').slice(0, 4000),
        String(body.age || '').slice(0, 60),
        String(body.appearance || '').slice(0, 2000),
        user.id
      );
      return sendJson(res, 201, qCharacter.get(Number(info.lastInsertRowid)));
    }

    // /api/characters/:id/cover  (POST/DELETE — só admin)
    const charCover = p.match(/^\/api\/characters\/(\d+)\/cover$/);
    if (charCover) {
      const charId = Number(charCover[1]);
      const character = qCharacter.get(charId);
      if (!character) return sendJson(res, 404, { error: 'Personagem não encontrado.' });
      if (!canManageCharacter(character, user, isAdmin)) {
        return sendJson(res, 403, { error: 'Somente o dono ou administradores podem gerenciar capas.' });
      }

      if (req.method === 'POST') {
        const body = await readBody(req, 8 * 1024 * 1024);
        return setCover(res, charId, body.image);
      }
      if (req.method === 'DELETE') {
        removeCoverFile(character.cover_image);
        db.prepare("UPDATE characters SET cover_image = '' WHERE id = ?").run(charId);
        return sendJson(res, 200, qCharacter.get(charId));
      }
    }

    // POST /api/characters/:id/cover-generate — gera a capa a partir da
    // descrição (prompt composto da ficha); o corpo pode traz os campos
    // atuais do formulário para gerar sem salvar primeiro. Dono ou admin.
    const charGen = p.match(/^\/api\/characters\/(\d+)\/cover-generate$/);
    if (charGen && req.method === 'POST') {
      const charId = Number(charGen[1]);
      const character = qCharacter.get(charId);
      if (!character) return sendJson(res, 404, { error: 'Personagem não encontrado.' });
      if (!canManageCharacter(character, user, isAdmin)) {
        return sendJson(res, 403, { error: 'Somente o dono ou administradores podem gerar capas.' });
      }
      const body = await readBody(req);
      const pick = (field, max) =>
        String(body[field] !== undefined ? body[field] : character[field] ?? '').trim().slice(0, max);
      const name = pick('name', 120);
      const persona = pick('persona', 2000);
      if (!name || !persona) {
        return sendJson(res, 400, { error: 'O personagem precisa de nome e descrição para gerar a imagem.' });
      }
      const prompt = buildImagePrompt(name, pick('tagline', 300), pick('genre', 60), pick('era', 80), pick('age', 60), pick('appearance', 1000), persona);
      try {
        const dataUrl = await generateCoverImage(prompt, body.provider);
        log.info('cover', `capa gerada para personagem ${charId}`);
        return setCover(res, charId, dataUrl);
      } catch (err) {
        log.error('cover', `geração falhou para personagem ${charId}`, err.message);
        return sendJson(res, 502, { error: 'Falha ao gerar a imagem: ' + err.message });
      }
    }

    // /api/characters/:id  (PUT/DELETE — dono ou admin)
    const charEdit = p.match(/^\/api\/characters\/(\d+)$/);
    if (charEdit) {
      const charId = Number(charEdit[1]);
      const current = qCharacter.get(charId);
      if (!current) return sendJson(res, 404, { error: 'Personagem não encontrado.' });
      if (!canManageCharacter(current, user, isAdmin)) {
        return sendJson(res, 403, { error: 'Somente o dono ou administradores podem gerenciar este personagem.' });
      }

      if (req.method === 'PUT') {
        const body = await readBody(req, 256 * 1024);
        const name = body.name !== undefined ? String(body.name).trim() : current.name;
        const persona = body.persona !== undefined ? String(body.persona).trim() : current.persona;
        if (!name || !persona) return sendJson(res, 400, { error: 'name e persona não podem ficar vazios.' });
        const pick = (field, max) =>
          (body[field] !== undefined ? String(body[field]) : current[field]).slice(0, max);
        db.prepare(`
          UPDATE characters SET name = ?, tagline = ?, genre = ?, era = ?, persona = ?, scenario = ?, greeting = ?, examples = ?, age = ?, appearance = ?
          WHERE id = ?
        `).run(
          name.slice(0, 120),
          pick('tagline', 300),
          pick('genre', 60),
          pick('era', 200),
          persona.slice(0, 6000),
          pick('scenario', 2000),
          pick('greeting', 2000),
          pick('examples', 4000),
          pick('age', 60),
          pick('appearance', 2000),
          charId
        );
        return sendJson(res, 200, qCharacter.get(charId));
      }

      if (req.method === 'DELETE') {
        removeCoverFile(current.cover_image);
        // memórias sem FK caem junto manualmente; conversas/messages caem em cascata
        db.prepare(
          'DELETE FROM embeddings WHERE conversation_id IN (SELECT id FROM conversations WHERE character_id = ?)'
        ).run(charId);
        db.prepare(
          'DELETE FROM facts WHERE conversation_id IN (SELECT id FROM conversations WHERE character_id = ?)'
        ).run(charId);
        db.prepare('DELETE FROM characters WHERE id = ?').run(charId);
        return sendJson(res, 200, { ok: true, deleted: current.name });
      }
    }

    if (p === '/api/conversations' && req.method === 'GET') {
      const characterId = url.searchParams.get('characterId');
      const cid = characterId ? Number(characterId) : null;
      return sendJson(res, 200, { conversations: qConvList.all(cid, cid, user.id) });
    }

    if (p === '/api/conversations' && req.method === 'POST') {
      const body = await readBody(req);
      // Personagem único (legado): characterId. Cena: characterIds (o primeiro
      // escolhido vira o principal, que guarda a saudação e o cover).
      const idsRaw = Array.isArray(body.characterIds) ? body.characterIds : [];
      const primary = Number(body.characterId) || Number(idsRaw[0]);
      const ids = [];
      for (const raw of [primary, ...idsRaw]) {
        const n = Number(raw);
        if (Number.isInteger(n) && n > 0 && !ids.includes(n)) ids.push(n);
      }
      const cast = ids.map((id) => qCharacter.get(id)).filter(Boolean);
      if (!cast.length) return sendJson(res, 400, { error: 'characterId inválido.' });
      const character = cast[0];

      const convUserName = String(user.display_name || '').trim() || user.username;
      const info = db.prepare('INSERT INTO conversations (character_id, user_name, user_id) VALUES (?, ?, ?)')
        .run(character.id, convUserName, user.id);
      const convId = Number(info.lastInsertRowid);

      // Elenco da cena: todos os personagens que atuam na conversa.
      const insCast = db.prepare('INSERT OR IGNORE INTO conversation_cast (conversation_id, character_id) VALUES (?, ?)');
      for (const c of cast) insCast.run(convId, c.id);

      // Saudação inicial da personagem (com {{user}} já trocado pelo nome)
      if (character.greeting) {
        db.prepare("INSERT INTO messages (conversation_id, role, content) VALUES (?, 'assistant', ?)").run(convId, fillUser(character.greeting, convUserName));
      }
      return sendJson(res, 201, qConv.get(convId));
    }

    // /api/conversations/:id/messages
    const m = p.match(/^\/api\/conversations\/(\d+)\/messages$/);
    if (m) {
      const convId = Number(m[1]);
      const conv = qConv.get(convId);
      if (!conv) return sendJson(res, 404, { error: 'Conversa não encontrada.' });
      if (conv.user_id !== null && conv.user_id !== user.id) {
        return sendJson(res, 403, { error: 'Esta conversa pertence a outra conta.' });
      }
      if (req.method === 'GET') {
        const character = qCharacter.get(conv.character_id);
        return sendJson(res, 200, { conversation: conv, character, messages: qMessages.all(convId), cast: qCastConv.all(convId, conv.character_id) });
      }
      if (req.method === 'POST') {
        return handleChatStream(req, res, convId, user);
      }
    }

    // GET /api/conversations/:id/pending — o cliente consulta se há retentativa
    // automática em andamento e quando sai resposta nova (last_message_id).
    const pendM = p.match(/^\/api\/conversations\/(\d+)\/pending$/);
    if (pendM && req.method === 'GET') {
      const convId = Number(pendM[1]);
      const conv = qConv.get(convId);
      if (!conv) return sendJson(res, 404, { error: 'Conversa não encontrada.' });
      if (conv.user_id !== null && conv.user_id !== user.id) {
        return sendJson(res, 403, { error: 'Esta conversa pertence a outra conta.' });
      }
      const row = db.prepare('SELECT attempts, next_attempt_at FROM pending_replies WHERE conversation_id = ? ORDER BY id DESC LIMIT 1').get(convId);
      const last = db.prepare('SELECT MAX(id) AS m FROM messages WHERE conversation_id = ?').get(convId).m || 0;
      return sendJson(res, 200, {
        queued: !!row,
        attempts: row ? row.attempts : 0,
        next_attempt_at: row ? row.next_attempt_at : null,
        last_message_id: last,
      });
    }

    // POST /api/conversations/:id/regenerate — apaga a última resposta e gera outra.
    const regenM = p.match(/^\/api\/conversations\/(\d+)\/regenerate$/);
    if (regenM && req.method === 'POST') {
      const convId = Number(regenM[1]);
      const conv = qConv.get(convId);
      if (!conv) return sendJson(res, 404, { error: 'Conversa não encontrada.' });
      if (conv.user_id !== null && conv.user_id !== user.id) {
        return sendJson(res, 403, { error: 'Esta conversa pertence a outra conta.' });
      }
      const character = qCharacter.get(conv.character_id);
      if (!character) return sendJson(res, 404, { error: 'Personagem não encontrado.' });
      const last = db.prepare(
        'SELECT id, role FROM messages WHERE conversation_id = ? ORDER BY id DESC LIMIT 1'
      ).get(convId);
      if (!last || last.role !== 'assistant') {
        return sendJson(res, 400, { error: 'Não há resposta no fim da conversa para regerar.' });
      }
      const lastUser = db.prepare(
        "SELECT content FROM messages WHERE conversation_id = ? AND role = 'user' ORDER BY id DESC LIMIT 1"
      ).get(convId);
      if (!lastUser) return sendJson(res, 400, { error: 'Não há mensagem do usuário para regerar.' });
      // Remove a última resposta (e o embedding dela) antes de gerar a nova.
      db.prepare('DELETE FROM embeddings WHERE message_id = ?').run(last.id);
      db.prepare('DELETE FROM messages WHERE id = ?').run(last.id);
      // Retentativas automáticas pendentes ficam obsoletas ao regerar.
      db.prepare('DELETE FROM pending_replies WHERE conversation_id = ?').run(convId);

      const body = await readBody(req).catch(() => ({}));
      const { sse, abort } = openSse(req, res);
      try {
        const { apiMessages, tokensUsed } = await memory.buildTurnMessages(
          convId, character, conv.user_name, lastUser.content, abort.signal, user.bio, true
        );
        await streamReply(res, sse, abort, convId, apiMessages, tokensUsed, {}, null, body.prefer);
      } catch (err) {
        log.error('chat', `regerar (conversa ${convId}): ${err.message}`);
        if (!res.writableEnded) {
          sse({ type: 'error', message: err.message || 'Erro interno.' });
          res.end();
        }
      }
      return;
    }

    // POST /api/conversations/:id/continue — continua a última resposta da
    // personagem de onde ela parou, sem o usuário precisar responder nada.
    // A continuação é ANEXADA à mensagem existente (mesma bolha no banco).
    const contM = p.match(/^\/api\/conversations\/(\d+)\/continue$/);
    if (contM && req.method === 'POST') {
      const convId = Number(contM[1]);
      const conv = qConv.get(convId);
      if (!conv) return sendJson(res, 404, { error: 'Conversa não encontrada.' });
      if (conv.user_id !== null && conv.user_id !== user.id) {
        return sendJson(res, 403, { error: 'Esta conversa pertence a outra conta.' });
      }
      const character = qCharacter.get(conv.character_id);
      if (!character) return sendJson(res, 404, { error: 'Personagem não encontrado.' });
      const last = db.prepare(
        'SELECT id, role, content FROM messages WHERE conversation_id = ? ORDER BY id DESC LIMIT 1'
      ).get(convId);
      if (!last || last.role !== 'assistant') {
        return sendJson(res, 400, { error: 'Só dá para continuar quando a última mensagem é da personagem.' });
      }
      // Retentativas automáticas pendentes ficam obsoletas ao continuar.
      db.prepare('DELETE FROM pending_replies WHERE conversation_id = ?').run(convId);
      const body = await readBody(req).catch(() => ({}));
      const { sse, abort } = openSse(req, res);
      try {
        // Contexto igual ao de regerar (regen=true não salva mensagem nova);
        // o "texto" do usuário vira só a consulta de memórias (cauda da resposta).
        const tail = String(last.content || '').slice(-200);
        const { apiMessages, tokensUsed } = await memory.buildTurnMessages(
          convId, character, conv.user_name, tail, abort.signal, user.bio, true
        );
        // Instrução de continuação no system prompt; a última mensagem da
        // janela já é a resposta da personagem, que o modelo completa.
        apiMessages[0] = {
          role: 'system',
          content: apiMessages[0].content +
            '\n\n## CONTINUAR SUA RESPOSTA\n' +
            'Sua última mensagem (a mais recente acima) parou no meio. Continue-a exatamente de onde parou: ' +
            'retome a cena na mesma voz e no mesmo tom, SEM repetir o que já foi escrito, sem saudação, ' +
            'sem resumir e sem pedir desculpas. Escreva só a continuação, como prosa corrida.',
        };
        // Templates instruct (llama-server/Rocinante) encerram com EOS quando a
        // conversa termina em assistant — o modelo vê a resposta como completa e
        // devolve vazio. Um turno final de usuário dispara a continuação; os
        // provedores de nuvem toleram o turno extra sem mudança de comportamento.
        apiMessages.push({
          role: 'user',
          content: 'Continue exatamente de onde a sua última mensagem parou, na mesma voz, sem repetir nada. Escreva só a continuação.',
        });
        await streamReply(res, sse, abort, convId, apiMessages, tokensUsed, {}, { id: last.id, prefix: last.content }, body.prefer);
      } catch (err) {
        log.error('chat', `continuar (conversa ${convId}): ${err.message}`);
        if (!res.writableEnded) {
          sse({ type: 'error', message: err.message || 'Erro interno.' });
          res.end();
        }
      }
      return;
    }

    // POST /api/conversations/:id/refrom — "refazer a partir daqui":
    // apaga o que vem depois de uma mensagem do usuário e regera a história
    // a partir daquele ponto (como regerar, mas ancorado numa mensagem qualquer).
    const refromM = p.match(/^\/api\/conversations\/(\d+)\/refrom$/);
    if (refromM && req.method === 'POST') {
      const convId = Number(refromM[1]);
      const conv = qConv.get(convId);
      if (!conv) return sendJson(res, 404, { error: 'Conversa não encontrada.' });
      if (conv.user_id !== null && conv.user_id !== user.id) {
        return sendJson(res, 403, { error: 'Esta conversa pertence a outra conta.' });
      }
      const character = qCharacter.get(conv.character_id);
      if (!character) return sendJson(res, 404, { error: 'Personagem não encontrado.' });
      const body = await readBody(req);
      const msgId = Number(body.message_id);
      const msg = db.prepare('SELECT id, role, content FROM messages WHERE id = ? AND conversation_id = ?').get(msgId, convId);
      if (!msg || msg.role !== 'user') {
        return sendJson(res, 400, { error: 'Escolha uma mensagem sua para refazer a história a partir dela.' });
      }
      // Remove o que vem depois (mensagens + embeddings deles).
      const later = db.prepare('SELECT id FROM messages WHERE conversation_id = ? AND id > ?').all(convId, msgId);
      for (const m of later) db.prepare('DELETE FROM embeddings WHERE message_id = ?').run(m.id);
      db.prepare('DELETE FROM messages WHERE conversation_id = ? AND id > ?').run(convId, msgId);
      db.prepare("UPDATE conversations SET updated_at = datetime('now') WHERE id = ?").run(convId);

      const { sse, abort } = openSse(req, res);
      try {
        const { apiMessages, tokensUsed } = await memory.buildTurnMessages(
          convId, character, conv.user_name, msg.content, abort.signal, user.bio, true
        );
        await streamReply(res, sse, abort, convId, apiMessages, tokensUsed, {}, null, body.prefer);
      } catch (err) {
        log.error('chat', `refrom (conversa ${convId}): ${err.message}`);
        if (!res.writableEnded) {
          sse({ type: 'error', message: err.message || 'Erro interno.' });
          res.end();
        }
      }
      return;
    }

    // Memória da conversa (dono ou admin): fatos + resumo rolante.
    const memM = p.match(/^\/api\/conversations\/(\d+)\/memory$/);
    if (memM) {
      const convId = Number(memM[1]);
      const conv = qConv.get(convId);
      if (!conv) return sendJson(res, 404, { error: 'Conversa não encontrada.' });
      if (conv.user_id !== null && conv.user_id !== user.id && !isAdmin) {
        return sendJson(res, 403, { error: 'Esta conversa pertence a outra conta.' });
      }
      if (req.method === 'GET') {
        const facts = db.prepare(
          'SELECT id, fact FROM facts WHERE conversation_id = ? ORDER BY id DESC'
        ).all(convId);
        return sendJson(res, 200, { facts, summary: conv.summary || '' });
      }
      if (req.method === 'PUT') {
        const body = await readBody(req);
        const summary = String(body.summary || '').trim().slice(0, 4000);
        db.prepare('UPDATE conversations SET summary = ? WHERE id = ?').run(summary, convId);
        return sendJson(res, 200, { ok: true, summary });
      }
    }

    // DELETE /api/conversations/:id/memory/facts/:fid — remove um fato específico.
    const factDelM = p.match(/^\/api\/conversations\/(\d+)\/memory\/facts\/(\d+)$/);
    if (factDelM && req.method === 'DELETE') {
      const convId = Number(factDelM[1]);
      const factId = Number(factDelM[2]);
      const conv = qConv.get(convId);
      if (!conv) return sendJson(res, 404, { error: 'Conversa não encontrada.' });
      if (conv.user_id !== null && conv.user_id !== user.id && !isAdmin) {
        return sendJson(res, 403, { error: 'Esta conversa pertence a outra conta.' });
      }
      db.prepare('DELETE FROM facts WHERE id = ? AND conversation_id = ?').run(factId, convId);
      return sendJson(res, 200, { ok: true });
    }

    // GET /api/conversations/:id/export — baixa a conversa em .txt.
    const expM = p.match(/^\/api\/conversations\/(\d+)\/export$/);
    if (expM && req.method === 'GET') {
      const convId = Number(expM[1]);
      const conv = qConv.get(convId);
      if (!conv) return sendJson(res, 404, { error: 'Conversa não encontrada.' });
      if (conv.user_id !== null && conv.user_id !== user.id) {
        return sendJson(res, 403, { error: 'Esta conversa pertence a outra conta.' });
      }
      const character = qCharacter.get(conv.character_id);
      const msgs = qMessages.all(convId);
      const whoOf = (m) => (m.role === 'user' ? (conv.user_name || 'Você') : (character ? character.name : 'Personagem'));
      const lines = [
        `Trama — conversa com ${character ? character.name : '?'}`,
        `Exportada em: ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`,
        '',
      ];
      for (const m of msgs) {
        lines.push(`[${m.created_at}] ${whoOf(m)}:`, m.content, '');
      }
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': `attachment; filename="trama-conversa-${convId}.txt"`,
      });
      res.end(lines.join('\n'));
      return;
    }

    // PUT /api/messages/:id — revisão manual de uma mensagem (sua ou da personagem).
    // Mesma regra de posse das conversas: dono apaga/edita a própria; órfãs, só admin.
    const msgEditM = p.match(/^\/api\/messages\/(\d+)$/);
    if (msgEditM && req.method === 'PUT') {
      const msgId = Number(msgEditM[1]);
      const msg = db.prepare(
        'SELECT m.id, m.conversation_id, c.user_id FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE m.id = ?'
      ).get(msgId);
      if (!msg) return sendJson(res, 404, { error: 'Mensagem não encontrada.' });
      const isOwner = msg.user_id !== null && msg.user_id === user.id;
      if (!isOwner && !(msg.user_id === null && isAdmin)) {
        return sendJson(res, 403, { error: 'Esta mensagem pertence a outra conta.' });
      }
      const body = await readBody(req);
      const content = String(body.content || '').trim();
      if (!content) return sendJson(res, 400, { error: 'A mensagem não pode ficar vazia.' });
      if (content.length > 8000) return sendJson(res, 400, { error: 'Mensagem muito longa (máx. 8000 caracteres).' });
      db.prepare('UPDATE messages SET content = ? WHERE id = ?').run(content, msgId);
      // Memória: o embedding antigo descreve o texto velho; remove e re-embedda best-effort.
      db.prepare('DELETE FROM embeddings WHERE message_id = ?').run(msgId);
      memory.embedAndStore(msg.conversation_id, msgId, content);
      return sendJson(res, 200, { ok: true, content });
    }

    // PUT /api/conversations/:id/title — dá um título próprio à história.
    const convTitleM = p.match(/^\/api\/conversations\/(\d+)\/title$/);
    if (convTitleM && req.method === 'PUT') {
      const convId = Number(convTitleM[1]);
      const conv = qConv.get(convId);
      if (!conv) return sendJson(res, 404, { error: 'Conversa não encontrada.' });
      const isOwner = conv.user_id !== null && conv.user_id === user.id;
      if (!isOwner && !(conv.user_id === null && isAdmin)) {
        return sendJson(res, 403, { error: 'Esta conversa pertence a outra conta.' });
      }
      const body = await readBody(req);
      const title = String(body.title || '').trim().slice(0, 80);
      db.prepare('UPDATE conversations SET title = ? WHERE id = ?').run(title, convId);
      return sendJson(res, 200, { ok: true, title });
    }

    // GET /api/admin/backup — baixa uma cópia do banco de dados (só admin).
    const backupM = p.match(/^\/api\/admin\/backup$/);
    if (backupM && req.method === 'GET') {
      if (!isAdmin) return sendJson(res, 403, { error: 'Somente administradores podem baixar o backup.' });
      const dbPath = path.join(__dirname, 'data', 'trama.db');
      if (!fs.existsSync(dbPath)) return sendJson(res, 404, { error: 'Banco de dados não encontrado.' });
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename="trama-backup-${new Date().toISOString().slice(0, 10)}.db"`,
      });
      fs.createReadStream(dbPath).pipe(res);
      return;
    }

    // DELETE /api/conversations/:id — apaga uma conversa (mensagens e memórias).
    // Dono apaga a própria; conversas antigas sem dono (user_id NULL) só o admin.
    const convDel = p.match(/^\/api\/conversations\/(\d+)$/);
    if (convDel && req.method === 'DELETE') {
      const convId = Number(convDel[1]);
      const conv = qConv.get(convId);
      if (!conv) return sendJson(res, 404, { error: 'Conversa não encontrada.' });
      const isOwner = conv.user_id !== null && conv.user_id === user.id;
      if (!isOwner && !(conv.user_id === null && isAdmin)) {
        return sendJson(res, 403, { error: 'Esta conversa pertence a outra conta.' });
      }
      // embeddings e facts não têm FK: apaga na mão; messages cai em cascata.
      db.prepare('DELETE FROM embeddings WHERE conversation_id = ?').run(convId);
      db.prepare('DELETE FROM facts WHERE conversation_id = ?').run(convId);
      db.prepare('DELETE FROM conversations WHERE id = ?').run(convId);
      return sendJson(res, 200, { ok: true, deleted: convId });
    }

    // GET /api/conversations/search?q= — busca profunda em TODAS as mensagens
    // das suas conversas (e das órfãs), com trecho ao redor da ocorrência.
    const searchM = p === '/api/conversations/search' && req.method === 'GET';
    if (searchM) {
      const q = String(url.searchParams.get('q') || '').trim().slice(0, 80);
      if (q.length < 2) return sendJson(res, 200, { results: [] });
      const rows = db.prepare(`
        SELECT m.id AS message_id, m.conversation_id, m.role, m.content, m.created_at,
               c.title AS conv_title, c.user_name, ch.name AS character_name
        FROM messages m
        JOIN conversations c ON c.id = m.conversation_id
        JOIN characters ch ON ch.id = c.character_id
        WHERE (c.user_id = ? OR c.user_id IS NULL) AND m.content LIKE ?
        ORDER BY m.id DESC LIMIT 40
      `).all(user.id, '%' + q + '%');
      // recorte com contexto ao redor do trecho encontrado
      const results = rows.map((r) => {
        const idx = r.content.toLowerCase().indexOf(q.toLowerCase());
        const start = Math.max(0, idx - 60);
        const end = Math.min(r.content.length, idx + q.length + 80);
        return {
          message_id: r.message_id,
          conversation_id: r.conversation_id,
          character_name: r.character_name,
          conv_title: r.conv_title,
          role: r.role,
          created_at: r.created_at,
          snippet: (start > 0 ? '…' : '') + r.content.slice(start, end) + (end < r.content.length ? '…' : ''),
        };
      });
      return sendJson(res, 200, { results });
    }

    // POST /api/conversations/:id/scene-photo — gera uma "foto da cena" no
    // estilo anime a partir do momento atual da história e a envia como
    // mensagem da personagem: "[scene:/covers/arquivo]\nlegenda opcional".
    const sceneM = p.match(/^\/api\/conversations\/(\d+)\/scene-photo$/);
    if (sceneM && req.method === 'POST') {
      const convId = Number(sceneM[1]);
      const conv = qConv.get(convId);
      if (!conv) return sendJson(res, 404, { error: 'Conversa não encontrada.' });
      if (conv.user_id !== null && conv.user_id !== user.id) {
        return sendJson(res, 403, { error: 'Esta conversa pertence a outra conta.' });
      }
      const character = qCharacter.get(conv.character_id);
      if (!character) return sendJson(res, 404, { error: 'Personagem não encontrado.' });
      const body = await readBody(req);
      const beat = String(body.caption || '').trim().slice(0, 200);
      const recent = db.prepare(
        'SELECT role, content FROM messages WHERE conversation_id = ? ORDER BY id DESC LIMIT 4'
      ).all(convId).reverse();
      const sceneBits = recent
        .map((m) => `${m.role === 'user' ? (conv.user_name || 'Você') : character.name}: ${String(m.content).slice(0, 200)}`)
        .join('\n');
      const prompt = [
        `anime style scene illustration of ${character.name}, ${character.tagline || ''}`.replace(/,\s*$/, ''),
        character.scenario ? `setting: ${fillUser(character.scenario, conv.user_name).slice(0, 300)}` : '',
        character.appearance ? `appearance: ${character.appearance.slice(0, 200)}` : '',
        beat ? `captured moment: ${beat}` : `the most dramatic recent moment of this scene:\n${sceneBits}`.slice(0, 700),
        `${IMAGE_STYLE}, wide scene composition, cinematic lighting, no text, no watermark`,
      ].filter(Boolean).join(', ');
      try {
        const dataUrl = await generateCoverImage(prompt, body.provider);
        const dm = /^data:image\/(png|jpe?g|gif|webp);base64,([A-Za-z0-9+/=\s]+)$/.exec(dataUrl);
        if (!dm) throw new Error('formato de imagem inesperado do provedor');
        const buf = Buffer.from(dm[2].replace(/\s+/g, ''), 'base64');
        if (buf.length > 5 * 1024 * 1024) throw new Error('imagem gerada grande demais');
        const file = `scene-${convId}-${crypto.randomBytes(4).toString('hex')}.${dm[1].replace('jpeg', 'jpg')}`;
        fs.writeFileSync(path.join(COVERS_DIR, file), buf);
        const url = '/covers/' + file;
        const content = `[scene:${url}]` + (beat ? `\n${beat}` : '');
        const msgId = memory.saveReply(convId, content);
        log.info('cover', `foto de cena gerada (conversa ${convId})`);
        return sendJson(res, 200, { message_id: msgId, image: url, content });
      } catch (err) {
        log.error('cover', `foto de cena falhou (conversa ${convId})`, err.message);
        return sendJson(res, 502, { error: 'Não consegui tirar a foto da cena: ' + err.message });
      }
    }

    // ---- Pontos de save (checkpoints da história) ----
    // Marcam um momento para poder "voltar aqui" depois, tipo checkpoint de jogo.
    const ckptBaseM = p.match(/^\/api\/conversations\/(\d+)\/checkpoints(\/(\d+)(\/restore)?)?$/);
    if (ckptBaseM) {
      const convId = Number(ckptBaseM[1]);
      const conv = qConv.get(convId);
      if (!conv) return sendJson(res, 404, { error: 'Conversa não encontrada.' });
      if (conv.user_id !== null && conv.user_id !== user.id) {
        return sendJson(res, 403, { error: 'Esta conversa pertence a outra conta.' });
      }
      const ckptId = ckptBaseM[3] ? Number(ckptBaseM[3]) : null;

      if (req.method === 'GET') {
        const list = db.prepare(
          `SELECT cp.id, cp.message_id, cp.label, cp.created_at, m.role AS anchor_role,
                  substr(m.content, 1, 120) AS anchor_preview
           FROM checkpoints cp LEFT JOIN messages m ON m.id = cp.message_id
           WHERE cp.conversation_id = ? ORDER BY cp.id DESC`
        ).all(convId);
        return sendJson(res, 200, { checkpoints: list });
      }

      // POST .../checkpoints/:id/restore — volta a história ao ponto.
      // (Precisa ser checado antes da criação genérica de checkpoint.)
      if (req.method === 'POST' && ckptId && ckptBaseM[4] === '/restore') {
        const cp = db.prepare('SELECT * FROM checkpoints WHERE id = ? AND conversation_id = ?').get(ckptId, convId);
        if (!cp) return sendJson(res, 404, { error: 'Ponto não encontrado.' });
        // Apaga mensagens posteriores (e embeddings) — a história volta ao ponto.
        const later = db.prepare('SELECT id FROM messages WHERE conversation_id = ? AND id > ?').all(convId, cp.message_id);
        for (const mRow of later) db.prepare('DELETE FROM embeddings WHERE message_id = ?').run(mRow.id);
        db.prepare('DELETE FROM messages WHERE conversation_id = ? AND id > ?').run(convId, cp.message_id);
        // Resumo/pontos extraídos além do ponto deixam de fazer sentido.
        if (Number(conv.summary_upto_id) > cp.message_id || Number(conv.points_upto_id) > cp.message_id) {
          db.prepare("UPDATE conversations SET summary = '', summary_upto_id = 0, points_upto_id = 0 WHERE id = ?").run(convId);
        }
        db.prepare("UPDATE conversations SET updated_at = datetime('now') WHERE id = ?").run(convId);
        log.info('chat', `história restaurada ao ponto ${ckptId} (conversa ${convId})`);
        return sendJson(res, 200, { ok: true, restored_to: cp.message_id });
      }

      if (req.method === 'POST') {
        const body = await readBody(req).catch(() => ({}));
        // Âncora: mensagem informada ou a última da conversa.
        let anchorId = Number(body.message_id) || 0;
        if (!anchorId) {
          const last = db.prepare('SELECT id FROM messages WHERE conversation_id = ? ORDER BY id DESC LIMIT 1').get(convId);
          if (!last) return sendJson(res, 400, { error: 'A conversa ainda não tem mensagens para marcar.' });
          anchorId = last.id;
        } else {
          const ok = db.prepare('SELECT 1 AS x FROM messages WHERE id = ? AND conversation_id = ?').get(anchorId, convId);
          if (!ok) return sendJson(res, 400, { error: 'Mensagem não pertence a esta conversa.' });
        }
        const label = String(body.label || '').trim().slice(0, 80);
        const info = db.prepare(
          'INSERT INTO checkpoints (conversation_id, message_id, label) VALUES (?, ?, ?)'
        ).run(convId, anchorId, label);
        return sendJson(res, 201, { id: Number(info.lastInsertRowid), message_id: anchorId, label });
      }

      if (ckptId) {
        if (req.method === 'DELETE') {
          db.prepare('DELETE FROM checkpoints WHERE id = ? AND conversation_id = ?').run(ckptId, convId);
          return sendJson(res, 200, { ok: true });
        }
      }
    }

    // GET /api/admin/usage — consumo agregado (painel admin): tokens por
    // conversa e por personagem, totais gerais.
    if (p === '/api/admin/usage' && req.method === 'GET') {
      if (!isAdmin) return sendJson(res, 403, { error: 'Somente administradores podem ver o uso.' });
      const totals = db.prepare(`
        SELECT COUNT(*) AS conversations,
               COALESCE(SUM(tokens_used), 0) AS tokens,
               COALESCE(SUM((SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id)), 0) AS messages
        FROM conversations c
      `).get();
      const byChar = db.prepare(`
        SELECT ch.id, ch.name,
               COUNT(c.id) AS conversations,
               COALESCE(SUM(c.tokens_used), 0) AS tokens
        FROM conversations c JOIN characters ch ON ch.id = c.character_id
        GROUP BY ch.id ORDER BY tokens DESC LIMIT 20
      `).all();
      return sendJson(res, 200, { totals, by_char: byChar });
    }

    // ================= Modo campanha solo (RPG de mesa) =================
    // Estado estruturado (ficha/combate) + dados autoritativos + narrador.
    // Totalmente separado das conversas de personagens.

    const qCamp = db.prepare('SELECT * FROM campaigns WHERE id = ?');
    const campLog = db.prepare('SELECT * FROM campaign_log WHERE campaign_id = ? ORDER BY id');
    const addCampLog = db.prepare('INSERT INTO campaign_log (campaign_id, role, content) VALUES (?,?,?)');

    function loadCamp(res, id, u) {
      const c = qCamp.get(id);
      if (!c) { sendJson(res, 404, { error: 'Campanha não encontrada.' }); return null; }
      if (c.user_id !== u.id) { sendJson(res, 403, { error: 'Esta campanha pertence a outra conta.' }); return null; }
      return c;
    }

    // GET /api/campaigns — lista as campanhas do usuário.
    if (p === '/api/campaigns' && req.method === 'GET') {
      const rows = db.prepare('SELECT id, name, system, created_at FROM campaigns WHERE user_id = ? ORDER BY id DESC').all(user.id);
      return sendJson(res, 200, { campaigns: rows });
    }

    // POST /api/campaigns — cria campanha com ficha inicial.
    if (p === '/api/campaigns' && req.method === 'POST') {
      const body = await readBody(req);
      const name = String(body.name || '').trim() || 'Campanha sem nome';
      const sheet = body.sheet && typeof body.sheet === 'object' ? body.sheet : {};
      const info = db.prepare('INSERT INTO campaigns (user_id, name, system, sheet) VALUES (?,?,?,?)')
        .run(user.id, name, String(body.system || '3.5'), JSON.stringify(sheet));
      return sendJson(res, 201, { id: info.lastInsertRowid });
    }

    // GET /api/campaigns/:id — ficha, combate e log.
    const campM = p.match(/^\/api\/campaigns\/(\d+)$/);
    if (campM && req.method === 'GET') {
      const c = loadCamp(res, Number(campM[1]), user);
      if (!c) return;
      return sendJson(res, 200, {
        id: c.id, name: c.name, system: c.system,
        sheet: JSON.parse(c.sheet || '{}'),
        combat: JSON.parse(c.combat || '{}'),
        log: campLog.all(c.id).map((r) => ({ role: r.role, content: r.content, created_at: r.created_at })),
      });
    }

    // PUT /api/campaigns/:id/sheet — salva a ficha.
    const sheetM = p.match(/^\/api\/campaigns\/(\d+)\/sheet$/);
    if (sheetM && req.method === 'PUT') {
      const c = loadCamp(res, Number(sheetM[1]), user);
      if (!c) return;
      const body = await readBody(req);
      db.prepare('UPDATE campaigns SET sheet = ? WHERE id = ?').run(JSON.stringify(body.sheet || {}), c.id);
      return sendJson(res, 200, { ok: true });
    }

    // PUT /api/campaigns/:id/combat — salva o estado de combate.
    const combatM = p.match(/^\/api\/campaigns\/(\d+)\/combat$/);
    if (combatM && req.method === 'PUT') {
      const c = loadCamp(res, Number(combatM[1]), user);
      if (!c) return;
      const body = await readBody(req);
      db.prepare('UPDATE campaigns SET combat = ? WHERE id = ?').run(JSON.stringify(body.combat || {}), c.id);
      return sendJson(res, 200, { ok: true });
    }

    // POST /api/campaigns/:id/roll — rolagem autoritativa (dados do servidor).
    const rollM = p.match(/^\/api\/campaigns\/(\d+)\/roll$/);
    if (rollM && req.method === 'POST') {
      const c = loadCamp(res, Number(rollM[1]), user);
      if (!c) return;
      const body = await readBody(req);
      const r = dice.roll(String(body.expr || ''));
      if (!r.ok) return sendJson(res, 400, { error: r.error });
      const mod = r.mod > 0 ? ` +${r.mod}` : r.mod < 0 ? ` ${r.mod}` : '';
      addCampLog.run(c.id, 'roll', `🎲 ${r.expr} = [${r.rolls.join(', ')}${mod}] = ${r.total}`);
      return sendJson(res, 200, r);
    }

    // POST /api/campaigns/:id/chat — narrador (SSE): recebe a ação do jogador e
    // responde como Mestre usando ficha + combate + regras recuperadas.
    const chatM = p.match(/^\/api\/campaigns\/(\d+)\/chat$/);
    if (chatM && req.method === 'POST') {
      const c = loadCamp(res, Number(chatM[1]), user);
      if (!c) return;
      const body = await readBody(req);
      const text = String(body.text || '').trim();
      if (!text) return sendJson(res, 400, { error: 'Mensagem vazia.' });
      if (text.length > 8000) return sendJson(res, 400, { error: 'Mensagem muito longa.' });
      addCampLog.run(c.id, 'user', text);

      const sheet = JSON.parse(c.sheet || '{}');
      const combat = JSON.parse(c.combat || '{}');
      const rulesPack = rules.rulesFor(text);
      const sys = [
        'Você é um Mestre de RPG de mesa narrando para um único jogador.',
        'Sistema: D&D 3.5. Use os trechos de regra abaixo quando relevantes.',
        rulesPack.core,
        rulesPack.extra ? 'TRECHOS DE REGRA RELEVANTES:\n' + rulesPack.extra : '',
        'FICHA DO PERSONAGEM:\n' + JSON.stringify(sheet),
        'ESTADO DE COMBATE:\n' + JSON.stringify(combat),
        'Diretrizes: narre de forma imersiva e mantenha o ritmo de sessão solo; quando precisar de um número (ataque, save, check, dano), declare a rolagem no formato "2d20+5" para que o servidor role — nunca invente o resultado do dado; descreva cenas curtas e peça a próxima ação do jogador.',
      ].filter(Boolean).join('\n\n');

      const { sse, abort } = openSse(req, res);
      const keep = setInterval(() => sse({ type: 'ping' }), 15000);
      try {
        const result = await nim.chatStream(
          [{ role: 'system', content: sys }, { role: 'user', content: text }],
          {
            temperature: Number(process.env.CHAT_TEMPERATURE || 0.9),
            maxTokens: Number(process.env.CHAT_MAX_TOKENS || 2048),
            topP: Number(process.env.CHAT_TOP_P || 0.95),
            signal: abort.signal,
            onDelta: (t) => sse({ type: 'delta', text: t }),
          }
        );
        const full = String(result.content || '').trim();
        if (full) addCampLog.run(c.id, 'gm', full);
        if (!res.writableEnded) sse({ type: 'done' });
      } catch (err) {
        if (!isAbortError(err)) {
          log.error('camp', `campanha ${c.id}: ${err.message}`);
          if (!res.writableEnded) sse({ type: 'error', message: err.message || 'Erro no narrador.' });
        }
      } finally {
        clearInterval(keep);
        if (!res.writableEnded) res.end();
      }
      return;
    }

    sendJson(res, 404, { error: 'rota não encontrada' });
  } catch (err) {
    log.error('server', `rota ${req.method} ${req.url}: ${err.message}`);
    if (!res.headersSent) sendJson(res, err.status || 500, { error: err.message || 'Erro interno.' });
    else if (!res.writableEnded) { res.write(`data: ${JSON.stringify({ type: 'error', message: err.message })}\n\n`); res.end(); }
  }
});

function lanAddresses() {
  const out = [];
  const ifs = os.networkInterfaces();
  for (const name of Object.keys(ifs)) {
    for (const i of ifs[name] || []) {
      if (i.family === 'IPv4' && !i.internal) out.push(i.address);
    }
  }
  return out;
}

server.listen(PORT, HOST, () => {
  console.log('');
  console.log('  ╔══════════════════════════════════════════════╗');
  console.log('  ║  TRAMA — roleplay com memória persistente    ║');
  console.log('  ╚══════════════════════════════════════════════╝');
  console.log(`  Chat:  ${nim.CHAT_MODEL}`);
  console.log(`  Embed: ${nim.EMBED_MODEL}`);
  console.log(`  Chave NIM configurada: ${nim.hasKey() ? 'SIM ✅' : 'NÃO ❌ (edite o .env)'}`);
  console.log(`  Contas: ${qUserCount.get().n} cadastrada(s) — a 1ª registrada vira admin`);
  console.log('');
  console.log(`  Neste computador:  http://localhost:${PORT}`);
  for (const ip of lanAddresses()) {
    console.log(`  Na rede local:      http://${ip}:${PORT}   (celular/tablet no mesmo Wi-Fi)`);
  }
  if (HOST !== '127.0.0.1') {
    console.log('  Dica: se outro aparelho não conectar, permita o Node no Firewall do Windows.');
  }
  console.log('');
  log.info('server', 'servidor iniciado', {
    chat_model: nim.CHAT_MODEL,
    embed_model: nim.EMBED_MODEL,
    key_configured: nim.hasKey(),
    accounts: qUserCount.get().n,
  });
});