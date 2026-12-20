/**
 * Motor de rolagem autoritativo do Trama (modo campanha).
 *
 * O modelo NUNCA inventa número de dado: quem rola é este módulo. O
 * narrador (LLM) descreve a cena e declara a rolagem necessária; o servidor
 * executa e injeta o resultado de volta na conversa. Isso mantém o 3.5
 * honesto (ataques, saves, checks) e auditável.
 *
 * Sintaxe aceita: [n]d[m][+k|-k]  (n e m opcionais; "d20" = 1d20).
 *   2d20+5   4d6   d20   1d100   3d6-2
 * Limites de segurança: n<=100 dados, m<=1000 faces, |k|<=1000.
 */
'use strict';

const RE = /^\s*(?:(\d{1,3})\s*)?d\s*(\d{1,4})\s*(?:([+-])\s*(\d{1,4}))?\s*$/i;

/**
 * Rola uma expressão. Retorna { ok, expr, rolls:[..], mod, total, error }.
 * Nunca lança: erros vêm em error (o chamador decide o que fazer).
 */
function roll(expr) {
  const e = String(expr || '').trim();
  const m = RE.exec(e);
  if (!m) return { ok: false, expr: e, rolls: [], mod: 0, total: 0, error: 'expressão inválida (ex.: 2d20+5)' };
  let count = m[1] ? parseInt(m[1], 10) : 1;
  const sides = parseInt(m[2], 10);
  const sign = m[3] === '-' ? -1 : 1;
  const mod = m[4] ? sign * parseInt(m[4], 10) : 0;
  if (count < 1) count = 1;
  if (count > 100) return { ok: false, expr: e, rolls: [], mod, total: 0, error: 'máximo de 100 dados por rolagem' };
  if (sides < 2 || sides > 1000) return { ok: false, expr: e, rolls: [], mod, total: 0, error: 'faces entre 2 e 1000' };
  if (Math.abs(mod) > 1000) return { ok: false, expr: e, rolls: [], mod, total: 0, error: 'modificador muito grande' };

  const rolls = [];
  for (let i = 0; i < count; i++) rolls.push(1 + Math.floor(Math.random() * sides));
  const total = rolls.reduce((a, b) => a + b, 0) + mod;
  return { ok: true, expr: e, rolls, mod, total };
}

module.exports = { roll };