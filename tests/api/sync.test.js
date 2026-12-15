// /api/sync — serce apki. Telefon wysyła kolejkę zmian i kursory `*Since`,
// serwer zapisuje wszystko w jednej transakcji i odsyła wiersze z rev większym
// niż kursor. Kształt odpowiedzi musi zostać bez zmian, bo web/app.js się nie
// zmienia przy przejściu na Go.

'use strict';

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, req, login, newId } = require('./helpers');

let srv;
let token;
before(async () => { srv = await startServer(); token = await login(srv); });
after(async () => { await srv.cleanup(); });

const sync = async (body = {}) => {
  const r = await req(srv, '/api/sync', { token, body });
  return r;
};
const ok = async (body) => {
  const r = await sync(body);
  assert.equal(r.status, 200, r.text);
  return r.json;
};
const byId = (list, id) => list.find((x) => x.id === id);
const MIN = 60000;

// Kształt, na którym polega web/app.js: liczniki rev, `now` i sześć list.
describe('kształt odpowiedzi', () => {
  test('pusty sync (stary klient bez pól) zwraca pełny stan', async () => {
    const d = await ok({});
    for (const k of ['rev', 'medsRev', 'sympRev', 'kidsRev', 'medNotesRev', 'medRemindersRev', 'now']) {
      assert.ok(Number.isInteger(d[k]), k + ' nie jest liczba calkowita');
    }
    assert.ok(Math.abs(d.now - Date.now()) < 5 * MIN, 'now daleko od zegara');
    for (const k of ['events', 'meds', 'symptoms', 'kids', 'medNotes', 'medReminders']) {
      assert.ok(Array.isArray(d[k]), k + ' nie jest lista');
    }
  });

  // Świeża baza ma od razu pierwszą osobę `main` z pustym imieniem — apka bez
  // osoby byłaby martwa, a imię uzupełnia ekran powitania.
  test('świeża baza ma osobę main', async () => {
    const d = await ok({});
    const main = byId(d.kids, 'main');
    assert.deepEqual(
      { id: main.id, name: main.name, gen: main.gen, pos: main.pos, deleted: main.deleted },
      { id: 'main', name: '', gen: '', pos: 0, deleted: false },
    );
    assert.ok(Number.isInteger(main.rev) && main.rev >= 1);
    assert.ok(d.kidsRev >= main.rev);
  });

  test('GET /api/sync nie jest synchronizacją (4xx)', async () => {
    const r = await req(srv, '/api/sync', { token });
    assert.ok(r.status >= 400 && r.status < 500, 'status ' + r.status);
  });
});

// Sen (events): przedział start–finish, typ night/nap, notatka, osoba.
describe('events (sen)', () => {
  test('zapis i odczyt z pełnym kształtem wiersza', async () => {
    const id = newId();
    const start = Date.now() - 3 * 3600 * 1000;
    const d = await ok({ changes: [{ id, start, finish: start + 3600000, type: 'night', note: 'spal' }] });
    const e = byId(d.events, id);
    assert.deepEqual(
      { id: e.id, start: e.start, finish: e.finish, type: e.type, note: e.note, child: e.child, deleted: e.deleted },
      { id, start, finish: start + 3600000, type: 'night', note: 'spal', child: 'main', deleted: false },
    );
    assert.ok(Number.isInteger(e.rev));
    assert.equal(d.rev, Math.max(...d.events.map((x) => x.rev)));
  });

  test('trwający sen ma finish null, brak notatki to pusty tekst', async () => {
    const id = newId();
    const d = await ok({ changes: [{ id, start: Date.now() - MIN, finish: null, type: 'nap' }] });
    const e = byId(d.events, id);
    assert.equal(e.finish, null);
    assert.equal(e.note, '');
  });

  // Kursor `since`: drugi telefon dostaje tylko to, czego jeszcze nie widział.
  test('since zwraca tylko nowsze wiersze', async () => {
    const a = newId();
    const d1 = await ok({ changes: [{ id: a, start: Date.now() - 2 * MIN, finish: Date.now() - MIN, type: 'nap' }] });
    const d2 = await ok({ since: d1.rev });
    assert.equal(d2.events.length, 0);
    assert.equal(d2.rev, d1.rev);
    const b = newId();
    const d3 = await ok({ since: d1.rev, changes: [{ id: b, start: Date.now() - MIN, type: 'nap' }] });
    assert.deepEqual(d3.events.map((e) => e.id), [b]);
    assert.ok(d3.rev > d1.rev);
  });

  // Konflikt dwóch telefonów: wygrywa zapis, który dotarł później, a obaj
  // dostają jego wersję z nowym rev.
  test('ostatni zapis wygrywa i podbija rev', async () => {
    const id = newId();
    const start = Date.now() - 2 * 3600000;
    const d1 = await ok({ changes: [{ id, start, finish: start + 1000, type: 'nap', note: 'telefon A' }] });
    const rev1 = byId(d1.events, id).rev;
    const d2 = await ok({ since: d1.rev, changes: [{ id, start, finish: start + 2000, type: 'night', note: 'telefon B' }] });
    const e = byId(d2.events, id);
    assert.equal(e.note, 'telefon B');
    assert.equal(e.type, 'night');
    assert.ok(e.rev > rev1);
    const all = await ok({});
    assert.equal(all.events.filter((x) => x.id === id).length, 1);
    assert.equal(byId(all.events, id).note, 'telefon B');
  });

  // Usunięcie to nagrobek (deleted:true), żeby drugi telefon też je wykonał.
  test('usunięcie wraca jako deleted:true', async () => {
    const id = newId();
    const start = Date.now() - 3600000;
    const d1 = await ok({ changes: [{ id, start, type: 'nap' }] });
    const d2 = await ok({ since: d1.rev, changes: [{ id, start, type: 'nap', deleted: true }] });
    assert.equal(byId(d2.events, id).deleted, true);
    assert.equal(byId((await ok({})).events, id).deleted, true);
  });

  test('klucz child jest zapisywany i odsyłany', async () => {
    const id = newId();
    const d = await ok({ changes: [{ id, start: Date.now() - MIN, type: 'nap', child: 'kid-2' }] });
    assert.equal(byId(d.events, id).child, 'kid-2');
  });
});

