// Sonda as APIs ao vivo: modelos disponíveis no Groq e no OpenRouter.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
// lê as chaves do .env
const env = {};
for (const line of fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.+?)\s*$/);
    if (m && !line.trim().startsWith('#')) env[m[1]] = m[2];
}

// --- Groq ---
try {
    const r = await fetch('https://api.groq.com/openai/v1/models', {
        headers: { Authorization: `Bearer ${env.GROQ_API_KEY}` },
    });
    const j = await r.json();
    const ids = (j.data || []).map((m) => m.id).sort();
    console.log('GROQ (' + ids.length + ' modelos):');
    console.log(ids.filter((id) => /llama|gpt-oss|deepseek|mistral|qwen/i.test(id)).join('\n') || ids.join('\n'));
} catch (e) { console.log('GROQ falhou:', e.message); }

// --- OpenRouter (lista pública; prioriza gratuitos grandes) ---
try {
    const r = await fetch('https://openrouter.ai/api/v1/models');
    const j = await r.json();
    const free = (j.data || []).filter((m) => {
        const p = m.pricing || {};
        return Number(p.prompt) === 0 && Number(p.completion) === 0;
    });
    console.log('\nOPENROUTER gratuitos (' + free.length + '):');
    for (const m of free.sort((a, b) => (b.context_length || 0) - (a.context_length || 0)).slice(0, 25)) {
        console.log(`- ${m.id}  (ctx ${m.context_length})`);
    }
} catch (e) { console.log('OPENROUTER falhou:', e.message); }