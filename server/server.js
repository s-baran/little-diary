/* Dzienniczek - HTTP backend and SQLite storage for sleep, medication
   and symptom records.
   Copyright (C) 2026 Szymon Baran

   This program is free software: you can redistribute it and/or modify it
   under the terms of the GNU Affero General Public License as published by
   the Free Software Foundation, either version 3 of the License, or (at your
   option) any later version. See <https://www.gnu.org/licenses/>. */

'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT || 8080);
const DATA_DIR = process.env.DATA_DIR || '/data';
const PASSWORD = process.env.APP_PASSWORD || '';
const SECRET = process.env.APP_SECRET || '';
/* Katalog frontendu. W kontenerze lezy obok server.js (`/app/public`), wiec
   domyslna wartosc sie nie zmienia. WEB_DIR przydaje sie poza kontenerem,
   np. testom API uruchamianym prosto z repo, gdzie frontend jest w `web/`. */
const PUBLIC_DIR = path.resolve((process.env.WEB_DIR || '').trim() || path.join(__dirname, 'public'));

if (!PASSWORD || !SECRET) {
  console.error('APP_PASSWORD / APP_SECRET nie sa ustawione - odmawiam startu.');
  process.exit(1);
}

/* Opcjonalny adres zewnetrznego logowania (panel kont, Authelia itp.). Gdy
   ustawiony, klient przy 401 i po wylogowaniu przechodzi tam zamiast
   pokazywac ekran hasla. Przyjmujemy tylko sciezke lokalna (`/...`, ale nie
   `//...`) albo URL https - nic innego nie trafi do `location.href`.
   Ta sama walidacja dotyczy APP_ACCOUNT_URL (link "Konto i haslo"). */
function pickExternalUrl(raw, name) {
  const v = (raw || '').trim();
  if (!v) return '';
  if (v.startsWith('/') && !v.startsWith('//') && !v.startsWith('/\\')) return v;
  if (/^https:\/\/[^\s]+$/i.test(v)) return v;
  console.warn('little-diary: ' + name + ' ma zly format (dozwolone: /sciezka albo https://...) - ignoruje');
  return '';
}
const LOGIN_URL = pickExternalUrl(process.env.APP_LOGIN_URL, 'APP_LOGIN_URL');
/* Opcjonalny adres panelu konta (zmiana hasla itp.) poza apka. Klient
   dostaje go w odpowiedzi /api/sync - tylko gdy jest ustawiony - i pokazuje
   w Ustawieniach link "Konto i haslo". */
const ACCOUNT_URL = pickExternalUrl(process.env.APP_ACCOUNT_URL, 'APP_ACCOUNT_URL');
if (ACCOUNT_URL) console.log('little-diary: panel konta = ' + ACCOUNT_URL);
if (LOGIN_URL) console.log('little-diary: logowanie zewnetrzne = ' + LOGIN_URL);

fs.mkdirSync(DATA_DIR, { recursive: true });

/* Projekt nazywal sie wczesniej `sen`, wiec baza lezala w `sen.db`. Nowa
   nazwa pliku to `little-diary.db`, ale istniejace instancje nie moga
   wstac z pusta baza: gdy nowego pliku nie ma, a stary jest - uzywamy
   starego. Gdy sa oba, nowy ma pierwszenstwo. Gdy nie ma zadnego,
   tworzymy nowy. Wybor leci do logu, zeby bylo to widac przy wdrozeniu. */
function pickDbFile() {
  const nowy = path.join(DATA_DIR, 'little-diary.db');
  const stary = path.join(DATA_DIR, 'sen.db');
  if (fs.existsSync(nowy)) return { file: nowy, skad: 'nowa nazwa' };
  if (fs.existsSync(stary)) return { file: stary, skad: 'stara nazwa (sen.db)' };
  return { file: nowy, skad: 'nowa nazwa, plik tworzony od zera' };
}
const DB_CHOICE = pickDbFile();
console.log('little-diary: baza = ' + DB_CHOICE.file + ' (' + DB_CHOICE.skad + ')');
const db = new DatabaseSync(DB_CHOICE.file);
db.exec("PRAGMA journal_mode = WAL");
db.exec(`
  CREATE TABLE IF NOT EXISTS events (
    id      TEXT PRIMARY KEY,
    start   INTEGER NOT NULL,
    finish  INTEGER,
    type    TEXT NOT NULL,
    note    TEXT,
    deleted INTEGER NOT NULL DEFAULT 0,
    rev     INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_events_rev ON events(rev);
`);

// Leki to osobna tabela z wlasnym licznikiem rewizji. Nie mieszamy ich
// ze snem, bo to inny rodzaj zdarzenia: punkt w czasie, nie przedzial.
db.exec(`
  CREATE TABLE IF NOT EXISTS meds (
    id      TEXT PRIMARY KEY,
    given   INTEGER NOT NULL,
    kind    TEXT NOT NULL,
    name    TEXT,
    deleted INTEGER NOT NULL DEFAULT 0,
    rev     INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_meds_rev ON meds(rev);
`);

// Objawy choroby. `value` jest wypelnione tylko dla goraczki (stopnie C) -
// reszta objawow to samo "bylo o tej godzinie".
db.exec(`
  CREATE TABLE IF NOT EXISTS symptoms (
    id      TEXT PRIMARY KEY,
    at      INTEGER NOT NULL,
    kind    TEXT NOT NULL,
    name    TEXT,
    value   REAL,
    note    TEXT,
    deleted INTEGER NOT NULL DEFAULT 0,
    rev     INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_symptoms_rev ON symptoms(rev);
`);

// Podpowiedzi nazw wpisywanych recznie ("Inne..." w lekach i objawach).
// Osobna tabela zamiast liczenia z historii: przezywa usuniecie wpisu,
// da sie z niej skasowac literowke i jest wspolna dla obu telefonow.
// `child` jest od poczatku czescia klucza - drugie dziecko dostanie
// wlasna liste, a podpowiedzi jednego nie przejda na drugie.
// `key` to nazwa po trim + lowercase, zeby "nurofen" i "Nurofen " byly
// jednym wpisem; `name` trzyma pisownie z ostatniego uzycia.
const suggestionsExisted = !!db.prepare(
  "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'suggestions'"
).get();
db.exec(`
  CREATE TABLE IF NOT EXISTS suggestions (
    child     TEXT NOT NULL,
    field     TEXT NOT NULL,
    key       TEXT NOT NULL,
    name      TEXT NOT NULL,
    uses      INTEGER NOT NULL DEFAULT 0,
    last_used INTEGER NOT NULL,
    deleted   INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (child, field, key)
  );
`);

// ---------- osoby (dzieci) ----------

// Identyfikator osoby jest czescia API od poczatku (patrz `suggestions`),
// wiec trzyma sie tej samej konwencji: `main` to pierwsza osoba i
// zarazem wartosc domyslna dla wierszy sprzed tej zmiany.
const DEFAULT_CHILD = 'main';
const CHILD_RE = /^[a-z0-9_-]{1,32}$/;
/* Tylko tekst: `CHILD_RE.test` zamienia argument na napis, wiec `true` czy
   `["ab"]` przeszlyby test i trafily do bazy jako nie-tekst (500 albo "12.0"). */
const readChild = (v) => (v == null || v === '' ? DEFAULT_CHILD
  : typeof v === 'string' && CHILD_RE.test(v) ? v : null);

// `gen` to dopelniacz imienia ("Pawla") - liczy go klient i pozwala
// poprawic recznie, serwer tylko przechowuje tekst.
db.exec(`
  CREATE TABLE IF NOT EXISTS children (
    id      TEXT PRIMARY KEY,
    name    TEXT NOT NULL DEFAULT '',
    gen     TEXT NOT NULL DEFAULT '',
    pos     INTEGER NOT NULL DEFAULT 0,
    deleted INTEGER NOT NULL DEFAULT 0,
    rev     INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_children_rev ON children(rev);
`);

/* Notatka przypisana do LEKU, a nie do pojedynczej dawki ("2x1, 5 ml do
   oka"). Nalezy do pary (osoba, lek), bo ten sam preparat u dwojga dzieci
   ma inne zalecenie. Lek identyfikuje `med_key` - dokladnie to samo, co
   `medKey(m)` w kliencie: dla presetow sam `kind`, dla reszty
   'other:' + nazwa malymi literami. Jedna notatka na lek, edytowalna -
   zadnej historii wersji.

   Tozsamosc wiersza jest WYLICZANA z pary (child, med_key), a nie losowana
   na telefonie. Gdyby `id` bylo losowe, dwa telefony edytujace te sama
   notatke zrobilyby dwa wiersze i jedna z wersji po prostu zniknelaby
   z ekranu - a to notatka od lekarza, nie wpis, ktory mozna powtorzyc.
   `id` to wiec sklejka child + '|' + med_key i liczy ja serwer. Kto wygrywa
   przy zbiegu edycji rozstrzyga serwerowy licznik `rev`, tak jak w kazdej
   innej tabeli: ostatni zapis wygrywa.

   Unikalny indeks na parze jest pasem bezpieczenstwa: gdyby `id` kiedys
   policzono inaczej, baza odmowi zalozenia duplikatu zamiast go przyjac. */
db.exec(`
  CREATE TABLE IF NOT EXISTS med_notes (
    id      TEXT PRIMARY KEY,
    child   TEXT NOT NULL DEFAULT '${DEFAULT_CHILD}',
    med_key TEXT NOT NULL,
    note    TEXT NOT NULL DEFAULT '',
    deleted INTEGER NOT NULL DEFAULT 0,
    rev     INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_med_notes_rev ON med_notes(rev);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_med_notes_pair ON med_notes(child, med_key);
`);

/* Przypomnienie o dawce: STALE GODZINY W CIAGU DOBY dla danego leku
   ("8:00 i 20:00"), a nie odstep od ostatniej dawki i nie jednorazowa
   data. Nalezy do pary (osoba, lek) i jest identyfikowane tym samym
   `med_key`, co notatka - a tozsamosc wiersza liczy serwer z tej pary,
   dokladnie jak w `med_notes`: dwa telefony ustawiajace ten sam
   harmonogram trafiaja w jeden wiersz, a nie robia dwoch.

   Przypomnienia SIE SYNCHRONIZUJA - to dane o leczeniu dziecka, a nie
   ustawienie urzadzenia, wiec dzwonia na wszystkie zapisane subskrypcje.

   `times` to lista "HH:MM" po przecinku: posortowana, bez duplikatow,
   najwyzej MED_REMINDER_MAX_TIMES sztuk. Tekst zamiast osobnej tabeli,
   bo to zawsze kilka pozycji czytanych i zapisywanych w calosci.

   `label` trzyma pisownie nazwy leku z chwili zapisu - serwer potrzebuje
   jej do TRESCI powiadomienia, a z samego `med_key` ("other:floxal")
   wyszlaby nazwa malymi literami. */
