// Teste do fallback de chat (NIM -> Cloudflare -> ...):
//  - NIM fora do ar antes do 1º token  -> cai no próximo provedor
//  - NIM fora no chat não-stream       -> cai no próximo provedor
//  - NIM entrega 1 token e cai no meio -> NÃO troca (evita texto duplicado)
//  - CHAT_FALLBACK=off                 -> comportamento antigo (só NIM)
import http from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const NIM_PORT = 3993;
const CF_PORT = 3992;

let nimMode = 'ok'; // ok | 503 | 500 | drop-after-token
let cfCalls = 0;
let nimCalls = 0;
let cfLastBody = null; // corpo recebido pelo Cloudflare (para auditar o contexto)

const nimDummy = http.createServer((req, res) => {
    nimCalls += 1;
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
        const j = JSON.parse(body || '{}');
        if (nimMode === '503' || nimMode === '500') {
            res.writeHead(nimMode === '503' ? 503 : 500, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: { message: 'fora do ar' } }));
        }
        if (nimMode === 'drop-after-token') {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'NIM-PARCIAL' } }] })}\n\n`);
            return setTimeout(() => res.socket.destroy(), 30);
        }
        // ok
        if (j.stream) {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'NIM-OK' } }] })}\n\n`);
            res.write('data: [DONE]\n\n');
            return res.end();
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ choices: [{ message: { content: 'NIM-OK' } }], usage: { total_tokens: 3 } }));
    });
});

const cfDummy = http.createServer((req, res) => {
    cfCalls += 1;
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
        if (!req.url.startsWith('/accounts/acct-test/ai/v1/chat/completions')) {
            res.writeHead(404); return res.end();
        }
        const j = JSON.parse(body || '{}');
        cfLastBody = j;
        if (j.stream) {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'CF-STREAM-OK' } }] })}\n\n`);
            res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { total_tokens: 4 } })}\n\n`);
            res.write('data: [DONE]\n\n');
            return res.end();
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ choices: [{ message: { content: 'CF-OK' } }], usage: { total_tokens: 4 } }));
    });
});

await new Promise((r) => nimDummy.listen(NIM_PORT, '127.0.0.1', r));
await new Promise((r) => cfDummy.listen(CF_PORT, '127.0.0.1', r));

// Prepara o ambiente ANTES do require (nim.js respeita env já definido)
process.env.NIM_API_KEY = 'nvapi-teste-fallback-000000000000';
process.env.NIM_BASE_URL = `http://127.0.0.1:${NIM_PORT}/v1`;
process.env.CHAT_MODEL = 'nvidia/modelo-teste';
process.env.CLOUDFLARE_AI_TOKEN = 'cf-token-teste';
process.env.CLOUDFLARE_ACCOUNT_ID = 'acct-test';
process.env.CLOUDFLARE_BASE = `http://127.0.0.1:${CF_PORT}`;
process.env.GROQ_API_KEY = '';
process.env.OPENROUTER_API_KEY = '';
process.env.GEMINI_API_KEY = '';
process.env.CHAT_RETRY_WAIT_MS = '10';
process.env.THINKING = 'off';
// Isolamento: o .env do projeto vaza para o processo de teste. Sem isto,
// 'local' entra na cadeia (quebra a expectativa da cadeia exata) e o
// cooldown de 5min do .env move a NIM para o fim após a 1ª falha,
// fazendo os testes 3 e 4 responderem via Cloudflare.
process.env.LOCAL_BASE_URL = '';
process.env.CHAT_PROVIDER_COOLDOWN_MS = '0';

const nim = require(path.join(ROOT, 'src', 'nim.js'));

const results = [];
function check(name, pass, extra = '') {
    results.push([name, pass]);
    console.log((pass ? 'OK  ' : 'FAIL') + ' ' + name + (extra ? ' — ' + extra : ''));
}

