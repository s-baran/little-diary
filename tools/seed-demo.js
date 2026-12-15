/* ------------------------------------------------------------------
   Dane demonstracyjne — wypełnia bazę WYMYŚLONYMI wpisami, żeby apka po
   świeżym klonie pokazywała działające ekrany, a nie puste karty.

   Wszystkie imiona, nazwy leków i pomiary są fikcyjne. Skrypt nigdy nie
   kopiuje niczyjej prawdziwej historii — generuje ją od zera.

   Uruchomienie (Node 24 z `node:sqlite`, więc w kontenerze; katalog
   `tools` nie jest w obrazie, dlatego podmontowujemy go z repozytorium):

     docker compose run --rm -v "$PWD/tools:/app/tools" little-diary node tools/seed-demo.js

   Albo bez compose, na gotowym obrazie i własnym katalogu danych:

     docker run --rm -v "$PWD/tools:/app/tools" -v "$PWD/data:/data" \
       -e APP_PASSWORD=x -e APP_SECRET=x little-diary:latest node tools/seed-demo.js

   Flagi:
     --force   nadpisz bazę, która już ma wpisy (domyślnie skrypt odmawia)
     --help    krótka pomoc

   Czasy liczymy ZAWSZE od chwili uruchomienia („dziś − 3 dni”), nigdy
   jako sztywne daty — inaczej po miesiącu demo pokazywałoby pustkę.
   Wpisy wypadające w przyszłość są pomijane, bo apka zapisuje fakty.
   ------------------------------------------------------------------ */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = process.env.DATA_DIR || '/data';
/* Ten sam wybor pliku, co w `server/server.js`: nowa nazwa, a gdy jej nie ma,
   a stary `sen.db` lezy w katalogu danych — siadamy na starym pliku.
   Inaczej demo zasialoby pusta baze obok prawdziwej. */
const DB_PATH = (() => {
  const nowy = path.join(DATA_DIR, 'little-diary.db');
  const stary = path.join(DATA_DIR, 'sen.db');
  if (!fs.existsSync(nowy) && fs.existsSync(stary)) return stary;
  return nowy;
})();

const args = process.argv.slice(2);
const FORCE = args.includes('--force');

if (args.includes('--help') || args.includes('-h')) {
  console.log('seed-demo.js [--force]   dane demonstracyjne w ' + DB_PATH);
  process.exit(0);
}

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const NOW = Date.now();

/* Lokalna północ dnia „dziś − n”. Liczymy po kalendarzu, a nie odejmując
   24 godziny, żeby zmiana czasu nie przesunęła całego demo o godzinę. */
function midnight(daysAgo) {
  const d = new Date(NOW);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - daysAgo);
  return d.getTime();
}

// Chwila dnia „dziś − daysAgo” o godzinie h:m czasu lokalnego.
const at = (daysAgo, h, m = 0) => midnight(daysAgo) + h * HOUR + m * MIN;

// Ta sama reguła, co `autoType` w kliencie: wieczór i noc to sen nocny.
const typeAt = (ts) => {
  const h = new Date(ts).getHours();
  return h >= 18 || h < 5 ? 'night' : 'nap';
};

// Identyfikatory są stabilne i czytelne — demo wolno zasiać dwa razy
// i nie robi to duplikatów tego samego wpisu.
let seq = 0;
const uid = (prefix) => 'demo-' + prefix + '-' + String(++seq).padStart(3, '0');

// ---------- schemat ----------

/* Lustro DDL z `server/server.js` — wyłącznie `CREATE TABLE IF NOT EXISTS`,
   bez żadnej zmiany schematu. Skrypt musi działać też na katalogu, w
   którym serwer jeszcze nigdy nie wystartował. */
fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY, start INTEGER NOT NULL, finish INTEGER,
    type TEXT NOT NULL, note TEXT, deleted INTEGER NOT NULL DEFAULT 0,
    rev INTEGER NOT NULL, child TEXT NOT NULL DEFAULT 'main'
  );
  CREATE INDEX IF NOT EXISTS idx_events_rev ON events(rev);

  CREATE TABLE IF NOT EXISTS meds (
    id TEXT PRIMARY KEY, given INTEGER NOT NULL, kind TEXT NOT NULL,
    name TEXT, deleted INTEGER NOT NULL DEFAULT 0, rev INTEGER NOT NULL,
    child TEXT NOT NULL DEFAULT 'main'
  );
  CREATE INDEX IF NOT EXISTS idx_meds_rev ON meds(rev);

  CREATE TABLE IF NOT EXISTS symptoms (
    id TEXT PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL,
    name TEXT, value REAL, note TEXT, deleted INTEGER NOT NULL DEFAULT 0,
    rev INTEGER NOT NULL, child TEXT NOT NULL DEFAULT 'main'
  );
  CREATE INDEX IF NOT EXISTS idx_symptoms_rev ON symptoms(rev);

  CREATE TABLE IF NOT EXISTS children (
    id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '',
    gen TEXT NOT NULL DEFAULT '', pos INTEGER NOT NULL DEFAULT 0,
    deleted INTEGER NOT NULL DEFAULT 0, rev INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_children_rev ON children(rev);

  CREATE TABLE IF NOT EXISTS suggestions (
    child TEXT NOT NULL, field TEXT NOT NULL, key TEXT NOT NULL,
    name TEXT NOT NULL, uses INTEGER NOT NULL DEFAULT 0,
    last_used INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (child, field, key)
  );

  CREATE TABLE IF NOT EXISTS med_notes (
    id TEXT PRIMARY KEY, child TEXT NOT NULL DEFAULT 'main',
    med_key TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
    deleted INTEGER NOT NULL DEFAULT 0, rev INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_med_notes_rev ON med_notes(rev);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_med_notes_pair ON med_notes(child, med_key);

  CREATE TABLE IF NOT EXISTS med_reminders (
    id TEXT PRIMARY KEY, child TEXT NOT NULL DEFAULT 'main',
    med_key TEXT NOT NULL, label TEXT NOT NULL DEFAULT '',
    times TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1,
    deleted INTEGER NOT NULL DEFAULT 0, rev INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_med_reminders_rev ON med_reminders(rev);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_med_reminders_pair ON med_reminders(child, med_key);
`);

// ---------- bezpiecznik ----------

/* Nikt nie ma prawa stracić prawdziwego dzienniczka przez pomyłkowe
   uruchomienie demo. Pusta pierwsza osoba bez imienia (zakłada ją serwer
   na starcie) nie jest „danymi” — wszystko inne jest. */
const count = (sql) => Number(db.prepare(sql).get().c);
const zajete = {
  sen: count('SELECT COUNT(*) AS c FROM events'),
  leki: count('SELECT COUNT(*) AS c FROM meds'),
  objawy: count('SELECT COUNT(*) AS c FROM symptoms'),
  osoby: count("SELECT COUNT(*) AS c FROM children WHERE name <> '' OR id <> 'main'"),
  notatki: count('SELECT COUNT(*) AS c FROM med_notes'),
  przypomnienia: count('SELECT COUNT(*) AS c FROM med_reminders'),
};
const suma = Object.values(zajete).reduce((a, b) => a + b, 0);

if (suma && !FORCE) {
  console.error('Baza ' + DB_PATH + ' juz zawiera dane:');
  for (const [k, v] of Object.entries(zajete)) if (v) console.error('  ' + k + ': ' + v);
  console.error('');
  console.error('Odmawiam nadpisania. Jesli na pewno chcesz skasowac te wpisy');
  console.error('i wstawic dane demonstracyjne, uruchom ponownie z --force.');
  process.exit(1);
}

if (suma && FORCE) {
  console.log('--force: kasuje ' + suma + ' istniejacych wpisow');
  for (const t of ['events', 'meds', 'symptoms', 'children', 'suggestions',
                   'med_notes', 'med_reminders']) {
    db.exec('DELETE FROM ' + t);
  }
}

// ---------- osoby ----------

/* Dwoje dzieci, bo apka jest wieloosobowa i puste przełączanie osób nic
   nie pokazuje. Pierwsza osoba MUSI mieć id `main` — tak wygląda klucz
   w całym API. `gen` to dopełniacz imienia, normalnie liczy go klient. */
const OLA = 'main';
const KUBA = 'kuba';

/* `INSERT OR REPLACE`, bo pusta osoba `main` zakładana przez serwer przy
   starcie już w bazie siedzi — bezpiecznik wyżej świadomie jej nie liczy
   jako danych, więc zwykły INSERT wywracałby się tu na kluczu głównym
   przy zasiewie po pierwszym `docker compose up`. */
const insChild = db.prepare(
  'INSERT OR REPLACE INTO children (id, name, gen, pos, deleted, rev) VALUES (?, ?, ?, ?, 0, ?)'
);
let childRev = 0;
insChild.run(OLA, 'Ola', 'Oli', 0, ++childRev);
insChild.run(KUBA, 'Kuba', 'Kuby', 1, ++childRev);

// ---------- sen ----------

const insEvent = db.prepare(`
  INSERT INTO events (id, start, finish, type, note, child, deleted, rev)
  VALUES (?, ?, ?, ?, '', ?, 0, ?)
`);
let eventRev = 0;
let snuWpisow = 0;

/* Wpis w przyszłości nie ma sensu, a wpis zaczęty w przeszłości i
   kończący się w przyszłości jest po prostu snem, który trwa — i to
   właśnie on zapala licznik na karcie „Sen”. */
function dodajSen(start, finish, child) {
  if (start >= NOW) return;
  const koniec = finish > NOW ? null : finish;
  insEvent.run(uid('sen'), start, koniec, typeAt(start), child, ++eventRev);
  snuWpisow++;
}

/* Tydzień rytmu dnia: sen nocny z wieczora na ranek plus drzemki. Godziny
   drgają z dnia na dzień, żeby lista dni nie wyglądała jak kopia. */
const DRGANIE = [0, 15, -10, 25, -20, 10, 5];   // minuty, jeden na dzień

for (let d = 7; d >= 0; d--) {
  const j = DRGANIE[d % DRGANIE.length];
  // Sen nocny: zasypianie poprzedniego wieczora, pobudka tego rana.
  dodajSen(at(d + 1, 20, 10 + j), at(d, 6, 30 + j), OLA);
  // Przedpołudniowa drzemka nie zdarza się codziennie.
  if (d % 2 === 0) dodajSen(at(d, 9, 40 + j), at(d, 10, 35 + j), OLA);
  // Popołudniowa jest regułą.
  dodajSen(at(d, 12, 50 + j), at(d, 14, 20 + j), OLA);
}

/* Karta „Sen” żyje licznikiem, więc demo musi mieć świeży wpis niezależnie
   od godziny zasiewu: jeśli ostatni sen skończył się dawno, dokładamy
   jeszcze jeden, zamknięty niedawno. Pokrywanie się z wpisem z rytmu jest
   wykluczone — bierzemy tylko lukę po jego końcu. */
const ostatniKoniec = Number(
  db.prepare("SELECT COALESCE(MAX(finish), 0) AS m FROM events WHERE child = ?").get(OLA).m
);
const trwa = !!Number(
  db.prepare('SELECT COUNT(*) AS c FROM events WHERE finish IS NULL').get().c
);
const SWIEZY_DO = 100 * MIN;            // koniec: tyle temu
const SWIEZY_OD = SWIEZY_DO + 95 * MIN; // początek: tyle temu
if (!trwa && NOW - ostatniKoniec > 3 * HOUR && NOW - SWIEZY_OD > ostatniKoniec) {
  dodajSen(NOW - SWIEZY_OD, NOW - SWIEZY_DO, OLA);
}

// Drugie dziecko ma swój, krótszy ślad — osoby są rozdzielone.
for (let d = 2; d >= 0; d--) {
  dodajSen(at(d + 1, 19, 50), at(d, 6, 15), KUBA);
  dodajSen(at(d, 13, 10), at(d, 14, 5), KUBA);
}

// ---------- leki ----------

const insMed = db.prepare(`
  INSERT INTO meds (id, given, kind, name, child, deleted, rev)
  VALUES (?, ?, ?, ?, ?, 0, ?)
`);
let medRev = 0;
let lekowPodan = 0;

// Presety apki mają własne `kind`; wszystko wpisane ręcznie to 'other'.
const PRESETY = { Paracetamol: 'paracetamol', Ibuprom: 'ibuprom' };
const kindOf = (name) => PRESETY[name] || 'other';
const medKey = (name) =>
  PRESETY[name] ? PRESETY[name] : 'other:' + name.trim().toLowerCase();

function dodajLek(name, ts, child) {
  if (ts >= NOW) return;
  insMed.run(uid('lek'), ts, kindOf(name), name, child, ++medRev);
  lekowPodan++;
}

/* Nazwy są opisowe, a nie markowe — tak właśnie wpisuje je rodzic i nic
   w demo nie udaje konkretnego preparatu.

   Rozkład jest dobrany pod kafelki szybkiego dodawania na karcie „Leki”:
   dwa presety stoją zawsze, cztery miejsca idą do najczęściej podawanych
   z ostatniego tygodnia, a piąte jest zarezerwowane dla leku podanego
   ostatnio — dlatego „Elektrolity” mają jedno, dzisiejsze podanie. */
const KURACJE = [
  // nazwa,               dni wstecz,     godziny
  ['Syrop na kaszel',     [4, 3, 2, 1, 0], [8, 20]],
  ['Krople do nosa',      [3, 2, 1],       [9, 21]],
  ['Witamina D3',         [5, 4, 3, 2, 1, 0], [9]],
  ['Probiotyk',           [4, 3, 2, 1, 0], [13]],
];

for (const [name, dni, godziny] of KURACJE) {
  for (const d of dni) for (const h of godziny) dodajLek(name, at(d, h, 15), OLA);
}

// Gorączkowe dwa dni: tu widać, po co w ogóle jest historia podań.
for (const [d, h] of [[5, 19], [4, 8], [4, 14], [4, 21], [3, 7], [3, 19]]) {
  dodajLek('Paracetamol', at(d, h, 40), OLA);
}
for (const [d, h] of [[4, 11], [4, 17], [3, 12]]) {
  dodajLek('Ibuprom', at(d, h, 20), OLA);
}

// Lek podany ostatnio — zajmuje piąty kafelek, choćby był podany raz.
dodajLek('Elektrolity', NOW - 3 * HOUR - 25 * MIN, OLA);

// Drugie dziecko: osobna, krótka historia.
for (const [d, h] of [[2, 9], [1, 9], [0, 9]]) dodajLek('Witamina D3', at(d, h, 30), KUBA);
dodajLek('Paracetamol', at(1, 18, 10), KUBA);

// ---------- objawy ----------

const insSymptom = db.prepare(`
  INSERT INTO symptoms (id, at, kind, name, value, note, child, deleted, rev)
  VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
`);
let sympRev = 0;
let objawowWpisow = 0;
let pomiarowTemp = 0;

function dodajObjaw(ts, kind, { name = '', value = null, note = '' } = {}, child = OLA) {
  if (ts >= NOW) return;
  insSymptom.run(uid('objaw'), ts, kind, name, value, note, child, ++sympRev);
  objawowWpisow++;
  if (kind === 'fever' && value != null) pomiarowTemp++;
}

/* Pomiary temperatury pod wykres na karcie „Choroba”: kilka pomiarów
   jednego dnia, wyraźny szczyt na drugim dniu — i CELOWA dziura trzeciego
   dnia. Przerwa dłuższa niż 18 godzin rozcina krzywą na kawałki, więc
   opuszczona doba jest na wykresie widoczna jako brak linii, a nie jako
   wymyślony przebieg. */
const TEMPERATURY = [
  [5, 18, 40, 37.2],
  [4,  8, 10, 38.6],
  [4, 12, 30, 39.1],
  [4, 15,  0, 38.2],
  [4, 20, 15, 38.9],
  // dzień 3: ani jednego pomiaru — przerwa w linii
  [2,  8, 20, 37.9],
  [2, 13, 10, 37.4],
  [2, 19, 50, 37.6],
  [1,  9,  0, 37.1],
  [1, 14,  0, 36.9],
  [1, 20, 30, 37.3],
  [0,  8, 30, 36.8],
];
for (const [d, h, m, v] of TEMPERATURY) dodajObjaw(at(d, h, m), 'fever', { value: v });

// Ostatni pomiar zawsze świeży, żeby karta „Choroba” nie wyglądała na martwą.
dodajObjaw(NOW - 2 * HOUR - 10 * MIN, 'fever', { value: 36.9 });

// Reszta objawów to samo „było o tej godzinie” — bez wartości.
dodajObjaw(at(5, 17, 20), 'fussy');
dodajObjaw(at(4, 9, 5), 'cough');
dodajObjaw(at(4, 10, 0), 'runny_nose');
dodajObjaw(at(4, 13, 45), 'poor_eating');
dodajObjaw(at(3, 11, 30), 'cough');
dodajObjaw(at(3, 16, 10), 'other', { name: 'Ból brzucha', note: 'Po obiedzie, minęło po godzinie.' });
dodajObjaw(at(2, 9, 40), 'runny_nose');
dodajObjaw(at(1, 10, 20), 'cough');
dodajObjaw(at(1, 19, 0), 'poor_drinking');
dodajObjaw(at(2, 20, 30), 'cough', {}, KUBA);

// ---------- podpowiedzi nazw ----------

/* To, co raz wpisano w „Inne…”, wraca jako chip pod polem — więc demo
   musi mieć te nazwy także tutaj, nie tylko w historii. Klucz to nazwa
   po trim + lowercase, dokładnie jak w `server/server.js`. */
const insSugg = db.prepare(`
  INSERT INTO suggestions (child, field, key, name, uses, last_used, deleted)
  VALUES (?, ?, ?, ?, ?, ?, 0)
`);
const suggKey = (s) => String(s).trim().toLocaleLowerCase('pl-PL');

for (const [name, uses] of [['Syrop na kaszel', 10], ['Krople do nosa', 6],
                            ['Witamina D3', 6], ['Probiotyk', 5], ['Elektrolity', 1]]) {
  insSugg.run(OLA, 'med', suggKey(name), name, uses, NOW - 3 * HOUR);
}
insSugg.run(OLA, 'symptom', suggKey('Ból brzucha'), 'Ból brzucha', 1, at(3, 16, 10));
insSugg.run(KUBA, 'med', suggKey('Witamina D3'), 'Witamina D3', 3, at(0, 9, 30));

// ---------- notatka i przypomnienie ----------

/* Notatka należy do pary (osoba, lek), a jej `id` jest WYLICZANE z tej
   pary — tak samo jak w `server/server.js`. Treść to zapis zalecenia lekarza,
   a nie podpowiedź apki. */
const noteId = (child, key) => child + '|' + key;

db.prepare(`
  INSERT INTO med_notes (id, child, med_key, note, deleted, rev) VALUES (?, ?, ?, ?, 0, 1)
`).run(noteId(OLA, medKey('Syrop na kaszel')), OLA, medKey('Syrop na kaszel'),
  '2 x dziennie po 5 ml, po jedzeniu. Kuracja 7 dni.');

// Przypomnienie to stałe godziny w ciągu doby, zapisane po przecinku.
db.prepare(`
  INSERT INTO med_reminders (id, child, med_key, label, times, enabled, deleted, rev)
  VALUES (?, ?, ?, ?, ?, 1, 0, 1)
`).run(noteId(OLA, medKey('Syrop na kaszel')), OLA, medKey('Syrop na kaszel'),
  'Syrop na kaszel', '08:00,20:00');

// ---------- podsumowanie ----------

console.log('Dane demonstracyjne zapisane w ' + DB_PATH);
console.log('  osoby:              ' + count('SELECT COUNT(*) AS c FROM children'));
console.log('  wpisy snu:          ' + snuWpisow);
console.log('  podania lekow:      ' + lekowPodan);
console.log('  objawy (razem):     ' + objawowWpisow);
console.log('  w tym pomiary temp: ' + pomiarowTemp);
console.log('  notatki do lekow:   ' + count('SELECT COUNT(*) AS c FROM med_notes'));
console.log('  przypomnienia:      ' + count('SELECT COUNT(*) AS c FROM med_reminders'));
db.close();