db.exec(`
  CREATE TABLE IF NOT EXISTS med_reminders (
    id      TEXT PRIMARY KEY,
    child   TEXT NOT NULL DEFAULT '${DEFAULT_CHILD}',
    med_key TEXT NOT NULL,
    label   TEXT NOT NULL DEFAULT '',
    times   TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    deleted INTEGER NOT NULL DEFAULT 0,
    rev     INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_med_reminders_rev ON med_reminders(rev);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_med_reminders_pair ON med_reminders(child, med_key);
`);

/* Znacznik "ta godzina tego dnia juz zostala obsluzona". Osobna tabela,
   bo to stan SERWERA, a nie dana do synchronizacji - telefon nie ma po co
   wiedziec, kiedy poszedl push, i nie moze tego nadpisac.

   Wiersz powstaje raz na (osoba, lek, godzina, dzien lokalny) i to on
   chroni przed dwoma rzeczami naraz:
   - podwojnym dzwonkiem po restarcie kontenera (wiersz przezywa restart),
   - lawina po przestoju: zalegla godzina spoza okna nadrabiania dostaje
     wiersz z `fired = 0` ("pominieto"), wiec jest logowana raz, a nie
     przy kazdym przebiegu petli. */
db.exec(`
  CREATE TABLE IF NOT EXISTS med_reminder_fires (
    id      TEXT PRIMARY KEY,
    day     TEXT NOT NULL,
    at      TEXT NOT NULL,
    child   TEXT NOT NULL,
    med_key TEXT NOT NULL,
    label   TEXT NOT NULL DEFAULT '',
    fired   INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_med_reminder_fires_fired ON med_reminder_fires(fired);
`);

/* Dolozenie klucza osoby do istniejacych tabel. Kolumna ma wartosc
   domyslna, wiec wszystkie dotychczasowe wpisy same trafiaja do
   pierwszej osoby - zadnej recznej migracji ani przestoju. */
function ensureChildColumn(table) {
  const cols = db.prepare('PRAGMA table_info(' + table + ')').all();
  if (cols.some((c) => c.name === 'child')) return false;
  db.exec("ALTER TABLE " + table + " ADD COLUMN child TEXT NOT NULL DEFAULT '" + DEFAULT_CHILD + "'");
  return true;
}

for (const t of ['events', 'meds', 'symptoms']) {
  if (!ensureChildColumn(t)) continue;
  // Na swiezej bazie tabela jest pusta - wtedy nie ma o czym pisac.
  const n = Number(db.prepare('SELECT COUNT(*) AS c FROM ' + t).get().c);
  if (n) console.log('osoby: tabela ' + t + ' dostala kolumne child, ' + n + ' wierszy przypisano do "' + DEFAULT_CHILD + '"');
}

/* Apka bez ani jednej osoby jest martwa, a po aktualizacji nikt nie moze
   zobaczyc pustego ekranu - pierwsza osoba powstaje wiec sama, z pustym
   imieniem do uzupelnienia w interfejsie. */
if (!Number(db.prepare('SELECT COUNT(*) AS c FROM children').get().c)) {
  db.prepare("INSERT INTO children (id, name, gen, pos, deleted, rev) VALUES (?, '', '', 0, 0, 1)")
    .run(DEFAULT_CHILD);
  console.log('osoby: zalozono pierwsza osobe "' + DEFAULT_CHILD + '" (imie do uzupelnienia)');
}

const headRev = () =>
  Number(db.prepare('SELECT COALESCE(MAX(rev), 0) AS m FROM events').get().m);

const medsHeadRev = () =>
  Number(db.prepare('SELECT COALESCE(MAX(rev), 0) AS m FROM meds').get().m);

const sympHeadRev = () =>
  Number(db.prepare('SELECT COALESCE(MAX(rev), 0) AS m FROM symptoms').get().m);

const kidsHeadRev = () =>
  Number(db.prepare('SELECT COALESCE(MAX(rev), 0) AS m FROM children').get().m);

const medNotesHeadRev = () =>
  Number(db.prepare('SELECT COALESCE(MAX(rev), 0) AS m FROM med_notes').get().m);

const medRemindersHeadRev = () =>
  Number(db.prepare('SELECT COALESCE(MAX(rev), 0) AS m FROM med_reminders').get().m);

function validateChild(c) {
  if (!c || typeof c !== 'object') return 'brak obiektu';
  if (typeof c.id !== 'string' || !CHILD_RE.test(c.id)) return 'zly id';
  if (typeof c.name !== 'string' || c.name.length > 40) return 'zle imie';
  if (c.gen != null && (typeof c.gen !== 'string' || c.gen.length > 40)) return 'zla odmiana';
  if (c.pos != null && !Number.isFinite(c.pos)) return 'zla pozycja';
  return null;
}

const selectKidsSince = db.prepare(
  'SELECT id, name, gen, pos, deleted, rev FROM children WHERE rev > ? ORDER BY rev'
);
const upsertKid = db.prepare(`
  INSERT INTO children (id, name, gen, pos, deleted, rev)
  VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    name = excluded.name, gen = excluded.gen, pos = excluded.pos,
    deleted = excluded.deleted, rev = excluded.rev
`);

const toKidWire = (r) => ({
  id: r.id,
  name: r.name || '',
  gen: r.gen || '',
  pos: r.pos,
  deleted: !!r.deleted,
  rev: r.rev,
});

// ---------- auth ----------

const sign = (value) =>
  crypto.createHmac('sha256', SECRET).update(value).digest('base64url');

// Token wazny 400 dni. To prywatna apka na dwa telefony - logowanie sie
// o 3 w nocy byloby gorsze niz dlugo zyjacy token.
const TOKEN_DAYS = 400;

function makeToken() {
  const payload = String(Date.now() + TOKEN_DAYS * 86400 * 1000);
  return payload + '.' + sign(payload);
}

// Podpis i termin, bez sprawdzania listy uniewaznionych.
function tokenSigned(token) {
  if (typeof token !== 'string') return false;
  const dot = token.lastIndexOf('.');
  if (dot < 1) return false;
  const mac = Buffer.from(token.slice(dot + 1));
  const expected = Buffer.from(sign(token.slice(0, dot)));
  if (mac.length !== expected.length) return false;
  if (!crypto.timingSafeEqual(mac, expected)) return false;
  return Number(token.slice(0, dot)) > Date.now();
}

/* Wylogowanie uniewaznia token po stronie serwera. Format tokenu i ciasteczek
   sie NIE zmienia (zalogowane telefony zostaja zalogowane) - dochodzi tylko
   lista uniewaznionych tokenow. Trzymamy sha256 (hex) calej wartosci
   ciasteczka, a nie sam token, i moment, w ktorym token i tak by wygasl -
   po nim wiersz jest zbedny i znika przy sprzataniu. */
db.exec(`
  CREATE TABLE IF NOT EXISTS revoked_tokens (
    hash    TEXT PRIMARY KEY,
    expires INTEGER NOT NULL
  );
`);
const tokenHash = (token) => crypto.createHash('sha256').update(token).digest('hex');
const isRevoked = db.prepare('SELECT 1 FROM revoked_tokens WHERE hash = ?');
const insertRevoked = db.prepare('INSERT OR REPLACE INTO revoked_tokens (hash, expires) VALUES (?, ?)');
const deleteExpiredRevoked = db.prepare('DELETE FROM revoked_tokens WHERE expires < ?');

function tokenValid(token) {
  if (!tokenSigned(token)) return false;
  return !isRevoked.get(tokenHash(token));
}

function revokeToken(token) {
  if (!tokenSigned(token)) return false;
  let expires = Number(token.slice(0, token.lastIndexOf('.')));
  if (!Number.isFinite(expires)) expires = Date.now() + TOKEN_DAYS * 86400 * 1000;
  insertRevoked.run(tokenHash(token), Math.floor(expires));
  return true;
}

function pruneRevoked() {
  try {
    const r = deleteExpiredRevoked.run(Date.now());
    if (r.changes) console.log('sesje: usunieto ' + r.changes + ' wygaslych wpisow z revoked_tokens');
  } catch (err) {
    console.warn('sesje: sprzatanie revoked_tokens nieudane: ' + err.message);
  }
}
pruneRevoked();
setInterval(pruneRevoked, 24 * 3600 * 1000).unref();

