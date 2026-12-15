// Wspólne narzędzia testów zgodności API.
//
// Testy widzą backend wyłącznie z zewnątrz, przez HTTP — tak jak przeglądarka
// i service worker. Backend jest uruchamiany jako proces potomny poleceniem
// z LD_SERVER_CMD (domyślnie `node server/server.js`), więc ten sam zestaw
// sprawdzi później backend w Go. Każdy serwer dostaje świeży katalog danych
// i wolny port.

'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..', '..');
const WEB_DIR = path.join(REPO, 'web');
const FIXTURES = path.join(__dirname, 'fixtures');
const PUSH_CERT = path.join(FIXTURES, 'push-test-cert.pem');
const PUSH_KEY = path.join(FIXTURES, 'push-test-key.pem');

const PASSWORD = 'haslo-testowe';
const SECRET = 'sekret-testowy-0123456789abcdef';

// Prosty podział po białych znakach — ścieżki ze spacjami w LD_SERVER_CMD
// nie są obsługiwane (README testów o tym mówi).
function serverCommand() {
  const raw = (process.env.LD_SERVER_CMD || 'node server/server.js').trim();
  const parts = raw.split(/\s+/);
  return { cmd: parts[0], args: parts.slice(1) };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* Uruchamia backend. `env` nadpisuje domyślne zmienne; wartość `undefined`
   usuwa zmienną (np. `{ APP_PASSWORD: undefined }`). Zwraca obiekt z adresem,
   katalogiem danych, logami i metodami stop/restart/cleanup. */
async function startServer(opts = {}) {
  const dataDir = opts.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'ld-api-'));
  const handle = {
    dataDir,
    env: opts.env || {},
    logs: '',
    proc: null,
    port: 0,
    url: '',
  };

  handle.start = async (envOverride) => {
    if (envOverride) handle.env = envOverride;
    handle.port = await freePort();
    handle.url = 'http://127.0.0.1:' + handle.port;
    const env = {
      PATH: process.env.PATH,
      HOME: process.env.HOME || os.tmpdir(),
      PORT: String(handle.port),
      DATA_DIR: dataDir,
      WEB_DIR,
      APP_PASSWORD: PASSWORD,
      APP_SECRET: SECRET,
      // Fałszywa usługa push działa po https z własnym certyfikatem.
      // Node czyta dodatkowe CA z NODE_EXTRA_CA_CERTS, Go z SSL_CERT_FILE.
      NODE_EXTRA_CA_CERTS: PUSH_CERT,
      SSL_CERT_FILE: PUSH_CERT,
    };
    for (const [k, v] of Object.entries(handle.env)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
    const { cmd, args } = serverCommand();
    const proc = spawn(cmd, args, { cwd: REPO, env, stdio: ['ignore', 'pipe', 'pipe'] });
    handle.proc = proc;
    handle.exited = new Promise((resolve) => proc.on('exit', (code, sig) => resolve({ code, sig })));
    proc.stdout.on('data', (d) => { handle.logs += d; });
    proc.stderr.on('data', (d) => { handle.logs += d; });
    let dead = null;
    handle.exited.then((x) => { dead = x; });

    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      if (dead) throw new Error('backend zakonczyl sie przed startem (' + JSON.stringify(dead) + '):\n' + handle.logs);
      try {
        const r = await fetch(handle.url + '/api/health');
        if (r.ok) { await r.arrayBuffer(); return handle; }
      } catch { /* jeszcze nie słucha */ }
      await sleep(50);
    }
    proc.kill('SIGKILL');
    throw new Error('backend nie odpowiedzial na /api/health w 15 s:\n' + handle.logs);
  };

  handle.stop = async () => {
    const proc = handle.proc;
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
    proc.kill('SIGTERM');
    const t = setTimeout(() => proc.kill('SIGKILL'), 3000);
    await handle.exited;
    clearTimeout(t);
  };

  // Restart na tym samym katalogu danych (np. sprawdzenie trwałości).
  handle.restart = async (envOverride) => {
    await handle.stop();
    await handle.start(envOverride);
    return handle;
  };

  handle.cleanup = async () => {
    await handle.stop();
    if (!opts.dataDir) fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  };

  try {
    await handle.start();
  } catch (err) {
    if (!opts.dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
    throw err;
  }
  return handle;
}

/* Żądanie do API. Ciasteczko podajemy ręcznie (fetch nie trzyma słoika
   ciasteczek, a i tak ma flagę Secure). Zwraca status, nagłówki, tekst
   i — gdy się da — sparsowany JSON. */
