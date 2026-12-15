// Odporność na złe wejście: zły JSON, za duże ciało, zły Content-Type,
// nieznane ścieżki. Żadne z nich nie może wywrócić serwera ani dać 5xx.
// Dokładne komunikaty błędów nie są częścią umowy — tylko statusy i to,
// że odpowiedź błędu z /api/* to JSON z polem `error` tam, gdzie klient
// go czyta.

'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, req, rawRequest, login, mediaType, newId } = require('./helpers');

let srv;
let token;
before(async () => { srv = await startServer(); token = await login(srv); });
after(async () => { await srv.cleanup(); });

async function alive() {
  const r = await req(srv, '/api/health');
  assert.equal(r.status, 200, 'serwer przestal odpowiadac');
}

const JSON_POSTS = ['/api/sync', '/api/suggestions', '/api/push/subscribe', '/api/push/unsubscribe'];

test('zły JSON to 400 z polem error', async () => {
  for (const p of [...JSON_POSTS, '/api/login']) {
    const r = await req(srv, p, { token, method: 'POST', body: '{"a":', headers: { 'Content-Type': 'application/json' } });
    assert.equal(r.status, 400, p);
    assert.equal(mediaType(r), 'application/json', p);
    assert.equal(typeof r.json.error, 'string', p);
  }
  await alive();
});

// Klient zawsze wysyła application/json. Inny typ nie może dać 5xx;
// backend może go przyjąć albo odrzucić statusem 4xx (Node przyjmuje).
test('inny Content-Type nie wywraca serwera', async () => {
  for (const ct of ['text/plain', 'application/x-www-form-urlencoded', 'application/json; charset=utf-8']) {
    const r = await req(srv, '/api/sync', { token, method: 'POST', body: '{}', headers: { 'Content-Type': ct } });
    assert.ok(r.status === 200 || (r.status >= 400 && r.status < 500), ct + ': status ' + r.status);
    if (r.status === 200) assert.ok(Array.isArray(r.json.events), ct);
  }
  const charset = await req(srv, '/api/sync', { token, method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json; charset=utf-8' } });
  assert.equal(charset.status, 200, 'application/json z charset musi dzialac');
  await alive();
});

test('brak ciała w POST /api/sync to 400', async () => {
  const r = await req(srv, '/api/sync', { token, method: 'POST', headers: { 'Content-Type': 'application/json' } });
  assert.equal(r.status, 400);
  await alive();
});

// Za duże ciało: odrzucone (4xx albo zerwane połączenie), nic nie zapisane,
// serwer żyje dalej.
test('za duże ciało jest odrzucane', async () => {
  const id = newId();
  const pad = 'x'.repeat(1024 * 1024);
  const body = JSON.stringify({ changes: [{ id, start: Date.now() - 60000, type: 'nap' }], pad });
  const r = await rawRequest(srv, {
    method: 'POST',
    path: '/api/sync',
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), Cookie: 'ld_auth=' + token },
    body,
  });
  if (!r.error) assert.ok(r.status >= 400 && r.status < 500, 'status ' + r.status);
  await alive();
  const d = await req(srv, '/api/sync', { token, body: {} });
  assert.equal(d.json.events.find((e) => e.id === id), undefined, 'zapisano wpis z za duzego ciala');
});

// Nieznana ścieżka /api/...: bez sesji 401 (nic nie zdradzamy), z sesją 404 JSON.
test('nieznana ścieżka /api/...', async () => {
  const anon = await req(srv, '/api/nie-ma-takiego');
  assert.equal(anon.status, 401);
  const r = await req(srv, '/api/nie-ma-takiego', { token });
  assert.equal(r.status, 404);
  assert.equal(mediaType(r), 'application/json');
  assert.equal(typeof r.json.error, 'string');
  const wrongMethod = await req(srv, '/api/push/key', { token, method: 'POST', body: {} });
  assert.ok(wrongMethod.status >= 400 && wrongMethod.status < 500, 'POST /api/push/key: ' + wrongMethod.status);
});

test('zepsute kodowanie procentowe w ścieżce to 4xx', async () => {
  const r = await rawRequest(srv, { path: '/%E0%A4%A' });
  if (!r.error) assert.ok(r.status >= 400 && r.status < 500, 'status ' + r.status);
  await alive();
});

// Klucz prywatny VAPID nie wychodzi żadną odpowiedzią.
test('odpowiedzi API mają Content-Type JSON i nie zdradzają klucza prywatnego', async () => {
  const key = await req(srv, '/api/push/key', { token });
  assert.equal(mediaType(key), 'application/json');
  assert.deepEqual(Object.keys(key.json), ['key']);
  const s = await req(srv, '/api/sync', { token, body: {} });
  assert.equal(mediaType(s), 'application/json');
  assert.doesNotMatch(s.text, /private|BEGIN/i);
});