function parseCookies(header) {
  const out = {};
  for (const part of (header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function passwordMatches(given) {
  const a = crypto.createHash('sha256').update(String(given == null ? '' : given)).digest();
  const b = crypto.createHash('sha256').update(PASSWORD).digest();
  return crypto.timingSafeEqual(a, b);
}

// ---------- limit prob logowania ----------
// Haslo jest krotkie i latwe do wpisania po ciemku, wiec to limitowanie
// jest tym, co realnie chroni endpoint przed zgadywaniem.

const ATTEMPT_WINDOW = 10 * 60 * 1000;
const ATTEMPT_MAX = 10;
const attempts = new Map();

/* Adres klienta do limitu prob. Naglowkom `X-Forwarded-For` / `X-Real-IP`
   ufamy TYLKO przy APP_TRUST_PROXY=1, czyli gdy do kontenera puka wylacznie
   reverse proxy, ktore te naglowki ustawia. Bez proxy kazdy moglby wpisac
   tam co chce i obejsc limit, wiec domyslnie liczy sie adres z gniazda.
   Za proxy najpierw X-Real-IP (proxy go nadpisuje), potem OSTATNI adres
   z X-Forwarded-For: przy `$proxy_add_x_forwarded_for` w nginx poczatek listy
   podaje klient i moze go podrobic, a ostatni dopisuje samo proxy. */
const TRUST_PROXY = /^(1|true|yes|on)$/i.test((process.env.APP_TRUST_PROXY || '').trim());
console.log('little-diary: adres klienta z ' + (TRUST_PROXY ? 'naglowkow proxy (APP_TRUST_PROXY=1)' : 'gniazda (APP_TRUST_PROXY wylaczone)'));

function clientIp(req) {
  if (TRUST_PROXY) {
    const real = req.headers['x-real-ip'];
    if (typeof real === 'string' && real.trim()) return real.trim();
    const fwd = req.headers['x-forwarded-for'];
    if (typeof fwd === 'string' && fwd.trim()) {
      const last = fwd.split(',').map((s) => s.trim()).filter(Boolean).pop();
      if (last) return last;
    }
  }
  return req.socket.remoteAddress || 'unknown';
}

function throttled(ip) {
  const now = Date.now();
  const hits = (attempts.get(ip) || []).filter((t) => now - t < ATTEMPT_WINDOW);
  attempts.set(ip, hits);
  return hits.length >= ATTEMPT_MAX;
}

function noteFailure(ip) {
  const hits = attempts.get(ip) || [];
  hits.push(Date.now());
  attempts.set(ip, hits);
  console.warn('nieudane logowanie z ' + ip + ' (' + hits.length + '/' + ATTEMPT_MAX + ')');
}

// Sprzatanie, zeby mapa nie rosla w nieskonczonosc przy skanerach.
setInterval(() => {
  const now = Date.now();
  for (const [ip, hits] of attempts) {
    const live = hits.filter((t) => now - t < ATTEMPT_WINDOW);
    if (live.length) attempts.set(ip, live);
    else attempts.delete(ip);
  }
}, ATTEMPT_WINDOW).unref();

// ---------- helpers ----------

function send(res, status, body, headers) {
  // Odpowiedz mogla juz pojsc (np. 413 z readBody) - druga bylaby bledem.
  if (res.headersSent || res.writableEnded) return;
  const data = Buffer.from(body);
  res.writeHead(status, Object.assign({ 'Content-Length': data.length }, headers || {}));
  res.end(data);
}

function json(res, status, obj, headers) {
  send(res, status, JSON.stringify(obj),
    Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, headers || {}));
}

const BODY_MAX = 256 * 1024;
// Ile jeszcze czytamy (i wyrzucamy) po przekroczeniu limitu, zeby klient
// zdazyl dostac 413, zanim zamkniemy polaczenie.
const BODY_DRAIN_MAX = 8 * 1024 * 1024;
const BODY_DRAIN_MS = 10 * 1000;

/* Za duze cialo: odpowiadamy 413 z `Connection: close`, a dopiero potem
   zamykamy polaczenie. Samo `req.destroy()` dawalo klientowi ECONNRESET
   bez zadnej odpowiedzi. Reszte ciala czytamy i wyrzucamy (do
   BODY_DRAIN_MAX albo BODY_DRAIN_MS), bo zamkniecie gniazda z nieprzeczytanymi
   danymi konczy sie RST, ktory potrafi zjesc odpowiedz po stronie klienta.
   Obietnica rozwiazuje sie, gdy 413 juz poszlo. */
function rejectTooLarge(req, res) {
  return new Promise((resolve) => {
    let drained = 0;
    let done = false;
    const finish = (destroy) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      json(res, 413, { error: 'payload too large' }, { 'Connection': 'close' });
      if (destroy) res.once('finish', () => req.destroy());
      resolve();
    };
    const timer = setTimeout(() => finish(true), BODY_DRAIN_MS);
    timer.unref();
    req.removeAllListeners('data');
    req.on('data', (c) => {
      drained += c.length;
      if (drained > BODY_DRAIN_MAX) finish(true);
    });
    req.on('end', () => finish(false));
    req.on('error', () => finish(true));
    if (req.readableEnded) finish(false);
    else req.resume();
  });
}

const declaredLength = (req) => {
  const n = Number(req.headers['content-length']);
  return Number.isFinite(n) ? n : 0;
};

function readBody(req, res, limit) {
  const max = limit || BODY_MAX;
  const tooLarge = () => {
    const err = new Error('payload too large');
    err.status = 413;
    return err;
  };
  return new Promise((resolve, reject) => {
    if (declaredLength(req) > max) {
      rejectTooLarge(req, res).then(() => reject(tooLarge()));
      return;
    }
    let size = 0;
    let over = false;
    const chunks = [];
    req.on('data', (c) => {
      if (over) return;
      size += c.length;
      if (size > max) {
        over = true;
        chunks.length = 0;
        rejectTooLarge(req, res).then(() => reject(tooLarge()));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => { if (!over) resolve(Buffer.concat(chunks).toString('utf8')); });
    req.on('error', (err) => { if (!over) reject(err); });
  });
}

// ---------- naglowki bezpieczenstwa ----------

/* Frontend (web/) nie ma skryptow ani stylow inline, atrybutow `on*=` ani
   `style=`, obrazkow `data:`/`blob:`, a `fetch` idzie tylko do wlasnego
   originu - wiec CSP moze byc scisla, bez 'unsafe-inline' i 'unsafe-eval'.
   Style ustawiane z JS przez `el.style.*` (CSSOM) CSP nie blokuje. Gdy
   frontend dostanie cos inline, trzeba to przeniesc do pliku albo
   swiadomie poluzowac te liste. */
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "connect-src 'self'",
  "manifest-src 'self'",
  "worker-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': CSP,
};

function setSecurityHeaders(res) {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
}

const TYPES = new Set(['night', 'nap']);
const MAX_SPAN = 36 * 3600 * 1000;

function validateEvent(e) {
  if (!e || typeof e !== 'object') return 'brak obiektu';
  if (typeof e.id !== 'string' || e.id.length < 8 || e.id.length > 64) return 'zly id';
  if (!Number.isFinite(e.start)) return 'zly start';
  if (e.finish != null && !Number.isFinite(e.finish)) return 'zly koniec';
  if (e.finish != null && e.finish < e.start) return 'koniec przed startem';
  if (e.finish != null && e.finish - e.start > MAX_SPAN) return 'zdarzenie dluzsze niz 36h';
  if (!TYPES.has(e.type)) return 'zly typ';
  if (e.note != null && (typeof e.note !== 'string' || e.note.length > 500)) return 'zla notatka';
  if (!readChild(e.child)) return 'zle dziecko';
  return null;
}

const selectSince = db.prepare(
  'SELECT id, start, finish, type, note, child, deleted, rev FROM events WHERE rev > ? ORDER BY rev'
);
const upsert = db.prepare(`
  INSERT INTO events (id, start, finish, type, note, child, deleted, rev)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    start = excluded.start, finish = excluded.finish, type = excluded.type,
    note = excluded.note, child = excluded.child,
    deleted = excluded.deleted, rev = excluded.rev
`);

const toWire = (r) => ({
  id: r.id,
  start: r.start,
  finish: r.finish,
  type: r.type,
  note: r.note || '',
  child: r.child || DEFAULT_CHILD,
  deleted: !!r.deleted,
  rev: r.rev,
});

// ---------- leki ----------

const MED_KINDS = new Set(['paracetamol', 'ibuprom', 'other']);
// Podanie leku w przyszlosci to zawsze pomylka przy wpisywaniu; godzina
// zegarowa moze sie rozjechac o minute, wiec dajemy male okno tolerancji.
const MED_FUTURE_SLACK = 5 * 60 * 1000;

function validateMed(m) {
  if (!m || typeof m !== 'object') return 'brak obiektu';
  if (typeof m.id !== 'string' || m.id.length < 8 || m.id.length > 64) return 'zly id';
  if (!Number.isFinite(m.given)) return 'zla godzina podania';
  if (m.given > Date.now() + MED_FUTURE_SLACK) return 'podanie w przyszlosci';
  if (!MED_KINDS.has(m.kind)) return 'zly rodzaj leku';
  if (m.kind === 'other' && (typeof m.name !== 'string' || !m.name.trim())) return 'brak nazwy leku';
  if (m.name != null && (typeof m.name !== 'string' || m.name.length > 80)) return 'zla nazwa leku';
  if (!readChild(m.child)) return 'zle dziecko';
  return null;
}

const selectMedsSince = db.prepare(
  'SELECT id, given, kind, name, child, deleted, rev FROM meds WHERE rev > ? ORDER BY rev'
);
const upsertMed = db.prepare(`
  INSERT INTO meds (id, given, kind, name, child, deleted, rev)
  VALUES (?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    given = excluded.given, kind = excluded.kind, name = excluded.name,
    child = excluded.child, deleted = excluded.deleted, rev = excluded.rev
`);

const toMedWire = (r) => ({
  id: r.id,
  given: r.given,
  kind: r.kind,
  name: r.name || '',
  child: r.child || DEFAULT_CHILD,
  deleted: !!r.deleted,
  rev: r.rev,
});

// ---------- notatki o lekach ----------

// Tyle samo, ile ma notatka snu i objawu - to jedno-dwa zdania zalecenia,
// a nie miejsce na wklejenie ulotki.
const MED_NOTE_MAX = 500;

/* Klucz leku przychodzi z klienta w postaci `medKey(m)`: albo sam `kind`
   presetu, albo 'other:' + nazwa. Nazwa leku jest ograniczona do 80 znakow,
   wiec 96 to zapas z gorka. Znaki kontrolne odrzucamy, zeby klucz zostal
   czytelny w bazie. */
function medKeyError(key) {
  if (typeof key !== 'string') return 'zly klucz leku';
  if (!key || key.length > 96) return 'zly klucz leku';
  if (/[\u0000-\u001f]/.test(key)) return 'zly klucz leku';
  if (!MED_KINDS.has(key) && !key.startsWith('other:')) return 'zly klucz leku';
  if (key === 'other:') return 'zly klucz leku';
  return null;
}

function validateMedNote(n) {
  if (!n || typeof n !== 'object') return 'brak obiektu';
  const badKey = medKeyError(n.medKey);
  if (badKey) return badKey;
  if (n.note != null && (typeof n.note !== 'string' || n.note.length > MED_NOTE_MAX)) {
    return 'zla notatka';
  }
  if (!readChild(n.child)) return 'zle dziecko';
  return null;
}

/* Tozsamosc wiersza liczy SERWER i celowo ignoruje `id` przyslane przez
   telefon - dzieki temu nawet blad w kliencie nie zrobi drugiego wiersza
   na te sama notatke. Klient liczy taki sam `id` lokalnie, zeby trzymac
   notatke w swoim stanie pod tym samym kluczem. */
const medNoteId = (child, key) => child + '|' + key;

const selectMedNotesSince = db.prepare(
  'SELECT id, child, med_key, note, deleted, rev FROM med_notes WHERE rev > ? ORDER BY rev'
);
const upsertMedNote = db.prepare(`
  INSERT INTO med_notes (id, child, med_key, note, deleted, rev)
  VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    child = excluded.child, med_key = excluded.med_key, note = excluded.note,
    deleted = excluded.deleted, rev = excluded.rev
`);

const toMedNoteWire = (r) => ({
  id: r.id,
  medKey: r.med_key,
  note: r.note || '',
  child: r.child || DEFAULT_CHILD,
  deleted: !!r.deleted,
  rev: r.rev,
});

// ---------- objawy ----------

const SYMPTOM_KINDS = new Set([
  'fever', 'vomit', 'diarrhea', 'cough', 'runny_nose',
  'rash', 'poor_eating', 'poor_drinking', 'fussy', 'other',
]);

// Zakres termometru, nie ocena medyczna - chodzi tylko o to, zeby
// literowka w stylu 380 nie rozwalila wykresu.
const TEMP_MIN = 30;
const TEMP_MAX = 45;

function validateSymptom(s) {
  if (!s || typeof s !== 'object') return 'brak obiektu';
  if (typeof s.id !== 'string' || s.id.length < 8 || s.id.length > 64) return 'zly id';
  if (!Number.isFinite(s.at)) return 'zla godzina';
  if (s.at > Date.now() + MED_FUTURE_SLACK) return 'wpis w przyszlosci';
  if (!SYMPTOM_KINDS.has(s.kind)) return 'zly rodzaj objawu';
  if (s.kind === 'other' && (typeof s.name !== 'string' || !s.name.trim())) return 'brak nazwy objawu';
  if (s.name != null && (typeof s.name !== 'string' || s.name.length > 80)) return 'zla nazwa objawu';
  if (s.kind === 'fever') {
    if (!Number.isFinite(s.value)) return 'brak temperatury';
    if (s.value < TEMP_MIN || s.value > TEMP_MAX) return 'temperatura poza zakresem termometru';
  }
  if (s.value != null && !Number.isFinite(s.value)) return 'zla wartosc';
  if (s.note != null && (typeof s.note !== 'string' || s.note.length > 500)) return 'zla notatka';
  if (!readChild(s.child)) return 'zle dziecko';
  return null;
}

const selectSympSince = db.prepare(
  'SELECT id, at, kind, name, value, note, child, deleted, rev FROM symptoms WHERE rev > ? ORDER BY rev'
);
const upsertSymp = db.prepare(`
  INSERT INTO symptoms (id, at, kind, name, value, note, child, deleted, rev)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    at = excluded.at, kind = excluded.kind, name = excluded.name,
    value = excluded.value, note = excluded.note, child = excluded.child,
    deleted = excluded.deleted, rev = excluded.rev
`);

const toSympWire = (r) => ({
  id: r.id,
  at: r.at,
  kind: r.kind,
  name: r.name || '',
  value: r.value == null ? null : r.value,
  note: r.note || '',
  child: r.child || DEFAULT_CHILD,
  deleted: !!r.deleted,
  rev: r.rev,
});

// ---------- podpowiedzi ----------

// DEFAULT_CHILD / CHILD_RE / readChild siedza wyzej, w sekcji "osoby" -
// korzystaja z nich takze tabele snu, lekow i objawow.
const SUGGESTION_FIELDS = new Set(['med', 'symptom']);
const SUGGESTION_LIMIT = 50;

// toLocaleLowerCase, a nie lower() z SQLite - ten drugi nie zna polskich liter.
const suggestionKey = (name) => String(name).trim().toLocaleLowerCase('pl-PL');

const addSuggestion = db.prepare(`
  INSERT INTO suggestions (child, field, key, name, uses, last_used, deleted)
  VALUES (?, ?, ?, ?, 1, ?, 0)
  ON CONFLICT(child, field, key) DO UPDATE SET
    name = excluded.name,
    uses = CASE WHEN suggestions.deleted THEN 1 ELSE suggestions.uses + 1 END,
    last_used = MAX(suggestions.last_used, excluded.last_used),
    deleted = 0
`);
const deleteSuggestion = db.prepare(
  'UPDATE suggestions SET deleted = 1 WHERE child = ? AND field = ? AND key = ?'
);
// Najczesciej uzywane na gorze, przy remisie swiezsze.
const selectSuggestions = db.prepare(`
  SELECT field, name, uses, last_used FROM suggestions
  WHERE child = ? AND deleted = 0
  ORDER BY uses DESC, last_used DESC
`);

function suggestionsFor(child) {
  const out = { child, med: [], symptom: [] };
  for (const r of selectSuggestions.all(child)) {
    const list = out[r.field];
    if (list && list.length < SUGGESTION_LIMIT) list.push(r.name);
  }
  return out;
}

function validateSuggestionOp(o) {
  if (!o || typeof o !== 'object') return 'brak obiektu';
  if (o.op !== 'add' && o.op !== 'del') return 'zla operacja';
  if (!SUGGESTION_FIELDS.has(o.field)) return 'zle pole';
  if (typeof o.name !== 'string' || !o.name.trim() || o.name.length > 80) return 'zla nazwa';
  if (o.at != null && !Number.isFinite(o.at)) return 'zly czas';
  return null;
}

// Jednorazowo przy zakladaniu tabeli: nazwy wpisane dotad recznie trafiaja
// do podpowiedzi, zeby nie zaczynac od pustej listy. Tylko raz - inaczej
// skasowana literowka wracalaby po kazdym restarcie.
if (!suggestionsExisted) {
  const seed = [
    ...db.prepare("SELECT name, given AS at FROM meds WHERE kind = 'other' AND deleted = 0 AND name IS NOT NULL").all()
      .map((r) => ({ field: 'med', ...r })),
    ...db.prepare("SELECT name, at FROM symptoms WHERE kind = 'other' AND deleted = 0 AND name IS NOT NULL").all()
      .map((r) => ({ field: 'symptom', ...r })),
  ].sort((a, b) => a.at - b.at);
  db.exec('BEGIN');
  for (const r of seed) {
    if (r.name.trim()) addSuggestion.run(DEFAULT_CHILD, r.field, suggestionKey(r.name), r.name.trim(), r.at);
  }
  db.exec('COMMIT');
  if (seed.length) console.log('podpowiedzi: zaimportowano ' + seed.length + ' wpisow z historii');
}

// ---------- powiadomienia push ----------

/* Etap 1: sam "wodociag". Serwer umie wyslac do przegladarki SYGNAL push
   (bez tresci), a service worker pokazuje z niego powiadomienie. Zadnych
   przypomnien ani harmonogramu - to osobny etap.

   Dlaczego bez biblioteki: apka ma zero zaleznosci npm, a VAPID to w calosci
   JWT podpisany ES256, czyli `node:crypto` i dwie linie base64url.

   Dlaczego bez TRESCI: powiadomienie z trescia trzeba zaszyfrowac aes128gcm
   (ECDH z kluczem p256dh urzadzenia + HKDF z `auth`). To ~150 linii drobnej
   kryptografii, w ktorej blad nie wywala sie glosno, tylko cicho zamienia
   powiadomienia w nic. Wysylamy wiec puste zadanie, a szczegoly service
   worker dopyta zwyklym `fetch` do /api, juz po zalogowanej sesji.

   Klucze p256dh/auth mimo tego ZAPISUJEMY - bez nich dolozenie tresci
   w przyszlosci znaczyloby ponowna subskrypcje na kazdym urzadzeniu. */

db.exec(`
  CREATE TABLE IF NOT EXISTS push_keys (
    id          TEXT PRIMARY KEY,
    public_key  TEXT NOT NULL,
    private_key TEXT NOT NULL,
    created     INTEGER NOT NULL
  );
`);

/* Adres endpointu jest unikalny per urzadzenie i przegladarka, wiec jest
   tu kluczem glownym - ponowny zapis tej samej subskrypcji aktualizuje
   wiersz zamiast robic duplikat. Subskrypcja NIE ma klucza `child`:
   nie jest wpisem w dzienniczku, tylko adresem urzadzenia. Komu i o czym
   ma dzwonic, rozstrzygnie etap 2. */
db.exec(`
  CREATE TABLE IF NOT EXISTS push_subs (
    endpoint TEXT PRIMARY KEY,
    p256dh   TEXT NOT NULL DEFAULT '',
    auth     TEXT NOT NULL DEFAULT '',
    created  INTEGER NOT NULL
  );
`);

const b64url = (buf) => Buffer.from(buf).toString('base64url');

/* Klucz publiczny VAPID leci do klienta jako 65 bajtow nieskompresowanego
   punktu P-256 (0x04 || x || y) w base64url - dokladnie w tej postaci
   `applicationServerKey` oczekuje go w przegladarce. */
function rawPublicKey(publicKey) {
  const jwk = publicKey.export({ format: 'jwk' });
  return Buffer.concat([
    Buffer.from([4]),
    Buffer.from(jwk.x, 'base64url'),
    Buffer.from(jwk.y, 'base64url'),
  ]);
}

/* Para kluczy musi przezyc restart kontenera, inaczej wszystkie subskrypcje
   na telefonach staja sie bezuzyteczne: przegladarka wiaze subskrypcje
   z kluczem publicznym z chwili zapisu.

   Pierwszenstwo maja zmienne srodowiskowe - jesli kiedys trzeba bedzie
   trzymac klucze poza baza, wystarczy je ustawic. Jesli ich nie ma, para
   powstaje RAZ i laduje w bazie: na serwerze nie ma gita ani wygodnej
   edycji `.env`, a reczne wklejanie kluczy przy pierwszym wdrozeniu to
   dokladnie ten rodzaj kroku, o ktorym sie zapomina.

   Klucz PRYWATNY nie opuszcza serwera: nie ma go w zadnej odpowiedzi HTTP
   ani w `public/`. Baza siedzi w woluminie `data/`, poza repozytorium. */
const vapid = (() => {
  const envPub = (process.env.VAPID_PUBLIC_KEY || '').trim();
  const envPriv = (process.env.VAPID_PRIVATE_KEY || '').trim();
  const readPriv = (b64) => crypto.createPrivateKey({
    key: Buffer.from(b64, 'base64url'),
    format: 'der',
    type: 'pkcs8',
  });

  if (envPub && envPriv) {
    return { publicKey: envPub, privateKey: readPriv(envPriv), source: 'env' };
  }

  const row = db.prepare('SELECT public_key, private_key FROM push_keys WHERE id = ?').get('vapid');
  if (row) {
    return { publicKey: row.public_key, privateKey: readPriv(row.private_key), source: 'db' };
  }

  const pair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pub = b64url(rawPublicKey(pair.publicKey));
  const priv = b64url(pair.privateKey.export({ format: 'der', type: 'pkcs8' }));
  db.prepare('INSERT INTO push_keys (id, public_key, private_key, created) VALUES (?, ?, ?, ?)')
    .run('vapid', pub, priv, Date.now());
  console.log('push: wygenerowano nowa pare kluczy VAPID i zapisano w bazie');
  return { publicKey: pub, privateKey: pair.privateKey, source: 'db' };
})();

/* `sub` to adres apki, a NIE e-mail. Usluga push (Google, Mozilla) dostaje
   go przy kazdym powiadomieniu, a adres uzytkownika nie ma czego tam
   szukac - specyfikacja dopuszcza i https:, i mailto:.

   Domyslna wartosc wskazuje na repozytorium projektu: jest poprawnym
   https: URI w rozumieniu specyfikacji VAPID i nie wskazuje na zadna
   konkretna instancje. Wdrazajacy powinien ustawic APP_URL na adres
   swojej apki (np. https://przyklad.pl/dzienniczek/). */
const VAPID_SUB = (process.env.APP_URL || '').trim() || 'https://github.com/s-baran/little-diary';
const VAPID_TTL_S = 12 * 3600;   // `exp` nie moze byc dalej niz 24 h

/* Naglowek: `Authorization: vapid t=<JWT>, k=<klucz publiczny>`.

   PULAPKA: `crypto.sign` dla ECDSA domyslnie zwraca podpis w DER (sekwencja
   ASN.1, 70-72 bajty). JWS wymaga postaci surowej, czyli r||s po 32 bajty.
   Bez `dsaEncoding: 'ieee-p1363'` podpis jest poprawny matematycznie, ale
   usluga push odrzuca go z 401 - i to jest miejsce, w ktorym takie
   implementacje najczesciej cicho nie dzialaja. */
function vapidHeader(endpoint) {
  const aud = new URL(endpoint).origin;
  const header = b64url(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const payload = b64url(JSON.stringify({
    aud,
    exp: Math.floor(Date.now() / 1000) + VAPID_TTL_S,
    sub: VAPID_SUB,
  }));
  const signingInput = header + '.' + payload;
  const sig = crypto.sign('sha256', Buffer.from(signingInput), {
    key: vapid.privateKey,
    dsaEncoding: 'ieee-p1363',
  });
  return 'vapid t=' + signingInput + '.' + b64url(sig) + ', k=' + vapid.publicKey;
}

const insertSub = db.prepare(`
  INSERT INTO push_subs (endpoint, p256dh, auth, created)
  VALUES (?, ?, ?, ?)
  ON CONFLICT(endpoint) DO UPDATE SET
    p256dh = excluded.p256dh,
    auth = excluded.auth
`);
const deleteSub = db.prepare('DELETE FROM push_subs WHERE endpoint = ?');
const selectSubs = db.prepare('SELECT endpoint FROM push_subs');

const PUSH_B64_RE = /^[A-Za-z0-9_-]{0,255}$/;

function validateSubscription(s) {
  if (!s || typeof s !== 'object') return 'brak obiektu';
  if (typeof s.endpoint !== 'string' || s.endpoint.length > 1024) return 'zly endpoint';
  let u;
  try { u = new URL(s.endpoint); } catch { return 'zly endpoint'; }
  if (u.protocol !== 'https:') return 'endpoint musi byc https';
  const keys = s.keys || {};
  if (keys.p256dh != null && !PUSH_B64_RE.test(String(keys.p256dh))) return 'zly p256dh';
  if (keys.auth != null && !PUSH_B64_RE.test(String(keys.auth))) return 'zly auth';
  return null;
}

/* Jedno zadanie do uslugi push. Puste cialo, wiec same naglowki.

   404 albo 410 od uslugi znaczy, ze subskrypcja jest martwa (apka
   odinstalowana, zgoda odwolana) - wtedy kasujemy wiersz, bo inaczej baza
   puchlaby adresami, pod ktore nikt nie odbiera. Kazdy inny blad tylko
   logujemy: chwilowa awaria uslugi push nie moze kasowac dzialajacych
   subskrypcji ani wywracac calej wysylki. */
async function pushTo(endpoint) {
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Authorization': vapidHeader(endpoint),
        'TTL': '3600',
        'Content-Length': '0',
        'Urgency': 'normal',
      },
    });
    if (res.status === 404 || res.status === 410) {
      deleteSub.run(endpoint);
      console.log('push: subskrypcja martwa (HTTP ' + res.status + '), skasowana');
      return { ok: false, status: res.status, gone: true };
    }
    if (!res.ok) {
      console.error('push: usluga odrzucila zadanie, HTTP ' + res.status);
      return { ok: false, status: res.status, gone: false };
    }
    return { ok: true, status: res.status, gone: false };
  } catch (err) {
    console.error('push: wysylka nieudana', err && err.message ? err.message : err);
    return { ok: false, status: 0, gone: false };
  }
}

