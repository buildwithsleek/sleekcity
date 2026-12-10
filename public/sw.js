// Sleek City service worker: makes repeat visits fast and lets the game open offline (single-player).
// Static files: network-first for the page (so updates arrive), cache-first for the big, rarely changing three.js file.
// API / WebSocket traffic is never touched.
const V = 'sleek-v2';
const CORE = ['./', 'vendor/three.min.js', 'manifest.json', 'icon.svg', 'icon-192.png'];
self.addEventListener('install', e => { e.waitUntil(caches.open(V).then(c => c.addAll(CORE)).catch(() => {}).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== V).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', e => {
  const r = e.request, u = new URL(r.url);
  if (r.method !== 'GET' || u.origin !== location.origin || u.pathname.startsWith('/api/') || u.pathname.startsWith('/ws/')) return;
  if (u.pathname.endsWith('/vendor/three.min.js')) { e.respondWith(caches.match(r).then(h => h || fetch(r).then(n => { const c = n.clone(); caches.open(V).then(x => x.put(r, c)); return n; }))); return; }
  e.respondWith(fetch(r).then(n => { if (n.ok) { const c = n.clone(); caches.open(V).then(x => x.put(r, c)); } return n; }).catch(() => caches.match(r).then(h => h || caches.match('./'))));
});
