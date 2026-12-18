// Teste do reenvio pós-queda sem duplicação: com retry=true o servidor
// REFÁZ o último turno (reaproveita a linha do usuário e descarta respostas
// parciais posteriores); sem retry, cada envio cria uma mensagem nova.
import http from 'node:http';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DUMMY_PORT = 3998;
const APP_PORT = 3992;
const BASE = `http://127.0.0.1:${APP_PORT}`;

let fails = 0;
const check = (label, ok, extra = '') => {
    console.log(`${ok ? 'OK  ' : 'FALHA'} ${label}${extra ? ' — ' + extra : ''}`);
    if (!ok) fails++;
};

const dummy = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'oi' } }] }) + '\n\n');
    res.write('data: ' + JSON.stringify({ choices: [{ delta: {} }], finish: 'stop' }) + '\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
});
await new Promise((r) => dummy.listen(DUMMY_PORT, '127.0.0.1', r));

const app = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: {
        ...process.env,
        PORT: String(APP_PORT),
        NIM_BASE_URL: `http://127.0.0.1:${DUMMY_PORT}/v1`,
        NIM_API_KEY: 'nvapi-teste-local-0000000000',
        REGISTER_CODE: 'teste-codigo',
        THINKING: 'off', POLISH: 'off', CHAT_FALLBACK: 'off',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
});

const { DatabaseSync } = await import('node:sqlite');

try {
    for (let i = 0; i < 60; i++) { try { const r = await fetch(BASE + '/'); if (r.ok) break; } catch { } await new Promise((r) => setTimeout(r, 200)); }

    const TAG = 'retry' + Date.now().toString(36);
    const login = await fetch(`${BASE}/api/auth/register`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: TAG, password: 'senha123', registerCode: 'teste-codigo' }),
    }).catch(() => null);
    let cookie = '';
    const grab = (r) => { cookie = ((r && r.headers.getSetCookie) ? r.headers.getSetCookie() : []).map((c) => c.split(';')[0]).join('; '); };
    if (login && login.ok) grab(login);
    else {
        const l2 = await fetch(`${BASE}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: TAG, password: 'senha123' }) });
        grab(l2);
    }
    const api = (p, opts = {}) => fetch(BASE + p, { ...opts, headers: { 'Content-Type': 'application/json', Cookie: cookie, ...(opts.headers || {}) } });
    const chR = await api('/api/characters', { method: 'POST', body: JSON.stringify({ name: TAG, persona: 'p' }) });
    const ch = await chR.json().catch(() => ({}));
    const convR = await api('/api/conversations', { method: 'POST', body: JSON.stringify({ characterId: ch.id }) });
    const conv = await convR.json().catch(() => ({}));

    const db = new DatabaseSync(path.join(ROOT, 'data', 'trama.db'));
    const countUser = () => db.prepare("SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ? AND role = 'user'").get(conv.id).n;
    const countAsst = () => db.prepare("SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ? AND role = 'assistant'").get(conv.id).n;

    // 1) Envio normal cria a mensagem do usuário.
    let r = await api(`/api/conversations/${conv.id}/messages`, { method: 'POST', body: JSON.stringify({ content: 'oi' }) });
    await r.text().catch(() => {});
    check('envio normal insere 1 mensagem do usuário', countUser() === 1, `n=${countUser()}`);

    // 2) Reenvio (retry) do MESMO texto não duplica: reaproveita a linha.
    r = await api(`/api/conversations/${conv.id}/messages`, { method: 'POST', body: JSON.stringify({ content: 'oi', retry: true }) });
    await r.text().catch(() => {});
    check('reenvio não duplica a mensagem do usuário', countUser() === 1, `n=${countUser()}`);

    // 3) Envio normal diferente cria mensagem nova (comportamento esperado).
    r = await api(`/api/conversations/${conv.id}/messages`, { method: 'POST', body: JSON.stringify({ content: 'tchau' }) });
    await r.text().catch(() => {});
    check('envio novo cria segunda mensagem do usuário', countUser() === 2, `n=${countUser()}`);

    db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(conv.id);
    db.prepare('DELETE FROM conversations WHERE id = ?').run(conv.id);
    db.prepare('DELETE FROM characters WHERE name = ?').run(TAG);
    db.prepare('DELETE FROM users WHERE username = ?').run(TAG);
    db.close();
} finally {
    app.kill();
    dummy.close();
}
console.log(fails ? '\nFALHOU' : '\nTUDO VERDE');
process.exit(fails ? 1 : 0);