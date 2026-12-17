// Teste AO VIVO do fallback de chat: força a cadeia a começar no Cloudflare
// (NIM sem chave) e faz um chat real de 1 frase com o modelo configurado.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

// NIM fora da cadeia -> o primeiro provedor com credencial vira o Cloudflare
process.env.NIM_API_KEY = 'x';
process.env.CHAT_FALLBACK = 'on';

const nim = require(path.join(ROOT, 'src', 'nim.js'));
console.log('cadeia:', nim.chatProviders().join(' -> '));
if (!nim.chatProviders().includes('cloudflare')) {
  console.log('FALHA: cloudflare não entrou na cadeia (faltam credenciais no .env?)');
  process.exit(1);
}

const t0 = Date.now();
let received = '';
const r = await nim.chatStream(
  [{ role: 'system', content: 'Responda apenas com a palavra OK.' }, { role: 'user', content: 'oi' }],
  { onDelta: (p) => (received += p), maxTokens: 20 }
);
const ms = Date.now() - t0;
console.log(`resposta em ${ms}ms: "${r.content.trim().slice(0, 80)}"`);
const ok = r.content.trim().length > 0 && received.length > 0;
console.log(ok ? 'OK  Cloudflare chat AO VIVO funcionando' : 'FALHA: resposta vazia');
process.exit(ok ? 0 : 1);