async function pushToAll(onlyEndpoint) {
  const out = { sent: 0, failed: 0, gone: 0 };
  const rows = onlyEndpoint
    ? selectSubs.all().filter((r) => r.endpoint === onlyEndpoint)
    : selectSubs.all();
  for (const row of rows) {
    const r = await pushTo(row.endpoint);
    if (r.ok) out.sent += 1;
    else if (r.gone) out.gone += 1;
    else out.failed += 1;
  }
  return out;
}

// ---------- przypomnienia o dawce ----------

/* Etap 2: przypomnienia o STALYCH GODZINACH. Co odpala, rozstrzyga wylacznie
   harmonogram ustawiony przez uzytkownika - serwer NIE patrzy na to, kiedy
   byla ostatnia dawka, nie tlumi przypomnien po podaniu i niczego nie
   przesuwa. Liczenie odstepow miedzy dawkami byloby logika dawkowania,
   ktorej ta apka swiadomie nie ma (patrz README). */

const MED_REMINDER_MAX_TIMES = 8;
const MED_LABEL_MAX = 80;
const TIME_RE = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;

// Jak czesto petla sprawdza, co jest wymagalne.
const SCHED_TICK_MS = 30 * 1000;

/* Okno nadrabiania. Przypomnienie wymagalne w ostatnich 10 minutach
   jeszcze poleci (przebieg co 30 s, drobne opoznienie startu kontenera),
   starsze zostaje POMINIETE. Bez tego limitu kontener wylaczony na kilka
   godzin wysylalby po starcie wszystkie zalegle godziny naraz. */
