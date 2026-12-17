// Teste da resiliência de geração de capas:
//  1) Pollinations 503 → 503 → 200 (retry + variety na 2ª tentativa)
//  2) Primário gemini sem chave → cai para pollinations (fallback)
import http from 'node:http';
import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DUMMY_PORT = 3979;
const APP_PORT = 3978;
const BASE = `http://127.0.0.1:${APP_PORT}`;
const TAG = 'cfb' + Date.now().toString(36);
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const PNG = Buffer.from(PNG_B64, 'base64');

let pollinationsHits = [];
const dummy = http.createServer((req, res) => {
    pollinationsHits.push(req.url);
    const n = pollinationsHits.length;
    if (n === 1) { // primeiro pedido: 503 → força o retry
        res.writeHead(503, { 'Content-Type': 'text/plain' });
        res.end('service unavailable');
        return;
    }
    res.writeHead(200, { 'Content-Type': 'image/png' });
    res.end(PNG);
});
await new Promise((r) => dummy.listen(DUMMY_PORT, '127.0.0.1', r));

const app = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: {
        ...process.env,
        PORT: String(APP_PORT),
        NIM_API_KEY: 'nvapi-teste-local-0000000000',
        REGISTER_CODE: 'teste-codigo',
        POLLINATIONS_BASE: `http://127.0.0.1:${DUMMY_PORT}`,
        // primário sem credenciais → deve cair para pollinations na cascata
        IMAGE_PROVIDER: 'gemini',
        GEMINI_API_KEY: '',
        CLOUDFLARE_AI_TOKEN: '',
        CLOUDFLARE_ACCOUNT_ID: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
});
app.stderr.on('data', () => {});

async function waitUp() {
    for (let i = 0; i < 50; i++) {
        try { const r = await fetch(BASE + '/'); if (r.ok) return; } catch { }
        await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error('servidor não subiu');
}

let cookie = '';
async function api(method, url, bodyObj) {
    const r = await fetch(BASE + url, {
        method,
        headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
        body: bodyObj ? JSON.stringify(bodyObj) : undefined,
    });
    const sc = r.headers.getSetCookie ? r.headers.getSetCookie() : [];
    if (sc.length) cookie = sc.map((c) => c.split(';')[0]).join('; ');
    return r;
}

const results = [];
function check(name, pass) { results.push([name, pass]); console.log((pass ? 'OK  ' : 'FAIL') + ' ' + name); }

let charId = null;
try {
    await waitUp();
    await api('POST', '/api/auth/register', { username: TAG, password: 'senha-teste-123', registerCode: 'teste-codigo' });
    const created = await (await api('POST', '/api/characters', { name: 'Teste ' + TAG, persona: 'guerreira de teste' })).json();
    charId = created.id;

    const r = await api('POST', `/api/characters/${charId}/cover-generate`, {});
    check('cover-generate sobrevive ao 503 e responde 200', r.status === 200);
    const j = await r.json().catch(() => ({}));
    check('capa registrada no personagem', typeof j.cover_image === 'string' && j.cover_image.startsWith('/covers/'));
    check('2 pedidos ao dummy (503 + retry com sucesso)', pollinationsHits.length === 2);
    check('2ª tentativa pediu model=flux', (pollinationsHits[1] || '').includes('model=flux'));

    const f = path.join(ROOT, 'data', 'covers', j.cover_image.split('/').pop());
    check('arquivo de capa salvo e não-vazio', fs.existsSync(f) && fs.statSync(f).size > 0);
} catch (err) {
    check('execução sem exceção (' + err.message + ')', false);
} finally {
    if (charId) { try { await api('DELETE', `/api/characters/${charId}`); } catch { } }
    app.kill();
    dummy.close();
    await new Promise((r) => setTimeout(r, 500));
    const { DatabaseSync } = await import('node:sqlite');
    for (let i = 0; i < 10; i++) {
        try {
            const db = new DatabaseSync(path.join(ROOT, 'data', 'trama.db'));
            db.prepare('DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE username = ?)').run(TAG);
            db.prepare('DELETE FROM users WHERE username = ?').run(TAG);
            db.close();
            break;
        } catch { await new Promise((r) => setTimeout(r, 300)); }
    }
    const failed = results.filter(([, p]) => !p);
    console.log(failed.length ? `\n${failed.length} falha(s)` : '\nTUDO VERDE');
    process.exit(failed.length ? 1 : 0);
}