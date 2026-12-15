// Nagłówki bezpieczeństwa: na stronach, plikach statycznych i /api/*.
// CSP jest ścisła, bo frontend nie ma niczego inline (patrz server.js);
// sprawdzamy dyrektywy, na których polega bezpieczeństwo, a nie dokładny
// tekst nagłówka — Go może ułożyć go inaczej.

'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, req, rawRequest, login } = require('./helpers');

let srv;
let token;
before(async () => { srv = await startServer(); token = await login(srv); });
after(async () => { await srv.cleanup(); });

function parseCsp(value) {
  const out = {};
  for (const part of (value || '').split(';')) {
    const [name, ...vals] = part.trim().split(/\s+/);
    if (name) out[name.toLowerCase()] = vals;
  }
  return out;
}

function assertBasic(headers, label) {
  assert.equal(headers.get('x-content-type-options'), 'nosniff', label);
  assert.equal((headers.get('referrer-policy') || '').toLowerCase(), 'same-origin', label);
  assert.equal((headers.get('x-frame-options') || '').toUpperCase(), 'DENY', label);
}

function assertCsp(headers, label) {
  const raw = headers.get('content-security-policy');
  assert.ok(raw, label + ': brak CSP');
  const csp = parseCsp(raw);
  assert.deepEqual(csp['default-src'], ["'self'"], label + ': default-src');
  assert.deepEqual(csp['object-src'], ["'none'"], label + ': object-src');
  assert.deepEqual(csp['base-uri'], ["'none'"], label + ': base-uri');
  assert.deepEqual(csp['frame-ancestors'], ["'none'"], label + ': frame-ancestors');
  assert.deepEqual(csp['form-action'], ["'self'"], label + ': form-action');
  assert.doesNotMatch(raw, /unsafe-eval/, label);
  // Skrypty tylko z własnego originu, bez inline.
  const scripts = csp['script-src'] || csp['default-src'];
  assert.ok(!scripts.includes("'unsafe-inline'"), label + ': script-src unsafe-inline');
  assert.ok(!scripts.some((v) => v === '*' || /^(https?:|data:|blob:)$/.test(v)), label + ': script-src za szerokie');
}

test('strona główna i pliki frontendu mają nagłówki bezpieczeństwa i CSP', async () => {
  for (const url of ['/', '/index.html', '/app.js', '/sw.js', '/style.css', '/manifest.webmanifest', '/icon-192-v2.png']) {
    const r = await req(srv, url);
    assert.equal(r.status, 200, url);
    assertBasic(r.headers, url);
    assertCsp(r.headers, url);
  }
});

test('304 i 404 też mają nagłówki', async () => {
  const first = await req(srv, '/app.js');
  const again = await req(srv, '/app.js', { headers: { 'If-None-Match': first.headers.get('etag') } });
  assert.equal(again.status, 304);
  assertBasic(again.headers, '304');
  const missing = await req(srv, '/nie-ma.html');
  assert.equal(missing.status, 404);
  assertBasic(missing.headers, '404');
});

test('/api/* ma nagłówki bezpieczeństwa (z sesją, bez sesji, błędy)', async () => {
  const cases = [
    ['/api/health', {}],
    ['/api/sync', { body: {} }],
    ['/api/sync', { token, body: {} }],
    ['/api/push/key', { token }],
    ['/api/login', { body: { password: 'zle' } }],
    ['/api/logout', { method: 'POST' }],
    ['/api/nie-ma', { token }],
  ];
  for (const [p, o] of cases) {
    const r = await req(srv, p, o);
    assertBasic(r.headers, p + ' ' + r.status);
  }
});

test('413 ma nagłówki bezpieczeństwa', async () => {
  const body = JSON.stringify({ pad: 'x'.repeat(300 * 1024) });
  const r = await rawRequest(srv, {
    method: 'POST', path: '/api/sync', body,
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
  });
  assert.ok(!r.error, 'zerwane polaczenie');
  assert.equal(r.status, 413);
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
  assert.equal((r.headers['x-frame-options'] || '').toUpperCase(), 'DENY');
});
