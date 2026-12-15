// Envia vários turnos em sequência para exercitar o pipeline de memória.
// Uso: node scripts/memory-loop.mjs <conversationId>
const base = process.env.BASE_URL || 'http://127.0.0.1:3000';
const convId = process.argv[2] || '2';
const lines = [
  'O homem do sindicato se chama Voss. Ele quer o pacote de volta, e eu quero saber o que tem dentro.',
  'Tudo bem, me conta o que tem no pacote. Talvez a gente feche um acordo.',
  'Voss não vai aceitar acordo. Ele já mandou dois depois de mim.',
  'Então qual é o plano? Porque eu não pretendo morrer no galpão 7.',
  'Concordo. Mas se o Voss aparecer, você cubre meus costas.',
];

async function turn(msg) {
  const res = await fetch(`${base}/api/conversations/${convId}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: msg }),
  });
  if (!res.ok) { console.error('HTTP', res.status, await res.text()); return null; }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '', full = '', meta = null;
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
      else if (obj.type === 'done') meta = obj;
      else if (obj.type === 'error') { console.error('[erro]', obj.message); return null; }
    }
  }
  return { full, meta };
}

for (let i = 0; i < lines.length; i++) {
  const r = await turn(lines[i]);
  if (!r) break;
  const m = r.meta || {};
  const preview = r.full.replace(/\s+/g, ' ').slice(0, 90);
  console.log(`\n--- turno ${i + 2} ---`);
  console.log(`EU: ${lines[i]}`);
  console.log(`LÍA: ${preview}...`);
  console.log(`[contexto=${m.context_tokens} compactado=${m.compacted}]`);
  await new Promise((r2) => setTimeout(r2, 1500)); // respirar entre turnos (rate limit)
}
console.log('\n== fim do loop ==');