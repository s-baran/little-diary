// Logowanie, ciasteczko sesji i wylogowanie.
// Format ciasteczka musi zostać bez zmian przy przejściu na Go: zalogowane
// telefony (także ze starym `sen_auth`) nie mogą zostać wylogowane.

'use strict';

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const {
  startServer, req, login, setCookies, cookieValue, forgeToken, PASSWORD, SECRET,
} = require('./helpers');

const DAY = 86400 * 1000;

describe('logowanie i ciasteczko', () => {
  let srv;
  before(async () => { srv = await startServer(); });
  after(async () => { await srv.cleanup(); });

  // Bez sesji żaden endpoint z danymi nie odpowiada — apka pokazuje ekran hasła.
  test('/api/* bez ciasteczka to 401 z polem error (bez loginUrl)', async () => {
    for (const [p, body] of [['/api/sync', {}], ['/api/push/key'], ['/api/suggestions?child=main']]) {
      const r = await req(srv, p, body ? { body } : {});
      assert.equal(r.status, 401, p);
      assert.equal(typeof r.json.error, 'string', p);
      assert.equal('loginUrl' in r.json, false, p);
    }
  });

  test('złe hasło to 401, brak hasła to 401, zły JSON to 400', async () => {
    const xff = { 'X-Forwarded-For': '10.0.0.1' };
    let r = await req(srv, '/api/login', { body: { password: 'zle' }, headers: xff });
    assert.equal(r.status, 401);
    assert.equal(setCookies(r).length, 0, 'zle haslo nie moze ustawic ciasteczka');
    r = await req(srv, '/api/login', { body: {}, headers: xff });
    assert.equal(r.status, 401);
    r = await req(srv, '/api/login', { body: '{nie json', headers: { ...xff, 'Content-Type': 'application/json' } });
    assert.equal(r.status, 400);
  });

  // Flagi chronią sesję (HttpOnly, Secure, SameSite), a 400 dni to świadoma
  // decyzja: logowanie o 3 w nocy byłoby gorsze niż długi token.
  test('poprawne hasło ustawia ld_auth z flagami i ważnością 400 dni', async () => {
    const r = await req(srv, '/api/login', { body: { password: PASSWORD } });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    const c = setCookies(r).find((s) => cookieValue(s, 'ld_auth'));
    assert.ok(c, 'brak ld_auth');
    const attrs = c.split(';').slice(1).map((s) => s.trim().toLowerCase());
    assert.ok(attrs.includes('httponly'), c);
    assert.ok(attrs.includes('secure'), c);
    assert.ok(attrs.includes('samesite=lax'), c);
    assert.ok(attrs.includes('path=/'), c);
    assert.ok(attrs.includes('max-age=' + 400 * 86400), c);
  });

  // Format tokenu: `<wygaśnięcie ms>.<HMAC-SHA256(wygaśnięcie, APP_SECRET) base64url>`.
  test('token ma format wygaśnięcie.HMAC i wygasa za ~400 dni', async () => {
    const token = await login(srv);
    const m = /^(\d+)\.([A-Za-z0-9_-]+)$/.exec(token);
    assert.ok(m, 'zly format tokenu: ' + token);
    const exp = Number(m[1]);
    assert.ok(Math.abs(exp - (Date.now() + 400 * DAY)) < 60000, 'wygasniecie ' + exp);
    assert.equal(token, forgeToken(SECRET, exp), 'podpis to nie HMAC-SHA256 z APP_SECRET');
  });

  test('ważny token otwiera /api/*', async () => {
    const token = await login(srv);
    const r = await req(srv, '/api/sync', { token, body: {} });
    assert.equal(r.status, 200);
  });

  // Token podpisany przez test sekretem serwera — dowód, że format jest stały
  // (Go musi przyjąć tokeny wydane przez Node i odwrotnie).
  test('token podrobiony z APP_SECRET jest przyjmowany', async () => {
    const r = await req(srv, '/api/sync', { token: forgeToken(SECRET, Date.now() + DAY), body: {} });
    assert.equal(r.status, 200);
  });

  test('stare ciasteczko sen_auth nadal działa', async () => {
    const token = await login(srv);
    const r = await req(srv, '/api/sync', { token, cookieName: 'sen_auth', body: {} });
    assert.equal(r.status, 200);
  });

  test('ld_auth obok innych ciasteczek jest odczytywane', async () => {
    const token = await login(srv);
    const r = await req(srv, '/api/sync', {
      body: {}, headers: { Cookie: 'a=1; ld_auth=' + token + '; b=2' },
    });
    assert.equal(r.status, 200);
  });

  test('zły podpis, wygasły token i śmieci dają 401', async () => {
    const bad = [
      forgeToken('inny-sekret', Date.now() + DAY),
      forgeToken(SECRET, Date.now() - 1000),
      'smieci',
      '',
      '.abc',
      String(Date.now() + DAY) + '.',
    ];
    const good = forgeToken(SECRET, Date.now() + DAY);
    bad.push(good.slice(0, -2) + (good.endsWith('AA') ? 'BB' : 'AA'));
    bad.push(String(Date.now() + 2 * DAY) + good.slice(good.indexOf('.')));
    for (const token of bad) {
      const r = await req(srv, '/api/sync', { token, body: {} });
      assert.equal(r.status, 401, 'przyjety token: ' + token);
    }
  });

  // Wylogowanie kasuje oba ciasteczka (nowe i stare). Działa też bez sesji,
  // bo telefon może mieć już wygasłe ciasteczko.
  test('wylogowanie kasuje ld_auth i sen_auth', async () => {
    const r = await req(srv, '/api/logout', { method: 'POST' });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal('loginUrl' in r.json, false);
    const cookies = setCookies(r);
    for (const name of ['ld_auth', 'sen_auth']) {
      const c = cookies.find((s) => cookieValue(s, name) !== null);
      assert.ok(c, 'brak kasowania ' + name);
      assert.equal(cookieValue(c, name), '');
      assert.match(c, /max-age=0/i);
      assert.match(c, /path=\//i);
    }
  });
});

// Ten sam APP_SECRET po restarcie = telefony zostają zalogowane;
// zmiana APP_SECRET wylogowuje wszystkich (README).
describe('trwałość sesji po restarcie', () => {
  let srv;
  before(async () => { srv = await startServer(); });
  after(async () => { await srv.cleanup(); });

  test('token przeżywa restart, a zmiana APP_SECRET go unieważnia', async () => {
    const token = await login(srv);
    await srv.restart();
    assert.equal((await req(srv, '/api/sync', { token, body: {} })).status, 200);
    await srv.restart({ APP_SECRET: 'zupelnie-inny-sekret' });
    assert.equal((await req(srv, '/api/sync', { token, body: {} })).status, 401);
  });
});

// Limit prób to realna ochrona krótkiego hasła: 10 nieudanych prób na IP
// w 10 minut. Za reverse proxy IP klienta bierze się z X-Forwarded-For.
describe('limit prób logowania', () => {
  let srv;
  before(async () => { srv = await startServer(); });
  after(async () => { await srv.cleanup(); });

  const tryLogin = (password, ip) =>
    req(srv, '/api/login', { body: { password }, headers: { 'X-Forwarded-For': ip } });

  test('po 10 złych próbach 429 z Retry-After, nawet dla dobrego hasła', async () => {
    const ip = '203.0.113.10';
    for (let i = 0; i < 10; i++) assert.equal((await tryLogin('zle', ip)).status, 401);
    const r = await tryLogin(PASSWORD, ip);
    assert.equal(r.status, 429);
    assert.ok(Number(r.headers.get('retry-after')) > 0, 'brak Retry-After');
    assert.equal(typeof r.json.error, 'string');
    assert.equal(setCookies(r).length, 0);
  });

  test('inny klient (X-Forwarded-For) nie jest blokowany', async () => {
    assert.equal((await tryLogin(PASSWORD, '203.0.113.11')).status, 200);
  });

  test('udane logowanie zeruje licznik', async () => {
    const ip = '203.0.113.12';
    for (let i = 0; i < 9; i++) assert.equal((await tryLogin('zle', ip)).status, 401);
    assert.equal((await tryLogin(PASSWORD, ip)).status, 200);
    for (let i = 0; i < 9; i++) assert.equal((await tryLogin('zle', ip)).status, 401);
    assert.equal((await tryLogin(PASSWORD, ip)).status, 200);
  });
});

// Bez hasła lub klucza HMAC apka byłaby otwarta albo miała przewidywalne
// ciasteczka — serwer ma odmówić startu.
describe('wymagane zmienne', () => {
  for (const missing of ['APP_PASSWORD', 'APP_SECRET']) {
    test('bez ' + missing + ' backend nie startuje', async () => {
      await assert.rejects(startServer({ env: { [missing]: undefined } }), /zakonczyl sie przed startem/);
    });
  }
});
