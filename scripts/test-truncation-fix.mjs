// Teste: resposta longa deve completar sem truncamento (finish=stop, não=length).
// Cria uma conversa de teste (personagem 2), pede uma cena muito longa e limpa tudo depois.
const BASE = 'http://127.0.0.1:3000';

const health = await (await fetch(BASE + '/api/health')).json();
console.log('health: key_configured=' + health.key_configured, '| chat=' + health.chat_model);

const conv = await (await fetch(BASE + '/api/conversations', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ characterId: 2, userName: 'Teste' }),
})).json();
const convId = conv.id;
console.log('conversa de teste criada: id=' + convId);

const res = await fetch(`${BASE}/api/conversations/${convId}/messages`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    content: 'Ardan, quero uma cena ÉPICA e MUITO longa: a batalha final contra a frota inimiga orbitando a estação. Descreva TUDO em detalhes — não economize. Pode ter 800 palavras ou mais. Quero sentir cada explosão, cada decisão difícil, cada silêncio antes da ordem de ataque.',
  }),
});
if (!res.ok) { console.log('HTTP', res.status, await res.text()); process.exit(1); }

const reader = res.body.getReader();
const dec = new TextDecoder();
let buf = '';
let full = '';
let doneEvent = null;
let erro = null;
while (true) {
  const { done, value } = await reader.read();
  if (done) break;
  buf += dec.decode(value, { stream: true });
  let nl;
  while ((nl = buf.indexOf('\n\n')) >= 0) {
    const chunk = buf.slice(0, nl);
    buf = buf.slice(nl + 2);
    const line = chunk.trim();
    if (!line.startsWith('data:')) continue;
    try {
      const obj = JSON.parse(line.slice(5).trim());
      if (obj.type === 'token') full += obj.text;
      else if (obj.type === 'done') doneEvent = obj;
      else if (obj.type === 'error') erro = obj.message;
    } catch { /* parcial */ }
  }
}

console.log('---');
if (erro) console.log('ERRO do servidor:', erro);
console.log('content_len:', full.length, 'chars');
console.log('done event:', JSON.stringify(doneEvent));
console.log('finish:', doneEvent ? doneEvent.finish : '(sem evento done)');
console.log('tokens:', doneEvent ? doneEvent.tokens : null);
console.log('fim da resposta: ...' + full.slice(-140).replace(/\n/g, '\\n'));
const truncado = doneEvent && doneEvent.finish === 'length';
console.log('TRUNCADO?', truncado ? 'SIM ✂️' : 'NÃO ✅');

// Limpeza: remove a conversa de teste (somente ela)
const { DatabaseSync } = await import('node:sqlite');
const path = await import('node:path');
const db = new DatabaseSync(path.resolve('data/trama.db'));
db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(convId);
db.prepare('DELETE FROM embeddings WHERE conversation_id = ?').run(convId);
db.prepare('DELETE FROM facts WHERE conversation_id = ?').run(convId);
db.prepare('DELETE FROM conversations WHERE id = ?').run(convId);
console.log(`conversa de teste ${convId} removida do banco`);
process.exit(truncado ? 1 : 0);