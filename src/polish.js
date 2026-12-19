'use strict';
/**
 * Polidor condicional de respostas.
 *
 * Fluxo: a resposta da personagem é exibida normalmente (streaming). Ao
 * terminar, um detector heurístico avalia se o texto saiu "picotado"
 * (fragmentos soltos, excesso de aspas/asteriscos, divisores, linhas curtas).
 * Só quando o detector dispara, uma passada de reescrita com a própria API
 * converte o texto em prosa corrida — preservando eventos, tom e voz.
 *
 * Se a passada falhar (cota, timeout etc.), a resposta original é mantida:
 * o polidor nunca é um ponto único de falha.
 *
 * Configuração (.env):
 *   POLISH=off      desativa completamente o polidor
 *   POLISH_MODEL=   modelo usado na reescrita (padrão: o mesmo do chat)
 */

const nim = require('./nim');

const ENABLED = String(process.env.POLISH || 'on').toLowerCase() !== 'off';
const POLISH_MODEL = process.env.POLISH_MODEL || nim.CHAT_MODEL;
const POLISH_TEMPERATURE = Number(process.env.POLISH_TEMPERATURE || 0.3);
const POLISH_MAX_TOKENS = Number(process.env.CHAT_MAX_TOKENS || 4096);

const REWRITE_SYSTEM =
  'Você é um revisor de ficção interativa. Reescreva a mensagem recebida como prosa ' +
  'corrida e coesa, em português brasileiro.\n' +
  'Regras:\n' +
  '- Preserve EXATAMENTE os mesmos eventos, informações e o tom/voz da personagem; ' +
  'não invente nada novo nem remova nada existente.\n' +
  '- Transforme frases picotadas, palavras soltas e trechos soltos entre aspas em ' +
  'frases completas e conectadas.\n' +
  '- Use *asteriscos* no máximo para uma ou duas ações físicas curtas; o resto é texto ' +
  'corrido, sem aspas decorativas, sem negrito e sem divisores.\n' +
  '- Não comente, não explique e não adicione títulos: responda somente com o texto reescrito.';

/**
 * Heurística: retorna true quando o texto parece fragmentado/desnortado.
 * Conservadora de propósito — respostas normais não podem disparar.
 */
function needsPolish(text) {
  const t = String(text || '').trim();
  if (t.length < 150) return false; // respostas curtas raramente são o problema

  const lines = t.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (lines.length < 3) return false;

  const asterisks = (t.match(/\*[^*\n]+\*/g) || []).length; // *ações* (inclui **forte**)
  // trechos soltos entre aspas — cobre "aspas", ''aspas'' e “aspas”
  const quoteSpans =
    (t.match(/"[^"\n]{1,60}"/g) || []).length +
    (t.match(/''[^'\n]{1,60}''/g) || []).length +
    (t.match(/“[^”\n]{1,60}”/g) || []).length;
  const dividers = (t.match(/^(?:\s*[-—*•]{3,}\s*$)/gm) || []).length; // --- / ——— / ***
  const shortLines = lines.filter((l) => l.split(/\s+/).length <= 5).length;
  const shortRatio = shortLines / lines.length;

  // Lista de palavras enroladas em asteriscos ("*Silêncio.* *Ero.* *Cestas.*"):
  // em conversas longas o modelo degenera nisso, quase sempre em UMA linha
  // só — por isso a regra é por densidade, não por quantidade de linhas.
  const wrapped = (t.match(/\*[^*\n]+\*/g) || []).length;
  const words = (t.match(/[\p{L}\p{N}'’\-]+/gu) || []).length;
  const wrappedRatio = words ? wrapped / words : 0;
  const isKeywordList = wrapped >= 6 && wrappedRatio >= 0.4;

  let score = 0;
  if (isKeywordList) score += 4; // dispara sozinha: é o degenerar clássico
  else if (asterisks >= 6) score += 2;
  else if (asterisks >= 3) score += 1;
  if (quoteSpans >= 4) score += 2;
  else if (quoteSpans >= 2) score += 1;
  score += Math.min(dividers, 2);
  if (shortRatio >= 0.5) score += 2;
  else if (shortRatio >= 0.3) score += 1;

  return score >= 4;
}

/**
 * Reescreve o texto em prosa corrida. Retorna o texto novo ou null
 * (quando a API falhar ou o resultado parecer fora de controle).
 */
async function polishReply(text) {
  const input = String(text || '').trim();
  if (!input) return null;

  const r = await nim.chat(
    [
      { role: 'system', content: REWRITE_SYSTEM },
      { role: 'user', content: input },
    ],
    {
      model: POLISH_MODEL,
      temperature: POLISH_TEMPERATURE,
      maxTokens: POLISH_MAX_TOKENS,
      topP: 0.9,
    }
  );

  const out = String(r.content || '').trim();
  if (!out) return null;
  // Rede de segurança: rejeita resultados absurdamente maiores/menores
  // (alucinação, eco do prompt, corte). Nesse caso mantém-se o original.
  if (out.length < input.length * 0.35 || out.length > input.length * 2.5) return null;
  return out;
}

module.exports = { ENABLED, POLISH_MODEL, needsPolish, polishReply };