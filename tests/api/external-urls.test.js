// APP_LOGIN_URL i APP_ACCOUNT_URL — używa ich usługa z kontami (zewnętrzny
// panel logowania). Klient wstawia te adresy prosto do `location.href`, więc
// serwer przepuszcza tylko ścieżkę lokalną `/...` albo `https://...`.

'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, req, login } = require('./helpers');

async function withServer(env, fn) {
  const srv = await startServer({ env });
  try { await fn(srv); } finally { await srv.cleanup(); }
}

const VALID = ['/konto/zaloguj', 'https://konto.example.org/login?x=1'];
const INVALID = [
  '//evil.example.org/login',
  '/\\evil.example.org',
  'javascript:alert(1)',
  'JavaScript:alert(1)',
  'http://konto.example.org/login',
  'konto/zaloguj',
  'data:text/html,x',
];

describe('APP_LOGIN_URL', () => {
  // Przy 401 klient przechodzi na loginUrl zamiast pokazywać ekran hasła.
  for (const url of VALID) {
    test('poprawny adres ' + url + ' trafia do 401 i do wylogowania', () => withServer({ APP_LOGIN_URL: url }, async (srv) => {
      const r = await req(srv, '/api/sync', { body: {} });
      assert.equal(r.status, 401);
      assert.equal(r.json.loginUrl, url);
      assert.equal(typeof r.json.error, 'string');
      const out = await req(srv, '/api/logout', { method: 'POST' });
      assert.equal(out.status, 200);
      assert.equal(out.json.ok, true);
      assert.equal(out.json.loginUrl, url);
      // Zwykłe logowanie hasłem dalej działa — przez nie loguje panel kont.
      const token = await login(srv);
      assert.equal((await req(srv, '/api/sync', { token, body: {} })).status, 200);
    }));
  }

  test('spacje wokół adresu są obcinane', () => withServer({ APP_LOGIN_URL: '  /konto/zaloguj  ' }, async (srv) => {
    const r = await req(srv, '/api/sync', { body: {} });
    assert.equal(r.json.loginUrl, '/konto/zaloguj');
  }));

  // Zły adres jest ignorowany (apka wraca do własnego ekranu hasła), a nie
  // przekazywany klientowi — to chroni przed otwartym przekierowaniem i XSS.
  for (const url of INVALID) {
    test('odrzuca ' + url, () => withServer({ APP_LOGIN_URL: url }, async (srv) => {
      const r = await req(srv, '/api/sync', { body: {} });
      assert.equal(r.status, 401);
      assert.equal('loginUrl' in r.json, false, 'przepuszczony: ' + url);
      const out = await req(srv, '/api/logout', { method: 'POST' });
      assert.equal('loginUrl' in out.json, false);
    }));
  }
});

describe('APP_ACCOUNT_URL', () => {
  // Link „Konto i hasło” w Ustawieniach: pole accountUrl w odpowiedzi sync.
  test('bez zmiennej sync nie ma pola accountUrl', () => withServer({}, async (srv) => {
    const token = await login(srv);
    const r = await req(srv, '/api/sync', { token, body: {} });
    assert.equal('accountUrl' in r.json, false);
  }));

  for (const url of VALID) {
    test('poprawny adres ' + url + ' jest w sync', () => withServer({ APP_ACCOUNT_URL: url }, async (srv) => {
      const token = await login(srv);
      const r = await req(srv, '/api/sync', { token, body: {} });
      assert.equal(r.json.accountUrl, url);
    }));
  }

  for (const url of INVALID) {
    test('odrzuca ' + url, () => withServer({ APP_ACCOUNT_URL: url }, async (srv) => {
      const token = await login(srv);
      const r = await req(srv, '/api/sync', { token, body: {} });
      assert.equal(r.status, 200);
      assert.equal('accountUrl' in r.json, false, 'przepuszczony: ' + url);
    }));
  }
});
