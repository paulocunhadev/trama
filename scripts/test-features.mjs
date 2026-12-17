// Teste das features novas: PWA (manifest/sw), status do chat,
// busca profunda, foto de cena, pontos de save e uso admin.
import http from 'node:http';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DUMMY_PORT = 3994; // NIM falso + servidor de imagem falso
const BASE_PORT_START = 3982;
const TAG = 'ftest' + Date.now().toString(36);
const PALAVRA = 'zqrwx' + TAG; // palavra única para a busca profunda

let fails = 0;
const check = (label, ok, extra = '') => {
    console.log(`${ok ? 'OK  ' : 'FALHA'} ${label}${extra ? ' — ' + extra : ''}`);
    if (!ok) fails++;
};

// 1x1 PNG válido
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

const dummy = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
        // servidor de imagem (POLLINATIONS_BASE aponta pra cá)
        if (req.url.startsWith('/img/')) {
            res.writeHead(200, { 'Content-Type': 'image/png' });
            return res.end(PNG);
        }
        // NIM falso
        let j = {};
        try { j = JSON.parse(body || '{}'); } catch { /* ignore */ }
        if (req.url.endsWith('/embeddings')) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ data: (j.input || ['']).map((_, i) => ({ index: i, embedding: new Array(64).fill(0.01) })) }));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: '{}' } }], usage: { total_tokens: 5 } }));
    });
});
await new Promise((r) => dummy.listen(DUMMY_PORT, '127.0.0.1', r));

