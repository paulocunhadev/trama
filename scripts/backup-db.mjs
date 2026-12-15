// Cria uma cópia consistente do banco de dados — segura mesmo com o app
// rodando (usa VACUUM INTO, um snapshot do SQLite) — e mantém só as N mais
// recentes.
//
// Uso:  node scripts/backup-db.mjs
// Saída: data/backups/trama_<data-hora>.db   (data/ é ignorada pelo git)

import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const DB = path.join(ROOT, 'data', 'trama.db');
const OUT_DIR = path.join(ROOT, 'data', 'backups');
const KEEP = 7; // quantos backups manter

fs.mkdirSync(OUT_DIR, { recursive: true });

const stamp = new Date().toISOString().slice(0, 19).replace(/:/g, '-');
const out = path.join(OUT_DIR, `trama_${stamp}.db`);

const src = new DatabaseSync(DB);
src.exec(`VACUUM INTO '${out.replaceAll("'", "''")}'`);
src.close();

// Rotação: apaga os mais antigos, mantendo os KEEP mais recentes.
// (O nome tem data ISO → ordem alfabética = ordem cronológica.)
const files = fs
  .readdirSync(OUT_DIR)
  .filter((f) => /^trama_.*\.db$/.test(f))
  .sort();
for (const old of files.slice(0, Math.max(0, files.length - KEEP))) {
  fs.unlinkSync(path.join(OUT_DIR, old));
}

const { size } = fs.statSync(out);
console.log(`Backup criado: ${out} (${(size / 1024).toFixed(0)} KB)`);
console.log(`Mantidos os ${Math.min(files.length, KEEP)} mais recentes em data/backups/.`);