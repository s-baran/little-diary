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

// Za duże ciało (limit 256 KB): 413 z JSON-em `{error}` i `Connection: close`,
// a dopiero potem zamknięcie połączenia — klient ma dostać odpowiedź, a nie
// zerwane połączenie. Nic nie zapisane, serwer żyje dalej.
function bigRequest(p, body, extraHeaders = {}, chunked = false) {
  const headers = { 'Content-Type': 'application/json', ...extraHeaders };
  if (!chunked) headers['Content-Length'] = Buffer.byteLength(body);
  return rawRequest(srv, { method: 'POST', path: p, headers, body });
}

function assert413(r, label) {
  assert.ok(!r.error, label + ': zerwane polaczenie zamiast 413 (' + (r.error && r.error.code) + ')');
  assert.equal(r.status, 413, label);
  assert.match(r.headers['content-type'] || '', /^application\/json/, label);
  assert.equal(typeof JSON.parse(r.text).error, 'string', label);
  assert.equal((r.headers.connection || '').toLowerCase(), 'close', label);
}

test('za duże ciało to 413, nic nie zapisane', async () => {
  const id = newId();
  const pad = 'x'.repeat(1024 * 1024);
  const body = JSON.stringify({ changes: [{ id, start: Date.now() - 60000, type: 'nap' }], pad });
  assert413(await bigRequest('/api/sync', body, { Cookie: 'ld_auth=' + token }), '/api/sync');
  await alive();
  const d = await req(srv, '/api/sync', { token, body: {} });
  assert.equal(d.json.events.find((e) => e.id === id), undefined, 'zapisano wpis z za duzego ciala');
});

test('413 także bez Content-Length (chunked)', async () => {
  const id = newId();
  const body = JSON.stringify({ changes: [{ id, start: Date.now() - 60000, type: 'nap' }], pad: 'x'.repeat(600 * 1024) });
  assert413(await bigRequest('/api/sync', body, { Cookie: 'ld_auth=' + token }, true), '/api/sync chunked');
  await alive();
  const d = await req(srv, '/api/sync', { token, body: {} });
  assert.equal(d.json.events.find((e) => e.id === id), undefined, 'zapisano wpis z za duzego ciala');
});

test('413 na logowaniu i bez sesji', async () => {
  const body = JSON.stringify({ password: 'x'.repeat(300 * 1024) });
  assert413(await bigRequest('/api/login', body), '/api/login');
  assert413(await bigRequest('/api/login', body, {}, true), '/api/login chunked');
  assert413(await bigRequest('/api/sync', JSON.stringify({ pad: 'x'.repeat(300 * 1024) })), '/api/sync bez sesji');
  await alive();
  // Po 413 zwykłe logowanie działa (za duże ciało nie liczy się jako zła próba hasła).
  assert.equal((await login(srv)).length > 0, true);
});

test('ciało tuż pod limitem 256 KB jest przyjmowane', async () => {
  const body = JSON.stringify({ pad: 'x'.repeat(250 * 1024) });
  const r = await bigRequest('/api/sync', body, { Cookie: 'ld_auth=' + token });
  assert.ok(!r.error, 'zerwane polaczenie');
  assert.equal(r.status, 200);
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

// Te zadania wywracaly kiedys caly proces Node (wyjatek poza try).
// Logowanie i sciezka z NUL nie wymagaja sesji - kazdy moglby polozyc instancje.
// Cialo zadania do /api/* musi byc obiektem JSON.
test('ciało null to 400, także bez logowania', async () => {
  const r = await req(srv, '/api/login', { method: 'POST', body: 'null', headers: { 'Content-Type': 'application/json' } });
  assert.equal(r.status, 400);
  assert.equal(typeof r.json.error, 'string');
  await alive();
  for (const p of JSON_POSTS) {
    for (const body of ['null', '[]', '5', '"x"']) {
      const r2 = await req(srv, p, { token, method: 'POST', body, headers: { 'Content-Type': 'application/json' } });
      assert.equal(r2.status, 400, p + ' ' + body);
      assert.equal(typeof r2.json.error, 'string', p + ' ' + body);
    }
  }
  await alive();
});

test('bajt NUL w ścieżce to 4xx, nie awaria', async () => {
  for (const p of ['/%00', '/app.js%00', '/%00.html']) {
    const r = await rawRequest(srv, { path: p });
    assert.ok(r.status >= 400 && r.status < 500, p + ': status ' + r.status);
  }
  await alive();
});

test('child, który nie jest tekstem, to 400', async () => {
  for (const child of [true, 12, ['ab'], { a: 1 }]) {
    const r = await req(srv, '/api/suggestions', { token, method: 'POST', body: { child, ops: [] } });
    assert.equal(r.status, 400, JSON.stringify(child));
    const s = await req(srv, '/api/sync', { token, method: 'POST', body: {
      changes: [{ id: newId(), type: 'sleep', start: Date.now() - 3600e3, end: Date.now(), child }],
    } });
    assert.equal(s.status, 400, 'sync ' + JSON.stringify(child));
  }
  await alive();
});
