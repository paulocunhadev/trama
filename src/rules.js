/**
 * Indexador das regras do sistema (Markdown) para o modo campanha.
 *
 * Lê todos os .md de RULES_DIR (padrão: <repo>/rules, sobrescrevível por
 * env). Cada arquivo é fatiado em trechos por título (##/###), e a busca é
 * por sobreposição de palavras-chave — simples, offline e sem depender de
 * embeddings. A ideia é injetar no prompt do narrador só os trechos que a
 * cena atual precisa (regra específica de grappling, trip, magia etc.).
 *
 * Os MD NÃO são versionados (pasta rules/ no .gitignore): conteúdo de livro
 * fica só na sua máquina/servidor.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const RULES_DIR = process.env.RULES_DIR || path.join(__dirname, '..', 'rules');

/** Cola compacta de mecânica nuclear, sempre presente no prompt. */
const CORE = [
  'REGRAS NUCLEARES (d20):',
  '- Toda ação incerta: role 1d20 + modificador contra uma Classe de Dificuldade (CD) ou Classe de Armadura (CA).',
  '- 20 natural = acerto crítico (confirmar com outra rolagem); 1 natural = falha crítica.',
  '- Atributos: Força, Destreza, Constituição, Inteligência, Sabedoria, Carisma. Modificador = (valor-10)/2 (arredondar p/ baixo).',
  '- Teste de Resistência (save): d20 + mod de resistência + mod do atributo contra CD.',
  '- Ataque corpo-a-corpo: 1d20+BAB+Força vs CA; à distância: 1d20+BAB+Destreza vs CA.',
  '- Dano: soma de dados + modificador; reduzir o HP do alvo.',
  '- Iniciativa: 1d20+Destreza; age-se em ordem decrescente.',
].join('\n');

let chunks = null; // cache: {file, title, text}[]

function loadChunks() {
  if (chunks) return chunks;
  chunks = [];
  try {
    const files = fs.readdirSync(RULES_DIR).filter((f) => f.endsWith('.md')).sort();
    for (const f of files) {
      const raw = fs.readFileSync(path.join(RULES_DIR, f), 'utf8');
      // Fatia por títulos (## ou ###). Mantém o título anterior como contexto.
      const parts = raw.split(/^#{2,3}\s+/m);
      // parts[0] é o preâmbulo (sem título) — joga fora se for só front-matter.
      for (let i = 1; i < parts.length; i++) {
        const nl = parts[i].indexOf('\n');
        const title = (nl >= 0 ? parts[i].slice(0, nl) : parts[i]).trim();
        const body = (nl >= 0 ? parts[i].slice(nl + 1) : '').trim();
        if (body.length < 20) continue;
        chunks.push({ file: f, title: title || f, text: body.slice(0, 4000) });
      }
    }
  } catch {
    chunks = [];
  }
  return chunks;
}

function tokenize(s) {
  return String(s).toLowerCase().split(/[^a-z0-9áéíóúãõâêôçàü-]+/i).filter((w) => w.length > 2);
}

/**
 * Recupera os trechos de regra mais relevantes para a consulta.
 * Retorna array de {file, title, text}; nunca lança; [] se não há regras.
 */
function searchRules(query, k = 4) {
  const all = loadChunks();
  if (!all.length) return [];
  const q = new Set(tokenize(query));
  if (!q.size) return all.slice(0, k);
  const scored = all.map((c) => {
    const hay = c.title + ' ' + c.text;
    const words = new Set(tokenize(hay));
    let score = 0;
    for (const t of q) if (words.has(t)) score++;
    // Título que contém o termo pesa mais.
    const tl = c.title.toLowerCase();
    for (const t of q) if (tl.includes(t)) score += 2;
    return { c, score };
  });
  scored.sort((a, b) => b.score - a.score);
  const out = [];
  let budget = 6000;
  for (const { c, score } of scored) {
    if (score <= 0) break;
    if (budget - c.text.length < 0) continue;
    budget -= c.text.length;
    out.push(c);
    if (out.length >= k) break;
  }
  return out;
}

/** Texto base sempre injetado (cola nuclear) + trechos recuperados. */
function rulesFor(query) {
  const found = searchRules(query);
  const extra = found.map((c) => `### [${c.file}] ${c.title}\n${c.text}`).join('\n\n');
  return { core: CORE, found, extra };
}

module.exports = { CORE, searchRules, rulesFor, RULES_DIR, loadChunks };