/**
 * Logger estruturado do Trama.
 *
 * Mantém um ring buffer em memória (para a página de logs do admin) e
 * grava cada evento como uma linha JSON em data/logs/trama.log (persiste
 * entre reinícios e alimenta o systemd journal com as mesmas informações).
 *
 * Níveis: info | warn | error.  Categorias: server, auth, chat, memory,
 * cover, polish, admin, backup...
 *
 * Rotação simples: ao passar de MAX_FILE_BYTES o arquivo é renomeado para
 * trama.log.1 (substituindo o anterior) — o log nunca cresce sem limite.
 */
const fs = require('fs');
const path = require('path');

const LOG_DIR = path.join(__dirname, '..', 'data', 'logs');
const LOG_FILE = path.join(LOG_DIR, 'trama.log');
const MAX_RING = 500;          // eventos mantidos em memória
const MAX_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB antes de rotacionar

fs.mkdirSync(LOG_DIR, { recursive: true });

const ring = [];
let writesSinceCheck = 0;
let writeBroken = false;

function rotateIfNeeded() {
    if (++writesSinceCheck < 50) return; // checa o tamanho a cada 50 gravações
    writesSinceCheck = 0;
    try {
        const st = fs.statSync(LOG_FILE);
        if (st.size > MAX_FILE_BYTES) {
            fs.renameSync(LOG_FILE, LOG_FILE + '.1');
        }
    } catch { /* arquivo ainda não existe ou sem permissão */ }
}

function push(level, category, message, meta) {
    const entry = {
        ts: new Date().toISOString(),
        level,
        category,
        message: String(message === undefined ? '' : message),
    };
    if (meta !== undefined) entry.meta = meta;
    ring.push(entry);
    if (ring.length > MAX_RING) ring.shift();
    rotateIfNeeded();
    if (!writeBroken) {
        fs.appendFile(LOG_FILE, JSON.stringify(entry) + '\n', (err) => {
            if (err && !writeBroken) {
                writeBroken = true;
                console.warn('[logger] falha ao gravar arquivo de log:', err.message);
            }
        });
    }
    return entry;
}

const log = {
    info(category, message, meta) { return push('info', category, message, meta); },
    warn(category, message, meta) { return push('warn', category, message, meta); },
    error(category, message, meta) { return push('error', category, message, meta); },

    /** Últimos eventos (mais recentes primeiro), com filtros opcionais. */
    recent(limit = 200, filter = {}) {
        let out = ring;
        if (filter.level) out = out.filter((e) => e.level === filter.level);
        if (filter.category) out = out.filter((e) => e.category === filter.category);
        return out.slice(-Math.min(limit, MAX_RING)).reverse();
    },

    /** Estatísticas do ring buffer (contagem por nível). */
    stats() {
        const s = { total: ring.length, info: 0, warn: 0, error: 0 };
        for (const e of ring) s[e.level] = (s[e.level] || 0) + 1;
        return s;
    },

    /** Categorias presentes no ring buffer (para o filtro da interface). */
    categories() {
        return [...new Set(ring.map((e) => e.category))].sort();
    },

    logFile: LOG_FILE,
};

module.exports = log;