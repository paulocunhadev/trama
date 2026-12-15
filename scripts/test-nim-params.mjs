// Diagnostica parâmetros do NIM: reasoning tokens, prefill e enable_thinking.
import fs from 'node:fs';
const env = fs.readFileSync(new URL('../.env', import.meta.url), 'utf8');
const key = env.match(/^\s*NIM_API_KEY\s*=\s*(\S+)/m)[1];
const H = { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
const URL_API = 'https://integrate.api.nvidia.com/v1/chat/completions';
const MODEL = 'nvidia/nemotron-3-ultra-550b-a55b';

// T1: o modelo emite reasoning_tokens?
const r1 = await fetch(URL_API, {
  method: 'POST', headers: H,
  body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'Explique em 2 parágrafos por que o céu é azul.' }], max_tokens: 600, temperature: 0.7, stream: false }),
});
const j1 = await r1.json();
console.log('T1 finish:', j1.choices?.[0]?.finish_reason, '| usage:', JSON.stringify(j1.usage));
console.log('T1 content_len:', (j1.choices?.[0]?.message?.content || '').length, '| reasoning_len:', (j1.choices?.[0]?.message?.reasoning_content || '').length);

// T2: suporta prefill (continuar de uma resposta assistant parcial)?
const r2 = await fetch(URL_API, {
  method: 'POST', headers: H,
  body: JSON.stringify({
    model: MODEL,
    messages: [
      { role: 'system', content: 'Você é um narrador. Continue a última frase exatamente de onde parou, sem repetir.' },
      { role: 'user', content: 'Diga "Olá mundo"' },
      { role: 'assistant', content: 'Olá' },
    ],
    max_tokens: 40, temperature: 0.5, stream: false,
  }),
});
const j2 = await r2.json();
if (j2.error) console.log('T2 prefill: ERRO', JSON.stringify(j2.error).slice(0, 200));
else console.log('T2 prefill finish:', j2.choices?.[0]?.finish_reason, '| content:', JSON.stringify((j2.choices?.[0]?.message?.content || '').slice(0, 80)));

// T3: aceita chat_template_kwargs.enable_thinking=false?
const r3 = await fetch(URL_API, {
  method: 'POST', headers: H,
  body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'Explique em 2 parágrafos por que o céu é azul.' }], max_tokens: 600, temperature: 0.7, stream: false, chat_template_kwargs: { enable_thinking: false } }),
});
const j3 = await r3.json();
if (j3.error) console.log('T3 enable_thinking: ERRO', JSON.stringify(j3.error).slice(0, 250));
else console.log('T3 finish:', j3.choices?.[0]?.finish_reason, '| usage:', JSON.stringify(j3.usage), '| reasoning_len:', (j3.choices?.[0]?.message?.reasoning_content || '').length);