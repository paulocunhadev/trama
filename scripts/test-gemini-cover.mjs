// Teste do provedor de imagem Gemini (com endpoint falso local):
// sobe servidor + dummy Gemini, chama cover-generate e verifica a capa salva.
import http from 'node:http';
import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DUMMY_PORT = 3977;
const APP_PORT = 3976;
const BASE = `http://127.0.0.1:${APP_PORT}`;
const TAG = 'gpt' + Date.now().toString(36);
// 1x1 PNG vermelho
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

let receivedBody = '';
const dummy = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
        receivedBody = req.url + '\n' + body;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            candidates: [{ content: { parts: [
                { text: 'aqui está' },
                { inlineData: { mimeType: 'image/png', data: PNG_B64 } },
            ] } }],
        }));
    });
});
await new Promise((r) => dummy.listen(DUMMY_PORT, '127.0.0.1', r));

const app = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: {
        ...process.env,
        PORT: String(APP_PORT),
        NIM_API_KEY: 'nvapi-teste-local-0000000000',
        REGISTER_CODE: 'teste-codigo',
        IMAGE_PROVIDER: 'gemini',
        GEMINI_API_KEY: 'chave-falsa-de-teste',
        GEMINI_BASE: `http://127.0.0.1:${DUMMY_PORT}`,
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
// receivedBody = "URL\ncorpo"; isola o corpo JSON
function bodyOf(combined) { return combined.slice(combined.indexOf('\n') + 1); }

let charId = null;
try {
    await waitUp();
    await api('POST', '/api/auth/register', { username: TAG, password: 'senha-teste-123', registerCode: 'teste-codigo' });
    const created = await (await api('POST', '/api/characters', { name: 'Teste ' + TAG, persona: 'guerreira de teste' })).json();
    charId = created.id;

    const r = await api('POST', `/api/characters/${charId}/cover-generate`, {});
    check('cover-generate responde 200', r.status === 200);
    const j = await r.json().catch(() => ({}));
    check('personagem com capa registrada', typeof j.cover_image === 'string' && j.cover_image.startsWith('/covers/'));

    // pedido ao dummy Gemini: modelo (na URL) + modalidades corretas
    const sent = JSON.parse(bodyOf(receivedBody));
    check('modelo gemini-2.5-flash-image usado', receivedBody.includes('models/gemini-2.5-flash-image:generateContent'));
    check('modalidade IMAGE solicitada', JSON.stringify(sent.generationConfig || {}).includes('IMAGE'));
    check('prompt contém o nome', JSON.stringify(sent.contents).includes('Teste ' + TAG));

    // arquivo de capa existe em data/covers
    const f = path.join(ROOT, 'data', j.cover_image.replace('/covers/', 'covers' + path.sep));
    check('arquivo de capa salvo em disco', fs.existsSync(f));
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