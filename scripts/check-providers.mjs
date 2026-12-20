#!/usr/bin/env node
'use strict';
/**
 * Valida os provedores de chat configurados no .env com um pedido real mínimo
 * (max_tokens=1) e mostra o status de cada um SEM expor as chaves.
 *
 * Uso: node scripts/check-providers.mjs
 * Sai com código 1 se algum provedor CONFIGURADO falhar (para usar em CI).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

// Mesma leitura do .env que o servidor faz (sem expor valores).
const env = {};
try {
  for (const line of fs.readFileSync(path.join(root, '.env'), 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq < 0) continue;
    const k = t.slice(0, eq).trim();
    let v = t.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (!(k in env)) env[k] = v;
  }
} catch { /* sem .env: só reporta o que houver no ambiente */ }

const base = (u, d) => (u || d).replace(/\/+$/, '');
const providers = [];

// NVIDIA NIM (primária)
const nimKey = env.NIM_API_KEY || '';
if (nimKey.startsWith('nvapi-') && nimKey.length > 20) {
  providers.push({
    name: 'nvidia',
    base: base(env.NIM_BASE_URL, 'https://integrate.api.nvidia.com/v1'),
    key: nimKey,
    model: env.CHAT_MODEL || 'nvidia/nemotron-3-ultra-550b-a55b',
  });
}
// Cloudflare Workers AI
if (env.CLOUDFLARE_AI_TOKEN && env.CLOUDFLARE_ACCOUNT_ID) {
  providers.push({
    name: 'cloudflare',
    base: `${base(env.CLOUDFLARE_BASE, 'https://api.cloudflare.com/client/v4')}/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/ai/v1`,
    key: env.CLOUDFLARE_AI_TOKEN,
    model: env.CF_CHAT_MODEL || '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
  });
}
// Groq
if (env.GROQ_API_KEY) {
  providers.push({
    name: 'groq',
    base: base(env.GROQ_BASE, 'https://api.groq.com/openai/v1'),
    key: env.GROQ_API_KEY,
    model: env.GROQ_MODEL || 'openai/gpt-oss-120b',
  });
}
// OpenRouter
if (env.OPENROUTER_API_KEY) {
  providers.push({
    name: 'openrouter',
    base: base(env.OPENROUTER_BASE, 'https://openrouter.ai/api/v1'),
    key: env.OPENROUTER_API_KEY,
    model: env.OPENROUTER_MODEL || 'nvidia/nemotron-3.5-lightning:free',
  });
}
// Gemini
if (env.GEMINI_API_KEY) {
  providers.push({
    name: 'gemini',
    base: base(env.GEMINI_CHAT_BASE, 'https://generativelanguage.googleapis.com/v1beta/openai'),
    key: env.GEMINI_API_KEY,
    model: env.GEMINI_CHAT_MODEL || 'gemini-2.5-flash',
  });
}
// Mistral La Plateforme
if (env.MISTRAL_API_KEY) {
  providers.push({
    name: 'mistral',
    base: base(env.MISTRAL_BASE, 'https://api.mistral.ai/v1'),
    key: env.MISTRAL_API_KEY,
    model: env.MISTRAL_MODEL || 'mistral-small-latest',
  });
}
// HuggingFace Inference
if (env.HF_API_KEY || env.HUGGINGFACE_API_KEY) {
  providers.push({
    name: 'huggingface',
    base: base(env.HF_BASE, 'https://router.huggingface.co/v1'),
    key: env.HF_API_KEY || env.HUGGINGFACE_API_KEY,
    model: env.HF_MODEL || 'meta-llama/Llama-3.3-70B-Instruct',
  });
}

async function ping(p) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 30000);
  const t0 = Date.now();
  try {
    const res = await fetch(p.base + '/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${p.key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: p.model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1, temperature: 0 }),
      signal: ctrl.signal,
    });
    const ms = Date.now() - t0;
    if (res.ok) return { ok: true, ms };
    const body = await res.text().catch(() => '');
    return { ok: false, ms, status: res.status, detail: body.slice(0, 120) };
  } catch (err) {
    return { ok: false, ms: Date.now() - t0, status: 'net', detail: err.name === 'AbortError' ? 'timeout 30s' : err.message };
  } finally {
    clearTimeout(timer);
  }
}

console.log('Provedores configurados no .env:', providers.map((p) => p.name).join(', ') || '(nenhum)');
let bad = 0;
for (const p of providers) {
  const r = await ping(p);
  const mark = r.ok ? '✅' : '❌';
  const extra = r.ok ? '' : ` — HTTP ${r.status}: ${r.detail}`;
  console.log(`${mark} ${p.name} (${p.model}) — ${r.ms}ms${extra}`);
  if (!r.ok) bad++;
}
process.exit(bad ? 1 : 0);