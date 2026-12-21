'use strict';
// Service worker ArbiScan : l'interface s'ouvre instantanément (même si Render se réveille) ; les données ne sont jamais mises en cache.
const V = 'arbiscan-shell-v1';
const SHELL = ['/', '/app.css', '/app.js', '/manifest.webmanifest', '/icon.svg', '/icon-192.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(V).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== V).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

// Réseau d'abord (toujours la dernière version déployée), repli sur le cache si le serveur tarde ou est injoignable
function networkFirst(req) {
  const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error('lent')), 3500));
  const net = fetch(req).then((res) => {
    if (res.ok) { const copy = res.clone(); caches.open(V).then((c) => c.put(req, copy)); }
    return res;
  });
  return Promise.race([net, timeout]).catch(() =>
    caches.match(req).then((r) => r || (req.mode === 'navigate' ? caches.match('/') : null) || net.catch(() => Response.error())));
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname === '/health') return; // données : jamais en cache
  e.respondWith(networkFirst(req));
});
