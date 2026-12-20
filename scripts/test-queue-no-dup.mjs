// Teste da anti-duplicação da fila de retentativa automática (pending_replies):
//  1. Um turno NOVO na mesma conversa cancela retentativas pendentes antigas.
//  2. A retentativa só grava resposta se a última mensagem da conversa ainda
//     é a do usuário que originou o turno; senão a fila é descartada.
//  3. Dedup: uma conversa só tem UMA linha pendente (a mais recente).
// Cenário: todos os provedores de chat caiam num dummy que devolve 503
// (CHAT_FALLBACK=off, cadeia = só NIM dummy), então o turno vai para a fila.
import http from 'node:http';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DUMMY_PORT = 3997;
const APP_PORT = 3991;
const BASE = `http://127.0.0.1:${APP_PORT}`;
const DB_PATH = path.join(ROOT, 'data', 'trama.db');

let fails = 0;
const check = (label, ok, extra = '') => {
  console.log(`${ok ? 'OK  ' : 'FALHA'} ${label}${extra ? ' — ' + extra : ''}`);
  if (!ok) fails++;
};

let nimMode = '503'; // 503 = fora do ar; ok = responde
const dummy = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    if (nimMode === '503') {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'fora do ar' } }));
    }
    const j = JSON.parse(body || '{}');
    if (j.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'resposta-automada' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { total_tokens: 5 } })}\n\n`);
      res.write('data: [DONE]\n\n');
      return res.end();
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ choices: [{ message: { content: 'resposta-automada' } }], usage: { total_tokens: 5 } }));
  });
});
await new Promise((r) => dummy.listen(DUMMY_PORT, '127.0.0.1', r));

const app = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
  cwd: ROOT,
  env: {
    ...process.env,
    PORT: String(APP_PORT),
    HOST: '127.0.0.1',
    NIM_BASE_URL: `http://127.0.0.1:${DUMMY_PORT}/v1`,
    NIM_API_KEY: 'nvapi-teste-fila-0000000000',
    CHAT_MODEL: 'nvidia/modelo-teste',
    EMBED_MODEL: 'nvidia/modelo-teste-embed',
    REGISTER_CODE: 'teste-fila',
    THINKING: 'off', POLISH: 'off',
    CHAT_FALLBACK: 'off',
    CHAT_PROVIDER_COOLDOWN_MS: '0',
    CHAT_RETRY_WAIT_MS: '10',
    CHAT_QUEUE_BACKOFF_MS: '1000',
    GROQ_API_KEY: '', OPENROUTER_API_KEY: '', GEMINI_API_KEY: '',
    CLOUDFLARE_AI_TOKEN: '', CLOUDFLARE_ACCOUNT_ID: '',
    LOCAL_BASE_URL: '',
  },
  stdio: ['ignore', 'ignore', 'pipe'],
});

// Espera o servidor subir
for (let i = 0; i < 40; i++) {
  try {
    const r = await fetch(`${BASE}/api/health`);
    if (r.ok) break;
  } catch { /* ainda subindo */ }
  await new Promise((r) => setTimeout(r, 250));
}

// --- sessão + conversa de teste ---
const username = `qtest${Date.now().toString(36)}`;
const reg = await fetch(`${BASE}/api/auth/register`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username, password: 'senha-teste-123', registerCode: 'teste-fila' }),
});
if (!reg.ok) { console.log('FALHA registro — HTTP ' + reg.status); process.exit(1); }
const cookie = (reg.headers.getSetCookie() || []).map((c) => c.split(';')[0]).join('; ');

const charRes = await fetch(`${BASE}/api/characters`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Cookie: cookie },
  body: JSON.stringify({ name: 'Teste Fila', persona: 'personagem de teste da fila anti-duplicação' }),
});
const char = await charRes.json();

const convRes = await fetch(`${BASE}/api/conversations`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Cookie: cookie },
  body: JSON.stringify({ characterId: char.id }),
});
const conv = await convRes.json();
const convId = conv.id;

const db = new DatabaseSync(DB_PATH);
const countMsgs = (role) =>
  db.prepare('SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ? AND role = ?').get(convId, role).n;
const pendingRows = () =>
  db.prepare('SELECT id FROM pending_replies WHERE conversation_id = ?').all(convId);