try {
    check('cadeia lista nvidia + cloudflare', JSON.stringify(nim.chatProviders()) === JSON.stringify(['nvidia', 'cloudflare']), nim.chatProviders().join(','));

    // 1) NIM 503 no streaming -> Cloudflare assume
    nimMode = '503';
    let received = '';
    const r1 = await nim.chatStream([{ role: 'user', content: 'oi' }], { onDelta: (p) => (received += p) });
    check('streaming cai no Cloudflare', r1.content === 'CF-STREAM-OK' && received === 'CF-STREAM-OK', `nim=${nimCalls} cf=${cfCalls}`);
    check('resultado identifica quem respondeu + fallback', r1.provider === 'cloudflare' && r1.fellBack === true,
        `provider=${r1.provider} fellBack=${r1.fellBack}`);

    // 2) NIM 500 no chat não-stream -> Cloudflare assume
    nimMode = '500';
    const nimCallsBefore = nimCalls;
    const r2 = await nim.chat([{ role: 'user', content: 'oi' }]);
    check('chat não-stream cai no Cloudflare', r2.content === 'CF-OK' && cfCalls > 0 && r2.provider === 'cloudflare', `provider=${r2.provider}`);

    // 3) NIM OK entrega token e morre no meio -> erro, sem trocar de provedor
    nimMode = 'drop-after-token';
    const cfBefore = cfCalls;
    let parcial = '';
    let threw = null;
    try {
        await nim.chatStream([{ role: 'user', content: 'oi' }], { onDelta: (p) => (parcial += p) });
    } catch (e) { threw = e; }
    check('queda no meio do stream não duplica conteúdo', threw !== null && parcial === 'NIM-PARCIAL' && cfCalls === cfBefore, `parcial="${parcial}"`);

    // 4) NIM OK -> nemtocava Cloudflare
    nimMode = 'ok';
    const r4 = await nim.chatStream([{ role: 'user', content: 'oi' }]);
    check('NIM saudável responde direto', r4.content === 'NIM-OK' && r4.provider === 'nvidia' && r4.fellBack === false,
        `provider=${r4.provider} fellBack=${r4.fellBack}`);

    // 5) O fallback recebe TODO o contexto (personagem + histórico + memória),
    //    exatamente o mesmo pacote que ia para a NIM — sem isso ele alucina.
    nimMode = '503';
    cfLastBody = null;
    const contexto = [
        { role: 'system', content: 'VOCE-É-A-PERSONAGEM: persona, cenario e bio do usuario...' },
        { role: 'system', content: 'MEMORIA: fatos e pontos importantes da conversa...' },
        { role: 'user', content: 'primeira mensagem dela' },
        { role: 'assistant', content: 'primeira resposta do personagem' },
        { role: 'user', content: 'SEGUNDA-MENSAGEM-ATUAL' },
    ];
    const r5 = await nim.chatStream(contexto, {});
    const ctxOk = cfLastBody
        && JSON.stringify(cfLastBody.messages) === JSON.stringify(contexto)
        && cfLastBody.model !== 'nvidia/modelo-teste'; // trocou de modelo, não de contexto
    check('fallback recebe TODO o contexto das mensagens anteriores', ctxOk,
        cfLastBody ? `${cfLastBody.messages.length} mensagens, modelo=${cfLastBody.model}` : 'sem corpo');
} catch (err) {
    check('execução sem exceção (' + err.message + ')', false);
}

// 5) CHAT_FALLBACK=off -> só NIM, sem chamar Cloudflare
process.env.CHAT_FALLBACK = 'off';
delete require.cache[require.resolve(path.join(ROOT, 'src', 'nim.js'))];
const nim2 = require(path.join(ROOT, 'src', 'nim.js'));
try {
    nimMode = '503';
    const cfBefore = cfCalls;
    const nimBefore = nimCalls;
    let threw = null;
    try { await nim2.chatStream([{ role: 'user', content: 'oi' }]); } catch (e) { threw = e; }
    check('CHAT_FALLBACK=off não usa fallback', threw !== null && cfCalls === cfBefore && nimCalls - nimBefore === 3, threw ? threw.message.slice(0, 60) : 'não falhou');
} catch (err) {
    check('execução sem exceção (' + err.message + ')', false);
}

nimDummy.close();
cfDummy.close();
const failed = results.filter(([, p]) => !p);
console.log(failed.length ? `\n${failed.length} falha(s)` : '\nTUDO VERDE');
process.exit(failed.length ? 1 : 0);