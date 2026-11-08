/* Cel service workera: apka ma się otworzyć i pokazać ostatni znany stan
   nawet bez zasięgu. Zapisy i tak kolejkuje app.js w localStorage. */

const CACHE = 'sen-v2';
const SHELL = ['./', './index.html', './app.js', './style.css', './manifest.webmanifest', './icon-192-v2.png', './icon-512-v2.png', './icon-180-v2.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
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
  // /api/* nigdy nie idzie do cache — nieaktualny stan snu jest gorszy niż błąd.
  if (url.pathname.includes('/api/')) return;

  // Network-first: świeża wersja apki wygrywa, cache jest siatką bezpieczeństwa.
  e.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(req).then((hit) => hit || caches.match('./index.html')))
  );
});
