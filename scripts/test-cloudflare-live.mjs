// Teste AO VIVO: geração de capa via Cloudflare Workers AI com o .env real.
// (usa a chave de verdade; gasta 1 imagem de cota)
import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP_PORT = 3981;
const BASE = `http://127.0.0.1:${APP_PORT}`;
const TAG = 'cfv' + Date.now().toString(36);

// usa o REGISTER_CODE real do .env (se houver) para conseguir registrar
let registerCode = '';
try {
    const envText = fs.readFileSync(path.join(ROOT, '.env'), 'utf8');
    const m = envText.match(/^\s*REGISTER_CODE\s*=\s*(.*)$/m);
    registerCode = m ? m[1].trim() : '';
} catch { }

const app = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(APP_PORT) },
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
function check(name, pass, extra = '') { results.push([name, pass]); console.log((pass ? 'OK  ' : 'FAIL') + ' ' + name + (extra ? ' — ' + extra : '')); }

let charId = null;
try {
    await waitUp();
    const regBody = { username: TAG, password: 'senha-teste-123' };
    if (registerCode) regBody.registerCode = registerCode;
    const reg = await api('POST', '/api/auth/register', regBody);
    if (!reg.ok) throw new Error('registro falhou: ' + (await reg.text()));
    const created = await (await api('POST', '/api/characters', { name: 'Vaporwave ' + TAG, persona: 'esteta de neon', tagline: 'um retrato de teste' })).json();
    charId = created.id;

    console.log('gerando imagem real via Cloudflare (pode levar ~30s)...');
    const t0 = Date.now();
    const r = await api('POST', `/api/characters/${charId}/cover-generate`, {});
    const secs = ((Date.now() - t0) / 1000).toFixed(1);
    check('cover-generate responde 200 em ' + secs + 's', r.status === 200);
    const j = await r.json().catch(() => ({}));
    if (r.status !== 200) console.log('detalhe:', JSON.stringify(j));
    check('capa registrada', typeof j.cover_image === 'string' && j.cover_image.startsWith('/covers/'));

    const f = path.join(ROOT, 'data', 'covers', String(j.cover_image || '').split('/').pop());
    const size = fs.existsSync(f) ? fs.statSync(f).size : 0;
    check('imagem salva e com tamanho real', size > 50000, size + ' bytes');
} catch (err) {
    check('execução sem exceção (' + err.message + ')', false);
} finally {
    if (charId) { try { await api('DELETE', `/api/characters/${charId}`); } catch { } }
    app.kill();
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