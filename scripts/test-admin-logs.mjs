// Teste da página de logs (admin):
//  - usuário comum recebe 403 em /api/admin/logs
//  - admin recebe 200 com eventos (startup, login, admin consult)
//  - filtros de nível e categoria funcionam
//  - GET /admin serve a página HTML
import http from 'node:http';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DUMMY_PORT = 3995;
const APP_PORT = 3984;
const BASE = `http://127.0.0.1:${APP_PORT}`;
const TAG = 'ltest' + Date.now().toString(36);

const dummy = http.createServer((req, res) => {
    if (req.url === '/v1/embeddings') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ data: [] }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: '{}' } }], usage: { total_tokens: 1 } }));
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
        THINKING: 'off',
        POLISH: 'off',
        CHAT_FALLBACK: 'off', // isola o teste: nada de chamar Cloudflare real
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

function cookieOf(r) {
    const sc = r.headers.getSetCookie ? r.headers.getSetCookie() : [];
    return sc.length ? sc.map((c) => c.split(';')[0]).join('; ') : '';
}

const results = [];
function check(name, pass, extra = '') {
    results.push([name, pass]);
    console.log((pass ? 'OK  ' : 'FAIL') + ' ' + name + (extra ? ' — ' + extra : ''));
}

let db;
try {
    await waitUp();
    const { DatabaseSync } = await import('node:sqlite');

    // usuário comum
    const reg = await fetch(BASE + '/api/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: TAG, password: 'senha-teste-123', registerCode: 'teste-codigo' }),
    });
    const cookie = cookieOf(reg);
    check('registro OK', reg.status === 201);

    // Se o banco local estava vazio, o primeiro registrado vira admin:
    // rebaixa para "user" para o teste 403 ser válido em qualquer cenário.
    db = new DatabaseSync(path.join(ROOT, 'data', 'trama.db'));
    const uid = Number(db.prepare("SELECT id FROM users WHERE username = ?").get(TAG).id);
    db.prepare("UPDATE users SET role = 'user' WHERE id = ?").run(uid);
    db.close(); db = null;

    // usuário comum -> 403 (sessão antiga ainda vale, mas o papel mudou no banco;
    // a API relê o usuário a cada request)
    const forbidden = await fetch(BASE + '/api/admin/logs', { headers: { Cookie: cookie } });
    check('usuário comum recebe 403', forbidden.status === 403, 'HTTP ' + forbidden.status);

    // sem login -> 401
    const anon = await fetch(BASE + '/api/admin/logs');
    check('sem login recebe 401', anon.status === 401, 'HTTP ' + anon.status);

    // promove a usuário de teste a admin (só no banco de teste)
    db = new DatabaseSync(path.join(ROOT, 'data', 'trama.db'));
    db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(uid);
    db.close(); db = null;

    // admin -> 200 com eventos
    const ok = await fetch(BASE + '/api/admin/logs?limit=100', { headers: { Cookie: cookie } });
    check('admin recebe 200', ok.status === 200, 'HTTP ' + ok.status);
    const j = await ok.json();
    check('resposta tem entries/stats/categories', Array.isArray(j.entries) && j.stats && Array.isArray(j.categories));
    const cats = new Set((j.entries || []).map((e) => e.category));
    check('evento de startup registrado', cats.has('server'));
    check('evento de login registrado', cats.has('auth'));
    check('cada evento tem ts/nível/categoria/mensagem', (j.entries || []).every((e) => e.ts && e.level && e.category && typeof e.message === 'string'));

    // filtro de nível inexistente -> só eventos desse nível (ou vazio)
    const errOnly = await (await fetch(BASE + '/api/admin/logs?level=error', { headers: { Cookie: cookie } })).json();
    check('filtro level=error devolve só erros', errOnly.entries.every((e) => e.level === 'error'));

    // filtro de categoria
    const authOnly = await (await fetch(BASE + '/api/admin/logs?category=auth', { headers: { Cookie: cookie } })).json();
    check('filtro category=auth devolve só auth', authOnly.entries.length > 0 && authOnly.entries.every((e) => e.category === 'auth'));

    // página /admin serve HTML
    const page = await fetch(BASE + '/admin');
    const html = await page.text();
    check('GET /admin serve a página', page.status === 200 && html.includes('Trama') && html.includes('/api/admin/logs'));
} catch (err) {
    check('execução sem exceção (' + err.message + ')', false);
} finally {
    app.kill();
    dummy.close();
    await new Promise((r) => setTimeout(r, 500));
    try {
        const d = db || new DatabaseSync(path.join(ROOT, 'data', 'trama.db'));
        d.prepare('DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE username = ?)').run(TAG);
        d.prepare('DELETE FROM users WHERE username = ?').run(TAG);
        if (!db) d.close();
    } catch { }
    const failed = results.filter(([, p]) => !p);
    console.log(failed.length ? `\n${failed.length} falha(s)` : '\nTUDO VERDE');
    process.exit(failed.length ? 1 : 0);
}