// Leki: punkt w czasie, rodzaj (preset albo other + nazwa).
describe('meds (leki)', () => {
  test('zapis, kursor medsSince i usunięcie', async () => {
    const id = newId();
    const given = Date.now() - 10 * MIN;
    const d1 = await ok({ medsChanges: [{ id, given, kind: 'paracetamol' }] });
    const m = byId(d1.meds, id);
    assert.deepEqual(
      { id: m.id, given: m.given, kind: m.kind, name: m.name, child: m.child, deleted: m.deleted },
      { id, given, kind: 'paracetamol', name: '', child: 'main', deleted: false },
    );
    assert.equal(d1.medsRev, Math.max(...d1.meds.map((x) => x.rev)));
    const d2 = await ok({ medsSince: d1.medsRev });
    assert.equal(d2.meds.length, 0);
    const d3 = await ok({ medsSince: d1.medsRev, medsChanges: [{ id, given, kind: 'paracetamol', deleted: true }] });
    assert.deepEqual(d3.meds.map((x) => [x.id, x.deleted]), [[id, true]]);
  });

  test('lek "other" z nazwą i osobą', async () => {
    const id = newId();
    const d = await ok({ medsChanges: [{ id, given: Date.now() - MIN, kind: 'other', name: 'Floxal', child: 'kid-2' }] });
    const m = byId(d.meds, id);
    assert.equal(m.name, 'Floxal');
    assert.equal(m.child, 'kid-2');
  });
});

// Objawy: gorączka ma wartość, reszta tylko godzinę.
describe('symptoms (objawy)', () => {
  test('gorączka z wartością i objaw bez wartości', async () => {
    const f = newId();
    const c = newId();
    const at = Date.now() - 5 * MIN;
    const d = await ok({
      sympChanges: [
        { id: f, at, kind: 'fever', value: 38.6, note: 'wieczorem' },
        { id: c, at, kind: 'cough' },
      ],
    });
    const fe = byId(d.symptoms, f);
    assert.deepEqual(
      { id: fe.id, at: fe.at, kind: fe.kind, name: fe.name, value: fe.value, note: fe.note, child: fe.child, deleted: fe.deleted },
      { id: f, at, kind: 'fever', name: '', value: 38.6, note: 'wieczorem', child: 'main', deleted: false },
    );
    assert.equal(byId(d.symptoms, c).value, null);
    assert.equal(d.sympRev, Math.max(...d.symptoms.map((x) => x.rev)));
    const d2 = await ok({ sympSince: d.sympRev });
    assert.equal(d2.symptoms.length, 0);
  });
});

