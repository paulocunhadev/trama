// Teste do reenvio pós-queda (feedback da esposa):
//  1ª tentativa falha (NIM devolve 500 → usuário fica sem resposta);
//  usuário clica "Reenviar última mensagem" (mesmo POST, mesmo texto);
//  o servidor NÃO pode duplicar a linha da mensagem do usuário no banco.
import http from 'node:http';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DUMMY_PORT = 3997;
const APP_PORT = 3986;
const BASE = `http://127.0.0.1:${APP_PORT}`;
const TAG = 'rtest' + Date.now().toString(36);
const TEXTO = 'mensagem-que-caiu ' + TAG;

let chatCalls = 0;

// ---------- provedor NIM falso ----------
const dummy = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
        let j = {};
        try { j = JSON.parse(body || '{}'); } catch { /* ignore */ }
        if (req.url === '/v1/embeddings') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({
                data: (j.input || ['']).map((_, i) => ({ index: i, embedding: new Array(64).fill(0.01) })),
            }));
        }
        if (req.url === '/v1/chat/completions') {
            chatCalls += 1;
            if (!j.stream) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ choices: [{ message: { content: '{}' } }], usage: { total_tokens: 5 } }));
            }
            if (chatCalls === 1) {
                // 1ª tentativa: o modelo "cai" — conexão encerrada sem resposta
                res.writeHead(500, { 'Content-Type': 'text/plain' });
                return res.end('model overloaded');
            }
            // 2ª tentativa (reenvio): resposta normal
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            for (const piece of ['RESPOSTA-', 'DE-VOLTA']) {
                res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`);
            }
            res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { total_tokens: 10 } })}\n\n`);
            res.write('data: [DONE]\n\n');
            return res.end();
        }
        res.writeHead(404); res.end();
    });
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

// POST de mensagem devolvendo o corpo SSE completo como texto
async function postMessage(convId, content) {
    const r = await api('POST', `/api/conversations/${convId}/messages`, { content });
    const text = await r.text();
    return { status: r.status, text };
}

const results = [];
function check(name, pass, extra = '') {
    results.push([name, pass]);
    console.log((pass ? 'OK  ' : 'FAIL') + ' ' + name + (extra ? ' — ' + extra : ''));
}

let charId = null;
try {
    await waitUp();
    await api('POST', '/api/auth/register', { username: TAG, password: 'senha-teste-123', registerCode: 'teste-codigo' });
    const created = await (await api('POST', '/api/characters', { name: 'Reenvio ' + TAG, persona: 'teste' })).json();
    charId = created.id;
    const conv = await (await api('POST', '/api/conversations', { characterId: charId })).json();
    const convId = conv.id;
    if (!convId) throw new Error('conversa não criada: ' + JSON.stringify(conv));

    // 1ª tentativa: falha (NIM 500) — usuário fica sem resposta
    const t1 = await postMessage(convId, TEXTO);
    check('1ª tentativa não gera resposta completa', !t1.text.includes('RESPOSTA-'));

    // Reenvio (mesmo texto, como faz o botão):
    const t2 = await postMessage(convId, TEXTO);
    check('reenvio gera a resposta', t2.text.includes('RESPOSTA-'));

    // Banco: exatamente UMA linha do usuário com esse texto, seguida da resposta
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(ROOT, 'data', 'trama.db'));
    const rows = db.prepare(
        "SELECT role, content FROM messages WHERE conversation_id = ? ORDER BY id"
    ).all(convId);
    const userRows = rows.filter((r) => r.role === 'user' && r.content === TEXTO);
    check('mensagem do usuário NÃO duplicada no banco', userRows.length === 1, `${userRows.length} linha(s)`);
    const lastRow = rows[rows.length - 1];
    check('última mensagem é a resposta do reenvio', lastRow && lastRow.role === 'assistant' && lastRow.content.includes('RESPOSTA-'));
    db.close();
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