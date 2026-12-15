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

// Wylogowanie unieważnia token po stronie serwera: skopiowany token nie
// działa dalej przez 400 dni. Inne sesje (inne logowania) zostają, a lista
// unieważnionych tokenów przeżywa restart. Format tokenu się nie zmienia.
describe('unieważnienie tokenu przy wylogowaniu', () => {
  let srv;
  before(async () => { srv = await startServer(); });
  after(async () => { await srv.cleanup(); });

  test('wylogowany token daje 401, drugi token działa, także po restarcie', async () => {
    const a = await login(srv);
    const b = forgeToken(SECRET, Date.now() + 5 * DAY); // druga, niezależna sesja
    assert.notEqual(a, b);
    assert.equal((await req(srv, '/api/sync', { token: a, body: {} })).status, 200);

    const out = await req(srv, '/api/logout', { method: 'POST', token: a });
    assert.equal(out.status, 200);
    assert.equal(out.json.ok, true);

    for (const cookieName of ['ld_auth', 'sen_auth']) {
      const r = await req(srv, '/api/sync', { token: a, cookieName, body: {} });
      assert.equal(r.status, 401, 'uniewazniony token dziala (' + cookieName + ')');
      assert.equal(typeof r.json.error, 'string');
    }
    assert.equal((await req(srv, '/api/push/key', { token: a })).status, 401);
    assert.equal((await req(srv, '/api/sync', { token: b, body: {} })).status, 200, 'druga sesja wylogowana');

    // Nowe logowanie po wylogowaniu daje działający token.
    const c = await login(srv);
    assert.equal((await req(srv, '/api/sync', { token: c, body: {} })).status, 200);

    await srv.restart();
    assert.equal((await req(srv, '/api/sync', { token: a, body: {} })).status, 401, 'uniewaznienie zniklo po restarcie');
    assert.equal((await req(srv, '/api/sync', { token: b, body: {} })).status, 200);
    assert.equal((await req(srv, '/api/sync', { token: c, body: {} })).status, 200);
  });

  test('wylogowanie starym ciasteczkiem sen_auth też unieważnia token', async () => {
    const t = await login(srv);
    const out = await req(srv, '/api/logout', { method: 'POST', token: t, cookieName: 'sen_auth' });
    assert.equal(out.status, 200);
    assert.equal((await req(srv, '/api/sync', { token: t, body: {} })).status, 401);
  });

  test('wylogowanie ze złym tokenem nie psuje niczego', async () => {
    const good = await login(srv);
    for (const token of ['smieci', forgeToken('inny-sekret', Date.now() + DAY), forgeToken(SECRET, Date.now() - 1000)]) {
      const r = await req(srv, '/api/logout', { method: 'POST', token });
      assert.equal(r.status, 200, token);
    }
    assert.equal((await req(srv, '/api/sync', { token: good, body: {} })).status, 200);
  });
});

// Limit prób to realna ochrona krótkiego hasła: 10 nieudanych prób na adres
// klienta w 10 minut. Domyślnie adres pochodzi z połączenia, a nagłówki
// X-Forwarded-For / X-Real-IP są ignorowane — inaczej bez reverse proxy dałoby
// się obejść limit. Za proxy (APP_TRUST_PROXY=1) adres bierze się z nagłówka.
describe('limit prób logowania (domyślnie bez zaufania do nagłówków)', () => {
  let srv;
  before(async () => { srv = await startServer(); });
  after(async () => { await srv.cleanup(); });

  test('różne X-Forwarded-For nie obchodzą limitu', async () => {
    for (let i = 0; i < 10; i++) {
      const r = await req(srv, '/api/login', {
        body: { password: 'zle' },
        headers: { 'X-Forwarded-For': '198.51.100.' + (i + 1), 'X-Real-IP': '198.51.100.' + (i + 101) },
      });
      assert.equal(r.status, 401, 'proba ' + (i + 1));
    }
    const r = await req(srv, '/api/login', {
      body: { password: PASSWORD }, headers: { 'X-Forwarded-For': '198.51.100.250' },
    });
    assert.equal(r.status, 429, 'naglowek obszedl limit');
    assert.equal(setCookies(r).length, 0);
    const plain = await req(srv, '/api/login', { body: { password: PASSWORD } });
    assert.equal(plain.status, 429);
  });
});

describe('limit prób logowania za proxy (APP_TRUST_PROXY=1)', () => {
  let srv;
  before(async () => { srv = await startServer({ env: { APP_TRUST_PROXY: '1' } }); });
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

  test('inny klient (X-Forwarded-For) ma osobny limit', async () => {
    assert.equal((await tryLogin(PASSWORD, '203.0.113.11')).status, 200);
  });

  // nginx z `$proxy_add_x_forwarded_for` dokleja prawdziwy adres na KONIEC
  // listy, a poczatek podaje klient - podrobiony poczatek nie moze obejsc limitu.
  test('liczy się ostatni adres z X-Forwarded-For (początek podaje klient)', async () => {
    const ip = '203.0.113.13';
    for (let i = 0; i < 10; i++) assert.equal((await tryLogin('zle', '10.0.0.' + (i + 1) + ', ' + ip)).status, 401);
    assert.equal((await tryLogin(PASSWORD, '10.0.0.99, ' + ip)).status, 429);
    assert.equal((await tryLogin(PASSWORD, ip)).status, 429);
  });

  test('X-Real-IP ma pierwszeństwo przed X-Forwarded-For', async () => {
    const ip = '203.0.113.16';
    const both = (password, i) => req(srv, '/api/login', {
      body: { password }, headers: { 'X-Real-IP': ip, 'X-Forwarded-For': '10.1.0.' + (i + 1) },
    });
    for (let i = 0; i < 10; i++) assert.equal((await both('zle', i)).status, 401);
    assert.equal((await both(PASSWORD, 50)).status, 429);
  });

  test('X-Real-IP, gdy brak X-Forwarded-For', async () => {
    const realLogin = (password, ip) =>
      req(srv, '/api/login', { body: { password }, headers: { 'X-Real-IP': ip } });
    const ip = '203.0.113.14';
    for (let i = 0; i < 10; i++) assert.equal((await realLogin('zle', ip)).status, 401);
    assert.equal((await realLogin(PASSWORD, ip)).status, 429);
    assert.equal((await realLogin(PASSWORD, '203.0.113.15')).status, 200);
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