const SCHED_CATCHUP_MS = 10 * 60 * 1000;

/* Ile czasu service worker ma na dopytanie o tresc. Push jest bez tresci,
   wiec SW siega po nia osobnym `fetch` - zwykle w ulamku sekundy, ale przy
   uspionym telefonie moze to byc kilkadziesiat sekund. Starsze odpalenia
   NIE wracaja w odpowiedzi, zeby push bez czekajacego przypomnienia
   (np. testowy) nie pokazal tresci sprzed godziny. */
const PENDING_WINDOW_MS = 5 * 60 * 1000;

// Znaczniki odpalen trzymamy kilka dni - sluza tylko do "czy juz bylo
// dzisiaj", wiec wszystko starsze jest smieciem.
const FIRES_KEEP_DAYS = 7;

/* ---------- czas w Europe/Warsaw ----------

   PULAPKA, od ktorej zalezy cala ta funkcja: kontener chodzi na UTC, a
   "20:00" znaczy 20:00 czasu POLSKIEGO. Przesuniecie nie jest stale:
   zima +1 h, latem +2 h, a zmiana wypada w ostatnia niedziele marca
   i pazdziernika. Zadnej recznej arytmetyki na godzinach - jedynym
   zrodlem prawdy jest baza stref czasowych w Node, czytana przez
   `Intl.DateTimeFormat` z `timeZone`.

   `tzOffset(ts)` liczy przesuniecie strefy DLA DANEJ CHWILI: formatuje
   znacznik na sciane zegara w Warszawie i porownuje go z tym samym
   odczytem potraktowanym jako UTC.

   `tzStamp(...)` idzie w druga strone - ze sciany zegara na znacznik UTC.
   Dwa przebiegi, bo pierwsze przesuniecie liczymy w zlym punkcie osi:
   przy zmianie czasu poprawia je drugi przebieg.

   Dwa dni w roku sa z definicji nietypowe i tak je zostawiamy:
   - ostatnia niedziela marca: godzina 02:00-02:59 w ogole nie istnieje,
     wiec przypomnienie z tego zakresu wypada o rownowaznej chwili (02:30
     laduje na 03:30 czasu lokalnego),
   - ostatnia niedziela pazdziernika: 02:00-02:59 wypada dwa razy;
     drugi przebieg `tzStamp` ustawia sie na przesuniecie PO zmianie, wiec
     bierzemy drugie wystapienie (02:30 -> 01:30 UTC), a znacznik dnia
     pilnuje, zeby to pierwsze nie zadzwonilo osobno. */
/* Strefa czasowa harmonogramu bierze sie z APP_TZ; domyslnie zostaje
   Europe/Warsaw, czyli zachowanie sprzed wprowadzenia zmiennej.

   Nazwe strefy sprawdzamy TU, przy starcie: bledny wpis konczy sie
   glosnym ostrzezeniem w logu i odwrotem do domyslnej. Gdybysmy go nie
   sprawdzili, `Intl.DateTimeFormat` rzucilby wyjatkiem dopiero w chwili
   liczenia przypomnienia - czyli w tle, po godzinach, bez sladu. */
const APP_TZ_DEFAULT = 'Europe/Warsaw';

