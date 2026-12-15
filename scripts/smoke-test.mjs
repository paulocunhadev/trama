// Teste de fumaça: envia uma mensagem e imprime o stream em tempo real.
// Uso: node scripts/smoke-test.mjs "mensagem" [conversationId]
const base = process.env.BASE_URL || 'http://127.0.0.1:3000';
const msg = process.argv[2] || 'olá!';
const convId = process.argv[3] || '1';

const res = await fetch(`${base}/api/conversations/${convId}/messages`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ content: msg }),
});
if (!res.ok) {
  console.error('HTTP', res.status, await res.text());
  process.exit(1);
}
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
    const chunk = buf.slice(0, i);
    buf = buf.slice(i + 2);
    if (!chunk.startsWith('data:')) continue;
    let obj;
    try { obj = JSON.parse(chunk.slice(5)); } catch { continue; }
    if (obj.type === 'token') { process.stdout.write(obj.text); full += obj.text; }
    else if (obj.type === 'done') console.log(`\n\n[done] tokens=${obj.tokens} contexto=${obj.context_tokens} compactado=${obj.compacted}`);
    else if (obj.type === 'error') { console.error('\n[erro]', obj.message); process.exit(1); }
  }
}
console.log(`\n[total recebido] ${full.length} chars`);