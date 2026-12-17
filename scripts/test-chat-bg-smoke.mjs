// Smoke do plano de fundo da conversa:
//  1) sobe o servidor (NIM falso) com conta de teste;
//  2) cria personagem com capa enviada via API;
//  3) confere que a página servida tem applyChatBg e que a API devolve
//     cover_image no personagem (o que o applyChatBg consome).
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DUMMY_PORT = 3991, APP_PORT = 3981;
const BASE = `http://127.0.0.1:${APP_PORT}`;
const TAG = 'bgtest' + Date.now().toString(36);

const dummy = http.createServer((req, res) => { req.on('data', () => {}); req.on('end', () => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}'); }); });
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
    stdio: ['ignore', 'pipe', 'pipe'],
});
app.stderr.on('data', () => {});

let fails = 0;
const check = (label, ok, extra = '') => { console.log(`${ok ? 'OK  ' : 'FALHA'} ${label}${extra ? ' — ' + extra : ''}`); if (!ok) fails++; };

try {
    for (let i = 0; i < 50; i++) { try { const r = await fetch(BASE + '/'); if (r.ok) break; } catch { } await new Promise((r) => setTimeout(r, 200)); }

    // registra e loga
    let cookie = '';
    let r = await fetch(`${BASE}/api/auth/register`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: TAG, password: 'senha123', registerCode: 'teste-codigo' }),
    });
    if (!r.ok) { r = await fetch(`${BASE}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: TAG, password: 'senha123' }) }); }
    cookie = r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    check('registro/login', r.ok);

    // 1) página servida tem a função do fundo
    const html = await (await fetch(BASE + '/')).text();
    check('página tem applyChatBg', html.includes('function applyChatBg'));
    check('página tem gancho no openConversation', html.includes('applyChatBg(j.character || currentChar)'));

    // 2) personagem + capa
    r = await fetch(`${BASE}/api/characters`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ name: 'CapaBg ' + TAG, genre: 'Fantasia', era: 'Medieval', tagline: 'teste', persona: 'teste', scenario: 'teste', greeting: 'oi' }),
    });
    const ch = await r.json();
    check('personagem criada', r.ok && ch.id, `id=${ch.id}`);

    // sobe o usuário a admin (envio de capa é admin-only)
    const { DatabaseSync } = await import('node:sqlite');
    let db = new DatabaseSync(path.join(ROOT, 'data', 'trama.db'));
    db.prepare('UPDATE users SET role = ? WHERE username = ?').run('admin', TAG);
    db.close();

    // envia uma capa PNG mínima (1x1) via JSON data URL
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    r = await fetch(`${BASE}/api/characters/${ch.id}/cover`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ image: png }),
    });
    const cj = await r.json().catch(() => ({}));
    check('capa enviada', r.ok, JSON.stringify(cj));

    // 3) a conversa devolve personagem com cover_image
    r = await fetch(`${BASE}/api/conversations`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ characterId: ch.id }),
    });
    const conv = await r.json().catch(() => ({}));
    const convId = conv.id || (conv.conversation && conv.conversation.id);
    r = await fetch(`${BASE}/api/conversations/${convId}/messages`, { headers: { Cookie: cookie } });
    const mj = await r.json().catch(() => ({}));
    check('API de mensagens devolve cover_image', !!(mj.character && mj.character.cover_image), `status=${r.status} conv=${JSON.stringify(conv).slice(0, 120)}`);
} finally {
    // limpeza do banco (mesma estratégia dos outros testes)
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(ROOT, 'data', 'trama.db'));
    db.prepare('DELETE FROM characters WHERE name LIKE ?').run('%' + TAG);
    db.prepare('DELETE FROM conversations WHERE user_id IN (SELECT id FROM users WHERE username = ?)').run(TAG);
    db.prepare('DELETE FROM users WHERE username = ?').run(TAG);
    db.close();
    app.kill();
    dummy.close();
}
console.log(fails ? '\nFALHOU' : '\nTUDO VERDE');
process.exit(fails ? 1 : 0);