// Zdrowie serwera i serwowanie plików frontendu z web/.

'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startServer, req, rawRequest, mediaType, WEB_DIR } = require('./helpers');

let srv;
before(async () => { srv = await startServer(); });
after(async () => { await srv.cleanup(); });

// Healthcheck kontenera (Dockerfile) i harness pytają /api/health bez logowania.
test('/api/health odpowiada 200 {ok:true} bez logowania', async () => {
  const r = await req(srv, '/api/health');
  assert.equal(r.status, 200);
  assert.equal(mediaType(r), 'application/json');
  assert.equal(r.json.ok, true);
});

// Powłoka apki: przeglądarka musi dostać właściwe typy MIME (service worker
// i manifest nie zadziałają z błędnym typem) i dokładnie pliki z web/.
test('serwuje pliki z web/ z poprawnymi typami MIME i treścią', async () => {
  const cases = [
    ['/', 'index.html', ['text/html']],
    ['/index.html', 'index.html', ['text/html']],
    ['/app.js', 'app.js', ['text/javascript', 'application/javascript']],
    ['/sw.js', 'sw.js', ['text/javascript', 'application/javascript']],
    ['/style.css', 'style.css', ['text/css']],
    ['/manifest.webmanifest', 'manifest.webmanifest', ['application/manifest+json']],
    ['/icon-192-v2.png', 'icon-192-v2.png', ['image/png']],
  ];
  for (const [url, file, types] of cases) {
    const r = await req(srv, url);
    assert.equal(r.status, 200, url);
    assert.ok(types.includes(mediaType(r)), url + ' ma typ ' + mediaType(r));
    assert.ok(r.buf.equals(fs.readFileSync(path.join(WEB_DIR, file))), url + ': inna tresc niz w web/');
  }
});

// Kod musi być rewalidowany przy każdym wejściu (inaczej poprawka nie dochodzi
// na telefon), a obrazki mogą siedzieć w cache długo.
test('Cache-Control: no-cache dla kodu, długi cache dla obrazków', async () => {
  for (const url of ['/', '/app.js', '/sw.js', '/style.css', '/manifest.webmanifest']) {
    const r = await req(srv, url);
    assert.match(r.headers.get('cache-control') || '', /no-cache/, url);
  }
  const png = await req(srv, '/icon-192-v2.png');
  const m = /max-age=(\d+)/.exec(png.headers.get('cache-control') || '');
  assert.ok(m && Number(m[1]) >= 86400, 'png bez dlugiego cache: ' + png.headers.get('cache-control'));
});

// Rewalidacja z no-cache ma być tania: ETag i 304 bez treści.
test('ETag i If-None-Match dają 304', async () => {
  const r = await req(srv, '/app.js');
  const etag = r.headers.get('etag');
  assert.ok(etag, 'brak ETag');
  const again = await req(srv, '/app.js', { headers: { 'If-None-Match': etag } });
  assert.equal(again.status, 304);
  assert.equal(again.buf.length, 0);
});

test('HEAD zwraca nagłówki bez treści', async () => {
  const r = await rawRequest(srv, { method: 'HEAD', path: '/app.js' });
  assert.equal(r.status, 200);
  assert.equal(r.text, '');
});

test('nieistniejący plik to 404', async () => {
  const r = await req(srv, '/nie-ma-takiego-pliku.js');
  assert.equal(r.status, 404);
});

// Statyczne pliki są tylko do odczytu.
test('POST na plik statyczny jest odrzucany (4xx)', async () => {
  const r = await req(srv, '/index.html', { method: 'POST', body: 'x' });
  assert.ok(r.status >= 400 && r.status < 500, 'status ' + r.status);
});

// Nic spoza web/ nie może wyciec: ani kod serwera, ani baza, ani pliki systemu.
test('brak path traversal poza web/', async () => {
  const paths = [
    '/../server/server.js',
    '/..%2fserver%2fserver.js',
    '/%2e%2e/server/server.js',
    '/%2e%2e%2fserver%2fserver.js',
    '/..%5cserver%5cserver.js',
    '/....//server/server.js',
    '/%2e%2e/%2e%2e/%2e%2e/%2e%2e/etc/passwd',
    '/..%2f..%2f..%2f..%2f..%2fetc%2fpasswd',
    '//etc/passwd',
  ];
  for (const p of paths) {
    const r = await rawRequest(srv, { path: p });
    if (r.error) continue; // zerwane połączenie też jest odmową
    assert.notEqual(r.status, 200, p + ' zwrocilo 200');
    assert.doesNotMatch(r.text, /createServer|root:x:0:0/, p + ' wycieklo');
  }
});
