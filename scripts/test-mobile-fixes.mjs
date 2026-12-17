// Teste das correções de mobile/tema/envio: verifica os pontos corrigidos
// na página servida e na regra nova do prompt.
import http from 'node:http';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DUMMY_PORT = 3997;
const APP_PORT = 3991;
const BASE = `http://127.0.0.1:${APP_PORT}`;

let fails = 0;
const check = (label, ok, extra = '') => {
    console.log(`${ok ? 'OK  ' : 'FALHA'} ${label}${extra ? ' — ' + extra : ''}`);
    if (!ok) fails++;
};

const dummy = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ index: 0, embedding: [0.1] }], choices: [{ message: { content: 'ok' } }], usage: { total_tokens: 1 } }));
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

try {
    for (let i = 0; i < 60; i++) { try { const r = await fetch(BASE + '/'); if (r.ok) break; } catch { } await new Promise((r) => setTimeout(r, 200)); }

    const html = await (await fetch(BASE + '/')).text();

    // Bug 1: tema claro — bolhas claras sobre a capa
    check('tema claro: bolhas claras em hasBg', html.includes('body.light #messages.hasBg .msg.assistant'));
    check('tema claro: typing clara em hasBg', html.includes('body.light #messages.hasBg .typing'));

    // Bug 2: envio no mobile — handler não repassa o evento
    check('sendBtn embrulha send()', html.includes("addEventListener('click', () => send())"));
    check('send() ignora textOverride não-string', html.includes("typeof textOverride !== 'string'"));

    // Bug 3: prompt — ações do usuário não viram da personagem
    const { buildSystemPrompt } = await import(pathToFileURL(path.join(ROOT, 'src', 'prompts.js')).href);
    const sys = buildSystemPrompt({
        character: { name: 'X', genre: '', era: '', persona: 'p', scenario: '', greeting: '', examples: '', age: '', appearance: '', tagline: '' },
        userName: 'u', userBio: '', facts: [], summary: '', memories: [],
    });
    check('prompt instrui sobre ações do usuário', sys.includes('sempre ações e falas DELE'));

    // Bug 4: jumpBtn posicionado dinamicamente acima da barra
    check('positionJumpBtn definido e usado no scroll', html.includes('function positionJumpBtn') && html.includes('positionJumpBtn();'));
    check('updateJumpVisibility reavalia após streaming', html.includes('function updateJumpVisibility') && html.includes('setTimeout(updateJumpVisibility, 80)'));
    check('botões da barra com altura fixa', html.includes('flex: none; height: 44px; min-width: 46px;'));
    check('barra de input alinhada ao centro', html.includes('background: var(--bg2); flex: none; align-items: center;'));

    // Servidor rejeita conteúdo basura do bug antigo do botão (evento → texto)
    const TAG = 'mfix' + Date.now().toString(36);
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
    const junk = await api(`/api/conversations/${conv.id}/messages`, { method: 'POST', body: JSON.stringify({ content: {} }) });
    check('servidor rejeita conteúdo "{}" do bug antigo', junk.status === 400, `status=${junk.status}`);

    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(ROOT, 'data', 'trama.db'));
    db.prepare('DELETE FROM conversations WHERE user_id IN (SELECT id FROM users WHERE username = ?)').run(TAG);
    db.prepare('DELETE FROM characters WHERE name = ?').run(TAG);
    db.prepare('DELETE FROM users WHERE username = ?').run(TAG);
    db.close();
} finally {
    app.kill();
    dummy.close();
}
console.log(fails ? '\nFALHOU' : '\nTUDO VERDE');
process.exit(fails ? 1 : 0);