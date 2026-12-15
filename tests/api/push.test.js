// Powiadomienia push: klucz VAPID, subskrypcje, wysyłka i /api/push/pending.
//
// Backend przyjmuje tylko endpointy https, więc fałszywa usługa push działa
// po https z certyfikatem testowym (fixtures/), któremu backend ufa przez
// NODE_EXTRA_CA_CERTS (Node) i SSL_CERT_FILE (Go) — to zwykłe zmienne
// środowiskowe, bez haków w kodzie serwera.

'use strict';

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { startServer, req, login, startFakePush, fakeSubKeys } = require('./helpers');

// Klucz publiczny P-256 w postaci surowej (65 bajtów, 0x04||x||y) -> KeyObject.
function rawToKey(b64) {
  const raw = Buffer.from(b64, 'base64url');
  return crypto.createPublicKey({
    key: { kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33, 65).toString('base64url') },
    format: 'jwk',
  });
}

// Rozbiór i weryfikacja nagłówka `Authorization: vapid t=<JWT>, k=<klucz>`.
function checkVapid(header, { key, aud, sub }) {
  const m = /^vapid t=([^,\s]+),\s*k=([A-Za-z0-9_-]+)$/.exec(header || '');
  assert.ok(m, 'zly naglowek Authorization: ' + header);
  const [, jwt, k] = m;
  assert.equal(k, key, 'k= to nie klucz z /api/push/key');
  const [h, p, s] = jwt.split('.');
  const head = JSON.parse(Buffer.from(h, 'base64url'));
  assert.equal(head.alg, 'ES256');
  const payload = JSON.parse(Buffer.from(p, 'base64url'));
  assert.equal(payload.aud, aud);
  const now = Math.floor(Date.now() / 1000);
  assert.ok(payload.exp > now && payload.exp <= now + 24 * 3600, 'exp poza (teraz, teraz+24h]: ' + payload.exp);
  if (sub) assert.equal(payload.sub, sub);
  else assert.match(payload.sub, /^(https:|mailto:)/);
  // JWS wymaga podpisu r||s (64 bajty), nie DER — inaczej FCM odrzuca.
  const sig = Buffer.from(s, 'base64url');
  assert.equal(sig.length, 64, 'podpis nie jest w postaci r||s');
  const okSig = crypto.verify('sha256', Buffer.from(h + '.' + p), { key: rawToKey(k), dsaEncoding: 'ieee-p1363' }, sig);
  assert.ok(okSig, 'podpis JWT nie weryfikuje sie kluczem publicznym');
}

describe('klucz VAPID', () => {
  let srv;
  let token;
  before(async () => { srv = await startServer(); token = await login(srv); });
  after(async () => { await srv.cleanup(); });

  // Przeglądarka potrzebuje 65-bajtowego punktu P-256 w base64url
  // (applicationServerKey).
  test('/api/push/key zwraca 65-bajtowy klucz P-256', async () => {
    const r = await req(srv, '/api/push/key', { token });
    assert.equal(r.status, 200);
    const raw = Buffer.from(r.json.key, 'base64url');
    assert.equal(raw.length, 65);
    assert.equal(raw[0], 4);
    rawToKey(r.json.key); // rzuca, gdy punkt nie leży na krzywej
  });

  // Inny klucz po restarcie = wszystkie telefony przestają dostawać powiadomienia.
  test('klucz jest ten sam po restarcie (siedzi w bazie)', async () => {
    const before1 = (await req(srv, '/api/push/key', { token })).json.key;
    await srv.restart();
    const after1 = (await req(srv, '/api/push/key', { token })).json.key;
    assert.equal(after1, before1);
  });
});

describe('klucze VAPID ze zmiennych', () => {
  test('VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY mają pierwszeństwo', async () => {
    const pair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const jwk = pair.publicKey.export({ format: 'jwk' });
    const pub = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]).toString('base64url');
    const priv = pair.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url');
    const push = await startFakePush();
    const srv = await startServer({ env: { VAPID_PUBLIC_KEY: pub, VAPID_PRIVATE_KEY: priv } });
    try {
      const token = await login(srv);
      assert.equal((await req(srv, '/api/push/key', { token })).json.key, pub);
      const endpoint = push.endpoint('env');
      await req(srv, '/api/push/subscribe', { token, body: { endpoint, keys: fakeSubKeys() } });
      const r = await req(srv, '/api/push/test', { token, body: { endpoint } });
      assert.equal(r.json.sent, 1);
      checkVapid(push.to('env')[0].headers.authorization, { key: pub, aud: push.origin });
    } finally {
      await srv.cleanup();
      await push.close();
    }
  });
});

