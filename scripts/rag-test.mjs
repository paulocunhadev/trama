// Testa a recuperação RAG: planta um fato, afasta com conversa sem relação, pergunta depois.
const base = process.env.BASE_URL || 'http://127.0.0.1:3000';
const convId = process.argv[2] || '3';
const turns = [
  'Só pra você saber: meu nome é Carlos e eu tenho um irmão mais novo chamado Téo.',
  'Nossa, esse clima aqui está meio deprimente hoje, né?',
  'A propósito, como se chama meu irmão mais novo de novo? Queria lembrar.',
];

async function turn(msg) {
  const res = await fetch(`${base}/api/conversations/${convId}/messages`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: msg }),
  });
  if (!res.ok) { console.error('HTTP', res.status, await res.text()); return null; }
  const reader = res.body.getReader(); const dec = new TextDecoder();
  let buf = '', full = '', meta = null;
  while (true) {
    const { done, value } = await reader.read(); if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
      if (!chunk.startsWith('data:')) continue;
      let o; try { o = JSON.parse(chunk.slice(5)); } catch { continue; }
      if (o.type === 'token') full += o.text;
      else if (o.type === 'done') meta = o;
      else if (o.type === 'error') { console.error('[erro]', o.message); return null; }
    }
  }
  return { full, meta };
}

for (const msg of turns) {
  const r = await turn(msg); if (!r) break;
  console.log(`\nEU: ${msg}`);
  console.log(`LÍA: ${r.full.replace(/\s+/g, ' ').slice(0, 160)}...`);
  await new Promise((x) => setTimeout(x, 1500));
}
console.log('\n== fim (verifique nos logs se a RAG recuperou "Téo") ==');