async function req(srv, p, o = {}) {
  const headers = Object.assign({}, o.headers || {});
  if (o.token) headers.Cookie = (o.cookieName || 'ld_auth') + '=' + o.token;
  let body = o.body;
  if (body !== undefined && typeof body !== 'string' && !Buffer.isBuffer(body)) {
    body = JSON.stringify(body);
    if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
      headers['Content-Type'] = 'application/json';
    }
  }
  const res = await fetch(srv.url + p, {
    method: o.method || (body !== undefined ? 'POST' : 'GET'),
    headers,
    body,
    redirect: 'manual',
  });
  const buf = Buffer.from(await res.arrayBuffer());
  const text = buf.toString('utf8');
  let json;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: res.status, headers: res.headers, text, buf, json };
}

// Surowe żądanie przez node:http — bez normalizacji ścieżki, jaką robi fetch.
function rawRequest(srv, { method = 'GET', path: p, headers = {}, body } = {}) {
  return new Promise((resolve) => {
    const r = http.request({
      host: '127.0.0.1', port: srv.port, method, path: p, headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', (err) => resolve({ error: err }));
    });
    r.on('error', (err) => resolve({ error: err }));
    if (body) r.write(body);
    r.end();
  });
}

function setCookies(res) {
  return typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
}

function cookieValue(setCookie, name) {
  const first = setCookie.split(';')[0];
  const i = first.indexOf('=');
  return first.slice(0, i).trim() === name ? first.slice(i + 1) : null;
}

// Logowanie hasłem; zwraca wartość ciasteczka ld_auth.
async function login(srv, password = PASSWORD, headers = {}) {
  const res = await req(srv, '/api/login', { body: { password }, headers });
  assert.equal(res.status, 200, 'logowanie nieudane: ' + res.text);
  for (const c of setCookies(res)) {
    const v = cookieValue(c, 'ld_auth');
    if (v) return v;
  }
  throw new Error('brak ciasteczka ld_auth w odpowiedzi logowania');
}

// Token w formacie serwera: `<wygaśnięcie w ms>.<HMAC-SHA256 base64url>`.
function forgeToken(secret, expiresMs) {
  const payload = String(expiresMs);
  return payload + '.' + crypto.createHmac('sha256', secret).update(payload).digest('base64url');
}

// Pełny sync z kursorami 0 i opcjonalnymi zmianami.
async function sync(srv, token, body = {}) {
  const res = await req(srv, '/api/sync', { token, body });
  return res;
}

// Identyfikator wpisu w stylu klienta (8–64 znaki).
const newId = () => crypto.randomUUID();

// Godzina "HH:MM" w podanej strefie dla chwili `ts`.
function hhmmIn(tz, ts = Date.now()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz, hourCycle: 'h23', hour: '2-digit', minute: '2-digit',
  }).formatToParts(ts);
  const get = (t) => parts.find((p) => p.type === t).value;
  return String(Number(get('hour')) % 24).padStart(2, '0') + ':' + get('minute');
}

/* Fałszywa usługa push (https na 127.0.0.1, certyfikat z fixtures/).
   Zapisuje każde żądanie; status odpowiedzi można ustawić per ścieżka. */
async function startFakePush() {
  const requests = [];
  const statusFor = new Map();
  const server = https.createServer({
    cert: fs.readFileSync(PUSH_CERT),
    key: fs.readFileSync(PUSH_KEY),
  }, (rq, rs) => {
    const chunks = [];
    rq.on('data', (c) => chunks.push(c));
    rq.on('end', () => {
      requests.push({
        method: rq.method,
        path: rq.url,
        headers: rq.headers,
        body: Buffer.concat(chunks),
        at: Date.now(),
      });
      rs.writeHead(statusFor.get(rq.url) || 201);
      rs.end();
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = 'https://127.0.0.1:' + server.address().port;
  return {
    origin,
    requests,
    statusFor,
    endpoint: (name) => origin + '/push/' + name,
    to: (name) => requests.filter((r) => r.path === '/push/' + name),
    async waitFor(pred, timeoutMs = 10000) {
      const end = Date.now() + timeoutMs;
      while (Date.now() < end) {
        const hit = requests.find(pred);
        if (hit) return hit;
        await sleep(100);
      }
      return null;
    },
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}

// Losowe klucze subskrypcji w formacie przeglądarki (base64url).
function fakeSubKeys() {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    p256dh: ecdh.getPublicKey().toString('base64url'),
    auth: crypto.randomBytes(16).toString('base64url'),
  };
}

// Typ MIME bez parametrów (charset itp.).
const mediaType = (res) => (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();

module.exports = {
  REPO, WEB_DIR, PASSWORD, SECRET,
  startServer, req, rawRequest, setCookies, cookieValue, login, forgeToken, sync,
  newId, hhmmIn, startFakePush, fakeSubKeys, mediaType, sleep,
};