// Osoby: lista dzieci synchronizowana między telefonami.
describe('kids (osoby)', () => {
  test('dodanie, zmiana imienia, kursor kidsSince i usunięcie', async () => {
    const d1 = await ok({ kidsChanges: [{ id: 'kid-2', name: 'Ola', gen: 'Oli', pos: 1 }] });
    const k = byId(d1.kids, 'kid-2');
    assert.deepEqual(
      { id: k.id, name: k.name, gen: k.gen, pos: k.pos, deleted: k.deleted },
      { id: 'kid-2', name: 'Ola', gen: 'Oli', pos: 1, deleted: false },
    );
    const d2 = await ok({ kidsSince: d1.kidsRev, kidsChanges: [{ id: 'main', name: 'Paweł', gen: 'Pawła', pos: 0 }] });
    assert.deepEqual(d2.kids.map((x) => [x.id, x.name, x.gen]), [['main', 'Paweł', 'Pawła']]);
    const d3 = await ok({ kidsSince: d2.kidsRev, kidsChanges: [{ id: 'kid-2', name: 'Ola', deleted: true }] });
    assert.deepEqual(d3.kids.map((x) => [x.id, x.deleted]), [['kid-2', true]]);
  });
});

// Notatka do leku: jedna na parę (osoba, lek). Tożsamość liczy serwer
// (`child|medKey`), więc dwa telefony nie zrobią dwóch wierszy.
describe('medNotes (notatki leków)', () => {
  test('id liczone z pary (osoba, lek), id klienta ignorowane', async () => {
    const d1 = await ok({ medNotesChanges: [{ id: 'cokolwiek-1', medKey: 'other:floxal', note: '2x1 do oka' }] });
    const n = byId(d1.medNotes, 'main|other:floxal');
    assert.ok(n, 'brak notatki o id main|other:floxal');
    assert.deepEqual(
      { id: n.id, medKey: n.medKey, note: n.note, child: n.child, deleted: n.deleted },
      { id: 'main|other:floxal', medKey: 'other:floxal', note: '2x1 do oka', child: 'main', deleted: false },
    );
    const d2 = await ok({ medNotesSince: d1.medNotesRev, medNotesChanges: [{ id: 'cokolwiek-2', medKey: 'other:floxal', note: '3x1' }] });
    assert.deepEqual(d2.medNotes.map((x) => [x.id, x.note]), [['main|other:floxal', '3x1']]);
    const all = await ok({});
    assert.equal(all.medNotes.filter((x) => x.medKey === 'other:floxal' && x.child === 'main').length, 1);
  });

  test('ten sam lek u innej osoby to osobna notatka; usunięcie', async () => {
    const d1 = await ok({ medNotesChanges: [{ medKey: 'paracetamol', note: 'po jedzeniu', child: 'kid-2' }] });
    assert.ok(byId(d1.medNotes, 'kid-2|paracetamol'));
    const d2 = await ok({ medNotesSince: d1.medNotesRev, medNotesChanges: [{ medKey: 'paracetamol', child: 'kid-2', deleted: true }] });
    assert.deepEqual(d2.medNotes.map((x) => [x.id, x.deleted]), [['kid-2|paracetamol', true]]);
  });
});

// Przypomnienia: stałe godziny dla pary (osoba, lek). Serwer normalizuje
// listę godzin, żeby dwa telefony dawały identyczny wiersz.
describe('medReminders (przypomnienia)', () => {
  test('godziny posortowane, bez duplikatów, z etykietą', async () => {
    const d = await ok({
      medRemindersChanges: [{ medKey: 'other:floxal', label: 'Floxal', times: ['20:00', '08:00', '08:00'] }],
    });
    const r = byId(d.medReminders, 'main|other:floxal');
    assert.deepEqual(
      { id: r.id, medKey: r.medKey, label: r.label, times: r.times, enabled: r.enabled, child: r.child, deleted: r.deleted },
      { id: 'main|other:floxal', medKey: 'other:floxal', label: 'Floxal', times: ['08:00', '20:00'], enabled: true, child: 'main', deleted: false },
    );
    assert.equal(d.medRemindersRev, Math.max(...d.medReminders.map((x) => x.rev)));
    const d2 = await ok({ medRemindersSince: d.medRemindersRev });
    assert.equal(d2.medReminders.length, 0);
  });

  test('najwyżej 8 godzin', async () => {
    const times = ['00:00', '01:00', '02:00', '03:00', '04:00', '05:00', '06:00', '07:00', '08:00', '09:00'];
    const d = await ok({ medRemindersChanges: [{ medKey: 'ibuprom', times: times.slice().reverse() }] });
    assert.deepEqual(byId(d.medReminders, 'main|ibuprom').times, times.slice(0, 8));
  });

  test('enabled:false jest zachowywane, pusta lista godzin = usunięte', async () => {
    const d1 = await ok({ medRemindersChanges: [{ medKey: 'paracetamol', times: ['12:00'], enabled: false, child: 'kid-2' }] });
    const r = byId(d1.medReminders, 'kid-2|paracetamol');
    assert.equal(r.enabled, false);
    assert.equal(r.deleted, false);
    const d2 = await ok({ medRemindersSince: d1.medRemindersRev, medRemindersChanges: [{ medKey: 'paracetamol', times: [], child: 'kid-2' }] });
    assert.equal(byId(d2.medReminders, 'kid-2|paracetamol').deleted, true);
  });
});

