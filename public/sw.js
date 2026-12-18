'use strict';
/**
 * Service worker do Trama (PWA).
 * Estratégia: rede primeiro para páginas e API (conteúdo vivo), com cache
 * de reserva para funcionar quando o servidor está fora do ar por instantes.
 * Imagens de capa e ícones: cache primeiro (raramente mudam, economiza dados).
 */
const CACHE = 'trama-v2';
const STATICOS = ['/manifest.webmanifest', '/icon-512.jpg'];

self.addEventListener('install', (e) => {
  // allSettled: se um estático estiver faltando no servidor (404), o
  // pre-cache NÃO pode matar a instalação do service worker.
  e.waitUntil(
    caches.open(CACHE)
      .then((c) => Promise.allSettled(STATICOS.map((u) => c.add(u))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // API e páginas: rede primeiro, cache como reserva.
  if (url.pathname.startsWith('/api/') || url.pathname === '/' || url.pathname === '/admin') {
    e.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => caches.match(req))
    );
    return;
  }

  // Imagens e estáticos: cache primeiro.
  e.respondWith(
    caches.match(req).then((hit) => {
      if (hit) return hit;
      return fetch(req).then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
        }
        return res;
      });
    })
  );
});