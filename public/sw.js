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

/* ---------- powiadomienia ----------

   Serwer wysyła push BEZ treści (świadoma decyzja — patrz README), więc
   zdarzenie `push` nie ma czego rozpakowywać. Na etapie 1 pokazujemy stały,
   neutralny tekst: chodzi o potwierdzenie, że cały tor działa. Treść
   zależną od przypomnienia dołoży etap 2 — wtedy service worker dopyta
   serwer zwykłym `fetch` do /api.

   Przeglądarka WYMAGA, żeby każdy odebrany push pokazał powiadomienie —
   milczące odebranie kończy się systemowym „ta strona działa w tle”
   i po kilku razach odebraniem zgody. Dlatego pokazujemy je zawsze. */

const NOTIF_TAG = 'sen-push';

self.addEventListener('push', (e) => {
  e.waitUntil(
    self.registration.showNotification('Dzienniczek', {
      body: 'Masz powiadomienie z Dzienniczka.',
      icon: './icon-192-v2.png',
      badge: './icon-192-v2.png',
      // Jeden tag: kilka sygnałów pod rząd nie zasypie ekranu blokady
      // stosem identycznych powiadomień.
      tag: NOTIF_TAG,
      renotify: true,
    })
  );
});

/* Kliknięcie ma przywołać okno apki, jeśli gdzieś już jest otwarte —
   otwieranie drugiej karty obok istniejącej byłoby irytujące. Dopiero gdy
   nie ma żadnej, otwieramy nową pod zakresem service workera. */
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil((async () => {
    const scope = self.registration.scope;
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of all) {
      if (c.url.startsWith(scope) && 'focus' in c) return c.focus();
    }
    return self.clients.openWindow(scope);
  })());
});
