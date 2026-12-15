/* Dzienniczek - service worker caching the app shell for offline use.
   Copyright (C) 2026 Szymon Baran

   This program is free software: you can redistribute it and/or modify it
   under the terms of the GNU Affero General Public License as published by
   the Free Software Foundation, either version 3 of the License, or (at your
   option) any later version. See <https://www.gnu.org/licenses/>. */

/* Cel service workera: apka ma się otworzyć i pokazać ostatni znany stan
   nawet bez zasięgu. Zapisy i tak kolejkuje app.js w localStorage. */

const CACHE = 'little-diary-v3';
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
        // `no-store` to prośba serwera, żeby odpowiedzi nigdzie nie
        // zapisywać (np. strony konta z adresami e-mail za reverse proxy).
        const noStore = /no-store/i.test(res && res.headers.get('Cache-Control') || '');
        if (res && res.ok && !noStore) {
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
   zdarzenie `push` nie ma czego rozpakowywać. Co pokazać, service worker
   DOPYTUJE serwer zwykłym `fetch` do `/api/push/pending` — już po
   zalogowanej sesji, bo ciasteczko leci z żądaniem same-origin.

   Pytamy o SIEBIE: `pushManager.getSubscription()` daje adres tej
   subskrypcji, a serwer po nim rozpoznaje urządzenie.

   Przeglądarka WYMAGA, żeby każdy odebrany push pokazał powiadomienie —
   milczące odebranie kończy się systemowym „ta strona działa w tle”
   i po kilku razach odebraniem zgody. Dlatego pokazujemy je ZAWSZE, a gdy
   dopytanie się nie udało (brak sieci, wygasła sesja) albo nic nie czeka
   (push testowy), pokazujemy neutralny komunikat — nigdy treści sprzed
   godziny, bo „Floxal 8:00” wieczorem byłoby po prostu kłamstwem. */

const NOTIF_TAG = 'little-diary-push';
const NEUTRAL = { title: 'Dzienniczek', body: 'Powiadomienie z Dzienniczka.' };

async function askServer() {
  const sub = await self.registration.pushManager.getSubscription();
  const res = await fetch(new URL('api/push/pending', self.registration.scope), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify({ endpoint: sub ? sub.endpoint : '' }),
  });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.json();
}

self.addEventListener('push', (e) => {
  e.waitUntil((async () => {
    let note = NEUTRAL;
    try {
      const got = await askServer();
      if (got && got.title && got.body) note = got;
    } catch (err) {
      // Bez sieci nie ma skąd wziąć treści — zostaje neutralna.
    }
    await self.registration.showNotification(note.title, {
      body: note.body,
      icon: './icon-192-v2.png',
      badge: './icon-192-v2.png',
      // Jeden tag: kilka sygnałów pod rząd nie zasypie ekranu blokady
      // stosem identycznych powiadomień. Serwer i tak składa kilka
      // przypomnień z tej samej minuty w jedną treść.
      tag: NOTIF_TAG,
      renotify: true,
      // Trafia do `notificationclick` — stąd wiadomo, który lek otworzyć.
      data: { child: note.child || '', medKey: note.medKey || '' },
    });
  })());
});

/* Kliknięcie ma przywołać okno apki, jeśli gdzieś już jest otwarte —
   otwieranie drugiej karty obok istniejącej byłoby irytujące. Dopiero gdy
   nie ma żadnej, otwieramy nową pod zakresem service workera.

   Gdy wiemy, o który lek chodziło, dokładamy go do adresu (`?med=`) —
   apka otwiera wtedy od razu panel szczegółów tego leku. Otwartemu już
   oknu mówimy to samo wiadomością, bo przeładowanie go zabrałoby
   użytkownikowi to, co miał na ekranie. */
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const d = e.notification.data || {};
  e.waitUntil((async () => {
    const scope = self.registration.scope;
    const target = d.medKey
      ? scope + '?med=' + encodeURIComponent(d.medKey) + '&child=' + encodeURIComponent(d.child || '')
      : scope;
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of all) {
      if (!c.url.startsWith(scope)) continue;
      if (d.medKey && 'postMessage' in c) {
        c.postMessage({ type: 'open-med', medKey: d.medKey, child: d.child || '' });
      }
      if ('focus' in c) return c.focus();
    }
    return self.clients.openWindow(target);
  })());
});
