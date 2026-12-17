// Teste AO VIVO de cada provedor da cadeia de fallback.
// Sem argumentos: testa cloudflare, groq, openrouter e gemini, um por um,
// isolando cada provedor (filhos com env próprio). Com o nome do provedor
// como argumento: roda dentro do filho já isolado.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROVIDERS = ['cloudflare', 'groq', 'openrouter', 'gemini'];
const ALL = ['nvidia', ...PROVIDERS];

async function testOne(name) {
    const require = createRequire(import.meta.url);
    const ROOT = path.join(HERE, '..');
    process.env.NIM_API_KEY = 'x'; // tira a NIM da cadeia (filho e pai)
    // limpa os provedores ANTERIORES ao alvo (a ordem é fixa na cadeia)
    for (const p of ALL) {
        if (p === name) continue;
        if (p === 'cloudflare') { process.env.CLOUDFLARE_AI_TOKEN = ''; process.env.CLOUDFLARE_ACCOUNT_ID = ''; }
        if (p === 'groq') process.env.GROQ_API_KEY = '';
        if (p === 'openrouter') process.env.OPENROUTER_API_KEY = '';
        if (p === 'gemini') process.env.GEMINI_API_KEY = '';
    }
    process.env.CHAT_FALLBACK = 'on';
    const nim = require(path.join(ROOT, 'src', 'nim.js'));
    const chain = nim.chatProviders();
    if (!chain.includes(name)) {
        console.log(`FALHA ${name}: cadeia = [${chain.join(', ')}] (chave ausente?)`);
        return false;
    }
    const t0 = Date.now();
    try {
        const r = await nim.chatStream(
            [{ role: 'system', content: 'Responda apenas com a palavra OK.' }, { role: 'user', content: 'oi' }],
            { maxTokens: 300 } // gpt-oss gasta tokens de raciocínio antes do texto
        );
        const ms = Date.now() - t0;
        const ok = (r.content || '').trim().length > 0;
        console.log(`${ok ? 'OK  ' : 'FALHA'} ${name} respondeu em ${ms}ms: "${(r.content || '').trim().slice(0, 60)}"`);
        return ok;
    } catch (err) {
        console.log(`FALHA ${name}: ${err.message}`);
        return false;
    }
}

if (process.argv[2]) {
    const ok = await testOne(process.argv[2]);
    process.exit(ok ? 0 : 1);
}

// pai: roda cada provedor num filho isolado
let allOk = true;
for (const p of PROVIDERS) {
    const code = await new Promise((resolve) => {
        const child = spawn(process.execPath, [fileURLToPath(import.meta.url), p], { stdio: 'inherit' });
        child.on('close', (c) => resolve(c));
    });
    if (code !== 0) allOk = false;
}
console.log(allOk ? '\nTODOS OS PROVEDORES AO VIVO OK' : '\nALGUM PROVEDOR FALHOU');
process.exit(allOk ? 0 : 1);