// Walidacja: zły wpis odrzuca CAŁE żądanie (400) i nic się nie zapisuje —
// telefon nie może uznać połowy kolejki za wysłaną.
describe('walidacja i atomowość', () => {
  const now = Date.now();
  const bad = {
    'event: koniec przed startem': { changes: [{ id: newId(), start: now, finish: now - 1, type: 'nap' }] },
    'event: zły typ': { changes: [{ id: newId(), start: now, type: 'drzemka' }] },
    'event: za krótki id': { changes: [{ id: 'abc', start: now, type: 'nap' }] },
    'event: dłuższy niż 36 h': { changes: [{ id: newId(), start: now - 40 * 3600000, finish: now, type: 'night' }] },
    'event: zła osoba': { changes: [{ id: newId(), start: now, type: 'nap', child: 'Zła Osoba!' }] },
    'med: podanie w przyszłości': { medsChanges: [{ id: newId(), given: now + 3600000, kind: 'paracetamol' }] },
    'med: other bez nazwy': { medsChanges: [{ id: newId(), given: now, kind: 'other' }] },
    'med: zły rodzaj': { medsChanges: [{ id: newId(), given: now, kind: 'aspiryna' }] },
    'symptom: gorączka bez wartości': { sympChanges: [{ id: newId(), at: now, kind: 'fever' }] },
    'symptom: gorączka poza termometrem': { sympChanges: [{ id: newId(), at: now, kind: 'fever', value: 380 }] },
    'kid: zły id': { kidsChanges: [{ id: 'Duże Litery', name: 'x' }] },
    'kid: imię nie jest tekstem': { kidsChanges: [{ id: 'kid-3', name: 5 }] },
    'medNote: zły klucz leku': { medNotesChanges: [{ medKey: 'aspiryna', note: 'x' }] },
    'medNote: pusty other:': { medNotesChanges: [{ medKey: 'other:', note: 'x' }] },
    'medReminder: zła godzina': { medRemindersChanges: [{ medKey: 'ibuprom', times: ['25:00'] }] },
    'medReminder: times nie jest listą': { medRemindersChanges: [{ medKey: 'ibuprom', times: '08:00' }] },
  };
  for (const [name, body] of Object.entries(bad)) {
    test('odrzuca ' + name, async () => {
      const r = await sync(body);
      assert.equal(r.status, 400, r.text);
      assert.equal(typeof r.json.error, 'string');
    });
  }

  test('jeden zły wpis cofa całą paczkę', async () => {
    const good = newId();
    const r = await sync({
      changes: [{ id: good, start: Date.now() - MIN, type: 'nap' }],
      medsChanges: [{ id: newId(), given: Date.now(), kind: 'aspiryna' }],
    });
    assert.equal(r.status, 400);
    const all = await ok({});
    assert.equal(byId(all.events, good), undefined, 'poprawny wpis z odrzuconej paczki zostal zapisany');
  });

  test('więcej niż 500 zmian naraz to 400', async () => {
    const start = Date.now() - 3600000;
    const changes = Array.from({ length: 501 }, () => ({ id: newId(), start, type: 'nap' }));
    const r = await sync({ changes });
    assert.equal(r.status, 400);
    const r2 = await sync({ changes: changes.slice(0, 500) });
    assert.equal(r2.status, 200);
  });
});

// Dane przeżywają restart serwera (zapis na dysk, a nie w pamięci).
describe('trwałość', () => {
  test('wpisy są po restarcie', async () => {
    const id = newId();
    await ok({ changes: [{ id, start: Date.now() - MIN, type: 'nap', note: 'przed restartem' }] });
    await srv.restart();
    const d = await ok({});
    assert.equal(byId(d.events, id).note, 'przed restartem');
  });
});
