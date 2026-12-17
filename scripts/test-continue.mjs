// Teste de ponta a ponta do botão "Continuar":
//  - sobe um provedor NIM falso (stream OpenAI-compatível)
//  - sobe o servidor Trama apontando para ele
//  - registra usuário, cria conversa, envia mensagem, chama /continue
//  - verifica que a continuação foi ANEXADA à mesma mensagem (sem criar nova)
//  - limpa conversa e usuário de teste no final
import http from 'node:http';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DUMMY_PORT = 3999;
const APP_PORT = 3987;
const BASE = `http://127.0.0.1:${APP_PORT}`;
const TAG = 'ctest' + Date.now().toString(36);

let streamChatCalls = 0;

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
                streamChatCalls += 1;
                // 1ª resposta de chat = mensagem normal; demais = continuação.
                const text = streamChatCalls === 1 ? 'RESPOSTA-UM ' : ' CONTINUACAO-DOIS';
                res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                for (const piece of [text.slice(0, 5), text.slice(5)]) {
                    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`);
                }
                res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { total_tokens: 10 } })}\n\n`);
                res.write('data: [DONE]\n\n');
                return res.end();
            }
            // chamadas não-stream (fatos/resumo em segundo plano)
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ choices: [{ message: { content: '{}' } }], usage: { total_tokens: 5 } }));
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
        THINKING: 'off',
        CHAT_FALLBACK: 'off', // isola o teste: nada de chamar Cloudflare real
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
    let full = '';
    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
            const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
            if (!chunk.startsWith('data:')) continue;
            let obj; try { obj = JSON.parse(chunk.slice(5)); } catch { continue; }
            if (obj.type === 'token') full += obj.text;
            if (obj.type === 'error') throw new Error('SSE erro: ' + obj.message);
        }
    }
    return full;
}

const results = [];
function check(name, pass) { results.push([name, pass]); console.log((pass ? 'OK  ' : 'FAIL') + ' ' + name); }

try {
    await waitUp();

    // registra usuário de teste
    const reg = await api('POST', '/api/auth/register', { username: TAG, password: 'senha-teste-123', registerCode: 'teste-codigo' });
    if (!reg.ok) throw new Error('registro falhou: ' + (await reg.text()));

    // primeiro personagem do elenco
    const chars = await (await api('GET', '/api/characters')).json();
    const charId = chars.characters[0].id;

    // cria conversa
    const conv = await (await api('POST', '/api/conversations', { characterId: charId })).json();
    const convId = conv.id;

    // mensagem normal
    const r1 = await api('POST', `/api/conversations/${convId}/messages`, { content: 'oi' });
    const t1 = await readSse(r1);
    check('mensagem normal gera resposta', t1 === 'RESPOSTA-UM ');

    const hist1 = await (await api('GET', `/api/conversations/${convId}/messages`)).json();
    const lastBefore = hist1.messages[hist1.messages.length - 1];
    const countBefore = hist1.messages.length;
    check('última mensagem é a resposta da personagem', lastBefore.role === 'assistant');

    // continuar
    const r2 = await api('POST', `/api/conversations/${convId}/continue`);
    if (!r2.ok) throw new Error('HTTP ' + r2.status + ': ' + (await r2.text()));
    const t2 = await readSse(r2);
    check('continuação streamada', t2 === ' CONTINUACAO-DOIS');

    const hist2 = await (await api('GET', `/api/conversations/${convId}/messages`)).json();
    const lastAfter = hist2.messages[hist2.messages.length - 1];
    check('não criou mensagem nova', hist2.messages.length === countBefore);
    if (!(lastAfter.id === lastBefore.id && lastAfter.content === 'RESPOSTA-UM  CONTINUACAO-DOIS')) {
        console.log('  debug: id antes/depois =', lastBefore.id, '/', lastAfter.id);
        console.log('  debug: conteúdo =', JSON.stringify(lastAfter.content));
    }
    check('continuação ANEXADA à mesma mensagem', lastAfter.id === lastBefore.id && lastAfter.content === 'RESPOSTA-UM  CONTINUACAO-DOIS');

    // conversa nova sem mensagens -> continue deve dar 400
    const charNoGreet = await (await api('POST', '/api/characters', {
        name: 'Sem Saudação ' + TAG, persona: 'teste',
    })).json();
    const conv2 = await (await api('POST', '/api/conversations', { characterId: charNoGreet.id })).json();
    const r3 = await api('POST', `/api/conversations/${conv2.id}/continue`);
    check('continue sem mensagem da personagem -> 400', r3.status === 400);
    await api('DELETE', `/api/conversations/${conv2.id}`);
    await api('DELETE', `/api/characters/${charNoGreet.id}`);
} catch (err) {
    check('execução sem exceção (' + err.message + ')', false);
} finally {
    // limpeza: apaga a conversa de teste (dono pode) — usuário removido abaixo via SQL
    try {
        const list = await (await api('GET', '/api/conversations')).json();
        for (const c of list.conversations) {
            if (c.id) await api('DELETE', `/api/conversations/${c.id}`);
        }
    } catch { /* melhor esforço */ }

    app.kill();
    dummy.close();

    // remove o usuário de teste do banco (aguarda o servidor soltar o WAL)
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