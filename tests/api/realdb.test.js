// Praca na prawdziwej bazie. Backend w Go ma wstać na bazie z istniejącego
// wdrożenia (także starej `sen.db`) i oddać te same dane, nic nie gubiąc.
//
// Plik bazy podaje zmienna LD_TEST_DB (ścieżka widoczna dla procesu testów,
// np. zamontowana w kontenerze). Test pracuje na KOPII w katalogu
// tymczasowym — oryginał nie jest otwierany do zapisu. Bez zmiennej test jest
// pomijany.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startServer, req, login } = require('./helpers');

const SRC = (process.env.LD_TEST_DB || '').trim();

// Tabela w bazie -> lista w odpowiedzi sync.
const TABLES = {
  events: 'events',
  meds: 'meds',
  symptoms: 'symptoms',
  children: 'kids',
  med_notes: 'medNotes',
  med_reminders: 'medReminders',
};

function countRows(file) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file);
  try {
    const out = {};
    for (const t of Object.keys(TABLES).concat(['push_subs', 'push_keys'])) {
      const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
      out[t] = exists ? Number(db.prepare('SELECT COUNT(*) AS c FROM ' + t).get().c) : null;
    }
    const key = out.push_keys ? db.prepare("SELECT public_key FROM push_keys WHERE id = 'vapid'").get() : null;
    out.vapidPublic = key ? key.public_key : null;
    return out;
  } finally {
    db.close();
  }
}

test('logowanie i pełny sync na kopii prawdziwej bazy', { skip: SRC ? false : 'brak LD_TEST_DB' }, async () => {
  assert.ok(fs.existsSync(SRC), 'LD_TEST_DB wskazuje na nieistniejacy plik: ' + SRC);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ld-realdb-'));
  // Nazwa, której użyje backend: stara instalacja ma `sen.db`, nowa
  // `little-diary.db`. Inną nazwę traktujemy jak nową.
  const name = path.basename(SRC) === 'sen.db' ? 'sen.db' : 'little-diary.db';
  const dbFile = path.join(dataDir, name);
  fs.copyFileSync(SRC, dbFile);
  for (const ext of ['-wal', '-shm']) {
    if (fs.existsSync(SRC + ext)) fs.copyFileSync(SRC + ext, dbFile + ext);
  }

  const before = countRows(dbFile);
  const srv = await startServer({ dataDir });
  let after;
  try {
    assert.match(srv.logs, new RegExp(name.replace('.', '\\.')), 'backend nie wybral pliku ' + name);
    const token = await login(srv);
    const r = await req(srv, '/api/sync', { token, body: {} });
    assert.equal(r.status, 200);
    const d = r.json;

    if (before.vapidPublic) {
      const k = await req(srv, '/api/push/key', { token });
      assert.equal(k.json.key, before.vapidPublic, 'backend nie uzyl kluczy VAPID z bazy');
    }

    await srv.stop();
    after = countRows(dbFile);
    console.log('wiersze przed:', JSON.stringify(before));
    console.log('wiersze po:   ', JSON.stringify(after));

    // Odpowiedź sync z kursorami 0 to wszystkie wiersze tabel (z nagrobkami).
    for (const [table, key] of Object.entries(TABLES)) {
      assert.equal(d[key].length, after[table], table + ': ' + d[key].length + ' w odpowiedzi, ' + after[table] + ' w bazie');
      // Backend nie może zgubić ani dopisać danych użytkownika. Wyjątek:
      // baza bez żadnej osoby dostaje automatycznie `main`.
      if (before[table] !== null && !(table === 'children' && before[table] === 0)) {
        assert.equal(after[table], before[table], table + ': liczba wierszy zmienila sie po starcie');
      }
    }
    assert.ok(d.events.length + d.meds.length + d.symptoms.length > 0, 'baza nie ma zadnych wpisow');
    assert.equal(after.push_subs, before.push_subs, 'zmienila sie liczba subskrypcji push');
  } finally {
    await srv.cleanup();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
