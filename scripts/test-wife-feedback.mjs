// Teste do feedback da esposa: limites ampliados da ficha + contadores + {{user}}.
import http from 'node:http';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DUMMY_PORT = 3996;
const APP_PORT = 3990;
const BASE = `http://127.0.0.1:${APP_PORT}`;
const TAG = 'wtest' + Date.now().toString(36);

let fails = 0;
const check = (label, ok, extra = '') => {
    console.log(`${ok ? 'OK  ' : 'FALHA'} ${label}${extra ? ' — ' + extra : ''}`);
    if (!ok) fails++;
};

const dummy = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ index: 0, embedding: new Array(8).fill(0.01) }], choices: [{ message: { content: 'ok' } }], usage: { total_tokens: 1 } }));
    });
});
await new Promise((r) => dummy.listen(DUMMY_PORT, '127.0.0.1', r));

const appErrors = [];
const app = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: {
        ...process.env,
        PORT: String(APP_PORT),
        NIM_BASE_URL: `http://127.0.0.1:${DUMMY_PORT}/v1`,
        NIM_API_KEY: 'nvapi-teste-local-0000000000',
        REGISTER_CODE: 'teste-codigo',
        THINKING: 'off', POLISH: 'off', CHAT_FALLBACK: 'off',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
});
app.stderr.on('data', (d) => appErrors.push(String(d)));

let cookie = '';
async function api(p, opts = {}) {
    const r = await fetch(BASE + p, { ...opts, headers: { 'Content-Type': 'application/json', Cookie: cookie, ...(opts.headers || {}) } });
    return r;
}

try {
    for (let i = 0; i < 60; i++) { try { const r = await fetch(BASE + '/'); if (r.ok) break; } catch { } await new Promise((r) => setTimeout(r, 200)); }

    let r = await fetch(`${BASE}/api/auth/register`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: TAG, password: 'senha123', registerCode: 'teste-codigo' }),
    });
    if (!r.ok) {
        r = await fetch(`${BASE}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: TAG, password: 'senha123' }) });
    }
    cookie = (r.headers.getSetCookie() || []).map((c) => c.split(';')[0]).join('; ');
    check('registro/login', r.ok);

    // --- limites ampliados da ficha ---
    const era = 'E'.repeat(200);
    const appearance = 'A'.repeat(2000);
    const persona = 'P'.repeat(6000);
    r = await api('/api/characters', {
        method: 'POST',
        body: JSON.stringify({ name: TAG, genre: 'Teste', era, appearance, persona, scenario: 's', greeting: 'oi', examples: '', age: '', tagline: '' }),
    });
    const ch = await r.json().catch(() => ({}));
    check('ficha aceita era=200, aparência=2000, persona=6000', r.ok && ch.id && ch.era.length === 200 && ch.appearance.length === 2000 && ch.persona.length === 6000,
        r.ok ? `era=${ch.era?.length} ap=${ch.appearance?.length} pe=${ch.persona?.length}` : '');

    // acima do limite: servidor trunca em vez de rejeitar
    r = await api('/api/characters', {
        method: 'POST',
        body: JSON.stringify({ name: TAG + '2', genre: 'Teste', era: 'E'.repeat(400), persona: 'x'.repeat(9000) }),
    });
    const ch2 = await r.json().catch(() => ({}));
    check('limites truncam no servidor (era 200, persona 6000)', r.ok && ch2.era.length === 200 && ch2.persona.length === 6000,
        `era=${ch2.era?.length} pe=${ch2.persona?.length}`);

    // --- {{user}} na saudação ---
    r = await api('/api/characters', {
        method: 'POST',
        body: JSON.stringify({ name: TAG + 'u', persona: 'p', greeting: 'Bem-vindo, {{user}}! Que bom te ver.' }),
    });
    const chu = await r.json().catch(() => ({}));
    r = await api('/api/conversations', { method: 'POST', body: JSON.stringify({ characterId: chu.id }) });
    const conv = await r.json().catch(() => ({}));
    r = await api(`/api/conversations/${conv.id}/messages`);
    const msgs = (await r.json().catch(() => ({}))).messages || [];
    const greet = msgs[0] && msgs[0].content;
    check('saudação troca {{user}} pelo nome da conta', !!greet && greet.includes(TAG) && !greet.includes('{{user}}'), greet ? greet.slice(0, 60) : `(sem saudação; conv=${JSON.stringify(conv).slice(0, 120)})`);

    // --- {{user}} no prompt do sistema (prompts.js) ---
    const { pathToFileURL } = await import('node:url');
    const { buildSystemPrompt } = await import(pathToFileURL(path.join(ROOT, 'src', 'prompts.js')).href);
    const sys = buildSystemPrompt({
        character: { name: 'Lena', genre: 'Fantasia', era: '', persona: 'Você é directa.', scenario: 'O reino amanheceu quando {{user}} chegou.', greeting: '', examples: '', age: '', appearance: '', tagline: '' },
        userName: TAG, userBio: '', facts: [], summary: '', memories: [],
    });
    check('prompt troca {{user}} no cenário', sys.includes(TAG) && !sys.includes('{{user}}'));

    // --- página: contadores e fillUserName presentes ---
    const html = await (await fetch(BASE + '/')).text();
    check('formulário com os novos maxlength', html.includes('id="ncEra" maxlength="200"') && html.includes('id="ncPersona" rows="5" required maxlength="6000"') && html.includes('id="ncAppearance" rows="2" maxlength="2000"'));
    check('página tem contadores (initCharCounters) e fillUserName', html.includes('initCharCounters') && html.includes('fillUserName'));
    check('dica de {{user}} no cenário', html.includes('{{user}}'));
} finally {
    const db = new DatabaseSync(path.join(ROOT, 'data', 'trama.db'));
    db.prepare('DELETE FROM conversations WHERE user_id IN (SELECT id FROM users WHERE username LIKE ?)').run(TAG + '%');
    db.prepare('DELETE FROM characters WHERE name LIKE ?').run(TAG + '%');
    db.prepare('DELETE FROM users WHERE username LIKE ?').run(TAG + '%');
    db.close();
    app.kill();
    dummy.close();
    if (fails && appErrors.length) console.error('[stderr do servidor app]\n' + appErrors.slice(-8).join(''));
}
console.log(fails ? '\nFALHOU' : '\nTUDO VERDE');
process.exit(fails ? 1 : 0);