describe('subskrypcje i wysyłka', () => {
  let srv;
  let token;
  let push;
  let key;
  const APP_URL = 'https://dzienniczek.example.org/';
  before(async () => {
    push = await startFakePush();
    srv = await startServer({ env: { APP_URL } });
    token = await login(srv);
    key = (await req(srv, '/api/push/key', { token })).json.key;
  });
  after(async () => { await srv.cleanup(); await push.close(); });

  const subscribe = (endpoint, keys = fakeSubKeys()) =>
    req(srv, '/api/push/subscribe', { token, body: { endpoint, expirationTime: null, keys } });
  const pushTest = (endpoint) =>
    req(srv, '/api/push/test', { token, body: endpoint ? { endpoint } : {} });

  test('zapis subskrypcji w formacie PushSubscription.toJSON()', async () => {
    const r = await subscribe(push.endpoint('a'));
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
  });

  // Push bez treści: same nagłówki VAPID i TTL, puste ciało (README).
  test('push testowy: nagłówki VAPID i TTL, puste ciało', async () => {
    const r = await pushTest(push.endpoint('a'));
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { sent: 1, failed: 0, gone: 0 });
    const got = push.to('a');
    assert.equal(got.length, 1);
    assert.equal(got[0].method, 'POST');
    assert.equal(got[0].body.length, 0, 'push ma niepuste cialo');
    assert.ok(Number(got[0].headers.ttl) > 0, 'brak TTL: ' + got[0].headers.ttl);
    assert.equal(got[0].headers['content-encoding'], undefined, 'push bez tresci nie ma Content-Encoding');
    checkVapid(got[0].headers.authorization, { key, aud: push.origin, sub: APP_URL.trim() });
  });

  // Ponowny zapis tej samej subskrypcji nie robi duplikatu.
  test('podwójny zapis tego samego endpointu = jedna subskrypcja', async () => {
    await subscribe(push.endpoint('dup'));
    await subscribe(push.endpoint('dup'));
    const before1 = push.to('dup').length;
    await pushTest();
    assert.equal(push.to('dup').length, before1 + 1);
  });

  // Push testowy z endpointem budzi tylko ten telefon, bez endpointu — wszystkie.
  test('push testowy z endpointem trafia tylko do niego', async () => {
    await subscribe(push.endpoint('b'));
    const a0 = push.to('a').length;
    const b0 = push.to('b').length;
    await pushTest(push.endpoint('b'));
    assert.equal(push.to('a').length, a0);
    assert.equal(push.to('b').length, b0 + 1);
  });

  test('wypisanie: kolejne pushe już nie trafiają', async () => {
    await subscribe(push.endpoint('c'));
    const r = await req(srv, '/api/push/unsubscribe', { token, body: { endpoint: push.endpoint('c') } });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    await pushTest();
    assert.equal(push.to('c').length, 0);
  });

  // 404/410 od usługi = martwa subskrypcja, kasowana. Inny błąd jej nie kasuje.
  test('410 kasuje subskrypcję, 500 nie', async () => {
    push.statusFor.set('/push/gone', 410);
    push.statusFor.set('/push/flaky', 500);
    await subscribe(push.endpoint('gone'));
    await subscribe(push.endpoint('flaky'));
    assert.deepEqual((await pushTest(push.endpoint('gone'))).json, { sent: 0, failed: 0, gone: 1 });
    assert.deepEqual((await pushTest(push.endpoint('flaky'))).json, { sent: 0, failed: 1, gone: 0 });
    const g0 = push.to('gone').length;
    const f0 = push.to('flaky').length;
    await pushTest();
    assert.equal(push.to('gone').length, g0, 'martwa subskrypcja dalej dostaje push');
    assert.equal(push.to('flaky').length, f0 + 1, 'subskrypcja po bledzie 500 zniknela');
  });

  test('złe subskrypcje są odrzucane (400)', async () => {
    const bad = [
      { endpoint: 'http://127.0.0.1:1/push/x', keys: fakeSubKeys() },
      { endpoint: 'nie-url', keys: fakeSubKeys() },
      { endpoint: 123 },
      { endpoint: push.endpoint('k'), keys: { p256dh: 'zle znaki!', auth: 'x' } },
      { endpoint: 'https://x.example/' + 'a'.repeat(1100) },
    ];
    for (const body of bad) {
      const r = await req(srv, '/api/push/subscribe', { token, body });
      assert.equal(r.status, 400, JSON.stringify(body).slice(0, 80));
    }
    const r = await req(srv, '/api/push/unsubscribe', { token, body: {} });
    assert.equal(r.status, 400);
  });

  // Service worker po pushu pyta o treść. Bez czekającego przypomnienia albo
  // z nieznanego adresu — neutralny komunikat, nigdy stara treść.
  test('/api/push/pending bez przypomnień zwraca neutralną treść', async () => {
    for (const body of [{ endpoint: push.endpoint('a') }, { endpoint: push.endpoint('nieznany') }, { endpoint: '' }, {}]) {
      const r = await req(srv, '/api/push/pending', { token, body });
      assert.equal(r.status, 200);
      assert.equal(r.json.pending, 0);
      assert.equal(typeof r.json.title, 'string');
      assert.ok(r.json.title && r.json.body, 'pusta tresc neutralna');
      assert.equal('medKey' in r.json, false);
    }
  });
});