/** Envia uma mensagem e espera um tipo de evento SSE ('queued' | 'done'). */
async function sendAndAwait(type, content) {
  const r = await fetch(`${BASE}/api/conversations/${convId}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ content }),
  });
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let event = null;
  while (!event) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n\n')) >= 0) {
      const chunk = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 2);
      if (!chunk.startsWith('data:')) continue;
      const obj = JSON.parse(chunk.slice(5).trim());
      if (obj.type === type || obj.type === 'error') { event = obj; break; }
    }
  }
  return event;
}

/** Espera o drain da fila (roda a cada 30s) até a condição ou o tempo esgotar. */
async function waitForDrain(cond, timeoutMs = 45000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 2000));
  }
  return cond();
}

try {
  // --- turno 1: todos os provedores fora -> entra na fila ---
  nimMode = '503';
  const ev1 = await sendAndAwait('queued', 'primeira mensagem');
  check('turno com provedores fora entra na fila', ev1 && ev1.type === 'queued');
  check('fila tem 1 linha pendente', pendingRows().length === 1, `linhas=${pendingRows().length}`);

  // --- turno 2: provedor volta; a nova resposta cancela a fila antiga ---
  nimMode = 'ok';
  const before2 = countMsgs('assistant');
  const ev2 = await sendAndAwait('done', 'segunda mensagem');
  check('turno novo responde normalmente', ev2 && ev2.type === 'done');
  check('turno novo cancelou a retentativa pendente', pendingRows().length === 0, `linhas=${pendingRows().length}`);
  check('turno novo gravou 1 resposta', countMsgs('assistant') === before2 + 1);

  // --- teste do guarda: linha obsoleta (conversa já avançou) é descartada ---
  db.prepare(
    'INSERT INTO pending_replies (conversation_id, api_messages, attempts, next_attempt_at, created_at, last_error) VALUES (?,?,?,?,?,?)'
  ).run(convId, JSON.stringify([{ role: 'user', content: 'velha' }]), 0, Date.now() - 1000, Date.now(), 'teste');
  const beforeGuard = countMsgs('assistant');
  const guardOk = await waitForDrain(() => pendingRows().length === 0);
  check('retentativa obsoleta foi descartada pelo drain', guardOk, `linhas=${pendingRows().length}`);
  check('retentativa obsoleta NÃO gravou resposta extra', countMsgs('assistant') === beforeGuard,
    `antes=${beforeGuard} depois=${countMsgs('assistant')}`);

  // --- teste do dedup: duas linhas pendentes da mesma conversa -> só a mais nova ---
  db.prepare("INSERT INTO messages (conversation_id, role, content) VALUES (?, 'user', 'terceira mensagem')").run(convId);
  const ins = db.prepare(
    'INSERT INTO pending_replies (conversation_id, api_messages, attempts, next_attempt_at, created_at, last_error) VALUES (?,?,?,?,?,?)'
  );
  ins.run(convId, JSON.stringify([{ role: 'user', content: 'linha-antiga' }]), 0, Date.now() - 1000, Date.now(), 'teste');
  ins.run(convId, JSON.stringify([{ role: 'user', content: 'linha-nova' }]), 0, Date.now() - 1000, Date.now(), 'teste');
  const beforeDedup = countMsgs('assistant');
  const dedupOk = await waitForDrain(() => pendingRows().length === 0 && countMsgs('assistant') === beforeDedup + 1);
  check('dedup processou só a linha mais recente (1 resposta, fila zerada)', dedupOk,
    `respostas+${countMsgs('assistant') - beforeDedup}, linhas=${pendingRows().length}`);
} catch (err) {
  check('execução sem exceção (' + err.message + ')', false);
}

// --- limpeza: apaga tudo que o teste criou ---
try {
  db.prepare('DELETE FROM pending_replies WHERE conversation_id = ?').run(convId);
  db.prepare('DELETE FROM embeddings WHERE conversation_id = ?').run(convId);
  db.prepare('DELETE FROM facts WHERE conversation_id = ?').run(convId);
  db.prepare('DELETE FROM conversations WHERE id = ?').run(convId);
  db.prepare('DELETE FROM characters WHERE id = ?').run(char.id);
  db.prepare('DELETE FROM users WHERE username = ?').run(username);
} catch { /* melhor esforço */ }
db.close();
dummy.close();
app.kill();

console.log(fails ? `\n${fails} falha(s)` : '\nTUDO VERDE');
process.exit(fails ? 1 : 0);