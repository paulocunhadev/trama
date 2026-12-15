// Inspeciona o final das mensagens recentes (diagnóstico de truncamento).
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const db = new DatabaseSync(path.join(__dirname, '..', 'data', 'trama.db'));

const rows = db.prepare(`
  SELECT m.id, m.conversation_id, m.role, LENGTH(m.content) AS len,
         SUBSTR(m.content, -60) AS ending
  FROM messages m ORDER BY m.id DESC LIMIT 30
`).all();
for (const r of rows) {
  console.log(`#${r.id} conv${r.conversation_id} [${r.role}] len=${r.len}`);
  console.log(`   fim: ...${r.ending.replace(/\n/g, '\\n')}`);
}