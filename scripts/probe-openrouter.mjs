// Mede o tempo até o primeiro token dos modelos :free do OpenRouter.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
process.env.NIM_API_KEY = 'x';
process.env.CLOUDFLARE_AI_TOKEN = '';
process.env.CLOUDFLARE_ACCOUNT_ID = '';
process.env.GROQ_API_KEY = '';
process.env.GEMINI_API_KEY = '';
process.env.CHAT_FALLBACK = 'on';
process.env.CHAT_FIRST_TOKEN_TIMEOUT_MS = '60000';

const require = createRequire(import.meta.url);
const nim = require(path.join(ROOT, 'src', 'nim.js'));
console.log('cadeia isolada:', nim.chatProviders().join(','));

const candidatos = [
    'nvidia/nemotron-3-ultra-550b-a55b:free',
    'z-ai/glm-5.3:free',
    'google/gemma-4-31b-it:free',
    'nvidia/nemotron-3.5-lightning:free',
    'openrouter/free',
];

for (const model of candidatos) {
    process.env.OPENROUTER_MODEL = model;
    const t0 = Date.now();
    try {
        const r = await nim.chatStream(
            [{ role: 'system', content: 'Responda apenas com a palavra OK.' }, { role: 'user', content: 'oi' }],
            { maxTokens: 300 }
        );
        console.log(`${Date.now() - t0}ms  ${model}  ->  "${(r.content || '').trim().slice(0, 40)}"`);
    } catch (e) {
        console.log(`FALHOU  ${Date.now() - t0}ms  ${model}  ->  ${e.message.slice(0, 70)}`);
    }
}