function pickTimeZone(want) {
  const name = (want || '').trim();
  if (!name) return APP_TZ_DEFAULT;
  try {
    // Nieznana nazwa strefy rzuca RangeError - to caly test.
    new Intl.DateTimeFormat('en-GB', { timeZone: name });
    return name;
  } catch {
    console.error('APP_TZ: nieznana strefa czasowa "' + name + '" - uzywam ' + APP_TZ_DEFAULT);
    return APP_TZ_DEFAULT;
  }
}

const APP_TZ = pickTimeZone(process.env.APP_TZ);
console.log('strefa czasowa harmonogramu: ' + APP_TZ);

const tzFmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: APP_TZ,
  hourCycle: 'h23',
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit',
});

function tzParts(ts) {
  const got = {};
  for (const part of tzFmt.formatToParts(ts)) {
    if (part.type !== 'literal') got[part.type] = part.value;
  }
  return {
    y: Number(got.year),
    mo: Number(got.month),
    d: Number(got.day),
    // Niektore wersje ICU oddaja polnoc jako 24 - normalizujemy.
    hh: Number(got.hour) % 24,
    mm: Number(got.minute),
    ss: Number(got.second),
  };
}

function tzOffset(ts) {
  const p = tzParts(ts);
  return Date.UTC(p.y, p.mo - 1, p.d, p.hh, p.mm, p.ss) - ts;
}

function tzStamp(y, mo, d, hh, mm) {
  const wall = Date.UTC(y, mo - 1, d, hh, mm, 0);
  const ts = wall - tzOffset(wall);
  return wall - tzOffset(ts);
}

const pad2 = (n) => String(n).padStart(2, '0');

// Klucz dnia LOKALNEGO, nie UTC - o 00:30 czasu polskiego trwa juz
// nastepny dzien, choc w UTC jest jeszcze poprzedni.
const dayKey = (ts) => {
  const p = tzParts(ts);
  return p.y + '-' + pad2(p.mo) + '-' + pad2(p.d);
};

const dayKeyParts = (key) => key.split('-').map(Number);

// ---------- walidacja i zapis ----------

/* Lista godzin jest normalizowana po stronie SERWERA: duplikaty znikaja,
   kolejnosc jest rosnaca, nadwyzka powyzej limitu obcinana. Dzieki temu
   dwa telefony zapisujace te same godziny w innej kolejnosci daja
   identyczny wiersz. */
function normalizeTimes(list) {
  const seen = new Set();
  for (const t of Array.isArray(list) ? list : []) {
    if (typeof t === 'string' && TIME_RE.test(t)) seen.add(t);
  }
  return [...seen].sort().slice(0, MED_REMINDER_MAX_TIMES);
}

const splitTimes = (s) => String(s || '').split(',').filter((t) => TIME_RE.test(t));

function validateMedReminder(r) {
  if (!r || typeof r !== 'object') return 'brak obiektu';
  const badKey = medKeyError(r.medKey);
  if (badKey) return badKey;
  if (r.times != null && !Array.isArray(r.times)) return 'zla lista godzin';
  if (Array.isArray(r.times)) {
    if (r.times.length > 64) return 'za duzo godzin';
    for (const t of r.times) {
      if (typeof t !== 'string' || !TIME_RE.test(t)) return 'zla godzina (oczekuje HH:MM)';
    }
  }
  if (r.label != null && (typeof r.label !== 'string' || r.label.length > MED_LABEL_MAX)) {
    return 'zla nazwa leku';
  }
  if (!readChild(r.child)) return 'zle dziecko';
  return null;
}

// Tozsamosc wiersza liczy serwer z pary (osoba, lek) - tak samo jak
// `medNoteId`, z tego samego powodu: dwa telefony edytujace ten sam
// harmonogram maja trafic w jeden wiersz.
const medReminderId = (child, key) => child + '|' + key;

const selectMedRemindersSince = db.prepare(
  'SELECT id, child, med_key, label, times, enabled, deleted, rev FROM med_reminders WHERE rev > ? ORDER BY rev'
);
const upsertMedReminder = db.prepare(`
  INSERT INTO med_reminders (id, child, med_key, label, times, enabled, deleted, rev)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    child = excluded.child, med_key = excluded.med_key, label = excluded.label,
    times = excluded.times, enabled = excluded.enabled,
    deleted = excluded.deleted, rev = excluded.rev
`);

const toMedReminderWire = (r) => ({
  id: r.id,
  medKey: r.med_key,
  label: r.label || '',
  times: splitTimes(r.times),
  enabled: !!r.enabled,
  child: r.child || DEFAULT_CHILD,
  deleted: !!r.deleted,
  rev: r.rev,
});

// ---------- petla harmonogramu ----------

const selectLiveReminders = db.prepare(
  "SELECT child, med_key, label, times FROM med_reminders WHERE deleted = 0 AND enabled = 1 AND times <> ''"
);

/* `ON CONFLICT DO NOTHING` plus `changes` to cale zabezpieczenie przed
   podwojnym odpaleniem: kto zalozyl wiersz, ten wysyla. Wiersz siedzi
   w bazie, wiec przezywa restart kontenera. */
const claimFire = db.prepare(`
  INSERT INTO med_reminder_fires (id, day, at, child, med_key, label, fired)
  VALUES (?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO NOTHING
`);
const selectRecentFires = db.prepare(
  'SELECT at, child, med_key, label, fired FROM med_reminder_fires WHERE fired >= ? ORDER BY fired DESC, at DESC LIMIT 8'
);
const deleteOldFires = db.prepare('DELETE FROM med_reminder_fires WHERE day < ?');
const countSubs = db.prepare('SELECT COUNT(*) AS c FROM push_subs');
const countKids = db.prepare('SELECT COUNT(*) AS c FROM children WHERE deleted = 0');
const selectKidName = db.prepare('SELECT name FROM children WHERE id = ?');

const fireId = (child, key, time, day) => child + '|' + key + '|' + time + '|' + day;

const MED_LABELS = { paracetamol: 'Paracetamol', ibuprom: 'Ibuprom' };

// Pisownia z chwili zapisu harmonogramu; gdy jej nie ma (stary wiersz albo
// klient jej nie przyslal) - odtwarzamy ja z klucza leku.
function labelOf(key, label) {
  if (label) return label;
  if (MED_LABELS[key]) return MED_LABELS[key];
  if (key.startsWith('other:')) return key.slice(6);
  return 'Lek';
}

let schedulerBusy = false;

async function schedulerTick() {
  if (schedulerBusy) return;
  schedulerBusy = true;
  try {
    const rows = selectLiveReminders.all();
    if (!rows.length) return;

    const now = Date.now();
    const today = dayKey(now);
    // Godzina sprzed polnocy jest wymagalna juz w nowym dniu lokalnym,
    // wiec okno nadrabiania musi siegac takze dnia poprzedniego.
    const yesterday = dayKey(now - 86400000);
    const days = today === yesterday ? [today] : [today, yesterday];

    let fired = 0;
    const skipped = [];

    for (const r of rows) {
      for (const time of splitTimes(r.times)) {
        const hh = Number(time.slice(0, 2));
        const mm = Number(time.slice(3, 5));
        for (const day of days) {
          const [y, mo, d] = dayKeyParts(day);
          const due = tzStamp(y, mo, d, hh, mm);
          if (due > now) continue;
          const late = now - due > SCHED_CATCHUP_MS;
          /* Wiersz zakladamy ZAWSZE - takze dla pominietego. Inaczej
             zalegla godzina logowalaby sie co 30 sekund, a po kazdym
             restarcie wracalaby jako nowa. */
          const got = claimFire.run(
            fireId(r.child, r.med_key, time, day),
            day, time, r.child, r.med_key, labelOf(r.med_key, r.label),
            late ? 0 : now
          );
          if (!got.changes) continue;
          if (late) skipped.push(labelOf(r.med_key, r.label) + ' ' + time + ' (' + day + ')');
          else fired += 1;
        }
      }
    }

    if (skipped.length) {
      console.log('przypomnienia: pominieto ' + skipped.length + ' zaleglych poza oknem ' +
        Math.round(SCHED_CATCHUP_MS / 60000) + ' min: ' + skipped.join(', '));
    }
    if (!fired) return;

    /* Push jest bez tresci, wiec jeden sygnal wystarczy nawet wtedy, gdy
       kilka przypomnien wypadlo w tej samej minucie - szczegoly service
       worker dopyta sam. */
    if (!Number(countSubs.get().c)) {
      console.log('przypomnienia: ' + fired + ' wymagalnych, ale nie ma ani jednej subskrypcji');
      return;
    }
    const out = await pushToAll(null);
    console.log('przypomnienia: ' + fired + ' wymagalnych, push -> wyslane ' + out.sent +
      ', bledy ' + out.failed + ', martwe ' + out.gone);
  } catch (err) {
    // Blad w jednym przebiegu nie moze zabic petli - jutro ma dzwonic dalej.
    console.error('przypomnienia: przebieg nieudany', err && err.message ? err.message : err);
  } finally {
    schedulerBusy = false;
  }
}

/* Tresc powiadomienia. Odtwarza USTAWIENIE uzytkownika i nic nie doradza:
   zadnego "czas podac" ani "pora na dawke" - sama nazwa leku i godzina,
   na ktora przypomnienie bylo ustawione.

   Imie dziecka dokladamy tylko wtedy, gdy osob jest wiecej niz jedna -
   przy jednym dziecku byloby zbednym szumem. */
const NEUTRAL_NOTE = { title: 'Dzienniczek', body: 'Powiadomienie z Dzienniczka.' };

function pendingNotification(now) {
  const rows = selectRecentFires.all(now - PENDING_WINDOW_MS);
  if (!rows.length) return { title: NEUTRAL_NOTE.title, body: NEUTRAL_NOTE.body, pending: 0 };

  const manyKids = Number(countKids.get().c) > 1;
  const nameOf = (child) => {
    if (!manyKids) return '';
    const row = selectKidName.get(child);
    return row && row.name ? row.name : '';
  };

  if (rows.length === 1) {
    const r = rows[0];
    const kid = nameOf(r.child);
    return {
      title: labelOf(r.med_key, r.label),
      body: 'Przypomnienie na ' + r.at + (kid ? ' · ' + kid : ''),
      pending: 1,
      child: r.child,
      medKey: r.med_key,
    };
  }

  // Kilka przypomnien blisko siebie: jedno powiadomienie z lista, zeby
  // nie zasypac ekranu blokady stosem osobnych.
  const parts = rows.map((r) => {
    const kid = nameOf(r.child);
    return labelOf(r.med_key, r.label) + ' ' + r.at + (kid ? ' (' + kid + ')' : '');
  });
  return {
    title: 'Przypomnienia',
    body: parts.join(', '),
    pending: rows.length,
    child: rows[0].child,
    medKey: rows[0].med_key,
  };
}