// escolhe uma porta livre (evita servidor zumbi de execução anterior)
import net from 'node:net';
async function freePort(start) {
  for (let p = start; p < start + 20; p++) {
    const ok = await new Promise((resolve) => {
      const s = net.createServer();
      s.once('error', () => resolve(false));
      s.once('listening', () => s.close(() => resolve(true)));
      s.listen(p, '127.0.0.1');
    });
    if (ok) return p;
  }
  throw new Error('nenhuma porta livre a partir de ' + start);
}
const APP_PORT = await freePort(BASE_PORT_START);
const BASE = `http://127.0.0.1:${APP_PORT}`;
console.log(`porta de teste: ${APP_PORT}`);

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
        IMAGE_PROVIDER: 'pollinations',
        POLLINATIONS_BASE: `http://127.0.0.1:${DUMMY_PORT}/img`,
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

    // login/registro
    let r = await fetch(`${BASE}/api/auth/register`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: TAG, password: 'senha123', registerCode: 'teste-codigo' }),
    });
    if (!r.ok) {
        r = await fetch(`${BASE}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: TAG, password: 'senha123' }) });
    }
    cookie = (r.headers.getSetCookie() || []).map((c) => c.split(';')[0]).join('; ');
    check('registro/login', r.ok);

    // --- PWA ---
    r = await fetch(BASE + '/manifest.webmanifest');
    const man = await r.json().catch(() => ({}));
    check('manifest.webmanifest servido', r.ok && man.name && man.start_url === '/');
    r = await fetch(BASE + '/sw.js');
    const swText = await r.text();
    check('sw.js servido (application/javascript)', r.ok && (r.headers.get('Content-Type') || '').includes('javascript') && swText.includes('caches'));
    const html = await (await fetch(BASE + '/')).text();
    check('página referencia manifest e sw', html.includes('manifest.webmanifest') && html.includes("register('/sw.js')"));

    // --- status do chat ---
    r = await api('/api/chat/status');
    const st = await r.json().catch(() => ({}));
    check('chat/status com cadeia', r.ok && Array.isArray(st.providers) && st.providers.includes('nvidia'), (st.providers || []).join(','));

    // --- personagem + conversa + mensagem com palavra única ---
    r = await api('/api/characters', { method: 'POST', body: JSON.stringify({ name: 'Ftest ' + TAG, genre: 'Teste', era: 'Agora', persona: 'p', scenario: 's', greeting: 'oi' }) });
    const ch = await r.json();
    r = await api('/api/conversations', { method: 'POST', body: JSON.stringify({ characterId: ch.id }) });
    const conv = await r.json();
    const convId = conv.id;
    // mensagem do usuário com a palavra única (via envio direto ao banco não dá:
    // usamos o fluxo de chat? mais simples: insere via API de mensagens? POST /messages é SSE.
    // Como o teste só precisa de conteúdo para a busca, insere direto no banco:
    const db = new DatabaseSync(path.join(ROOT, 'data', 'trama.db'));
    db.prepare("INSERT INTO messages (conversation_id, role, content) VALUES (?, 'user', ?)").run(convId, `minha cena tem ${PALAVRA} escondido`);
    db.close();

    // --- busca profunda ---
    r = await api('/api/conversations/search?q=' + PALAVRA);
    const sr = await r.json().catch(() => ({}));
    check('busca profunda acha a mensagem', r.ok && (sr.results || []).some((x) => x.conversation_id === convId && x.snippet.includes(PALAVRA)), `${(sr.results || []).length} resultado(s)`);
    r = await api('/api/conversations/search?q=zz'); // < 3 chars? q tem 2 -> aceita; testa vazio
    const sr2 = await r.json().catch(() => ({}));
    check('busca com q curto não quebra', r.ok && Array.isArray(sr2.results));

    // --- foto de cena ---
    r = await api(`/api/conversations/${convId}/scene-photo`, { method: 'POST', body: JSON.stringify({ caption: 'pôr do sol na torre' }) });
    const sp = await r.json().catch(() => ({}));
    const sceneOk = r.ok && sp.message_id && typeof sp.image === 'string' && sp.image.startsWith('/covers/');
    check('foto de cena gerada e salva como mensagem', sceneOk, `msg=${sp.message_id} img=${sp.image}`);
    if (sceneOk) {
        const ir = await fetch(BASE + sp.image);
        check('arquivo da foto acessível via /covers', ir.ok && (await ir.arrayBuffer()).byteLength > 0);
    }

    // --- pontos de save ---
    // checkpoint marca a última mensagem atual (a da foto de cena)
    r = await api(`/api/conversations/${convId}/checkpoints`, { method: 'POST', body: JSON.stringify({ label: 'marco de teste' }) });
    const cp = await r.json().catch(() => ({}));
    check('checkpoint criado', r.ok && cp.id > 0, `id=${cp.id}`);
    // mensagem depois do ponto — o restore deve apagá-la
    const db2 = new DatabaseSync(path.join(ROOT, 'data', 'trama.db'));
    db2.prepare("INSERT INTO messages (conversation_id, role, content) VALUES (?, 'assistant', ?)").run(convId, 'mensagem posterior ao ponto');
    db2.close();
    r = await api(`/api/conversations/${convId}/checkpoints/${cp.id}/restore`, { method: 'POST' });
    const rsBody = await r.json().catch(() => ({}));
    check('restore devolve ok', r.ok && rsBody.ok === true, JSON.stringify(rsBody));
    const db3 = new DatabaseSync(path.join(ROOT, 'data', 'trama.db'));
    const nPost = db3.prepare('SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ? AND id > ?').get(convId, cp.message_id).n;
    db3.close();
    check('mensagens posteriores removidas pelo restore', nPost === 0, `restantes=${nPost}`);
    r = await api(`/api/conversations/${convId}/checkpoints`);
    const ck = await r.json().catch(() => ({}));
    check('listagem de checkpoints', r.ok && (ck.checkpoints || []).some((x) => x.id === cp.id));
    r = await api(`/api/conversations/${convId}/checkpoints/${cp.id}`, { method: 'DELETE' });
    check('checkpoint removido', r.ok);

    // --- uso admin ---
    const db4 = new DatabaseSync(path.join(ROOT, 'data', 'trama.db'));
    db4.prepare('UPDATE users SET role = ? WHERE username = ?').run('admin', TAG);
    db4.close();
    r = await api('/api/admin/usage');
    const us = await r.json().catch(() => ({}));
    check('admin/usage com totais', r.ok && us.totals && typeof us.totals.tokens !== 'undefined' && Array.isArray(us.by_char));

    // --- página admin serve a seção de uso ---
    const adminHtml = await (await fetch(BASE + '/admin')).text();
    check('admin.html tem seção de uso', adminHtml.includes('Uso de tokens') && adminHtml.includes('/api/admin/usage'));
} finally {
    const db = new DatabaseSync(path.join(ROOT, 'data', 'trama.db'));
    db.prepare('DELETE FROM checkpoints WHERE conversation_id IN (SELECT id FROM conversations WHERE user_id IN (SELECT id FROM users WHERE username = ?))').run(TAG);
    db.prepare('DELETE FROM characters WHERE name LIKE ?').run('%' + TAG);
    db.prepare('DELETE FROM conversations WHERE user_id IN (SELECT id FROM users WHERE username = ?)').run(TAG);
    db.prepare('DELETE FROM users WHERE username = ?').run(TAG);
    db.close();
    app.kill();
    dummy.close();
    if (fails && appErrors.length) console.error('[stderr do servidor app]\n' + appErrors.slice(-8).join(''));
}
console.log(fails ? '\nFALHOU' : '\nTUDO VERDE');
process.exit(fails ? 1 : 0);