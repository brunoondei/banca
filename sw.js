// Banca: guarda o app para funcionar offline e as capas das revistas.
const SHELL = 'banca-shell-v1';
const COVERS = 'banca-covers-v1';
const FILES = [
  './', 'index.html', 'app.js', 'config.js', 'manifest.webmanifest',
  'icon-192.png', 'icon-512.png', 'apple-touch-icon.png',
  'pdfjs/pdf.min.mjs', 'pdfjs/pdf.worker.min.mjs'
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(SHELL).then(c => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== SHELL && k !== COVERS) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET') return;

  // capas: /cover/<id>?src=<link do Drive>
  const m = url.origin === location.origin && url.pathname.match(/\/cover\/([^/]+)$/);
  if (m) { e.respondWith(cover(m[1], url.searchParams.get('src'))); return; }

  if (url.origin !== location.origin) return;

  // app: responde do cache na hora e atualiza por trás (funciona offline)
  e.respondWith((async () => {
    const cache = await caches.open(SHELL);
    const hit = await cache.match(e.request, { ignoreSearch: true });
    const net = fetch(e.request).then(r => { if (r.ok) cache.put(e.request, r.clone()); return r; }).catch(() => null);
    if (hit) { e.waitUntil(net); return hit; }
    const r = await net;
    return r || new Response('Offline', { status: 503 });
  })());
});

async function cover(id, src) {
  const cache = await caches.open(COVERS);
  const key = new Request(new URL('cover/' + id, self.registration.scope).href);
  const hit = await cache.match(key);
  if (hit) return hit;
  if (!src || !/^https:\/\/[a-z0-9.-]*(googleusercontent|google)\.com\//.test(src)) return new Response('', { status: 404 });
  try {
    const r = await fetch(src, { mode: 'no-cors', credentials: 'include' });
    await cache.put(key, r.clone());
    return r;
  } catch { return new Response('', { status: 404 }); }
}
