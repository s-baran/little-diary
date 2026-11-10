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
const PUBLIC_DIR = path.join(__dirname, 'public');

if (!PASSWORD || !SECRET) {
  console.error('APP_PASSWORD / APP_SECRET nie sa ustawione - odmawiam startu.');
  process.exit(1);
}

fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'sen.db'));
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
const readChild = (v) => (v == null || v === '' ? DEFAULT_CHILD : CHILD_RE.test(v) ? v : null);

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

function tokenValid(token) {
  if (typeof token !== 'string') return false;
  const dot = token.lastIndexOf('.');
  if (dot < 1) return false;
  const mac = Buffer.from(token.slice(dot + 1));
  const expected = Buffer.from(sign(token.slice(0, dot)));
  if (mac.length !== expected.length) return false;
  if (!crypto.timingSafeEqual(mac, expected)) return false;
  return Number(token.slice(0, dot)) > Date.now();
}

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

function clientIp(req) {
  // Do kontenera puka wylacznie nasz nginx, wiec temu naglowkowi ufamy.
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd) return fwd.split(',')[0].trim();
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
  const data = Buffer.from(body);
  res.writeHead(status, Object.assign({ 'Content-Length': data.length }, headers || {}));
  res.end(data);
}

function json(res, status, obj, headers) {
  send(res, status, JSON.stringify(obj),
    Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, headers || {}));
}

function readBody(req, limit) {
  const max = limit || 256 * 1024;
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > max) { reject(new Error('payload too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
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
function validateMedNote(n) {
  if (!n || typeof n !== 'object') return 'brak obiektu';
  if (typeof n.medKey !== 'string') return 'zly klucz leku';
  const key = n.medKey;
  if (!key || key.length > 96) return 'zly klucz leku';
  if (/[\u0000-\u001f]/.test(key)) return 'zly klucz leku';
  if (!MED_KINDS.has(key) && !key.startsWith('other:')) return 'zly klucz leku';
  if (key === 'other:') return 'zly klucz leku';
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

// ---------- server ----------

const COOKIE_BASE = 'Path=/; HttpOnly; Secure; SameSite=Lax';

const server = http.createServer(async (req, res) => {
  let urlPath;
  try {
    urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  } catch {
    return send(res, 400, 'bad request');
  }

  if (urlPath === '/api/health') return json(res, 200, { ok: true });

  if (urlPath === '/api/login' && req.method === 'POST') {
    const ip = clientIp(req);
    if (throttled(ip)) {
      return json(res, 429, { error: 'Za duzo prob. Sprobuj za 10 minut.' }, { 'Retry-After': '600' });
    }
    let body;
    try { body = JSON.parse(await readBody(req)); }
    catch { return json(res, 400, { error: 'bad json' }); }
    if (!passwordMatches(body.password)) {
      noteFailure(ip);
      return json(res, 401, { error: 'Zle haslo' });
    }
    attempts.delete(ip);
    return json(res, 200, { ok: true }, {
      'Set-Cookie': `sen_auth=${makeToken()}; ${COOKIE_BASE}; Max-Age=${TOKEN_DAYS * 86400}`,
    });
  }

  if (urlPath === '/api/logout' && req.method === 'POST') {
    return json(res, 200, { ok: true }, { 'Set-Cookie': `sen_auth=; ${COOKIE_BASE}; Max-Age=0` });
  }

  if (urlPath.startsWith('/api/')) {
    if (!tokenValid(parseCookies(req.headers.cookie).sen_auth)) {
      return json(res, 401, { error: 'unauthorized' });
    }

    if (urlPath === '/api/sync' && req.method === 'POST') {
      let body;
      try { body = JSON.parse(await readBody(req)); }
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
      if (changes.length + medsChanges.length + sympChanges.length +
          kidsChanges.length + medNotesChanges.length > 500) {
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

      // Sen i leki ida w JEDNEJ transakcji - albo zapisuje sie wszystko,
      // albo nic. Inaczej blad w polowie zostawilby telefon w stanie,
      // w ktorym czesc kolejki uznano za wyslana.
      if (changes.length || medsChanges.length || sympChanges.length ||
          kidsChanges.length || medNotesChanges.length) {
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
        now: Date.now(),
        events: selectSince.all(since).map(toWire),
        meds: selectMedsSince.all(medsSince).map(toMedWire),
        symptoms: selectSympSince.all(sympSince).map(toSympWire),
        kids: selectKidsSince.all(kidsSince).map(toKidWire),
        medNotes: selectMedNotesSince.all(medNotesSince).map(toMedNoteWire),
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
      try { body = JSON.parse(await readBody(req, 64 * 1024)); }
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

    return json(res, 404, { error: 'not found' });
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'method not allowed');
  return serveStatic(req, res, urlPath);
});

server.listen(PORT, () => console.log('sen: nasluchuje na ' + PORT + ', dane w ' + DATA_DIR));

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    server.close(() => {
      try { db.close(); } catch {}
      process.exit(0);
    });
  });
}