// Sprzatanie starych znacznikow: raz przy starcie i raz na dobe.
function pruneFires() {
  const cut = dayKey(Date.now() - FIRES_KEEP_DAYS * 86400000);
  const out = deleteOldFires.run(cut);
  if (out.changes) {
    console.log('przypomnienia: skasowano ' + out.changes + ' znacznikow starszych niz ' + cut);
  }
}

pruneFires();
/* Pierwszy przebieg idzie od razu po starcie - inaczej przypomnienie
   wymagalne w chwili restartu czekaloby jeszcze pol minuty. */
setTimeout(schedulerTick, 1000).unref();
setInterval(schedulerTick, SCHED_TICK_MS).unref();
setInterval(pruneFires, 24 * 3600 * 1000).unref();

// ---------- static ----------

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

// Tylko obrazki dostaja dlugi cache - ich tresc sie nie zmienia.
// Kod (html/js/css/manifest) idzie z 'no-cache', czyli przegladarka MUSI
// dopytac serwer. Bez tego wdrozona poprawka potrafi nie dojsc na telefon
// nawet przez dobe, bo lokalny cache odpowiada bez pytania.
const LONG_CACHE = new Set(['.png', '.svg']);

function serveStatic(req, res, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  // Bajt NUL w sciezce: fs.stat rzuca synchronicznie (ERR_INVALID_ARG_VALUE).
  if (rel.includes('\0')) return send(res, 404, 'not found');
  const full = path.resolve(PUBLIC_DIR, rel);
  if (full !== PUBLIC_DIR && !full.startsWith(PUBLIC_DIR + path.sep)) {
    return send(res, 403, 'forbidden');
  }

  fs.stat(full, (statErr, st) => {
    if (statErr || !st.isFile()) return send(res, 404, 'not found');

    const ext = path.extname(full).toLowerCase();
    const etag = '"' + st.size.toString(16) + '-' + Math.floor(st.mtimeMs).toString(16) + '"';
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': LONG_CACHE.has(ext) ? 'public, max-age=604800' : 'no-cache',
      'ETag': etag,
    };

    // Rewalidacja jest tania: niezmieniony plik to 304 bez tresci.
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, headers);
      return res.end();
    }

    fs.readFile(full, (err, data) => {
      if (err) return send(res, 404, 'not found');
      headers['Content-Length'] = data.length;
      res.writeHead(200, headers);
      if (req.method === 'HEAD') return res.end();
      res.end(data);
    });
  });
}

/* Cialo zadania jako obiekt JSON. `null`, liczba czy tablica to dla API zly
   JSON (400): `body.pole` na `null` rzucaloby wyjatek i wywracalo proces. */
async function readJsonObject(req, res, limit) {
  const v = JSON.parse(await readBody(req, res, limit));
  if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new Error('bad json');
  return v;
}

// ---------- server ----------

const COOKIE_BASE = 'Path=/; HttpOnly; Secure; SameSite=Lax';

/* Nazwa cookie zmienila sie razem z nazwa projektu. Zapisujemy nowa,
   ale czytamy tez stara, zeby telefony z waznym `sen_auth` nie wyladowaly
   na ekranie hasla. Przy wylogowaniu kasujemy obie. */
const COOKIE_NAME = 'ld_auth';
const COOKIE_NAME_OLD = 'sen_auth';
const authCookie = (jar) => jar[COOKIE_NAME] || jar[COOKIE_NAME_OLD];

/* Siatka bezpieczenstwa: wyjatek w obsludze jednego zadania nie moze wywrocic
   calego procesu (w Node 24 nieobsluzone odrzucenie konczy proces). */
const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((err) => {
    console.error('blad obslugi ' + req.method + ' ' + String(req.url).slice(0, 200), err);
    if (!res.headersSent) json(res, 500, { error: 'blad serwera' });
    else res.destroy();
  });
});

