// Teste do salvamento automático de pontos importantes:
//  - provedor NIM falso que responde à chamada de extração com pontos fixos
//  - MEM_POINTS_EVERY=2 para extrair já no primeiro turno
//  - verifica: fato salvo automaticamente, sem duplicar no turno seguinte
//  - limpa conversa e usuário de teste no final
import http from 'node:http';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DUMMY_PORT = 3998;
const APP_PORT = 3986;
const BASE = `http://127.0.0.1:${APP_PORT}`;
const TAG = 'kptest' + Date.now().toString(36);
const TEST_POINT = 'ponto de teste: o usuário prometeu voltar amanhã';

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
            if (j.stream) {
                res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'RESPOSTA-UM ' } }] })}\n\n`);
                res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { total_tokens: 10 } })}\n\n`);
                res.write('data: [DONE]\n\n');
                return res.end();
            }
            // Chamadas não-stream: extração de pontos vs. compactação vs. polidor.
            const sys = ((j.messages || [])[0] || {}).content || '';
            let content = '{}';
            if (sys.includes('"pontos"')) content = JSON.stringify({ pontos: [TEST_POINT] });
            else if (sys.includes('compactar')) content = JSON.stringify({ resumo: 'resumo de teste', fatos: [] });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ choices: [{ message: { content } }], usage: { total_tokens: 5 } }));
        }
        res.writeHead(404); res.end();
    });
});
await new Promise((r) => dummy.listen(DUMMY_PORT, '127.0.0.1', r));

// ---------- sobe o Trama ----------
const app = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: {
        ...process.env,
        PORT: String(APP_PORT),
        NIM_BASE_URL: `http://127.0.0.1:${DUMMY_PORT}/v1`,
        NIM_API_KEY: 'nvapi-teste-local-0000000000',
        REGISTER_CODE: 'teste-codigo',
        MEM_POINTS_EVERY: '2', // extrai já no primeiro turno (saudação + 2)
        THINKING: 'off',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
});
app.stderr.on('data', () => {});

async function waitUp() {
    for (let i = 0; i < 50; i++) {
        try {
            const r = await fetch(BASE + '/');
            if (r.ok) return;
        } catch { /* ainda subindo */ }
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

async function readSse(res) {
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
            const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
            if (!chunk.startsWith('data:')) continue;
            let obj; try { obj = JSON.parse(chunk.slice(5)); } catch { continue; }
            if (obj.type === 'error') throw new Error('SSE erro: ' + obj.message);
        }
    }
}

const results = [];
function check(name, pass) { results.push([name, pass]); console.log((pass ? 'OK  ' : 'FAIL') + ' ' + name); }

async function getFacts(convId) {
    const j = await (await api('GET', `/api/conversations/${convId}/memory`)).json();
    return j.facts || [];
}

let convId = null;
try {
    await waitUp();

    const reg = await api('POST', '/api/auth/register', { username: TAG, password: 'senha-teste-123', registerCode: 'teste-codigo' });
    if (!reg.ok) throw new Error('registro falhou: ' + (await reg.text()));

    const chars = await (await api('GET', '/api/characters')).json();
    const conv = await (await api('POST', '/api/conversations', { characterId: chars.characters[0].id })).json();
    convId = conv.id;

    // turno 1: saudação + mensagem do usuário + resposta = 3 mensagens >= 2 -> extrai
    await readSse(await api('POST', `/api/conversations/${convId}/messages`, { content: 'oi' }));

    // espera o processamento em segundo plano (poll até 6s)
    let facts = [];
    for (let i = 0; i < 30; i++) {
        facts = await getFacts(convId);
        if (facts.length) break;
        await new Promise((r) => setTimeout(r, 200));
    }
    check('ponto importante salvo automaticamente', facts.some((f) => f.fact === TEST_POINT));

    // turno 2: nova extração roda, mas o ponto já existe -> não duplica
    await readSse(await api('POST', `/api/conversations/${convId}/messages`, { content: 'até mais' }));
    await new Promise((r) => setTimeout(r, 1500));
    facts = await getFacts(convId);
    const copies = facts.filter((f) => f.fact === TEST_POINT).length;
    check('sem duplicata no turno seguinte', copies === 1);
    check('apenas 1 fato no total', facts.length === 1);
} catch (err) {
    check('execução sem exceção (' + err.message + ')', false);
} finally {
    if (convId) { try { await api('DELETE', `/api/conversations/${convId}`); } catch { /* melhor esforço */ } }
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