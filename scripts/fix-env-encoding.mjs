// Corrige comentários corrompidos do .env (mantendo valores intactos).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const envPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.env');
let t = fs.readFileSync(envPath, 'utf8');

const fix = {
    '# ===== Trama â€” configuraÃ§Ã£o =====': '# ===== Trama - configuracao =====',
    '# ===== Ajustes avanÃ§ados (padrÃµes do projeto) =====': '# ===== Ajustes avancados (padroes do projeto) =====',
    '# MemÃ³ria anti-esquecimento': '# Memoria anti-esquecimento',
    '# --- GeraÃ§Ã£o de imagens: Gemini (Google AI Studio) ---': '# --- Geracao de imagens: Gemini (Google AI Studio) ---',
};
for (const [bad, good] of Object.entries(fix)) t = t.replace(bad, good);
t = t.replace(/^\uFEFF/, ''); // BOM inicial

fs.writeFileSync(envPath, t, 'utf8');

const badLeft = t.split(/\r?\n/).filter((l) => /[^\x00-\x7F]/.test(l));
console.log(badLeft.length ? `RESTAM ${badLeft.length} linha(s) não-ASCII` : 'LIMPO - so ASCII');
const active = t.split(/\r?\n/).filter((l) => /^[A-Z_]+=/.test(l));
console.log('chaves ativas:', active.length);
console.log(active.map((l) => l.split('=')[0]).join(', '));