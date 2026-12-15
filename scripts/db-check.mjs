// Inspeciona o estado da memória de uma conversa. Uso: node scripts/db-check.mjs <convId>
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const db = new DatabaseSync(path.join(__dirname, '..', 'data', 'trama.db'));
const id = Number(process.argv[2] || '2');

const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(id);
console.log('=== CONVERSA', id, '===');
console.log('resumo rolante:', conv.summary ? ('[' + conv.summary.length + ' chars] ' + conv.summary.replace(/\s+/g, ' ').slice(0, 220) + '...') : '(vazio)');
console.log('summary_upto_id:', conv.summary_upto_id, '| tokens_used:', conv.tokens_used);

const msgCount = db.prepare('SELECT COUNT(*) n FROM messages WHERE conversation_id = ?').get(id).n;
const embCount = db.prepare('SELECT COUNT(*) n FROM embeddings WHERE conversation_id = ?').get(id).n;
console.log('mensagens totais:', msgCount, '| embeddings gravados:', embCount);

const facts = db.prepare('SELECT fact FROM facts WHERE conversation_id = ? ORDER BY id').all(id);
console.log('fatos extraídos (' + facts.length + '):');
for (const f of facts) console.log('  - ' + f.fact);