async function handleRequest(req, res) {
  setSecurityHeaders(res);
  let urlPath;
  try {
    urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  } catch {
    return send(res, 400, 'bad request');
  }

  /* Zapowiedziane za duze cialo odrzucamy od razu, na kazdej sciezce i przed
     sprawdzeniem sesji. Cialo bez Content-Length (chunked) pilnuje readBody. */
  if (declaredLength(req) > BODY_MAX) return rejectTooLarge(req, res);

  if (urlPath === '/api/health') return json(res, 200, { ok: true });

  if (urlPath === '/api/login' && req.method === 'POST') {
    const ip = clientIp(req);
    if (throttled(ip)) {
      return json(res, 429, { error: 'Za duzo prob. Sprobuj za 10 minut.' }, { 'Retry-After': '600' });
    }
    let body;
    try { body = await readJsonObject(req, res); }
    catch { return json(res, 400, { error: 'bad json' }); }
    if (!passwordMatches(body.password)) {
      noteFailure(ip);
      return json(res, 401, { error: 'Zle haslo' });
    }
    attempts.delete(ip);
    return json(res, 200, { ok: true }, {
      'Set-Cookie': `${COOKIE_NAME}=${makeToken()}; ${COOKIE_BASE}; Max-Age=${TOKEN_DAYS * 86400}`,
    });
  }

  /* Wylogowanie uniewaznia niesiony token (nowe i stare ciasteczko) po
     stronie serwera, a nie tylko kasuje ciasteczka w przegladarce - inaczej
     skopiowany token dzialalby jeszcze do 400 dni. Niewazny albo brakujacy
     token niczego nie wpisuje; odpowiedz jest ta sama. */
  if (urlPath === '/api/logout' && req.method === 'POST') {
    const jar = parseCookies(req.headers.cookie);
    let revoked = 0;
    for (const name of [COOKIE_NAME, COOKIE_NAME_OLD]) {
      try { if (revokeToken(jar[name])) revoked++; }
      catch (err) { console.warn('sesje: nie udalo sie uniewaznic tokenu: ' + err.message); }
    }
    if (revoked) pruneRevoked();
    return json(res, 200, LOGIN_URL ? { ok: true, loginUrl: LOGIN_URL } : { ok: true }, {
      'Set-Cookie': [
        `${COOKIE_NAME}=; ${COOKIE_BASE}; Max-Age=0`,
        `${COOKIE_NAME_OLD}=; ${COOKIE_BASE}; Max-Age=0`,
      ],
    });
  }

  if (urlPath.startsWith('/api/')) {
    if (!tokenValid(authCookie(parseCookies(req.headers.cookie)))) {
      return json(res, 401, LOGIN_URL ? { error: 'unauthorized', loginUrl: LOGIN_URL } : { error: 'unauthorized' });
    }

    if (urlPath === '/api/sync' && req.method === 'POST') {
      let body;
      try { body = await readJsonObject(req, res); }
      catch { return json(res, 400, { error: 'bad json' }); }

      const since = Number.isFinite(body.since) ? body.since : 0;
      const changes = Array.isArray(body.changes) ? body.changes : [];
      const medsSince = Number.isFinite(body.medsSince) ? body.medsSince : 0;
      const medsChanges = Array.isArray(body.medsChanges) ? body.medsChanges : [];
      const sympSince = Number.isFinite(body.sympSince) ? body.sympSince : 0;
      const sympChanges = Array.isArray(body.sympChanges) ? body.sympChanges : [];
      const kidsSince = Number.isFinite(body.kidsSince) ? body.kidsSince : 0;
      const kidsChanges = Array.isArray(body.kidsChanges) ? body.kidsChanges : [];
      /* Starszy klient nie zna notatek i tych dwoch pol nie przysle wcale.
         Brak pola to zero i pusta lista, czyli dokladnie to samo zachowanie
         co dotad - zadnego bledu i zadnego kasowania notatek. */
      const medNotesSince = Number.isFinite(body.medNotesSince) ? body.medNotesSince : 0;
      const medNotesChanges = Array.isArray(body.medNotesChanges) ? body.medNotesChanges : [];
      /* To samo dotyczy przypomnien o dawce (etap 2): klient, ktory ich nie
         zna, nie przysle ani kursora, ani listy zmian - i ma dzialac
         dokladnie jak dotad, bez bledu i bez kasowania harmonogramow. */
      const medRemindersSince = Number.isFinite(body.medRemindersSince) ? body.medRemindersSince : 0;
      const medRemindersChanges = Array.isArray(body.medRemindersChanges) ? body.medRemindersChanges : [];
      if (changes.length + medsChanges.length + sympChanges.length + kidsChanges.length +
          medNotesChanges.length + medRemindersChanges.length > 500) {
        return json(res, 400, { error: 'za duzo zmian' });
      }

      for (const e of changes) {
        const bad = validateEvent(e);
        if (bad) return json(res, 400, { error: 'odrzucone zdarzenie: ' + bad });
      }
      for (const m of medsChanges) {
        const bad = validateMed(m);
        if (bad) return json(res, 400, { error: 'odrzucony lek: ' + bad });
      }
      for (const s of sympChanges) {
        const bad = validateSymptom(s);
        if (bad) return json(res, 400, { error: 'odrzucony objaw: ' + bad });
      }
      for (const c of kidsChanges) {
        const bad = validateChild(c);
        if (bad) return json(res, 400, { error: 'odrzucona osoba: ' + bad });
      }
      for (const n of medNotesChanges) {
        const bad = validateMedNote(n);
        if (bad) return json(res, 400, { error: 'odrzucona notatka leku: ' + bad });
      }
      for (const r of medRemindersChanges) {
        const bad = validateMedReminder(r);
        if (bad) return json(res, 400, { error: 'odrzucone przypomnienie: ' + bad });
      }

      // Sen i leki ida w JEDNEJ transakcji - albo zapisuje sie wszystko,
      // albo nic. Inaczej blad w polowie zostawilby telefon w stanie,
      // w ktorym czesc kolejki uznano za wyslana.
      if (changes.length || medsChanges.length || sympChanges.length ||
          kidsChanges.length || medNotesChanges.length || medRemindersChanges.length) {
        db.exec('BEGIN IMMEDIATE');
        try {
          let rev = headRev();
          for (const e of changes) {
            rev += 1;
            upsert.run(
              e.id,
              Math.round(e.start),
              e.finish == null ? null : Math.round(e.finish),
              e.type,
              e.note ? String(e.note).slice(0, 500) : null,
              readChild(e.child),
              e.deleted ? 1 : 0,
              rev
            );
          }
          let mrev = medsHeadRev();
          for (const m of medsChanges) {
            mrev += 1;
            upsertMed.run(
              m.id,
              Math.round(m.given),
              m.kind,
              m.name ? String(m.name).trim().slice(0, 80) : null,
              readChild(m.child),
              m.deleted ? 1 : 0,
              mrev
            );
          }
          let srev = sympHeadRev();
          for (const s of sympChanges) {
            srev += 1;
            upsertSymp.run(
              s.id,
              Math.round(s.at),
              s.kind,
              s.name ? String(s.name).trim().slice(0, 80) : null,
              s.value == null ? null : Number(s.value),
              s.note ? String(s.note).trim().slice(0, 500) : null,
              readChild(s.child),
              s.deleted ? 1 : 0,
              srev
            );
          }
          let krev = kidsHeadRev();
          for (const c of kidsChanges) {
            krev += 1;
            upsertKid.run(
              c.id,
              String(c.name).trim().slice(0, 40),
              c.gen ? String(c.gen).trim().slice(0, 40) : '',
              Number.isFinite(c.pos) ? Math.round(c.pos) : 0,
              c.deleted ? 1 : 0,
              krev
            );
          }
          let nrev = medNotesHeadRev();
          for (const n of medNotesChanges) {
            nrev += 1;
            const child = readChild(n.child);
            upsertMedNote.run(
              medNoteId(child, n.medKey),
              child,
              n.medKey,
              n.note ? String(n.note).trim().slice(0, MED_NOTE_MAX) : '',
              n.deleted ? 1 : 0,
              nrev
            );
          }
          let rrev = medRemindersHeadRev();
          for (const r of medRemindersChanges) {
            rrev += 1;
            const child = readChild(r.child);
            const times = normalizeTimes(r.times);
            upsertMedReminder.run(
              medReminderId(child, r.medKey),
              child,
              r.medKey,
              r.label ? String(r.label).trim().slice(0, MED_LABEL_MAX) : '',
              times.join(','),
              r.enabled === false ? 0 : 1,
              // Harmonogram bez ani jednej godziny nie ma po co istniec -
              // traktujemy go jak usuniety, zeby petla go nie czytala.
              r.deleted || !times.length ? 1 : 0,
              rrev
            );
          }
          db.exec('COMMIT');
        } catch (err) {
          db.exec('ROLLBACK');
          console.error('sync failed', err);
          return json(res, 500, { error: 'zapis nieudany' });
        }
      }

      // Odsylamy wpisy WSZYSTKICH osob, a filtruje je klient. Liczniki
      // `rev` sa wspolne dla tabeli, wiec osobny kursor na kazda osobe
      // znaczylby przepisanie synchronizacji; przy kilkudziesieciu
      // wpisach na osobe nie ma czego oszczedzac.
      return json(res, 200, {
        rev: headRev(),
        medsRev: medsHeadRev(),
        sympRev: sympHeadRev(),
        kidsRev: kidsHeadRev(),
        medNotesRev: medNotesHeadRev(),
        medRemindersRev: medRemindersHeadRev(),
        now: Date.now(),
        events: selectSince.all(since).map(toWire),
        meds: selectMedsSince.all(medsSince).map(toMedWire),
        symptoms: selectSympSince.all(sympSince).map(toSympWire),
        kids: selectKidsSince.all(kidsSince).map(toKidWire),
        medNotes: selectMedNotesSince.all(medNotesSince).map(toMedNoteWire),
        medReminders: selectMedRemindersSince.all(medRemindersSince).map(toMedReminderWire),
        ...(ACCOUNT_URL ? { accountUrl: ACCOUNT_URL } : {}),
      });
    }

    // GET  /api/suggestions?child=main  -> { child, med: [...], symptom: [...] }
    // POST /api/suggestions { child, ops: [{op:'add'|'del', field, name, at}] }
    // Operacje ida paczka, bo telefon offline zbiera je w kolejce.
    if (urlPath === '/api/suggestions' && req.method === 'GET') {
      const child = readChild(new URL(req.url, 'http://x').searchParams.get('child'));
      if (!child) return json(res, 400, { error: 'zle dziecko' });
      return json(res, 200, suggestionsFor(child));
    }

    if (urlPath === '/api/suggestions' && req.method === 'POST') {
      let body;
      try { body = await readJsonObject(req, res, 64 * 1024); }
      catch { return json(res, 400, { error: 'bad json' }); }
      const child = readChild(body.child);
      if (!child) return json(res, 400, { error: 'zle dziecko' });
      const ops = Array.isArray(body.ops) ? body.ops : [];
      if (ops.length > 200) return json(res, 400, { error: 'za duzo operacji' });
      for (const o of ops) {
        const bad = validateSuggestionOp(o);
        if (bad) return json(res, 400, { error: 'odrzucona podpowiedz: ' + bad });
      }
      if (ops.length) {
        db.exec('BEGIN IMMEDIATE');
        try {
          for (const o of ops) {
            const name = o.name.trim();
            if (o.op === 'add') {
              addSuggestion.run(child, o.field, suggestionKey(name), name, Math.round(o.at || Date.now()));
            } else {
              deleteSuggestion.run(child, o.field, suggestionKey(name));
            }
          }
          db.exec('COMMIT');
        } catch (err) {
          db.exec('ROLLBACK');
          console.error('suggestions failed', err);
          return json(res, 500, { error: 'zapis nieudany' });
        }
      }
      return json(res, 200, suggestionsFor(child));
    }

    /* Powiadomienia push. Osobne endpointy obok /api/sync, ta sama
       autoryzacja ciasteczkiem - subskrypcja to adres urzadzenia, nie wpis
       w dzienniczku, wiec nie ma czego dokladac do synchronizacji.

       GET  /api/push/key         -> { key }   klucz publiczny VAPID
       POST /api/push/subscribe   { endpoint, keys: { p256dh, auth } }
       POST /api/push/unsubscribe { endpoint }
       POST /api/push/test        -> { sent, failed, gone }
       POST /api/push/pending     { endpoint } -> { title, body, pending, child?, medKey? } */

    // Klient NIE moze miec klucza na sztywno: na produkcji powstanie inny
    // niz lokalnie, a subskrypcja zrobiona na zly klucz nigdy nie zadzwoni.
    if (urlPath === '/api/push/key' && req.method === 'GET') {
      return json(res, 200, { key: vapid.publicKey });
    }

    if (urlPath === '/api/push/subscribe' && req.method === 'POST') {
      let body;
      try { body = await readJsonObject(req, res, 16 * 1024); }
      catch { return json(res, 400, { error: 'bad json' }); }
      const bad = validateSubscription(body);
      if (bad) return json(res, 400, { error: 'odrzucona subskrypcja: ' + bad });
      const keys = body.keys || {};
      try {
        insertSub.run(body.endpoint, String(keys.p256dh || ''), String(keys.auth || ''), Date.now());
      } catch (err) {
        console.error('push: zapis subskrypcji nieudany', err);
        return json(res, 500, { error: 'zapis nieudany' });
      }
      return json(res, 200, { ok: true });
    }

    if (urlPath === '/api/push/unsubscribe' && req.method === 'POST') {
      let body;
      try { body = await readJsonObject(req, res, 16 * 1024); }
      catch { return json(res, 400, { error: 'bad json' }); }
      if (typeof body.endpoint !== 'string' || !body.endpoint) {
        return json(res, 400, { error: 'zly endpoint' });
      }
      deleteSub.run(body.endpoint);
      return json(res, 200, { ok: true });
    }

    /* Jedyny sposob, zeby sprawdzic caly tor: przegladarka -> baza ->
       usluga push -> service worker. Klient podaje swoj endpoint, zeby
       test nie obudzil drugiego telefonu w domu; bez niego lecimy do
       wszystkich, bo lepiej zadzwonic za szeroko niz wcale. */
    if (urlPath === '/api/push/test' && req.method === 'POST') {
      let only = null;
      try {
        const body = JSON.parse(await readBody(req, res, 16 * 1024) || '{}');
        if (typeof body.endpoint === 'string' && body.endpoint) only = body.endpoint;
      } catch (err) {
        // Za duze cialo dostalo juz 413 - nic nie wysylamy.
        if (err && err.status === 413) return;
        /* brak ciala albo smieci — wysylamy do wszystkich */
      }
      const out = await pushToAll(only);
      return json(res, 200, out);
    }

    /* Co pokazac w powiadomieniu. Push leci BEZ tresci, wiec service worker
       dopytuje o nia tym endpointem - zna swoj adres subskrypcji
       (`pushManager.getSubscription()`), wiec pyta o siebie.

       Adres sprawdzamy w `push_subs`: pytanie z adresu, ktorego nie znamy
       (subskrypcja wycofana, a push byl juz w drodze), dostaje neutralna
       tresc, a nie szczegoly przypomnienia.

       Gdy nic nie czeka - push testowy albo sygnal bez przypomnienia -
       wraca neutralny komunikat, a NIE stara tresc. */
    if (urlPath === '/api/push/pending' && req.method === 'POST') {
      let endpoint = '';
      try {
        const body = JSON.parse(await readBody(req, res, 16 * 1024) || '{}');
        if (typeof body.endpoint === 'string') endpoint = body.endpoint;
      } catch (err) {
        if (err && err.status === 413) return;
        /* brak ciala - traktujemy jak nieznane urzadzenie */
      }
      const known = endpoint
        ? !!db.prepare('SELECT 1 FROM push_subs WHERE endpoint = ?').get(endpoint)
        : false;
      if (!known) {
        return json(res, 200, { title: NEUTRAL_NOTE.title, body: NEUTRAL_NOTE.body, pending: 0 });
      }
      return json(res, 200, pendingNotification(Date.now()));
    }

    return json(res, 404, { error: 'not found' });
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'method not allowed');
  return serveStatic(req, res, urlPath);
}

server.listen(PORT, () => console.log('little-diary: nasluchuje na ' + PORT + ', dane w ' + DATA_DIR));

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    server.close(() => {
      try { db.close(); } catch {}
      process.exit(0);
    });
  });
}
