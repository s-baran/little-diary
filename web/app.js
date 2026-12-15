/* Dzienniczek - offline-first web front-end for recording sleep,
   medication and symptoms.
   Copyright (C) 2026 Szymon Baran

   This program is free software: you can redistribute it and/or modify it
   under the terms of the GNU Affero General Public License as published by
   the Free Software Foundation, either version 3 of the License, or (at your
   option) any later version. See <https://www.gnu.org/licenses/>. */

'use strict';

/* ------------------------------------------------------------------
   Trzy rodzaje zapisów, celowo trzymane osobno:
   - sen   {id, start, finish|null, type, deleted}        — przedział czasu
   - lek   {id, given, kind, name, deleted}               — punkt w czasie
   - objaw {id, at, kind, name, value|null, note, deleted} — punkt w czasie,
           `value` tylko dla gorączki (°C)

   Osobno notatka o leku {id, medKey, note, deleted} — nie zdarzenie, a
   jedno zalecenie na parę (osoba, lek); patrz sekcja „notatka o leku”.

   Tak samo przypomnienie o dawce {id, medKey, label, times, enabled,
   deleted} — stałe godziny w ciągu doby dla pary (osoba, lek); patrz
   sekcja „przypomnienia o dawce”.

   Serwer jest źródłem prawdy, ale każda zmiana ląduje najpierw lokalnie
   i trafia do kolejki `pending` — dzięki temu kliknięcie działa też
   w pokoju bez zasięgu i dosynchronizuje się później.
   ------------------------------------------------------------------ */

const KEY = 'little-diary.v1';
const KEY_OLD = 'sen.v1';
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const $ = (id) => document.getElementById(id);

let state = {
  rev: 0, events: {}, pending: {},
  medsRev: 0, meds: {}, medsPending: {},
  sympRev: 0, symptoms: {}, sympPending: {},
  kidsRev: 0, kids: {}, kidsPending: {},
  medNotesRev: 0, medNotes: {}, medNotesPending: {},
  medRemindersRev: 0, medReminders: {}, medRemindersPending: {},
};
let editing = null;      // id edytowanego wpisu snu albo null (nowy)
let editingMed = null;   // id edytowanego leku albo null (nowe podanie)
let editingSymp = null;  // id edytowanego objawu albo null (nowy)
let syncing = false;
let lastError = null;

// ---------- trwałość ----------

function load() {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      state = {
        rev: parsed.rev || 0,
        events: parsed.events || {},
        pending: parsed.pending || {},
        medsRev: parsed.medsRev || 0,
        meds: parsed.meds || {},
        medsPending: parsed.medsPending || {},
        sympRev: parsed.sympRev || 0,
        symptoms: parsed.symptoms || {},
        sympPending: parsed.sympPending || {},
        kidsRev: parsed.kidsRev || 0,
        kids: parsed.kids || {},
        kidsPending: parsed.kidsPending || {},
        medNotesRev: parsed.medNotesRev || 0,
        medNotes: parsed.medNotes || {},
        medNotesPending: parsed.medNotesPending || {},
        medRemindersRev: parsed.medRemindersRev || 0,
        medReminders: parsed.medReminders || {},
        medRemindersPending: parsed.medRemindersPending || {},
      };
    }
  } catch {
    // Uszkodzony cache nie może zablokować apki — serwer i tak ma wszystko.
  }
}

function save() {
  try { localStorage.setItem(KEY, JSON.stringify(state)); } catch {}
}

// ---------- osoby ----------

/* Wpisy snu, lekow i objawow naleza do jednej osoby. Wybor osoby jest
   USTAWIENIEM URZADZENIA (klucz `little-diary.ui`, tak jak ukrywanie kart) - tata
   moze patrzec na jedno dziecko, mama na drugie. Sama lista osob jest
   juz synchronizowana jak kazda inna tabela: ma `rev` i miekkie usuwanie.

   Serwer odsyla wpisy wszystkich osob, a filtr siedzi tutaj, w trzech
   funkcjach `all*()`. Wpisy bez klucza (sprzed tej zmiany, z cache
   telefonu) nalezia do pierwszej osoby. */
const FIRST_CHILD = 'main';
const childOf = (o) => o.child || FIRST_CHILD;

const allKids = () =>
  Object.values(state.kids)
    .filter((k) => !k.deleted)
    .sort((a, b) => (a.pos || 0) - (b.pos || 0) || (a.id < b.id ? -1 : 1));

// Zapisane w `little-diary.ui` id moze juz nie istniec (osobe usunieto na drugim
// telefonie) - wtedy spadamy na pierwsza z listy.
function curChildId() {
  const kids = allKids();
  if (!kids.length) return FIRST_CHILD;
  if (ui.child && kids.some((k) => k.id === ui.child)) return ui.child;
  return kids[0].id;
}

const curKid = () => allKids().find((k) => k.id === curChildId()) || null;

const newChildId = () => 'k' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

/* ------------------------------------------------------------------
   Dopelniacz imienia ("Pawel" -> "Pawla") liczymy LOKALNIE. Imie
   dziecka nie ma po co wychodzic na zewnatrz, wiec zadnego API ani
   slownika z sieci; w zamian wynik ladnuje w edytowalnym polu
   formularza, zeby uzytkownik poprawil te imiona, w ktore regula nie
   trafi. Kolejnosc regul ma znaczenie - od najwezszej do najszerszej.
   ------------------------------------------------------------------ */
const PL_VOWELS = 'aąeęioóuy';

function genitiveWord(w) {
  const l = w.toLocaleLowerCase('pl-PL');
  if (l.length < 2) return w;
  // `cut(n, add)`: utnij n znakow z konca i dopisz `add`.
  const cut = (n, add) => w.slice(0, w.length - n) + add;
  const before = (n) => l[l.length - n] || '';

  // --- konczace sie na -a (zenskie i czesc meskich: Kuba) ---
  if (l.endsWith('ia')) {
    // Miekka spolgloska: Kasia -> Kasi, Zosia -> Zosi, Jadzia -> Jadzi.
    // Przy -nia tylko krotkie zdrobnienia (Ania -> Ani), bo dluzsze
    // imiona ida inaczej: Melania -> Melanii, Stefania -> Stefanii.
    if (/(?:dz|[szc])ia$/.test(l)) return cut(2, 'i');
    if (l.endsWith('nia') && l.length <= 5) return cut(2, 'i');
    return cut(1, 'i');                                  // Maria -> Marii
  }
  // Po samogloscie: Maja -> Mai. Po spolgloscie: Alicja -> Alicji.
  if (l.endsWith('ja')) return cut(2, PL_VOWELS.includes(before(3)) ? 'i' : 'ji');
  if (l.endsWith('ka') || l.endsWith('ga')) return cut(1, 'i');   // Agnieszka -> Agnieszki
  if (l.endsWith('la')) return cut(1, 'i');                       // Ola -> Oli
  if (l.endsWith('ea')) return cut(1, 'i');                       // Lea -> Lei
  if (l.endsWith('a')) return cut(1, 'y');                        // Anna -> Anny

  // --- odmiana przymiotnikowa ---
  if (l.endsWith('y')) return cut(1, 'ego');                      // Jerzy -> Jerzego
  if (l.endsWith('i')) return cut(0, 'ego');                      // Antoni -> Antoniego

  // --- ruchome "e" ---
  if (l.endsWith('ek')) return cut(2, 'ka');                      // Marek -> Marka
  if (l.endsWith('eł')) return cut(2, 'ła');                      // Paweł -> Pawła
  if (l.endsWith('er')) return cut(2, 'ra');                      // Aleksander -> Aleksandra

  if (l.endsWith('o')) return cut(1, 'a');                        // Mieszko -> Mieszka
  // Pozostale samogloski (-e, -u, -ą...) to imiona obce; nie zgadujemy.
  if (PL_VOWELS.includes(before(1))) return w;

  return w + 'a';                                                 // Piotr -> Piotra
}

// Imiona dwuczlonowe i z lacznikiem odmieniamy czlon po czlonie:
// "Anna Maria" -> "Anny Marii".
const genitive = (raw) =>
  String(raw == null ? '' : raw).trim()
    .split(/(\s+|-)/)
    .map((part) => (/^(\s+|-|)$/.test(part) ? part : genitiveWord(part)))
    .join('');

function commitKid(k) {
  state.kids[k.id] = k;
  state.kidsPending[k.id] = k;
  save();
  sync();
}

// ---------- narzędzia czasu ----------

const startOfDay = (ts) => {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};

function fmtDur(ms) {
  if (ms < 0) ms = 0;
  const total = Math.floor(ms / MIN);
  const h = Math.floor(total / 60);
  const m = total % 60;
  return h ? `${h}h ${m}m` : `${m}m`;
}

function fmtClockDur(ms) {
  if (ms < 0) ms = 0;
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
}

const fmtTime = (ts) =>
  new Date(ts).toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' });

function toLocalInput(ts) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const fromLocalInput = (v) => (v ? new Date(v).getTime() : null);

// ---------- odpytywanie modelu ----------

const allEvents = () =>
  Object.values(state.events)
    .filter((e) => !e.deleted && childOf(e) === curChildId())
    .sort((a, b) => a.start - b.start);

const currentSleep = () => allEvents().find((e) => e.finish == null) || null;

const lastFinished = () => {
  const done = allEvents().filter((e) => e.finish != null);
  return done.length ? done[done.length - 1] : null;
};

// Ile snu wypada na dobę [from, to) — zdarzenia przechodzące przez północ
// są dzielone, więc noc liczy się do obu dni proporcjonalnie.
function sleepIn(from, to, filterType) {
  const now = Date.now();
  let sum = 0;
  for (const e of allEvents()) {
    if (filterType && e.type !== filterType) continue;
    const end = e.finish == null ? now : e.finish;
    sum += Math.max(0, Math.min(end, to) - Math.max(e.start, from));
  }
  return sum;
}

// ---------- mutacje ----------

const uid = () =>
  (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(36).slice(2)).slice(0, 36);

function autoType(ts) {
  const h = new Date(ts).getHours();
  return h >= 18 || h < 5 ? 'night' : 'nap';
}

/* Nowy wpis dostaje biezaca osobe; wpis juz istniejacy zostaje przy
   swojej, zeby edycja nie przenosila go miedzy dziecmi. */
const stampChild = (o) => (o.child ? o : { ...o, child: curChildId() });

function commit(ev) {
  ev = stampChild(ev);
  state.events[ev.id] = ev;
  state.pending[ev.id] = ev;
  save();
  render();
  sync();
}

/* ------------------------------------------------------------------
   Jedno przejście dla KAŻDEGO zapisu, niezależnie od karty: zapamiętaj
   poprzedni stan rekordu, zapisz nowy, pokaż dymek z „Cofnij”.

   Cofnięcie to zwykły zapis w drugą stronę — przywrócenie kopii sprzed
   zmiany, a dla świeżo dodanego wpisu oznaczenie go jako usuniętego.
   Dzięki temu cofanie działa tak samo offline i synchronizuje się
   na drugi telefon jak każda inna zmiana.
   ------------------------------------------------------------------ */
const COLLECTIONS = {
  sleep: { store: () => state.events, write: (o) => commit(o) },
  med: { store: () => state.meds, write: (o) => commitMed(o) },
  symp: { store: () => state.symptoms, write: (o) => commitSymptom(o) },
  medNote: { store: () => state.medNotes, write: (o) => commitMedNote(o) },
  medReminder: { store: () => state.medReminders, write: (o) => commitMedReminder(o) },
};

function act(kind, label, obj) {
  const col = COLLECTIONS[kind];
  const prev = col.store()[obj.id];
  const before = prev ? { ...prev } : null;

  col.write(obj);

  showToast(label, () => {
    col.write(before || { ...obj, deleted: true });
    showToast('Cofnięto');
  });
}

function toggleSleep() {
  const now = Date.now();
  const cur = currentSleep();
  if (cur) {
    act('sleep', 'Obudziło się o ' + fmtTime(now), { ...cur, finish: now });
  } else {
    act('sleep', 'Zasnęło o ' + fmtTime(now),
      { id: uid(), start: now, finish: null, type: autoType(now), note: '', deleted: false });
  }
}

// Korekta „kliknąłem za późno” — przesuwa moment, który właśnie zarejestrowaliśmy.
function nudge(minutes) {
  const delta = minutes * MIN;
  const cur = currentSleep();
  if (cur) {
    const prev = lastFinished();
    const floor = prev ? prev.finish + MIN : cur.start - 12 * HOUR;
    const start = Math.max(floor, cur.start + delta);
    act('sleep', 'Zaśnięcie: ' + fmtTime(start), { ...cur, start, type: cur.type });
  } else {
    const last = lastFinished();
    if (!last) return;
    const finish = Math.max(last.start + MIN, Math.min(Date.now(), last.finish + delta));
    act('sleep', 'Przebudzenie: ' + fmtTime(finish), { ...last, finish });
  }
}

const TYPE_NAMES = { nap: 'Drzemka', night: 'Sen nocny' };

/* Gdy nic nie trwa, przełącznik celuje w OSTATNI ZAKOŃCZONY wpis, czyli
   edytuje przeszłość i rusza sumy dobowe. Dlatego idzie przez `act()`
   jak każda inna mutacja (dymek z „Cofnij”), a etykieta mówi, którego
   wpisu dotyczy — samo „Zmieniono typ” nie dawało żadnej szansy
   zauważyć, że zmieniła się wczorajsza drzemka. Podpis nad przełącznikiem
   (`typeSwitchLabel`) zapowiada to samo jeszcze przed tapnięciem. */
function setType(type) {
  const target = currentSleep() || lastFinished();
  if (!target || target.type === type) return;
  const name = TYPE_NAMES[type] || type;
  act('sleep', 'Wpis ' + fmtTime(target.start) + ' → ' + name, { ...target, type });
}

// ---------- leki ----------

const MED_PRESETS = { paracetamol: 'Paracetamol', ibuprom: 'Ibuprom' };

// Nazwa jest jedynym źródłem prawdy, `kind` z niej wynika. Dzięki temu
// edycja nazwy „Paracetamol” na „Nurofen” sama przestawia lek na inny,
// bez osobnego przełącznika w formularzu.
function kindFromName(name) {
  const n = String(name || '').trim().toLowerCase();
  for (const k of Object.keys(MED_PRESETS)) {
    if (MED_PRESETS[k].toLowerCase() === n) return k;
  }
  return 'other';
}

const allMeds = () =>
  Object.values(state.meds)
    .filter((m) => !m.deleted && childOf(m) === curChildId())
    .sort((a, b) => a.given - b.given);

const lastMed = () => {
  const all = allMeds();
  return all.length ? all[all.length - 1] : null;
};

const labelOfMed = (m) => m.name || MED_PRESETS[m.kind] || 'Lek';

/* ------------------------------------------------------------------
   Dopasowanie nazwy do wpisanej frazy — jedna funkcja dla WSZYSTKICH
   pól szukania (lista „Wszystkie leki”, filtr historii podań).

   Pisząc na telefonie nikt nie sięga po ogonki, więc wielkość liter
   i polskie znaki muszą zniknąć z obu stron porównania: `sola` ma
   znaleźć „Inhalacja solą”. NFD rozkłada literę z diakrytykiem na
   literę i znak łączony, który potem wyrzucamy — ale „ł” to w Unicode
   osobna litera bez rozkładu, więc podmieniamy ją z ręki. */
const szukajKey = (s) =>
  String(s || '')
    .toLocaleLowerCase('pl-PL')
    .replace(/ł/g, 'l')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '');

// Pusta fraza pasuje do wszystkiego — filtr wyłączony to brak filtra.
const pasujeNazwa = (nazwa, fraza) => {
  const f = szukajKey(fraza).trim();
  return !f || szukajKey(nazwa).includes(f);
};

/* Tożsamość leku na potrzeby odstępów między dawkami. Dla „inne” sam
   `kind` nie wystarczy — Nurofen i Zyrtec mają ten sam rodzaj, a to
   dwa różne preparaty, więc rozróżniamy je po nazwie. */
const medKey = (m) =>
  m.kind === 'other' ? 'other:' + String(m.name || '').trim().toLowerCase() : m.kind;

function commitMed(m) {
  m = stampChild(m);
  state.meds[m.id] = m;
  state.medsPending[m.id] = m;
  save();
  render();
  sync();
}

function lastMedOfKey(key) {
  const all = allMeds().filter((m) => medKey(m) === key);
  return all.length ? all[all.length - 1] : null;
}

/* Ostatnie podanie leku „inne”, ktory NIE ma wlasnego kafelka. Pod
   kafelkiem zbiorczym „Inne…” powtarzanie informacji z kafelka obok
   byloby mylace — tam ma byc to, czego nigdzie indziej nie widac. */
function lastMedOutsideTiles(tiledKeys) {
  const all = allMeds().filter((m) => m.kind === 'other' && !tiledKeys.has(medKey(m)));
  return all.length ? all[all.length - 1] : null;
}

function giveMed(kind) {
  const now = Date.now();
  act('med', 'Zapisano: ' + MED_PRESETS[kind],
    { id: uid(), given: now, kind, name: MED_PRESETS[kind], deleted: false });
}

// Wlasny lek uzytkownika: zapis jednym tapnieciem, dokladnie jak preset.
// `kind` liczy sie z nazwy, wiec dla wlasnych wyjdzie 'other' — baza
// i API znaja tylko trzy rodzaje i to sie nie zmienia.
function giveMedByName(name) {
  act('med', 'Zapisano: ' + name,
    { id: uid(), given: Date.now(), kind: kindFromName(name), name, deleted: false });
}

/* Kafelki na karcie Leki: dwa presety, do czterech najczesciej podawanych
   wlasnych lekow z ostatniego tygodnia, piate miejsce dla ostatnio
   podanego leku i „Inne…” na koncu. */
const MED_TILES_OWN = 4;
const MED_TILES_WINDOW = 7;   // dni

/* Piate miejsce jest zarezerwowane dla leku podanego ostatnio. Bez niego
   zupelnie nowy lek jest niewidoczny na karcie, dopoki nie dogoni czwartego
   w rankingu czestosci — czyli po kilku podaniach, a wlasnie swiezo
   wprowadzony lek podaje sie teraz najczesciej. Dzieki tej rezerwacji jest
   pod palcem od pierwszego podania. */
const MED_TILE_RECENT_SLOT = true;

function medTiles() {
  const from = Date.now() - MED_TILES_WINDOW * DAY;
  const groups = new Map();

  for (const m of allMeds()) {
    if (m.kind !== 'other' || m.given < from) continue;
    const key = medKey(m);
    // Lek ukryty na tym urzadzeniu nie zajmuje miejsca w rankingu kafelkow.
    if (medTileHidden(key)) continue;
    const g = groups.get(key);
    // allMeds() jest chronologiczne, wiec na koncu zostaje pisownia
    // i czas z NAJNOWSZEGO podania — ta sama, co w historii.
    if (g) { g.count++; g.last = m.given; g.name = labelOfMed(m); }
    else groups.set(key, { key, name: labelOfMed(m), count: 1, last: m.given });
  }

  const byCount = [...groups.values()]
    .sort((a, b) => b.count - a.count || b.last - a.last);

  const own = byCount.slice(0, MED_TILES_OWN);

  // Ostatnio podany lek z okna. Jesli nie zmiescil sie w czwartce
  // najczestszych, dostaje dodatkowy, piaty kafelek.
  if (MED_TILE_RECENT_SLOT && byCount.length > MED_TILES_OWN) {
    const recent = byCount.reduce((a, b) => (b.last > a.last ? b : a));
    if (!own.includes(recent)) own.push(recent);
  }

  // Kolejnosc kafelkow musi byc stabilna: po sortowaniu wedlug liczby
  // podan kafelki skakalyby pod palcem po kazdym zapisie.
  own.sort((a, b) => a.name.localeCompare(b.name, 'pl'));

  // Preset ukryty na tym urzadzeniu po prostu znika z kafelkow — tak samo
  // jak wlasny lek. Historia i panel leku zostaja nietkniete.
  const presets = Object.keys(MED_PRESETS)
    .filter((k) => !medTileHidden(k))
    .map((k) => ({ role: 'preset', kind: k, key: k, name: MED_PRESETS[k] }));

  return [
    ...presets,
    ...own.map((g) => ({ role: 'own', kind: 'own', key: g.key, name: g.name })),
    { role: 'other', kind: 'other', key: 'other', name: 'Inne…' },
  ];
}

/* ------------------------------------------------------------------
   Kolory lekow. Liczba lekow jest nieznana, wiec klasy CSS per lek nie
   maja sensu — kolor idzie inline.

   Paleta to HSL o nasyceniu i jasnosci jak --med-a/--med-b.

   Presety maja odcienie 285 (#c99bd8, Paracetamol) i 169 (#7fc4b8,
   Ibuprom). Wcześniej te dwa odcienie stały na koncu palety, wiec przy
   dziewieciu i wiecej wlasnych lekach wlasny lek dostawal kolor presetu
   (zmierzone: Nasivin Kids = Paracetamol, Primaflor = Ibuprom). Teraz
   paleta omija oba z zapasem: kazdy odcien jest co najmniej 27 stopni
   od 285 i od 169, a dwa odcienie palety co najmniej 28 stopni od
   siebie. Kolejnosc jest poprzestawiana, zeby dwa KOLEJNO przydzielone
   kolory lezaly po przeciwnych stronach kola.

   Przy zawinieciu palety (wiecej niz dziesiec wlasnych lekow) zmienia sie
   jasnosc, inaczej jedenasty lek byl identyczny z pierwszym.

   Przydzial idzie wedlug kolejnosci PIERWSZEGO podania — historia jest
   stabilna, wiec lek raz zapisany trzyma swoj kolor na zawsze, taki sam
   na kazdym urzadzeniu. Zero losowosci i zero zaleznosci od zegara.
   ------------------------------------------------------------------ */
const MED_HUES = [20, 228, 104, 320, 48, 196, 132, 348, 76, 256];
const MED_LIGHT = [71, 57, 83];   // kolejne obroty palety
const MED_PRESET_COLORS = { paracetamol: '#c99bd8', ibuprom: '#7fc4b8' };  // --med-a / --med-b

const medPaletteColor = (i) => {
  const hue = MED_HUES[i % MED_HUES.length];
  const light = MED_LIGHT[Math.floor(i / MED_HUES.length) % MED_LIGHT.length];
  return 'hsl(' + hue + ' 42% ' + light + '%)';
};

let medColorCache = null;   // mapa medKey -> kolor, budowana raz na render

function medColorMap() {
  if (medColorCache) return medColorCache;
  const map = new Map();
  let next = 0;
  for (const m of allMeds()) {
    const key = medKey(m);
    if (map.has(key)) continue;
    map.set(key, m.kind === 'other' ? medPaletteColor(next++) : MED_PRESET_COLORS[m.kind]);
  }
  return (medColorCache = map);
}

function medColorOfKey(key) {
  if (MED_PRESET_COLORS[key]) return MED_PRESET_COLORS[key];
  return medColorMap().get(key) || medPaletteColor(0);
}

// ---------- notatka o leku ----------

/* ------------------------------------------------------------------
   Notatka to zapis tego, co zalecił lekarz („2×1, 5 ml do oka”) —
   NIE podpowiedź apki. Należy do pary (osoba, lek): Floxal pierwszego
   dziecka ma inną notatkę niż Floxal drugiego. Jedna notatka na lek,
   edytowalna, bez historii wersji.

   `id` jest WYLICZANY z pary, a nie losowany — dokładnie tak samo jak na
   serwerze (`medNoteId`). Dzięki temu dwa telefony edytujące tę samą
   notatkę trafiają w ten sam wiersz, a nie robią dwóch; kolejność
   rozstrzyga serwerowy licznik `rev`, jak w pozostałych tabelach.
   ------------------------------------------------------------------ */
const MED_NOTE_MAX = 500;

const medNoteId = (key, child) => (child || curChildId()) + '|' + key;

// Notatka bieżącej osoby dla danego leku; `deleted` traktujemy jak brak.
function medNoteOf(key) {
  const n = state.medNotes[medNoteId(key)];
  return n && !n.deleted && n.note ? n : null;
}

function commitMedNote(n) {
  state.medNotes[n.id] = n;
  state.medNotesPending[n.id] = n;
  save();
  render();
  sync();
}

// `act()` daje dymek z „Cofnij” tak samo jak przy każdym innym zapisie.
function saveMedNote(key, text) {
  const child = curChildId();
  const note = String(text || '').trim().slice(0, MED_NOTE_MAX);
  // Wyczyszczone pole znaczy to samo co usunięcie — bez pustego wiersza.
  act('medNote', note ? 'Zapisano notatkę' : 'Usunięto notatkę',
    { id: medNoteId(key, child), child, medKey: key, note, deleted: !note });
}

// Usunięcie jest miękkie, jak wszędzie w tej apce — inaczej wróciłoby
// z drugiego telefonu przy najbliższej synchronizacji.
function deleteMedNote(key) {
  const child = curChildId();
  act('medNote', 'Usunięto notatkę',
    { id: medNoteId(key, child), child, medKey: key, note: '', deleted: true });
}

// ---------- przypomnienia o dawce ----------

/* ------------------------------------------------------------------
   Przypomnienie to STAŁE GODZINY W CIĄGU DOBY dla danego leku („8:00
   i 20:00”) — nie odstęp od ostatniej dawki i nie jednorazowa data.
   Dzwoni o ustalonej porze niezależnie od tego, kiedy była ostatnia
   dawka: apka nie liczy dawek i nie podpowiada, kiedy wolno podać
   kolejną (patrz README), więc nie ma czego tłumić ani przesuwać.

   Należy do pary (osoba, lek), jak notatka, i `id` jest tak samo
   WYLICZANY z tej pary — dwa telefony ustawiające ten sam harmonogram
   trafiają w jeden wiersz, a nie robią dwóch.

   W przeciwieństwie do powiadomień w Ustawieniach harmonogram SIĘ
   SYNCHRONIZUJE: to dane o leczeniu dziecka, a nie ustawienie
   urządzenia. Dzwoni na wszystkie telefony, które mają włączone
   powiadomienia — także wtedy, gdy na tym go nie włączono.

   `label` wysyłamy razem z godzinami, bo treść powiadomienia składa
   SERWER, a z samego `medKey` („other:floxal”) wyszłaby nazwa małymi
   literami.
   ------------------------------------------------------------------ */
const MED_REMINDER_MAX_TIMES = 8;
const TIME_RE = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;

const medReminderId = (key, child) => (child || curChildId()) + '|' + key;

// Harmonogram bieżącej osoby dla danego leku; `deleted` to brak.
function medReminderOf(key) {
  const r = state.medReminders[medReminderId(key)];
  if (!r || r.deleted) return null;
  const times = normalizeTimes(r.times);
  return times.length ? { ...r, times } : null;
}

// Ta sama normalizacja co na serwerze: bez duplikatów, rosnąco, z limitem.
function normalizeTimes(list) {
  const seen = new Set();
  for (const t of Array.isArray(list) ? list : []) {
    if (typeof t === 'string' && TIME_RE.test(t)) seen.add(t);
  }
  return [...seen].sort().slice(0, MED_REMINDER_MAX_TIMES);
}

function commitMedReminder(r) {
  state.medReminders[r.id] = r;
  state.medRemindersPending[r.id] = r;
  save();
  render();
  sync();
}

/* Jedno przejście dla każdej zmiany harmonogramu: dodania godziny,
   usunięcia i przełącznika. `act()` daje dymek z „Cofnij” tak samo jak
   przy każdym innym zapisie. */
function saveMedReminder(key, times, enabled, label) {
  const child = curChildId();
  const clean = normalizeTimes(times);
  act('medReminder', label,
    {
      id: medReminderId(key, child),
      child,
      medKey: key,
      label: medReminderLabel(key),
      times: clean,
      enabled: !!enabled,
      // Harmonogram bez godzin nie ma po co istnieć — tak samo to liczy serwer.
      deleted: !clean.length,
    });
}

// Pisownia nazwy z najnowszego podania — ta sama, którą widać na kafelku.
function medReminderLabel(key) {
  const m = lastMedOfKey(key);
  return m ? labelOfMed(m) : key.replace(/^other:/, '');
}

function addMedReminderTime(key, time) {
  if (!TIME_RE.test(time)) return;
  const cur = medReminderOf(key);
  const times = cur ? cur.times : [];
  if (times.includes(time)) return;
  if (times.length >= MED_REMINDER_MAX_TIMES) {
    showToast('Więcej niż ' + MED_REMINDER_MAX_TIMES + ' godzin się nie zmieści.');
    return;
  }
  saveMedReminder(key, [...times, time], cur ? cur.enabled : true, 'Dodano ' + time);
}

function removeMedReminderTime(key, time) {
  const cur = medReminderOf(key);
  if (!cur) return;
  const times = cur.times.filter((t) => t !== time);
  saveMedReminder(key, times, cur.enabled, times.length ? 'Usunięto ' + time : 'Usunięto przypomnienia');
}

/* Czy bieżąca osoba ma w ogóle co dzwonić: włączony, nieusunięty
   harmonogram z przynajmniej jedną godziną. Harmonogramy SĄ
   synchronizowane, więc to pytanie o dane, a nie o to urządzenie —
   stan powiadomień sprawdza osobno `pushHere`. */
function anyMedReminderOn() {
  const child = curChildId();
  return Object.values(state.medReminders).some((r) => r
    && !r.deleted
    && r.enabled
    && (r.child || 'main') === child
    && normalizeTimes(r.times).length > 0);
}

function toggleMedReminder(key, on) {
  const cur = medReminderOf(key);
  if (!cur) return;
  saveMedReminder(key, cur.times, on, on ? 'Przypomnienia włączone' : 'Przypomnienia wyłączone');
}

// ---------- objawy ----------

// Kolejność decyduje o układzie przycisków — najczęstsze najwyżej.
const SYMPTOM_PRESETS = [
  ['fever', 'Temperatura'],
  ['vomit', 'Wymioty'],
  ['diarrhea', 'Biegunka'],
  ['cough', 'Kaszel'],
  ['runny_nose', 'Katar'],
  ['rash', 'Wysypka'],
  ['poor_eating', 'Słabo je'],
  ['poor_drinking', 'Słabo pije'],
  ['fussy', 'Marudzi'],
  ['other', 'Inne…'],
];

const SYMPTOM_LABEL = Object.fromEntries(SYMPTOM_PRESETS);

const allSymptoms = () =>
  Object.values(state.symptoms)
    .filter((s) => !s.deleted && childOf(s) === curChildId())
    .sort((a, b) => a.at - b.at);

const symptomLabel = (s) => (s.kind === 'other' ? s.name : SYMPTOM_LABEL[s.kind]) || 'Objaw';

const lastSymptom = () => {
  const all = allSymptoms();
  return all.length ? all[all.length - 1] : null;
};

function lastFever() {
  const f = allSymptoms().filter((s) => s.kind === 'fever' && s.value != null);
  return f.length ? f[f.length - 1] : null;
}

function commitSymptom(s) {
  s = stampChild(s);
  state.symptoms[s.id] = s;
  state.sympPending[s.id] = s;
  save();
  render();
  sync();
}

function addSymptom(kind) {
  const now = Date.now();
  // Temperatura i „inne” potrzebują jeszcze jednej informacji, reszta to
  // jedno tapnięcie i koniec.
  if (kind === 'fever') return openTempSheet();
  if (kind === 'other') return openSickSheet(null, 'other');
  act('symp', 'Zapisano: ' + SYMPTOM_LABEL[kind],
    { id: uid(), at: now, kind, name: '', value: null, note: '', deleted: false });
}

// ---------- synchronizacja ----------

function setDot(cls) {
  const dot = $('syncDot');
  dot.className = 'dot' + (cls ? ' ' + cls : '');
}

async function sync() {
  if (syncing) return;
  syncing = true;
  const sent = Object.values(state.pending);
  const sentMeds = Object.values(state.medsPending);
  const sentSymp = Object.values(state.sympPending);
  const sentKids = Object.values(state.kidsPending);
  const sentMedNotes = Object.values(state.medNotesPending);
  const sentMedRem = Object.values(state.medRemindersPending);
  if (sent.length || sentMeds.length || sentSymp.length || sentKids.length ||
      sentMedNotes.length || sentMedRem.length) {
    setDot('busy');
  }

  try {
    const res = await fetch('api/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        since: state.rev,
        changes: sent,
        medsSince: state.medsRev,
        medsChanges: sentMeds,
        sympSince: state.sympRev,
        sympChanges: sentSymp,
        kidsSince: state.kidsRev,
        kidsChanges: sentKids,
        medNotesSince: state.medNotesRev,
        medNotesChanges: sentMedNotes,
        medRemindersSince: state.medRemindersRev,
        medRemindersChanges: sentMedRem,
      }),
    });

    if (res.status === 401) {
      // Gdy apka stoi za zewnętrznym logowaniem (APP_LOGIN_URL), serwer
      // podaje jego adres i tam odsyłamy zamiast pokazywać ekran hasła.
      // Lokalnych danych nie ruszamy — kolejka `pending` ma przetrwać.
      let loginUrl = null;
      try { loginUrl = (await res.json()).loginUrl; } catch {}
      if (typeof loginUrl === 'string' && loginUrl) {
        location.href = loginUrl;
        return;
      }
      showLogin();
      return;
    }
    if (!res.ok) throw new Error('HTTP ' + res.status);

    const data = await res.json();

    for (const e of sent) {
      // Nie kasuj z kolejki wpisu, który użytkownik zdążył zmienić
      // w trakcie żądania — poleci w kolejnej rundzie.
      if (state.pending[e.id] && JSON.stringify(state.pending[e.id]) === JSON.stringify(e)) {
        delete state.pending[e.id];
      }
    }
    for (const m of sentMeds) {
      if (state.medsPending[m.id] && JSON.stringify(state.medsPending[m.id]) === JSON.stringify(m)) {
        delete state.medsPending[m.id];
      }
    }
    for (const s of sentSymp) {
      if (state.sympPending[s.id] && JSON.stringify(state.sympPending[s.id]) === JSON.stringify(s)) {
        delete state.sympPending[s.id];
      }
    }
    for (const k of sentKids) {
      if (state.kidsPending[k.id] && JSON.stringify(state.kidsPending[k.id]) === JSON.stringify(k)) {
        delete state.kidsPending[k.id];
      }
    }
    for (const n of sentMedNotes) {
      if (state.medNotesPending[n.id] &&
          JSON.stringify(state.medNotesPending[n.id]) === JSON.stringify(n)) {
        delete state.medNotesPending[n.id];
      }
    }
    for (const r of sentMedRem) {
      if (state.medRemindersPending[r.id] &&
          JSON.stringify(state.medRemindersPending[r.id]) === JSON.stringify(r)) {
        delete state.medRemindersPending[r.id];
      }
    }
    for (const e of data.events) state.events[e.id] = e;
    state.rev = data.rev;
    // Starszy serwer nie odeśle tych pól — wtedy zostawiamy stan bez zmian.
    if (Array.isArray(data.meds)) for (const m of data.meds) state.meds[m.id] = m;
    if (Number.isFinite(data.medsRev)) state.medsRev = data.medsRev;
    if (Array.isArray(data.symptoms)) for (const s of data.symptoms) state.symptoms[s.id] = s;
    if (Number.isFinite(data.sympRev)) state.sympRev = data.sympRev;
    if (Array.isArray(data.kids)) for (const k of data.kids) state.kids[k.id] = k;
    if (Number.isFinite(data.kidsRev)) state.kidsRev = data.kidsRev;
    if (Array.isArray(data.medNotes)) for (const n of data.medNotes) state.medNotes[n.id] = n;
    if (Number.isFinite(data.medNotesRev)) state.medNotesRev = data.medNotesRev;
    if (Array.isArray(data.medReminders)) {
      for (const r of data.medReminders) state.medReminders[r.id] = r;
    }
    if (Number.isFinite(data.medRemindersRev)) state.medRemindersRev = data.medRemindersRev;

    setAccountUrl(data.accountUrl);

    lastError = null;
    setDot('ok');
    save();
    render();
    // Dopiero po udanym syncu wiadomo, czy imie pierwszej osoby juz jest.
    maybeWelcome();
    // Dopiero tu moze byc znana lista osob — przy swiezej instalacji
    // migracja starych ukryc czeka na pierwszy sync.
    if (migrateHiddenTabs()) applyTabVisibility();
    // Zaległe podpowiedzi z czasu bez zasięgu lecą razem z udanym syncem.
    if (sugg.ops.length) loadSuggestions();
  } catch (err) {
    lastError = err;
    setDot('off');
  } finally {
    syncing = false;
  }
}

// ---------- widok ----------

/* Co sekundę zmieniają się TYLKO dwa wielkie zegary — reszta ekranu
   operuje na minutach. Pełne przerysowanie leci więc raz na minutę,
   a nie 60 razy; wcześniej co sekundę odbudowywała się cała oś czasu
   choroby, bez limitu wpisów. Tu trzymamy punkty, od których liczą
   zegary, żeby tick nie musiał co sekundę sortować wszystkich danych. */
let tickTargets = { sleepFrom: null, medFrom: null };

function tickClocks() {
  const now = Date.now();
  if (tickTargets.sleepFrom != null) {
    $('timer').textContent = fmtClockDur(now - tickTargets.sleepFrom);
  }
  if (tickTargets.medFrom != null) {
    $('medTimer').textContent = fmtClockDur(now - tickTargets.medFrom);
  }
}

function render() {
  medColorCache = null;   // kolory lekow liczymy raz na render, nie raz na wiersz
  renderBrand();
  renderToday();
  renderSick();
  renderMeds();
  renderDays();
  // Otwarty panel leku zostaje otwarty — odświeża mu się tylko treść.
  if (medInfoKey) renderMedInfo();
  if (sheetStack.includes('medAllSheet')) renderMedAll();
}

/* Pusty zegar nie dostaje atrapy w stylu „--:--” ani samotnej kreski —
   w tym foncie wygląda to jak usterka renderowania. Po prostu znika,
   a sens niesie etykieta i podpis pod spodem. */
function hideTimer(el) {
  el.textContent = '';
  el.classList.add('empty');
}

function renderToday() {
  const now = Date.now();
  const cur = currentSleep();
  const last = lastFinished();

  document.body.classList.toggle('sleeping', !!cur);
  document.body.classList.toggle('awake', !cur);

  const timerEl = $('timer');
  timerEl.classList.remove('small', 'empty');
  tickTargets.sleepFrom = null;   // ustawi się tylko tam, gdzie zegar faktycznie tyka

  if (cur) {
    $('stateLabel').textContent = cur.type === 'night' ? 'Śpi — sen nocny' : 'Śpi — drzemka';
    $('toggleText').textContent = 'Obudziło się';
    $('nudgeLabel').textContent = 'Zasnęło wcześniej?';
    if (now - cur.start <= AGO_HOURS_CAP) {
      tickTargets.sleepFrom = cur.start;
      timerEl.textContent = fmtClockDur(now - cur.start);
      $('since').textContent = 'zasnęło o ' + fmtTime(cur.start);
    } else {
      // Sen trwający ponad dobę to prawie na pewno niezamknięty wpis —
      // pokazujemy dni zamiast tykającego „747h”.
      timerEl.textContent = fmtDaysElapsed(now - cur.start);
      timerEl.classList.add('small');
      $('since').textContent = 'zasnęło ' + fmtDateTime(cur.start);
    }
  } else if (last && now - last.finish <= AGO_HOURS_CAP) {
    $('stateLabel').textContent = 'Nie śpi';
    tickTargets.sleepFrom = last.finish;
    timerEl.textContent = fmtClockDur(now - last.finish);
    $('since').textContent = 'obudziło się o ' + fmtTime(last.finish);
    $('toggleText').textContent = 'Zasnęło';
    $('nudgeLabel').textContent = 'Obudziło się wcześniej?';
  } else if (last) {
    // Dawno nic nie zapisano — zegar przestaje cokolwiek mierzyć.
    $('stateLabel').textContent = 'Sen';
    hideTimer(timerEl);
    $('since').textContent = 'Ostatni wpis: ' + fmtDateTime(last.finish);
    $('toggleText').textContent = 'Zasnęło';
    $('nudgeLabel').textContent = 'Obudziło się wcześniej?';
  } else {
    $('stateLabel').textContent = 'Brak wpisów';
    hideTimer(timerEl);
    $('since').textContent = 'Kliknij, gdy dziecko zaśnie';
    $('toggleText').textContent = 'Zasnęło';
    $('nudgeLabel').textContent = '';
  }

  // Bez żadnego wpisu nie ma czego edytować — zegar przestaje być klikalny.
  $('clockTap').disabled = !cur && !last;
  $('nudge').classList.toggle('hidden', !cur && !last);
  $('typeSwitch').classList.toggle('hidden', !cur && !last);

  /* Gdy sen trwa, przelacznik dotyczy tego, co widac na zegarze wyzej —
     podpis tylko nazywa rzecz. Gdy nic nie trwa, celuje w ostatni
     ZAKONCZONY wpis, czyli w przeszlosc, i wtedy podpis musi powiedziec
     w ktory: bez tego tapniecie „Sen nocny” przed polozeniem dziecka
     po cichu przerabialo wczorajsza drzemke. */
  const typeLabel = $('typeSwitchLabel');
  if (cur) {
    typeLabel.textContent = 'Typ trwającego snu';
  } else if (last) {
    typeLabel.textContent =
      'Typ ostatniego wpisu (' + fmtTime(last.start) + '–' + fmtTime(last.finish) + ')';
  } else {
    typeLabel.textContent = '';
  }

  const activeType = (cur || last || {}).type;
  for (const b of $('typeSwitch').children) {
    b.classList.toggle('active', b.dataset.type === activeType);
  }

  const d0 = startOfDay(now);
  const d1 = d0 + DAY;
  const sleep = sleepIn(d0, d1);

  const todayEvents = allEvents()
    .filter((e) => (e.finish == null ? now : e.finish) > d0 && e.start < d1);

  /* Aktywność to NIE „doba minus sen”. Przy takim wzorze apka bez wpisów
     twierdziła, że dziecko czuwa od północy (20h 49m na świeżej instalacji).
     Liczymy tylko okno, o którym cokolwiek wiemy: od pierwszego dzisiejszego
     wpisu (albo od północy, gdy sen przeszedł przez nią) do teraz. */
  const coverFrom = todayEvents.length
    ? Math.max(d0, Math.min(...todayEvents.map((e) => e.start)))
    : null;

  if (coverFrom == null) {
    // Zero wpisów = zero wiedzy. „0m” sugerowałoby, że dziecko nie spało.
    for (const id of ['statSleep', 'statNaps', 'statNight', 'statAwake']) {
      $(id).textContent = '—';
    }
  } else {
    $('statSleep').textContent = fmtDur(sleep);
    $('statNaps').textContent = fmtDur(sleepIn(d0, d1, 'nap'));
    $('statNight').textContent = fmtDur(sleepIn(d0, d1, 'night'));
    $('statAwake').textContent = fmtDur(Math.min(now, d1) - coverFrom - sleep);
  }
}

// Siatka przycisków objawów budowana raz — potem tylko podpisy się zmieniają.
function buildSymptomGrid() {
  const grid = $('symptomGrid');
  if (grid.children.length) return;
  for (const [kind, label] of SYMPTOM_PRESETS) {
    const b = document.createElement('button');
    b.dataset.kind = kind;
    const n = document.createElement('span');
    n.className = 'symptom-name';
    n.textContent = label;
    const l = document.createElement('span');
    l.className = 'symptom-last';
    l.dataset.sympLast = kind;
    b.append(n, l);
    grid.append(b);
  }
}

/* Ikony osi czasu. Inline SVG budowane imperatywnie — ten sam sposob,
   co wykres temperatury, zero plikow i zero zaleznosci. Kolor bierzemy
   z `currentColor`, wiec wystarczy ustawic `color` na samym <svg>. */
const SVG_NS = 'http://www.w3.org/2000/svg';

function svgIcon(cls) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', cls);
  svg.setAttribute('aria-hidden', 'true');
  return svg;
}

const svgEl = (name, attrs) => {
  const el = document.createElementNS(SVG_NS, name);
  for (const k of Object.keys(attrs)) el.setAttribute(k, attrs[k]);
  return el;
};

// Kapsulka ustawiona na skos, z przewiazka w polowie.
function medIcon() {
  const svg = svgIcon('tl-icon');
  const g = svgEl('g', { transform: 'rotate(-45 12 12)' });
  g.append(
    svgEl('rect', { x: 2.5, y: 8, width: 19, height: 8, rx: 4 }),
    svgEl('line', { x1: 12, y1: 8, x2: 12, y2: 16 })
  );
  svg.append(g);
  return svg;
}

// Wykrzyknik w kolku — czytelny takze w 18 px.
function sympIcon(kind) {
  const svg = svgIcon('tl-icon symp ' + kind);
  svg.append(
    svgEl('circle', { cx: 12, cy: 12, r: 9 }),
    svgEl('line', { x1: 12, y1: 7.5, x2: 12, y2: 13.5 }),
    svgEl('circle', { cx: 12, cy: 16.6, r: 1.15, class: 'dot' })
  );
  return svg;
}

/* Dłuższa przerwa niż ta rozcina linię na osobne kawałki. Ciągła kreska
   przez dobę bez pomiarów sugerowałaby przebieg, którego w danych nie ma.
   18 godzin przepuszcza typową nocną przerwę (najdłuższa w prawdziwych
   danych to ok. 15 godz.), a zatrzymuje całą opuszczoną dobę. Przy 12 godz.
   wykres rozpadał się na cztery kawałki, przy 24 godz. próg nie łapał już
   niczego poza pełną dobą. */
const TEMP_GAP_MS = 18 * HOUR;

// Minimalny prześwit między sąsiednimi etykietami osi X (jednostki viewBox).
const AXIS_LABEL_GAP = 5;

// Kroki osi X dla wykresu mieszczącego się w jednej dobie (bez północy).
const AXIS_HOUR_STEPS = [15 * MIN, 30 * MIN, HOUR, 2 * HOUR, 3 * HOUR, 6 * HOUR];

const r1 = (v) => Math.round(v * 10) / 10;

/* Interpolacja monotoniczna (Fritsch–Carlson, „monotone cubic”). Rysuje
   krzywą Béziera, ale NIE jest zwykłym Catmullem-Romem ani prostym
   wygładzaniem i nie wolno jej do nich „uprościć”.

   Powód jest merytoryczny, nie estetyczny: zwykłe wygładzanie
   PRZESTRZELIWUJE. Przy ciągu 38,8 → 38,0 → 37,1 w 48 minut Catmull-Rom
   zrobiłby dołek poniżej 37,1 albo garb powyżej 38,8, czyli narysował
   temperaturę, której nikt nie zmierzył. Apka zapisuje fakty i niczego
   nie dopowiada.

   Dlatego styczne są zerowane tam, gdzie nachylenie zmienia znak (lokalne
   ekstremum wypada dokładnie w zmierzonym punkcie), i ograniczane do
   3·min(|nachylenie sąsiednie|) — to kwadrat [0,3]×[0,3] wewnątrz obszaru
   monotoniczności Fritscha–Carlsona. Z tego wynika, że na każdym odcinku
   krzywa pozostaje między wartościami jego końców. */
function monotonePath(pts) {
  const n = pts.length;
  const d = [];
  for (let i = 0; i < n - 1; i++) d.push((pts[i + 1].y - pts[i].y) / (pts[i + 1].x - pts[i].x));

  const m = new Array(n);
  m[0] = d[0];
  m[n - 1] = d[n - 2];
  for (let i = 1; i < n - 1; i++) m[i] = d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] + d[i]) / 2;

  for (let i = 0; i < n; i++) {
    const sasiednie = [];
    if (i > 0) sasiednie.push(Math.abs(d[i - 1]));
    if (i < n - 1) sasiednie.push(Math.abs(d[i]));
    const limit = 3 * Math.min(...sasiednie);
    if (Math.abs(m[i]) > limit) m[i] = Math.sign(m[i]) * limit;
  }

  // Styczne Hermite'a przeliczone na punkty kontrolne sześciennego Béziera.
  let out = `M${r1(pts[0].x)} ${r1(pts[0].y)}`;
  for (let i = 0; i < n - 1; i++) {
    const h = (pts[i + 1].x - pts[i].x) / 3;
    out += ` C${r1(pts[i].x + h)} ${r1(pts[i].y + m[i] * h)}` +
      ` ${r1(pts[i + 1].x - h)} ${r1(pts[i + 1].y - m[i + 1] * h)}` +
      ` ${r1(pts[i + 1].x)} ${r1(pts[i + 1].y)}`;
  }
  return out;
}

/* Rozmieszcza etykiety osi X: mierzy ich rzeczywistą szerokość i jeśli
   sąsiednie na siebie wchodzą, podpisuje co drugą (co trzecią itd.).
   Kreski siatki zostają przy każdej dobie — rzadsze są tylko podpisy. */
function layoutAxisLabels(labels, padL, right) {
  for (const l of labels) l.w = l.el.getComputedTextLength();

  const ulozPrzy = (krok) => {
    const widoczne = labels.filter((l, i) => i % krok === 0);
    for (const l of widoczne) {
      if (l.anchor === 'start') { l.left = padL; }
      else if (l.anchor === 'end') { l.left = right - l.w; }
      else { l.left = l.at - l.w / 2; }
      // Nic nie wychodzi poza pole wykresu ani nie wjeżdża na stopnie z lewej.
      l.left = Math.min(Math.max(l.left, padL), right - l.w);
    }
    for (let i = 1; i < widoczne.length; i++) {
      if (widoczne[i].left - (widoczne[i - 1].left + widoczne[i - 1].w) < AXIS_LABEL_GAP) return null;
    }
    return widoczne;
  };

  for (let krok = 1; krok <= labels.length; krok++) {
    const widoczne = ulozPrzy(krok);
    if (widoczne) {
      const zbior = new Set(widoczne);
      for (const l of labels) {
        if (zbior.has(l)) {
          l.el.setAttribute('text-anchor', 'start');
          l.el.setAttribute('x', r1(l.left));
        } else {
          l.el.remove();
        }
      }
      return;
    }
  }
}

/* Wykres temperatury: proste SVG, bez bibliotek. Oś X to czas, oś Y stopnie.
   Linie siatki są wyłącznie podziałką — apka niczego nie ocenia, nie ma tu
   progów ani stref. */
function renderTempChart(readings) {
  const box = $('tempChartBox');
  if (readings.length < 2) {
    box.classList.add('hidden');
    return;
  }
  box.classList.remove('hidden');

  const W = 320, H = 140, padL = 28, padR = 8, padT = 10, padB = 18;
  const right = W - padR;
  const temps = readings.map((r) => r.value);
  const loT = Math.floor(Math.min(...temps) * 2) / 2 - 0.3;
  const hiT = Math.ceil(Math.max(...temps) * 2) / 2 + 0.3;
  const t0 = readings[0].at;
  const t1 = readings[readings.length - 1].at;
  const span = Math.max(1, t1 - t0);

  const x = (t) => padL + ((t - t0) / span) * (W - padL - padR);
  const y = (v) => padT + (1 - (v - loT) / (hiT - loT)) * (H - padT - padB);

  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute('class', 'tempchart');
  svg.setAttribute('role', 'img');

  const podsumowanie =
    liczPomiary(readings.length) + ' · ' + fmtShortDate(t0) + ' – ' + fmtShortDate(t1);
  svg.setAttribute('aria-label', 'Wykres temperatury, ' + podsumowanie);

  const linia = (x1, x2, y1, y2, cls) => {
    const l = document.createElementNS(ns, 'line');
    l.setAttribute('x1', r1(x1)); l.setAttribute('x2', r1(x2));
    l.setAttribute('y1', r1(y1)); l.setAttribute('y2', r1(y2));
    l.setAttribute('class', cls);
    svg.append(l);
  };

  const etykieta = (cx, cy, tekst) => {
    const el = document.createElementNS(ns, 'text');
    el.setAttribute('x', r1(cx)); el.setAttribute('y', r1(cy));
    el.setAttribute('class', 'axis');
    el.textContent = tekst;
    svg.append(el);
    return el;
  };

  // ---- siatka pozioma: stopnie ----
  for (let deg = Math.ceil(loT); deg <= hiT; deg++) {
    linia(padL, right, y(deg), y(deg), 'grid');
    etykieta(2, y(deg) + 4, deg);
  }

  // ---- oś X ----
  // Każda lokalna północ w zakresie wykresu. Liczymy po kalendarzu, nie
  // przez dodawanie 24 godzin, żeby zmiana czasu nie przesunęła kresek.
  const polnoce = [];
  const dzien = new Date(startOfDay(t0));
  dzien.setDate(dzien.getDate() + 1);
  dzien.setHours(0, 0, 0, 0);
  while (dzien.getTime() <= t1) {
    polnoce.push(dzien.getTime());
    dzien.setDate(dzien.getDate() + 1);
    dzien.setHours(0, 0, 0, 0);
  }

  const osY = H - 5;
  const etykiety = [];

  if (polnoce.length) {
    for (const t of polnoce) linia(x(t), x(t), padT, H - padB, 'grid day');

    // Doby widoczne na wykresie; pierwsza zwykle jest ucięta.
    const poczatki = [startOfDay(t0), ...polnoce];
    for (let i = 0; i < poczatki.length; i++) {
      const d = new Date(poczatki[i]);
      const zmianaMiesiaca = i > 0 && new Date(poczatki[i - 1]).getMonth() !== d.getMonth();
      // Dzień ze skrótem miesiąca tylko na pierwszej etykiecie i przy zmianie
      // miesiąca — inaczej na 375 px podpisy by się zlepiły.
      const tekst = i === 0 || zmianaMiesiaca ? fmtShortDate(poczatki[i]) : String(d.getDate());
      const od = Math.max(x(poczatki[i]), padL);
      const doX = i + 1 < poczatki.length ? x(poczatki[i + 1]) : right;
      const anchor = i === 0 ? 'start' : i === poczatki.length - 1 ? 'end' : 'middle';
      etykiety.push({ el: etykieta(0, osY, tekst), at: (od + doX) / 2, anchor });
    }
  } else {
    /* Cały wykres mieści się w jednej dobie — wtedy podpisy dni nic nie dają
       (data i tak stoi w nagłówku), więc oś pokazuje godziny. */
    const krok = AXIS_HOUR_STEPS.find((k) => (k / span) * (right - padL) >= 44) ||
      AXIS_HOUR_STEPS[AXIS_HOUR_STEPS.length - 1];
    const g = new Date(t0);
    g.setMinutes(Math.ceil(g.getMinutes() / (krok / MIN)) * (krok / MIN), 0, 0);
    for (let t = g.getTime(); t <= t1; t += krok) {
      linia(x(t), x(t), padT, H - padB, 'grid day');
      etykiety.push({ el: etykieta(0, osY, fmtTime(t)), at: x(t), anchor: 'middle' });
    }
  }

  // ---- linia temperatury ----
  // Identyczne znaczniki czasu rozsuwamy o włos, żeby nachylenie nie wyszło
  // nieskończone.
  const pkt = [];
  for (const r of readings) {
    let px = x(r.at);
    if (pkt.length && px <= pkt[pkt.length - 1].x) px = pkt[pkt.length - 1].x + 0.01;
    pkt.push({ x: px, y: y(r.value), at: r.at, v: r.value });
  }

  const odcinki = [[pkt[0]]];
  for (let i = 1; i < pkt.length; i++) {
    if (readings[i].at - readings[i - 1].at > TEMP_GAP_MS) odcinki.push([pkt[i]]);
    else odcinki[odcinki.length - 1].push(pkt[i]);
  }

  for (const odc of odcinki) {
    if (odc.length < 2) continue; // samotny pomiar — zostaje sam punkt
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', monotonePath(odc));
    path.setAttribute('class', 'templine');
    svg.append(path);
  }

  for (const p of pkt) {
    const c = document.createElementNS(ns, 'circle');
    c.setAttribute('cx', r1(p.x)); c.setAttribute('cy', r1(p.y)); c.setAttribute('r', 3);
    c.setAttribute('class', 'temppoint');
    const tyt = document.createElementNS(ns, 'title');
    tyt.textContent = fmtTemp(p.v) + ' · ' + fmtShortDate(p.at) + ' ' + fmtTime(p.at);
    c.append(tyt);
    svg.append(c);
  }

  $('tempChart').textContent = '';
  $('tempChart').append(svg);
  // Szerokość tekstu da się zmierzyć dopiero w dokumencie.
  layoutAxisLabels(etykiety, padL, right);
  $('tempRange').textContent = podsumowanie;
}

// Etykieta mówi, co zrobi stuknięcie, a nie w jakim stanie jest filtr.
function syncMedsFilterBtn() {
  const b = $('medsFilterBtn');
  if (!b) return;
  b.textContent = ui.hideMeds ? 'Pokaż leki' : 'Ukryj leki';
  b.setAttribute('aria-pressed', ui.hideMeds ? 'true' : 'false');
  b.classList.toggle('off', ui.hideMeds);
}

function toggleMedsFilter() {
  ui.hideMeds = !ui.hideMeds;
  saveUi();
  renderSick();
}

function renderSick() {
  buildSymptomGrid();
  const now = Date.now();
  const fever = lastFever();
  const last = lastSymptom();

  const bigEl = $('sickTemp');
  bigEl.classList.remove('small', 'empty');

  if (fever && now - fever.at <= AGO_HOURS_CAP) {
    $('sickLabel').textContent = 'Ostatnia temperatura';
    bigEl.textContent = fmtTemp(fever.value);
    $('sickSince').textContent = 'o ' + fmtTime(fever.at) + ' · ' + fmtDur(now - fever.at) + ' temu';
  } else if (last) {
    $('sickLabel').textContent = 'Ostatni wpis';
    bigEl.textContent = symptomLabel(last);
    bigEl.classList.add('small');
    // Powyżej 5 dni fmtAgo samo zwraca datę — nie dublujemy jej w podpisie.
    const rel = showsRelative(last.at, now) ? fmtAgo(last.at, now) + ' · ' : '';
    $('sickSince').textContent = rel + fmtDateTime(last.at);
  } else {
    $('sickLabel').textContent = 'Choroba';
    hideTimer(bigEl);
    $('sickSince').textContent = 'Brak wpisów';
  }

  for (const el of document.querySelectorAll('[data-symp-last]')) {
    const kind = el.dataset.sympLast;
    const hits = allSymptoms().filter((s) => s.kind === kind);
    const m = hits.length ? hits[hits.length - 1] : null;
    el.textContent = m ? fmtAgo(m.at, now) : '';
  }

  // Wykres z pomiarów ostatnich 7 dni; starsze wpisy tylko na osi czasu.
  renderTempChart(allSymptoms().filter((s) => s.kind === 'fever' && s.value != null && now - s.at <= 7 * DAY));

  // Oś czasu łączy objawy z lekami — w gabinecie liczy się właśnie ciąg
  // „39,2 → paracetamol → 38,1”, a nie dwie osobne listy.
  const items = [
    ...allSymptoms().map((s) => ({ at: s.at, sort: s.at, type: 'symp', obj: s })),
    ...allMeds().map((m) => ({ at: m.given, sort: m.given, type: 'med', obj: m })),
  ].sort((a, b) => b.sort - a.sort);

  // Ukrywanie leków to wyłącznie filtr tej listy. Epizod choroby i
  // podsumowanie dla lekarza dalej liczą się ze wszystkich wpisów.
  syncMedsFilterBtn();
  const widoczne = ui.hideMeds ? items.filter((it) => it.type !== 'med') : items;

  const list = $('sickList');
  list.textContent = '';

  if (!widoczne.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = items.length
      ? 'Leki są ukryte, a innych wpisów nie ma. Stuknij „Pokaż leki”.'
      : 'Nic jeszcze nie zapisano. Stuknij objaw powyżej.';
    list.append(li);
    return;
  }

  let lastDay = null;
  for (const it of widoczne) {
    const day = startOfDay(it.at);
    if (day !== lastDay) {
      lastDay = day;
      const sep = document.createElement('li');
      sep.className = 'day-sep';
      sep.textContent = describeDay(it.at, now) + ' · ' +
        new Date(it.at).toLocaleDateString('pl-PL', { weekday: 'short', day: 'numeric', month: 'long' });
      list.append(sep);
    }

    const li = document.createElement('li');
    const box = document.createElement('div');
    box.className = 'entry';
    const title = document.createElement('div');
    title.className = 'entry-time';
    const meta = document.createElement('div');
    meta.className = 'entry-meta';
    const when = document.createElement('div');
    when.className = 'entry-dur';
    when.textContent = fmtTime(it.at);
    let icon;

    if (it.type === 'symp') {
      const s = it.obj;
      li.dataset.sympId = s.id;
      icon = sympIcon(s.kind);
      title.textContent = s.kind === 'fever' && s.value != null
        ? symptomLabel(s) + ' ' + fmtTemp(s.value)
        : symptomLabel(s);
      // „objaw” pod każdym wierszem to szum — podpis tylko gdy coś wnosi.
      meta.textContent = s.note || '';
      if (!s.note) meta.classList.add('hidden');
    } else {
      const m = it.obj;
      li.dataset.medId = m.id;
      icon = medIcon();
      icon.style.color = medColorOfKey(medKey(m));
      title.textContent = labelOfMed(m);
      meta.textContent = 'lek';
    }

    box.append(title, meta);
    li.append(icon, box, when);
    list.append(li);
  }
}

/* Nazwy pokazane jako kafelki — panel „Inne…” ich nie podpowiada, bo
   tam sa dostepne jednym tapnieciem obok. */
let medTileNames = new Set();

function renderMedTiles(now) {
  const tiles = medTiles();
  const tiledKeys = new Set(tiles.filter((t) => t.role === 'own').map((t) => t.key));
  medTileNames = new Set(tiles.map((t) => nameKey(t.name)));
  renderChips('medChips');

  const box = $('medButtons');
  box.textContent = '';

  for (const t of tiles) {
    const b = document.createElement('button');
    b.dataset.kind = t.kind;
    // Nazwa i `medKey` na kazdym kafelku: `kind` wystarcza do zapisu dawki,
    // ale menu kafelka potrzebuje tozsamosci leku (patrz „menu kafelka leku”).
    b.dataset.medName = t.name;
    b.dataset.medKey = t.key;

    /* „Inne…” to kafelek zbiorczy, nie lek — paska koloru nie dostaje
       wcale. Szary pasek czytal sie jak kolor preparatu o tej nazwie
       (forme kafelka odmienia CSS, patrz `button[data-kind="other"]`). */
    let bar = null;
    if (t.role !== 'other') {
      bar = document.createElement('span');
      bar.className = 'med-bar';
      bar.style.background = medColorOfKey(t.key);
    }

    const nameEl = document.createElement('span');
    nameEl.className = 'med-name';
    nameEl.textContent = t.name;

    const lastEl = document.createElement('span');
    lastEl.className = 'med-last';
    const m = t.role === 'other' ? lastMedOutsideTiles(tiledKeys) : lastMedOfKey(t.key);
    lastEl.textContent = m ? fmtAgo(m.given, now) : 'nie podawano';

    if (bar) b.append(bar);
    b.append(nameEl, lastEl);
    box.append(b);
  }
}

/* Ostrzeżenie nad kafelkami: „godziny są ustawione, ale na tym urządzeniu
   nic nie zadzwoni”. Trzy warunki naraz, bo inaczej funkcja szkodzi:
   1. bieżąca osoba ma włączone przypomnienia (jest o czym mówić),
   2. tu powiadomienia nie działają (`pushHere` — gotowa flaga, bo
      `getSubscription()` jest asynchroniczne, a render leci co minutę),
   3. to urządzenie kiedyś je miało (`ui.pushWasOn`) — bez tego pasek
      wisiałby na stałe na komputerze, na którym nikt ich nie chciał.
   Komunikat mówi WYŁĄCZNIE o stanie powiadomień: żadnych treści
   medycznych, bo apka tylko zapisuje fakty. */
function renderMedPushWarn() {
  const el = $('medPushWarn');
  if (!el) return;
  const pokaz = pushChecked && !pushHere && ui.pushWasOn && anyMedReminderOn();
  el.classList.toggle('hidden', !pokaz);
}

function renderMeds() {
  const now = Date.now();
  const last = lastMed();

  // Tykający licznik ma sens tylko w obrębie doby. Dalej pokazujemy datę,
  // bo „5432h temu” nikomu nic nie mówi.
  const medTimerEl = $('medTimer');
  medTimerEl.classList.remove('small', 'empty');
  tickTargets.medFrom = null;

  if (last && now - last.given <= AGO_HOURS_CAP) {
    $('medLabel').textContent = 'Od ostatniego leku';
    tickTargets.medFrom = last.given;
    medTimerEl.textContent = fmtClockDur(now - last.given);
    $('medSince').textContent = labelOfMed(last) + ' · ' + describeDay(last.given, now) + ' o ' + fmtTime(last.given);
  } else if (last) {
    $('medLabel').textContent = 'Leki';
    hideTimer(medTimerEl);
    $('medSince').textContent = 'Ostatnio: ' + labelOfMed(last) + ' · ' + fmtDateTime(last.given);
  } else {
    $('medLabel').textContent = 'Leki';
    hideTimer(medTimerEl);
    $('medSince').textContent = 'Nic jeszcze nie podano';
  }

  renderMedPushWarn();
  renderMedTiles(now);

  /* Liczba na przycisku mówi, czego się spodziewać po drugiej stronie —
     bez niej nie wiadomo, czy lista jest warta tapnięcia. Przy zerze nie
     ma tam nic, więc przycisku też nie ma. */
  const ileLekow = medAllList().length;
  const allBtn = $('medAllBtn');
  allBtn.textContent = 'Wszystkie leki (' + ileLekow + ')';
  allBtn.classList.toggle('hidden', !ileLekow);

  const list = $('medList');
  /* Liste budujemy od zera, wiec odsloniety wiersz przestaje istniec.
     Stan gestu zerujemy TU, zanim zniknie element — inaczej zostalaby
     referencja do wyrzuconego <li>. Zapamietujemy za to, KTORY wpis byl
     odsloniety: render leci co minute i po kazdej synchronizacji, wiec
     bez tego przycisk chowalby sie uzytkownikowi spod palca. */
  const keepId = rowOpen ? rowOpen.li.dataset.medId : null;
  const keepOff = rowOpen ? rowOpen.off : 0;
  rowOpen = null;
  rowDrag = null;
  list.textContent = '';

  /* `chrono` zostaje PEŁNE, nawet przy włączonym filtrze: odstęp „X po
     poprzedniej dawce” liczy się względem poprzedniej dawki tego samego
     leku, a nie poprzedniego WIDOCZNEGO wiersza. Po przefiltrowaniu obu
     list odstępy skakałyby razem z filtrem. */
  const chrono = allMeds();
  const fraza = $('medHistSearch').value;
  const meds = chrono.filter((m) => pasujeNazwa(labelOfMed(m), fraza)).reverse();

  // Bez ani jednego podania nie ma czego filtrować — pole znika.
  $('medHistSearch').classList.toggle('hidden', !chrono.length);

  if (!chrono.length || !meds.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = chrono.length
      ? 'Żaden lek nie pasuje do filtra.'
      : 'Brak zapisanych podań.';
    list.append(li);
    return;
  }

  let lastDay = null;

  for (const m of meds) {
    const day = startOfDay(m.given);
    if (day !== lastDay) {
      lastDay = day;
      const sep = document.createElement('li');
      sep.className = 'day-sep';
      sep.textContent = describeDay(m.given, now) + ' · ' + new Date(m.given).toLocaleDateString('pl-PL', { day: 'numeric', month: 'long' });
      list.append(sep);
    }

    /* Odstęp liczymy względem poprzedniej dawki TEGO SAMEGO leku.
       Wcześniej brany był poprzedni lek w ogóle, więc pierwsze podanie
       ibupromu pokazywało odstęp od paracetamolu — przy lekach to
       mylące w najgorszym możliwym miejscu, bo odstęp ma sens wyłącznie
       w obrębie jednego preparatu. */
    const idx = chrono.findIndex((x) => x.id === m.id);
    const prev = chrono.slice(0, idx).reverse().find((x) => medKey(x) === medKey(m)) || null;

    const li = document.createElement('li');
    li.dataset.medId = m.id;
    // Wiersz Historii podan przesuwa sie w bok — patrz sekcja „gest na wierszu”.
    li.className = 'swipe-row';

    const pill = document.createElement('div');
    pill.className = 'pill med';
    pill.style.background = medColorOfKey(medKey(m));

    const box = document.createElement('div');
    box.className = 'entry';

    const title = document.createElement('div');
    title.className = 'entry-time';
    title.textContent = labelOfMed(m);

    const meta = document.createElement('div');
    meta.className = 'entry-meta';
    meta.textContent = prev
      ? fmtGap(m.given - prev.given) + ' po poprzedniej dawce'
      : 'pierwsza dawka';

    const when = document.createElement('div');
    when.className = 'entry-dur';
    when.textContent = fmtTime(m.given);

    box.append(title, meta);

    /* Tresc wiersza siedzi w osobnej warstwie, ktora jedzie za palcem.
       Przyciski leza pod nia i wyjezdzaja od tej krawedzi, od ktorej
       powierzchnia sie odsunela. */
    const face = document.createElement('div');
    face.className = 'row-face';
    face.append(pill, box, when);

    li.append(rowActionBtn('edit'), rowActionBtn('del'), face);
    list.append(li);

    // Odslonienie przezywa przebudowe listy; skasowanego wpisu nie ma czym
    // odtworzyc, wiec wtedy po prostu nic sie nie dzieje.
    if (keepId && m.id === keepId) {
      rowOpen = { li, off: keepOff };
      setRowFace(li, keepOff, false);
    }
  }
}

/* Wiersz pojedynczego wpisu snu. Ten sam wyglad w kazdym dniu listy,
   wiec dzien dzisiejszy i dzien z zeszlego tygodnia edytuje sie identycznie. */
function sleepEntryLi(e, now) {
  const li = document.createElement('li');
  li.dataset.id = e.id;

  const pill = document.createElement('div');
  pill.className = 'pill' + (e.type === 'nap' ? ' nap' : '');

  const box = document.createElement('div');
  box.className = 'entry';

  const time = document.createElement('div');
  time.className = 'entry-time';
  time.textContent = fmtTime(e.start) + ' – ' + (e.finish == null ? 'teraz' : fmtTime(e.finish));

  const meta = document.createElement('div');
  meta.className = 'entry-meta';
  const crossesDay = e.finish != null && startOfDay(e.finish) !== startOfDay(e.start);
  meta.textContent = (e.type === 'night' ? 'Sen nocny' : 'Drzemka') + (crossesDay ? ' · przez północ' : '');

  const dur = document.createElement('div');
  dur.className = 'entry-dur' + (e.finish == null ? ' entry-live' : '');
  dur.textContent = fmtDur((e.finish == null ? now : e.finish) - e.start);

  box.append(time, meta);
  li.append(pill, box, dur);
  return li;
}

/* Rozwiniete dni trzymamy w ZMIENNEJ JS, nie w DOM-ie ani w klasie CSS:
   render() przebudowuje te liste przy kazdej zmianie minuty, po kazdym
   zapisie i po synchronizacji, wiec stan zapisany w drzewie zwijalby sie
   uzytkownikowi pod palcami w losowym momencie.

   Dwa zbiory, a nie jeden: `on` to dni rozwiniete recznie, `off` recznie
   zwiniete. Dzisiejszy dzien jest otwarty domyslnie — takze po przejsciu
   polnocy, kiedy "dzis" staje sie innym timestampem. */
const dayOpen = { on: new Set(), off: new Set() };

const isDayOpen = (d0, isToday) => dayOpen.on.has(d0) || (isToday && !dayOpen.off.has(d0));

function toggleDay(d0) {
  const isToday = d0 === startOfDay(Date.now());
  if (isDayOpen(d0, isToday)) {
    dayOpen.on.delete(d0);
    dayOpen.off.add(d0);
  } else {
    dayOpen.off.delete(d0);
    dayOpen.on.add(d0);
  }
  renderDays();
}

function renderDays() {
  const list = $('daysList');
  list.textContent = '';
  const now = Date.now();
  const today = startOfDay(now);
  const events = allEvents();

  for (let i = 0; i < 14; i++) {
    const d0 = today - i * DAY;
    const d1 = d0 + DAY;
    const total = sleepIn(d0, d1);
    const naps = sleepIn(d0, d1, 'nap');
    const night = sleepIn(d0, d1, 'night');
    if (!total && i > 0) continue;

    const open = isDayOpen(d0, i === 0);

    const li = document.createElement('li');
    li.className = 'day' + (open ? ' open' : '');
    li.dataset.day = String(d0);

    const head = document.createElement('button');
    head.type = 'button';
    head.className = 'day-head';
    head.setAttribute('aria-expanded', open ? 'true' : 'false');

    const name = document.createElement('span');
    name.className = 'day-name';
    name.textContent =
      i === 0 ? 'Dziś' :
      i === 1 ? 'Wczoraj' :
      new Date(d0).toLocaleDateString('pl-PL', { weekday: 'long', day: 'numeric', month: 'short' });

    const tot = document.createElement('span');
    tot.className = 'day-total';
    tot.textContent = fmtDur(total);

    const caret = document.createElement('span');
    caret.className = 'day-caret';
    caret.setAttribute('aria-hidden', 'true');
    caret.textContent = open ? '▾' : '▸';

    head.append(name, tot, caret);

    const sub = document.createElement('div');
    sub.className = 'day-sub';
    const napCount = events.filter(
      (e) => e.type === 'nap' && e.start >= d0 && e.start < d1
    ).length;
    sub.textContent = `noc ${fmtDur(night)} · drzemki ${fmtDur(naps)} (${napCount})`;

    // Pasek doby: gdzie w ciagu 24h wypadal sen. Zostaje w kazdym stanie,
    // bo to jedyny element dajacy obraz rytmu doby jednym spojrzeniem.
    const bar = document.createElement('div');
    bar.className = 'bar';
    for (const e of events) {
      const end = e.finish == null ? now : e.finish;
      const from = Math.max(e.start, d0);
      const to = Math.min(end, d1);
      if (to <= from) continue;
      const seg = document.createElement('i');
      seg.style.left = ((from - d0) / DAY) * 100 + '%';
      seg.style.width = ((to - from) / DAY) * 100 + '%';
      if (e.type === 'nap') seg.style.opacity = '.55';
      bar.append(seg);
    }

    li.append(head, sub, bar);

    if (open) {
      /* Wpisy dnia: wszystko, co zahacza o te dobe, wiec noc przez polnoc
         da sie otworzyc i poprawic z obu dni. */
      const entries = events
        .filter((e) => (e.finish == null ? now : e.finish) > d0 && e.start < d1)
        .reverse();

      /* Pusty dzien nie dostaje zadnego komunikatu — suma „0m” i rozbicie
         „noc 0m · drzemki 0m (0)” w naglowku mowia to samo, a osobne
         zdanie tylko rozpychalo karte. Zostaje sam przycisk dodawania. */
      if (entries.length) {
        const inner = document.createElement('ul');
        inner.className = 'list day-entries';
        for (const e of entries) inner.append(sleepEntryLi(e, now));
        li.append(inner);
      }

      /* Przycisk jest w kazdym rozwinietym dniu, wiec nie moze miec id —
         byloby zduplikowane. Dzien bierzemy z `data-day`, zeby edytor
         otwarl sie z data TEGO panelu, a nie dzisiejsza. */
      const add = document.createElement('button');
      add.className = 'ghost add-manual';
      add.type = 'button';
      add.dataset.day = String(d0);
      add.textContent = '+ Dodaj wpis ręcznie';
      li.append(add);
    }

    list.append(li);
  }

  if (!list.children.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'Brak historii.';
    list.append(li);
  }
}

// ---------- panele: wspólna mechanika ----------

/* ------------------------------------------------------------------
   KAŻDY panel `.sheet` otwiera się i zamyka przez te dwie funkcje, a nie
   przez własne `classList`. W jednym miejscu siedzi wtedy wszystko, co
   robi z panelu okno modalne:

   - `role="dialog"` + `aria-modal="true"` na otwartym panelu,
   - blokada przewijania tła z zapamiętaną i przywróconą pozycją,
   - stos warstw (panel potrafi stanąć NAD panelem: `medSheet` nad
     `medInfoSheet`), żeby Escape i „wstecz” zdejmowały wierzchni,
   - wpis w historii, żeby androidowe „wstecz” zamykało panel, a nie
     całą apkę.

   Stan edycji (co właściwie edytujemy) zostaje w panelach — stąd mapa
   `SHEET_CLOSE` na dole pliku: Escape i „wstecz” wołają dokładnie to
   samo `close*`, co przycisk Anuluj, razem ze sprzątaniem.
   ------------------------------------------------------------------ */
const sheetStack = [];        // id otwartych paneli, od najgłębszego
let sheetScrollY = 0;         // pozycja strony sprzed otwarcia pierwszego panelu
let sheetHistoryDepth = 0;    // ile NASZYCH wpisów stoi w historii
let sheetHistorySkip = 0;     // ile popstate pochodzi z naszego `history.go`
let sheetHistoryTimer = 0;

/* iOS potrafi zignorować `overflow: hidden` na <body> i przewinąć
   dokument pod panelem — jedyne, co trzyma, to wyjęcie body z
   przewijania (`position: fixed`). Wtedy TRZEBA odłożyć i oddać
   `scrollY`, inaczej po zamknięciu panelu użytkownik ląduje na górze
   listy zamiast tam, gdzie był.

   `--vvh` / `--vvtop` (klawiatura ekranowa) tego nie dotyczy: panel jest
   `position: fixed` względem viewportu, nie względem body. */
function lockBackground() {
  sheetScrollY = window.scrollY || window.pageYOffset || 0;
  const b = document.body.style;
  b.position = 'fixed';
  b.top = -sheetScrollY + 'px';
  b.left = '0';
  b.right = '0';
  b.width = '100%';
  document.documentElement.style.overflow = 'hidden';
}

function unlockBackground() {
  const b = document.body.style;
  b.position = '';
  b.top = '';
  b.left = '';
  b.right = '';
  b.width = '';
  document.documentElement.style.overflow = '';
  /* Odczyt wymusza przeliczenie układu: tuż po zdjęciu `position: fixed`
     dokument bywa jeszcze wysokości ekranu i `scrollTo` nie miałoby
     dokąd przewinąć. */
  void document.body.offsetHeight;
  window.scrollTo(0, sheetScrollY);
}

/* Historię dociągamy do stanu stosu w `setTimeout(0)`, a nie od razu.
   `history.go()` jest asynchroniczne, a `pushState` natychmiastowe —
   przy „zamknij menu i otwórz panel leku” (medMenuOpenInfo) kolejność
   wyszłaby odwrotna i nowy panel zostałby bez wpisu w historii.
   Odłożenie o jedno zadanie sprawia, że taka para skraca się do zera. */
function syncSheetHistory() {
  if (sheetHistoryTimer) return;
  sheetHistoryTimer = setTimeout(() => {
    sheetHistoryTimer = 0;
    const want = sheetStack.length;
    if (want > sheetHistoryDepth) {
      while (sheetHistoryDepth < want) {
        try { history.pushState({ sen: 'sheet' }, ''); } catch { return; }
        sheetHistoryDepth++;
      }
    } else if (want < sheetHistoryDepth) {
      const n = sheetHistoryDepth - want;
      sheetHistoryDepth = want;
      sheetHistorySkip++;
      try { history.go(-n); } catch { sheetHistorySkip--; }
    }
  }, 0);
}

function openSheet(id) {
  const el = $(id);
  if (!el || sheetStack.includes(id)) return;
  if (!sheetStack.length) lockBackground();
  sheetStack.push(id);
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-modal', 'true');
  el.classList.remove('hidden');
  syncSheetHistory();
}

function closeSheet(id) {
  const el = $(id);
  const i = sheetStack.indexOf(id);
  if (i >= 0) sheetStack.splice(i, 1);
  if (el) {
    el.classList.add('hidden');
    el.removeAttribute('role');
    el.removeAttribute('aria-modal');
  }
  if (!sheetStack.length) unlockBackground();
  syncSheetHistory();
}

// Panel na wierzchu — to jego zdejmuje Escape i systemowe „wstecz”.
function topSheet() {
  return sheetStack.length ? sheetStack[sheetStack.length - 1] : null;
}

function closeTopSheet() {
  const id = topSheet();
  if (!id) return false;
  const close = SHEET_CLOSE[id];
  if (close) close(); else closeSheet(id);
  return true;
}

// ---------- panel „sama godzina” ----------

// Wpisując samą godzinę nie podajemy dnia, więc trzeba go wywnioskować:
// bierzemy najbliższe wystąpienie tej godziny NIE PÓŹNIEJ niż teraz.
// Dzięki temu o 3 w nocy „22:30” znaczy wczoraj, a „01:15” dzisiaj.
function resolveClock(hhmm, now) {
  const [h, m] = hhmm.split(':').map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
  const d = new Date(now);
  d.setHours(h, m, 0, 0);
  let ts = d.getTime();
  if (ts > now) ts -= DAY;
  return ts;
}

function clockTarget() {
  const cur = currentSleep();
  if (cur) return { ev: cur, field: 'start' };
  const last = lastFinished();
  return last ? { ev: last, field: 'finish' } : null;
}

/* „Ile temu” w trzech progach — „5432h temu” nic nie znaczy:
   do doby      → godziny i minuty  („5h 20m temu”)
   do 5 dni     → pełne dni         („2 dni temu”)
   powyżej      → data z godziną    („12 paź, 14:05”)

   Dni liczymy KALENDARZOWO, czyli ile razy minęła północ — a nie przez
   dzielenie upływu czasu przez dobę. To drugie dawało sprzeczność na
   jednym ekranie: wpis z 17 i wpis z 16 października obie dostawały
   „3 dni temu”, choć leżały pod różnymi datami. Apka mówi „dziś”
   i „wczoraj”, więc liczenie dni musi być tą samą miarą.            */
const AGO_HOURS_CAP = 24 * HOUR;
const AGO_DAYS_LIMIT = 5;

const calendarDaysAgo = (ts, now) =>
  Math.round((startOfDay(now) - startOfDay(ts)) / DAY);

// Czy „ile temu” da się jeszcze wyrazić względnie, czy trzeba podać datę.
const showsRelative = (ts, now) =>
  now - ts <= AGO_HOURS_CAP || calendarDaysAgo(ts, now) <= AGO_DAYS_LIMIT;

const fmtShortDate = (ts) =>
  new Date(ts).toLocaleDateString('pl-PL', { day: 'numeric', month: 'short' });

const fmtDateTime = (ts) => fmtShortDate(ts) + ', ' + fmtTime(ts);

const odmianaDni = (d) => d + (d === 1 ? ' dzień' : ' dni');

/* Polska odmiana przez liczebnik: 1 pomiar, 2-4 pomiary, 5+ pomiarów,
   z wyjątkiem nastek (12-14 idą jak 5+). */
function odmiana(n, poj, kilka, wiele) {
  const ostatnia = n % 10;
  const dwieOstatnie = n % 100;
  if (n === 1) return poj;
  if (ostatnia >= 2 && ostatnia <= 4 && (dwieOstatnie < 12 || dwieOstatnie > 14)) return kilka;
  return wiele;
}

const liczPomiary = (n) => n + ' ' + odmiana(n, 'pomiar', 'pomiary', 'pomiarów');

/* „Kaszel ×3” czytało się dwuznacznie — trzy dni czy trzy razy? Zapis
   słowny nie zostawia na to miejsca. Ten sam mechanizm odmiany co wyżej. */
const liczRazy = (n) => n + ' ' + odmiana(n, 'raz', 'razy', 'razy');

/* Dla ODSTĘPU między dwoma zdarzeniami zostaje upływ czasu — tu kalendarz
   byłby błędem. Dawka o 23:00 i następna o 01:00 dzieli dwie godziny,
   a nie „jeden dzień”; przy lekach to różnica, która ma znaczenie. */
const fmtDaysElapsed = (ms) => odmianaDni(Math.max(1, Math.round(ms / DAY)));

/* Uplyw kuracji: „3 dni 14 godz.”, a nie „86h 15m” jak `fmtDur`. Godziny
   zostaja, bo to wlasnie one pokazuja, ze kuracja zaczeta wieczorem ma
   za soba mniej, niz sugeruje numer dnia kalendarzowego. */
function fmtSpanDni(ms) {
  if (ms < 0) ms = 0;
  const dni = Math.floor(ms / DAY);
  if (!dni) return fmtDur(ms);
  const godz = Math.floor((ms % DAY) / HOUR);
  return godz ? odmianaDni(dni) + ' ' + godz + ' godz.' : odmianaDni(dni);
}

function fmtAgo(ts, now) {
  const ms = Math.max(0, now - ts);
  if (ms <= AGO_HOURS_CAP) return fmtDur(ms) + ' temu';
  const dni = Math.max(1, calendarDaysAgo(ts, now));
  if (dni <= AGO_DAYS_LIMIT) return odmianaDni(dni) + ' temu';
  return fmtDateTime(ts);
}

// Odstęp MIĘDZY dwoma wpisami — tu data nie ma sensu, więc tylko dwa progi.
const fmtGap = (ms) => (ms <= AGO_HOURS_CAP ? fmtDur(ms) : fmtDaysElapsed(ms));

/* „Ile temu” BEZ progu z `fmtAgo`. Tam powyżej kilku dni relatywność
   ustępuje dacie, bo data stoi w podpisie sama. Na liście „Wszystkie leki”
   data jest zawsze obok, a to właśnie „ile temu” czyta się tam wzrokiem
   („kiedy ostatnio antybiotyk?”), więc zostaje przy każdym wieku wpisu. */
const fmtAgoKrotko = (ts, now) =>
  now - ts <= AGO_HOURS_CAP
    ? fmtAgo(ts, now)
    : odmianaDni(Math.max(1, calendarDaysAgo(ts, now))) + ' temu';

// Temperatura po polsku: przecinek, jedno miejsce po przecinku.
const fmtTemp = (v) => Number(v).toFixed(1).replace('.', ',') + '°';

function describeDay(ts, now) {
  const diff = startOfDay(now) - startOfDay(ts);
  if (diff === 0) return 'dziś';
  if (diff === DAY) return 'wczoraj';
  return new Date(ts).toLocaleDateString('pl-PL');
}

function describeClock(ts, now) {
  if (ts == null) return '';
  return `${describeDay(ts, now)} o ${fmtTime(ts)} · ${fmtDur(now - ts)} temu`;
}

function openClock() {
  const t = clockTarget();
  if (!t) return;
  const value = t.field === 'start' ? t.ev.start : t.ev.finish;

  $('clockTitle').textContent = t.field === 'start' ? 'Godzina zaśnięcia' : 'Godzina przebudzenia';
  const d = new Date(value);
  $('clockInput').value = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  $('clockErr').textContent = '';
  $('clockWhen').textContent = describeClock(value, Date.now());
  openSheet('clockSheet');
}

const closeClock = () => closeSheet('clockSheet');

function saveClock() {
  const t = clockTarget();
  if (!t) return closeClock();
  const now = Date.now();
  const ts = resolveClock($('clockInput').value, now);
  const err = $('clockErr');

  if (ts == null) { err.textContent = 'Podaj godzinę.'; return; }

  if (t.field === 'start') {
    const prev = allEvents().filter((e) => e.finish != null && e.id !== t.ev.id).pop();
    if (prev && ts < prev.finish) {
      err.textContent = 'To przed poprzednim przebudzeniem (' + fmtTime(prev.finish) + ').';
      return;
    }
    act('sleep', 'Zaśnięcie: ' + fmtTime(ts), { ...t.ev, start: ts });
  } else {
    if (ts < t.ev.start) {
      err.textContent = 'To przed zaśnięciem (' + fmtTime(t.ev.start) + ').';
      return;
    }
    act('sleep', 'Przebudzenie: ' + fmtTime(ts), { ...t.ev, finish: ts });
  }
  closeClock();
}

// ---------- panel edycji ----------

/* `dayStart` (polnoc dnia) jest opcjonalne i dotyczy tylko nowego wpisu:
   przycisk „Dodaj wpis recznie” w rozwinietym dniu podaje swoja dobe, zeby
   nie trzeba bylo przestawiac daty. Dla dnia przeszlego proponujemy
   12:00-13:00 — prawdopodobna drzemka, godziny uzytkownik i tak poprawia.
   Dzis zostaje po staremu: godzina temu → teraz. */
function openEditor(id, dayStart) {
  editing = id;
  const e = id ? state.events[id] : null;
  const now = Date.now();

  let newStart = now - HOUR;
  let newEnd = now;
  if (!e && dayStart != null && dayStart !== startOfDay(now)) {
    // setHours, nie dodawanie godzin do polnocy: w dniu zmiany czasu
    // d0 + 12h nie wypada o 12:00.
    const d = new Date(dayStart);
    d.setHours(12, 0, 0, 0);
    newStart = d.getTime();
    d.setHours(13, 0, 0, 0);
    newEnd = d.getTime();
  }

  $('editTitle').textContent = e ? 'Edytuj wpis' : 'Nowy wpis';
  $('editStart').value = toLocalInput(e ? e.start : newStart);
  $('editEnd').value = e ? (e.finish == null ? '' : toLocalInput(e.finish)) : toLocalInput(newEnd);
  $('editErr').textContent = '';
  $('editDelete').classList.toggle('hidden', !e);

  const type = e ? e.type : autoType(newStart);
  for (const b of $('editType').children) b.classList.toggle('active', b.dataset.type === type);

  openSheet('editor');
}

const closeEditor = () => {
  closeSheet('editor');
  editing = null;
};

function saveEditor() {
  const start = fromLocalInput($('editStart').value);
  const finish = fromLocalInput($('editEnd').value);
  const typeBtn = $('editType').querySelector('.active');
  const type = typeBtn ? typeBtn.dataset.type : 'nap';
  const err = $('editErr');

  if (!Number.isFinite(start)) { err.textContent = 'Podaj godzinę zaśnięcia.'; return; }
  if (finish != null && finish < start) { err.textContent = 'Przebudzenie nie może być przed zaśnięciem.'; return; }
  if (finish != null && finish - start > 36 * HOUR) { err.textContent = 'Wpis dłuższy niż 36 godzin.'; return; }
  if (start > Date.now() + 5 * MIN) { err.textContent = 'Zaśnięcie w przyszłości?'; return; }

  const other = currentSleep();
  if (finish == null && other && other.id !== editing) {
    err.textContent = 'Jest już trwający sen — najpierw go zakończ.';
    return;
  }

  const base = editing ? state.events[editing] : { id: uid(), note: '', deleted: false };
  act('sleep', editing ? 'Zapisano zmiany' : 'Dodano wpis snu', { ...base, start, finish, type });
  closeEditor();
}

function deleteEditor() {
  if (!editing) return closeEditor();
  act('sleep', 'Usunięto wpis snu', { ...state.events[editing], deleted: true });
  closeEditor();
}

// ---------- podpowiedzi nazw ----------

/* Nazwy wpisane ręcznie w „Inne…” (leki i objawy) zapamiętuje serwer,
   więc drugi telefon widzi te same podpowiedzi. Lista jest per dziecko —
   CHILD trafia do każdego żądania, a gdy dojdzie drugie dziecko, wystarczy
   go tu przełączać. Lokalna kopia i kolejka `ops` działają jak przy
   wpisach: dopisanie nazwy bez zasięgu poleci na serwer później. */
const SUGG_PREFIX = 'little-diary.sugg.';
const SUGG_PREFIX_OLD = 'sen.sugg.';
const CHIPS_SHOWN = 12;
const suggKey = (child) => SUGG_PREFIX + child;

let sugg = { child: FIRST_CHILD, med: [], symptom: [], ops: [] };
let suggBusy = false;

// Wywolywane tez przy przelaczeniu osoby - kazda ma wlasna liste
// i wlasna kolejke `ops` z czasu bez zasiegu.
function loadSuggCache() {
  const child = curChildId();
  sugg = { child, med: [], symptom: [], ops: [] };
  try {
    const raw = localStorage.getItem(suggKey(child));
    if (!raw) return;
    const p = JSON.parse(raw);
    if (p.child !== child) return;
    sugg.med = Array.isArray(p.med) ? p.med : [];
    sugg.symptom = Array.isArray(p.symptom) ? p.symptom : [];
    sugg.ops = Array.isArray(p.ops) ? p.ops : [];
  } catch {}
}

const saveSuggCache = () => {
  try { localStorage.setItem(suggKey(sugg.child), JSON.stringify(sugg)); } catch {}
};

const nameKey = (n) => String(n).trim().toLocaleLowerCase('pl-PL');
const withoutName = (list, name) => list.filter((n) => nameKey(n) !== nameKey(name));

function rememberName(field, name) {
  name = String(name).trim();
  if (!name) return;
  // Lokalnie na górę listy od razu; serwer i tak odeśle swoją kolejność.
  sugg[field] = [name, ...withoutName(sugg[field], name)];
  sugg.ops.push({ op: 'add', field, name, at: Date.now() });
  saveSuggCache();
  loadSuggestions();
}

function forgetName(field, name) {
  sugg[field] = withoutName(sugg[field], name);
  sugg.ops.push({ op: 'del', field, name });
  saveSuggCache();
  for (const id of ['medChips', 'sickChips']) renderChips(id);
  loadSuggestions();
}

// Wysyła kolejkę (jeśli jest) i pobiera aktualną listę — jedno żądanie.
async function loadSuggestions() {
  if (suggBusy) return;
  suggBusy = true;
  const child = sugg.child;
  const ops = sugg.ops.slice();
  try {
    const res = ops.length
      ? await fetch('api/suggestions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ child, ops }),
        })
      : await fetch('api/suggestions?child=' + encodeURIComponent(child));
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    // Osoba zmieniona w trakcie żądania — odpowiedź dotyczy już nie tej listy.
    if (sugg.child !== child) return;
    // Operacje dopisane w trakcie żądania zostają w kolejce na następną rundę.
    sugg.ops = sugg.ops.slice(ops.length);
    sugg.med = data.med || [];
    sugg.symptom = data.symptom || [];
    for (const o of sugg.ops) {
      sugg[o.field] = o.op === 'add' ? [o.name, ...withoutName(sugg[o.field], o.name)] : withoutName(sugg[o.field], o.name);
    }
    saveSuggCache();
    for (const id of ['medChips', 'sickChips']) renderChips(id);
  } catch {
    // Bez sieci zostaje lokalna kopia — spróbujemy przy następnym syncu.
  } finally {
    suggBusy = false;
  }
}

/* Podpowiedzi to przyciski pod polem, a nie <datalist>: iOS pokazuje
   datalist jako pasek nad klawiaturą, łatwy do przeoczenia i nie do
   odróżnienia od podpowiedzi samej klawiatury. */
function renderChips(boxId) {
  const box = $(boxId);
  const input = $(box.dataset.input);
  const rowHidden = !!input.closest('.hidden');
  const typed = nameKey(input.value);
  let list = sugg[box.dataset.field]
    .filter((n) => !typed || (nameKey(n).includes(typed) && nameKey(n) !== typed));
  // Lek z kafelka na karcie to w panelu tylko szum — tam jest o tapniecie dalej.
  const extra = new Set();   // nazwy dolozone nie z listy podpowiedzi
  if (box.dataset.field === 'med') {
    list = list.filter((n) => !medTileNames.has(nameKey(n)));
    /* Lek z ukrytym kafelkiem dokladamy na gore podpowiedzi — to jedyna
       droga powrotu kafelka, bo wraca on dopiero po podaniu leku.
       Zasada „bez nazw, ktore sa kafelkami” zostaje nienaruszona: ukryty
       lek kafelkiem wlasnie nie jest. */
    for (const n of hiddenMedNames()) {
      if (typed && (!nameKey(n).includes(typed) || nameKey(n) === typed)) continue;
      if (!list.some((x) => nameKey(x) === nameKey(n))) extra.add(n);
      list = [n, ...list.filter((x) => nameKey(x) !== nameKey(n))];
    }
  }
  const names = list.slice(0, CHIPS_SHOWN);

  box.textContent = '';
  box.classList.toggle('hidden', rowHidden || !names.length);
  for (const n of names) {
    const chip = document.createElement('span');
    chip.className = 'chip';
    const pick = document.createElement('button');
    pick.type = 'button';
    pick.className = 'chip-name';
    pick.dataset.name = n;
    pick.textContent = n;
    chip.append(pick);
    /* Krzyzyk kasuje PODPOWIEDZ, wiec nazwa dolozona z ukrytych kafelkow
       go nie dostaje — nie ma tam czego kasowac. */
    if (!extra.has(n)) {
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'chip-del';
      del.dataset.del = n;
      del.setAttribute('aria-label', 'Usuń podpowiedź ' + n);
      del.textContent = '×';
      chip.append(del);
    }
    box.append(chip);
  }
}

function onChipClick(ev) {
  const box = ev.currentTarget;
  const pick = ev.target.closest('[data-name]');
  const del = ev.target.closest('[data-del]');
  if (pick) {
    /* W panelu NOWEGO leku tapniecie nazwy od razu zapisuje podanie —
       inaczej dodanie znanego leku to trzy tapniecia. W edycji istniejacego
       podania i przy objawach chip dalej tylko wypelnia pole. */
    if (box.id === 'medChips' && editingMed === null) {
      const name = pick.dataset.name;
      closeMedSheet();
      giveMedByName(name);
      // Paracetamol i Ibuprom mają własne kafelki, więc nie trafiają do
      // podpowiedzi — chip presetu pojawia się tylko przy ukrytym kafelku.
      if (kindFromName(name) === 'other') rememberName('med', name);
      return;
    }
    $(box.dataset.input).value = pick.dataset.name;
    renderChips(box.id);
  } else if (del) {
    if (confirm('Usunąć podpowiedź „' + del.dataset.del + '”? Zapisane wpisy zostają.')) {
      forgetName(box.dataset.field, del.dataset.del);
    }
  }
}

// ---------- panel leku ----------

// Pole datetime-local ma dokładność do minuty. Gdy użytkownik go nie
// tknie, zapisujemy oryginalny czas co do milisekundy — inaczej lek
// dodany teraz potrafiłby ustawić się przed dawką sprzed kilku sekund.
let medPrefill = null;

/* `prefillName` to wariant dla menu kafelka („Dodaj dawkę z inną godziną”):
   nazwa jest już wpisana, więc użytkownikowi zostaje sama godzina. */
function openMedSheet(id, prefillName) {
  editingMed = id;
  const m = id ? state.meds[id] : null;
  const ts = m ? m.given : Date.now();
  const name = m ? labelOfMed(m) : String(prefillName || '');

  $('medSheetTitle').textContent = m ? 'Edytuj podanie' : name ? 'Dodaj dawkę' : 'Inny lek';
  $('medName').value = name;
  $('medGiven').value = toLocalInput(ts);
  medPrefill = { value: $('medGiven').value, ts };
  $('medErr').textContent = '';
  $('medDelete').classList.toggle('hidden', !m);

  // Chipy renderujemy po odsloniecie panelu, bo renderChips ukrywa je,
  // gdy pole nazwy siedzi w czyms schowanym.
  openSheet('medSheet');
  renderChips('medChips');
  loadSuggestions();
  /* Przy nowym wpisie klawiatura telefonu zaslonilaby liste podpowiedzi,
     a to z niej dodaje sie lek dwoma tapnieciami. Autofocus zostaje
     tylko wtedy, gdy nie ma czego pokazac. */
  // Przy nazwie wpisanej z góry klawiatura nie jest po nic — do zmiany
  // zostaje godzina, a autofocus na nazwie tylko zaslonilby panel.
  if (!m && !name && !$('medChips').children.length) setTimeout(() => $('medName').focus(), 50);
}

const closeMedSheet = () => {
  closeSheet('medSheet');
  editingMed = null;
};

function saveMedSheet() {
  const name = $('medName').value.trim();
  const raw = $('medGiven').value;
  const given = medPrefill && raw === medPrefill.value ? medPrefill.ts : fromLocalInput(raw);
  const err = $('medErr');

  if (!name) { err.textContent = 'Podaj nazwę leku.'; return; }
  if (!Number.isFinite(given)) { err.textContent = 'Podaj godzinę podania.'; return; }
  if (given > Date.now() + 5 * MIN) { err.textContent = 'Godzina podania jest w przyszłości.'; return; }

  const base = editingMed ? state.meds[editingMed] : { id: uid(), deleted: false };
  const kind = kindFromName(name);
  act('med', (editingMed ? 'Zapisano: ' : 'Dodano: ') + name, { ...base, given, name, kind });
  // Paracetamol i Ibuprom mają własne przyciski — podpowiadamy tylko resztę.
  if (kind === 'other') rememberName('med', name);
  closeMedSheet();
}

function deleteMedSheet() {
  if (!editingMed) return closeMedSheet();
  act('med', 'Usunięto podanie', { ...state.meds[editingMed], deleted: true });
  closeMedSheet();
}

// ---------- gest na wierszu „Historii podań” ----------

/* Wiersz Historii podan przesuwa sie w bok i odslania przycisk:
   w lewo — kosz (usuniecie), w prawo — olowek (edycja). Akcja odpala sie
   dopiero po tapnieciu w odsloniety przycisk, wiec kasowanie jest
   swiadomym, drugim ruchem i nie potrzebuje natywnego `confirm()`.

   Jedna sciezka na Pointer Events: ten sam kod obsluguje palec na
   telefonie i mysz na komputerze.

   Zgranie z gestem zakladek (ten chodzi na Touch Events na `document`):
   handler `touchstart` pomija start na `.swipe-row`, wiec ten sam dotyk
   nigdy nie jedzie oboma gestami naraz. Pionowe przewijanie listy
   zostaje przegladarce przez `touch-action: pan-y` na wierszu; gdy
   przegladarka przejmie przewijanie, dostajemy `pointercancel`
   i gest wierszowy sam sie wycofuje. */

/* Szerokosc przycisku: 80 px to pewny cel dla kciuka (zalecane minimum
   to ~48 px), a wiersz dalej nie wyglada na rozjechany. Prog odsloniecia
   nieco pod polowa przycisku — krotsze szarpniecie wraca sprezyscie. */
const ROW_ACT_W = 80;
const ROW_OPEN_AT = 36;
const ROW_LOCK = 10;     // px, tyle co SWIPE_LOCK — po tym rozstrzygamy kierunek
const ROW_RATIO = 1.2;   // poziom musi przewazyc nad pionem, tak jak przy zakladkach

let rowDrag = null;          // trwajacy gest
let rowOpen = null;          // { li, off } — jedyny odsloniety wiersz
let rowSwallowClick = false; // po przeciagnieciu nie otwieramy panelu

// Olowek i kosz: inline SVG, tak samo jak ikony osi czasu. Kolor z `currentColor`.
function rowIcon(kind) {
  const svg = svgIcon('row-act-icon');
  if (kind === 'del') {
    svg.append(
      svgEl('path', { d: 'M4 7h16' }),
      svgEl('path', { d: 'M10 7V4.5h4V7' }),
      svgEl('path', { d: 'M6 7l1 13h10l1-13' }),
      svgEl('line', { x1: 10.5, y1: 10.5, x2: 10.5, y2: 17 }),
      svgEl('line', { x1: 13.5, y1: 10.5, x2: 13.5, y2: 17 })
    );
  } else {
    svg.append(
      svgEl('path', { d: 'M4 20l4-1 11-11-3-3-11 11z' }),
      svgEl('line', { x1: 15, y1: 6, x2: 18, y2: 9 })
    );
  }
  return svg;
}

function rowActionBtn(kind) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'row-act ' + kind;
  b.dataset.rowAct = kind;
  b.setAttribute('aria-label', kind === 'del' ? 'Usuń podanie' : 'Edytuj podanie');
  b.append(rowIcon(kind));
  return b;
}

function setRowFace(li, off, animate) {
  const face = li.querySelector('.row-face');
  if (!face) return;
  face.classList.toggle('row-anim', !!animate && !reducedMotion());
  face.style.transform = off ? 'translate3d(' + off + 'px,0,0)' : '';
}

// Jeden odsloniety wiersz naraz — kazde otwarcie zamyka poprzedni.
function closeRow(animate) {
  const o = rowOpen;
  if (!o) return;
  rowOpen = null;
  if (o.li.isConnected) setRowFace(o.li, 0, animate);
}

function endRowDrag(commit) {
  const d = rowDrag;
  rowDrag = null;
  if (!d || !d.locked) return;
  const off = d.off || 0;
  const open = commit && Math.abs(off) > ROW_OPEN_AT;

  /* Dwa kierunki, dwa zachowania — celowo niesymetryczne. Przesuniecie
     w PRAWO od razu otwiera edycje: pomylka nic nie kosztuje, bo panel
     da sie zamknac. Przesuniecie w LEWO tylko odslania kosz i kasuje
     dopiero po tapnieciu w niego, bo usuniecie ma byc swiadome. */
  if (open && off > 0) {
    rowOpen = null;
    setRowFace(d.li, 0, true);
    const id = d.li.dataset.medId;
    if (id) openMedSheet(id);
    return;
  }

  const target = open ? -ROW_ACT_W : 0;
  rowOpen = open ? { li: d.li, off: target } : null;
  setRowFace(d.li, target, true);
}

$('medList').addEventListener('pointerdown', (ev) => {
  if (ev.button > 0) return;                      // tylko lewy przycisk myszy
  if (ev.target.closest('.row-act')) return;      // tapniecie w odsloniety przycisk
  const li = ev.target.closest('li.swipe-row');
  if (rowOpen && (!li || rowOpen.li !== li)) closeRow(true);
  if (!li) return;
  rowSwallowClick = false;
  rowDrag = {
    li, pid: ev.pointerId, locked: false,
    x: ev.clientX, y: ev.clientY,
    from: rowOpen && rowOpen.li === li ? rowOpen.off : 0,
  };
});

$('medList').addEventListener('pointermove', (ev) => {
  const d = rowDrag;
  if (!d || ev.pointerId !== d.pid) return;
  const dx = ev.clientX - d.x;
  const dy = ev.clientY - d.y;

  if (!d.locked) {
    if (Math.abs(dx) < ROW_LOCK && Math.abs(dy) < ROW_LOCK) return;
    // Pion to zwykle przewijanie listy — gest sie wylacza i nie rusza wiersza.
    if (Math.abs(dx) < Math.abs(dy) * ROW_RATIO) { rowDrag = null; return; }
    d.locked = true;
    rowSwallowClick = true;
    // Przechwycenie wskaznika: palec/mysz moze zjechac z wiersza, a ruch dalej leci do nas.
    try { d.li.setPointerCapture(d.pid); } catch (e) { /* brak wsparcia — nic nie szkodzi */ }
  }
  ev.preventDefault();   // poziomy gest — zadnego przewijania ani zaznaczania
  d.off = Math.max(-ROW_ACT_W, Math.min(ROW_ACT_W, d.from + dx));
  setRowFace(d.li, d.off, false);
}, { passive: false });

$('medList').addEventListener('pointerup', () => endRowDrag(true));
$('medList').addEventListener('pointercancel', () => endRowDrag(false));

// Tapniecie poza lista zamyka odsloniety wiersz (pasek zakladek, panel, tlo).
document.addEventListener('pointerdown', (ev) => {
  if (rowOpen && !ev.target.closest('#medList')) closeRow(true);
}, true);

// Przewiniecie strony tez go zamyka — inaczej zostalby odsloniety poza ekranem.
window.addEventListener('scroll', () => closeRow(false), { passive: true });

function runRowAction(btn) {
  const li = btn.closest('li[data-med-id]');
  if (!li) return;
  const id = li.dataset.medId;
  closeRow(false);
  if (btn.dataset.rowAct === 'del') {
    const m = state.meds[id];
    // Ten sam przeplyw co „Usun” w panelu: miekkie usuniecie, toast i „Cofnij”.
    if (m) act('med', 'Usunięto podanie', { ...m, deleted: true });
  } else {
    openMedSheet(id);
  }
}

// ---------- menu kafelka leku ----------

/* Kafelki szybkiego dodawania maja menu: przytrzymanie na telefonie,
   prawy przycisk myszy na komputerze. Jedna sciezka na Pointer Events,
   te same progi co gest wiersza „Historii podan”.

   Zgranie ze zwyklym tapnieciem: po otwarciu menu polykamy nastepny
   `click` (`medTileSwallowClick`), dokladnie jak `rowSwallowClick` po
   przeciagnieciu wiersza — inaczej kafelek zapisalby przy okazji dawke.

   Zgranie z gestem zakladek (Touch Events na `document`): przytrzymanie
   bez ruchu nie przekracza progu `SWIPE_LOCK`, wiec tamten gest nawet sie
   nie zaczyna, a przeciagniecie z kafelka przekracza `MED_HOLD_MOVE`
   i anuluje przytrzymanie — karta przelacza sie jak dotad.

   Kafelek „Inne…” menu nie dostaje: to nie lek, tylko przycisk zbiorczy. */
const MED_HOLD_MS = 500;
const MED_HOLD_MOVE = ROW_LOCK;   // ten sam prog ruchu co przy wierszu

let medHold = null;               // trwajace przytrzymanie
let medTileSwallowClick = false;  // po otwarciu menu nie zapisujemy dawki
let medMenuKey = null;            // medKey leku z otwartego menu
let medMenuName = '';

function cancelMedHold() {
  if (!medHold) return;
  clearTimeout(medHold.t);
  medHold = null;
}

function openMedMenu(key, name) {
  if (!key || key === 'other') return;
  medMenuKey = key;
  medMenuName = name || 'Lek';
  medTileSwallowClick = true;
  /* Gest zakladek moze byc w trakcie (palec nadal na ekranie) — gasimy go,
     zeby ruch po otwarciu menu nie przelaczyl karty w tle. */
  swipe = null;
  $('medMenuTitle').textContent = medMenuName;
  $('medMenuDot').style.background = medColorOfKey(key);
  // Bez ani jednego podania panel leku nie ma czego pokazac.
  $('medMenuInfo').disabled = !medInfo(key);
  openSheet('medMenuSheet');
}

function closeMedMenu() {
  medMenuKey = null;
  closeSheet('medMenuSheet');
}

function medMenuOpenInfo() {
  const key = medMenuKey;
  closeMedMenu();
  openMedInfoSheet(key);
}

// Nazwa jest wpisana z gory, wiec zostaje sama godzina do poprawienia.
function medMenuAddDose() {
  const name = medMenuName;
  closeMedMenu();
  openMedSheet(null, name);
}

function medMenuHide() {
  const key = medMenuKey;
  const name = medMenuName;
  closeMedMenu();
  hideMedTile(key);
  render();
  // Zadne podanie nie zniklo — chowamy wylacznie kafelek na tym urzadzeniu.
  showToast('Ukryto kafelek: ' + name, () => { unhideMedTile(key); render(); });
}

$('medButtons').addEventListener('pointerdown', (ev) => {
  if (ev.button > 0) return;        // prawy przycisk ma wlasna sciezke
  medTileSwallowClick = false;
  cancelMedHold();
  /* Przytrzymanie jest gestem dotykowym. Mysz ma wlasne wejscie — prawy
     przycisk — wiec powolne klikniecie na komputerze dalej zapisuje dawke. */
  if (ev.pointerType === 'mouse') return;
  const b = ev.target.closest('button[data-kind]');
  if (!b || b.dataset.kind === 'other') return;
  // Kafelki sa przebudowywane przy kazdym renderze, wiec bierzemy wartosci,
  // a nie referencje do elementu.
  const key = b.dataset.medKey;
  const name = b.dataset.medName;
  medHold = {
    pid: ev.pointerId, x: ev.clientX, y: ev.clientY,
    t: setTimeout(() => {
      medHold = null;
      // Drobny odzew dotykowy, tak samo jak przy zapisie dawki.
      if (navigator.vibrate) navigator.vibrate(12);
      openMedMenu(key, name);
    }, MED_HOLD_MS),
  };
});

$('medButtons').addEventListener('pointermove', (ev) => {
  const h = medHold;
  if (!h || ev.pointerId !== h.pid) return;
  // Palec jedzie, a nie trzyma — to przewijanie albo gest zakladek.
  if (Math.abs(ev.clientX - h.x) > MED_HOLD_MOVE || Math.abs(ev.clientY - h.y) > MED_HOLD_MOVE) cancelMedHold();
}, { passive: true });

$('medButtons').addEventListener('pointerup', cancelMedHold);
$('medButtons').addEventListener('pointercancel', cancelMedHold);
$('medButtons').addEventListener('pointerleave', cancelMedHold);
window.addEventListener('scroll', cancelMedHold, { passive: true });

$('medButtons').addEventListener('contextmenu', (ev) => {
  const b = ev.target.closest('button[data-kind]');
  if (!b || b.dataset.kind === 'other') return;
  // Natywne menu przegladarki blokujemy TYLKO na kafelkach leku.
  ev.preventDefault();
  cancelMedHold();
  openMedMenu(b.dataset.medKey, b.dataset.medName);
});

// ---------- podsumowanie dla lekarza ----------

/* Epizod choroby = ostatni ciąg objawów bez dłuższej przerwy. Dwie doby
   ciszy traktujemy jako koniec choroby, żeby katar sprzed miesiąca nie
   doklejał się do dzisiejszej gorączki. */
const EPISODE_GAP = 2 * DAY;

function currentEpisode() {
  /* Epizod składamy z objawów ORAZ leków. Wcześniej liczyły się same
     objawy, więc komu zapisały się tylko dawki paracetamolu, temu
     podsumowanie pokazywało pustkę — a podanie leku to też część
     obrazu choroby i pediatra pyta o nie wprost. */
  const wpisy = [
    ...allSymptoms().map((s) => s.at),
    ...allMeds().map((m) => m.given),
  ].sort((a, b) => a - b);

  if (!wpisy.length) return null;

  let i = wpisy.length - 1;
  while (i > 0 && wpisy[i] - wpisy[i - 1] <= EPISODE_GAP) i--;

  const from = startOfDay(wpisy[i]);
  return {
    from,
    symptoms: allSymptoms().filter((s) => s.at >= from),
    meds: allMeds().filter((m) => m.given >= from),
  };
}

function buildSummary() {
  const ep = currentEpisode();
  if (!ep) return null;

  const now = Date.now();
  const dni = Math.round((startOfDay(now) - ep.from) / DAY) + 1;

  const fevers = ep.symptoms.filter((s) => s.kind === 'fever' && s.value != null);
  const maxTemp = fevers.length ? Math.max(...fevers.map((s) => s.value)) : null;
  const maxAt = maxTemp != null ? fevers.find((s) => s.value === maxTemp).at : null;

  // Zliczanie objawów i leków — bez gorączki, którą opisujemy osobno liczbą.
  const licz = (lista, etykieta) => {
    const map = new Map();
    for (const x of lista) {
      const k = etykieta(x);
      map.set(k, (map.get(k) || 0) + 1);
    }
    return [...map.entries()].sort((a, b) => b[1] - a[1]);
  };

  const objawy = licz(ep.symptoms.filter((s) => s.kind !== 'fever'), symptomLabel);

  /* Leki NIE idą przez `licz`: grupujemy po `medKey` (tak samo jak panel
     szczegółów, więc liczby się zgadzają) i sortujemy od ostatnio
     podanego, a nie po liczbie podań. Lekarza interesuje przede wszystkim,
     co dziecko bierze TERAZ. Data ostatniego podania jedzie razem
     z nazwą — bez niej „20” czytało się jak liczba dni. */
  const lekiMap = new Map();
  for (const m of ep.meds) {
    const k = medKey(m);
    const g = lekiMap.get(k);
    // ep.meds jest chronologiczne, wiec zostaje pisownia z najnowszego podania.
    if (g) { g.n++; g.last = m.given; g.name = labelOfMed(m); }
    else lekiMap.set(k, { key: k, name: labelOfMed(m), n: 1, last: m.given });
  }
  const leki = [...lekiMap.values()].sort((a, b) => b.last - a.last);

  // Rozbicie na doby, od najnowszej.
  const dayList = [];
  for (let d = startOfDay(now); d >= ep.from; d -= DAY) {
    const d1 = d + DAY;
    const sympDnia = ep.symptoms.filter((s) => s.at >= d && s.at < d1);
    const medyDnia = ep.meds.filter((m) => m.given >= d && m.given < d1);
    if (!sympDnia.length && !medyDnia.length) continue;

    const fevDnia = sympDnia.filter((s) => s.kind === 'fever' && s.value != null);
    dayList.push({
      day: d,
      maxTemp: fevDnia.length ? Math.max(...fevDnia.map((s) => s.value)) : null,
      pomiary: fevDnia.length,
      wpisy: [
        ...sympDnia.map((s) => ({
          at: s.at,
          tekst: s.kind === 'fever' && s.value != null
            ? symptomLabel(s) + ' ' + fmtTemp(s.value)
            : symptomLabel(s),
          note: s.note || '',
        })),
        ...medyDnia.map((m) => ({ at: m.given, tekst: labelOfMed(m), note: 'lek' })),
      ].sort((a, b) => a.at - b.at),
    });
  }

  return { ep, dni, fevers, maxTemp, maxAt, objawy, leki, dayList };
}

function summaryToText(s) {
  const linie = [];
  linie.push('PRZEBIEG CHOROBY');
  linie.push(s.dni + '. dzień, od ' + fmtShortDate(s.ep.from));
  linie.push('');

  if (s.fevers.length) {
    linie.push('Temperatura: ' + liczPomiary(s.fevers.length) + ', najwyższa ' +
      fmtTemp(s.maxTemp) + ' (' + fmtShortDate(s.maxAt) + ')');
  } else {
    linie.push('Temperatura: nie mierzono');
  }
  linie.push('Objawy: ' + (s.objawy.length ? s.objawy.map(([k, n]) => k + ' ' + liczRazy(n)).join(', ') : 'brak zapisanych'));

  // Leki tak samo jak na ekranie: wiersz na lek, od ostatnio podanego.
  if (s.leki.length) {
    linie.push('Leki:');
    for (const g of s.leki) {
      linie.push('   ' + g.name + ' — ' + liczPodania(g.n) + ' · ostatnio ' + fmtShortDate(g.last));
    }
  } else {
    linie.push('Leki: brak zapisanych');
  }

  for (const d of s.dayList) {
    linie.push('');
    linie.push('— ' + new Date(d.day).toLocaleDateString('pl-PL', { day: 'numeric', month: 'long' }) + ' (' + new Date(d.day).toLocaleDateString('pl-PL', { weekday: 'long' }) + ')' +
      (d.maxTemp != null ? ' · max ' + fmtTemp(d.maxTemp) : ''));
    for (const w of d.wpisy) {
      linie.push('   ' + fmtTime(w.at) + '  ' + w.tekst + (w.note && w.note !== 'lek' ? ' — ' + w.note : ''));
    }
  }
  return linie.join('\n');
}

function renderDoctor() {
  const body = $('doctorBody');
  body.textContent = '';
  const s = buildSummary();

  if (!s) {
    const p = document.createElement('p');
    p.className = 'empty';
    p.textContent = 'Brak zapisanych objawów i leków — nie ma czego podsumować.';
    body.append(p);
    $('doctorCopy').disabled = true;
    return;
  }
  $('doctorCopy').disabled = false;

  const head = document.createElement('div');
  head.className = 'doc-head';
  const h = document.createElement('div');
  h.className = 'doc-day-count';
  h.textContent = s.dni + '. dzień choroby';
  const sub = document.createElement('div');
  sub.className = 'doc-sub';
  // Szyk „od 15 października (czwartek)”, a nie „od czwartek, 15…” —
  // toLocaleDateString daje mianownik, który po „od” brzmi źle.
  const dzien = new Date(s.ep.from);
  sub.textContent = 'od ' + dzien.toLocaleDateString('pl-PL', { day: 'numeric', month: 'long' }) +
    ' (' + dzien.toLocaleDateString('pl-PL', { weekday: 'long' }) + ')';
  head.append(h, sub);
  body.append(head);

  const fakty = document.createElement('ul');
  fakty.className = 'doc-facts';
  const fakt = (etykieta, tresc) => {
    const li = document.createElement('li');
    const b = document.createElement('b');
    b.textContent = etykieta;
    const span = document.createElement('span');
    span.textContent = tresc;
    li.append(b, span);
    fakty.append(li);
  };
  fakt('Temperatura', s.fevers.length
    ? liczPomiary(s.fevers.length) + ' · najwyższa ' + fmtTemp(s.maxTemp) + ' (' + fmtShortDate(s.maxAt) + ')'
    : 'nie mierzono');
  fakt('Objawy', s.objawy.length ? s.objawy.map(([k, n]) => k + ' ' + liczRazy(n)).join(', ') : 'brak zapisanych');
  body.append(fakty);

  /* Leki dostają własną sekcję z wierszem na lek. W jednej zbitej linii
     („Amotaks ×20, …”) liczba stała bez jednostki i czytało się ją jak
     liczbę dni — a w gabinecie to pomyłka w najgorszym miejscu. */
  const lekiTytul = document.createElement('h4');
  lekiTytul.className = 'sheet-sub';
  lekiTytul.textContent = 'Leki';
  body.append(lekiTytul);

  const lekiLista = document.createElement('ul');
  lekiLista.className = 'doc-meds';

  if (!s.leki.length) {
    const li = document.createElement('li');
    li.className = 'doc-med-sub';
    li.textContent = 'brak zapisanych';
    lekiLista.append(li);
  } else {
    for (const g of s.leki) {
      const li = document.createElement('li');

      const dot = document.createElement('span');
      dot.className = 'doc-med-dot';
      dot.style.background = medColorOfKey(g.key);

      const tekst = document.createElement('span');
      const nazwa = document.createElement('b');
      nazwa.textContent = g.name;
      const sub = document.createElement('span');
      sub.className = 'doc-med-sub';
      sub.textContent = ' — ' + liczPodania(g.n) + ' · ostatnio ' + fmtShortDate(g.last);
      tekst.append(nazwa, sub);

      li.append(dot, tekst);
      lekiLista.append(li);
    }
  }
  body.append(lekiLista);

  for (const d of s.dayList) {
    const sek = document.createElement('div');
    sek.className = 'doc-day';

    const dh = document.createElement('div');
    dh.className = 'doc-day-head';
    const name = document.createElement('span');
    name.textContent = describeDay(d.day, Date.now()) + ' · ' +
      new Date(d.day).toLocaleDateString('pl-PL', { day: 'numeric', month: 'long' });
    dh.append(name);
    if (d.maxTemp != null) {
      const t = document.createElement('span');
      t.className = 'doc-max';
      t.textContent = 'max ' + fmtTemp(d.maxTemp);
      dh.append(t);
    }
    sek.append(dh);

    for (const w of d.wpisy) {
      const row = document.createElement('div');
      row.className = 'doc-row' + (w.note === 'lek' ? ' lek' : '');
      const czas = document.createElement('span');
      czas.className = 'doc-time';
      czas.textContent = fmtTime(w.at);
      const tekst = document.createElement('span');
      tekst.textContent = w.tekst + (w.note && w.note !== 'lek' ? ' — ' + w.note : '');
      row.append(czas, tekst);
      sek.append(row);
    }
    body.append(sek);
  }
}

function openDoctor() {
  renderDoctor();
  openSheet('doctorSheet');
}

const closeDoctor = () => closeSheet('doctorSheet');

async function copyDoctor() {
  const s = buildSummary();
  if (!s) return;
  const tekst = summaryToText(s);
  try {
    await navigator.clipboard.writeText(tekst);
    showToast('Skopiowano podsumowanie');
  } catch {
    showToast('Nie udało się skopiować');
  }
}

// ---------- szczegóły leku ----------

/* Panel dotyczy LEKU, nie pojedynczej dawki — tapnięcie w wiersz „Historii
   podań” otwiera właśnie to. Edycja konkretnej dawki nie znika: siedzi pod
   ołówkiem, który odsłania gest na wierszu, oraz pod pozycjami historii
   wewnątrz tego panelu.

   Kuracja to ciąg podań tego leku, w którym przerwa nie przekracza
   `EPISODE_GAP` — ta sama stała i ta sama arytmetyka dni co w podsumowaniu
   dla lekarza, żeby „dzień kuracji” nie rozjechał się z „dniem choroby”.

   Panel pokazuje wyłącznie wyliczenia z zapisanych faktów. Żadnych
   podpowiedzi, kiedy wolno podać kolejną dawkę — patrz README. */

let medInfoKey = null;   // medKey otwartego leku albo null

const liczPodania = (n) => n + ' ' + odmiana(n, 'podanie', 'podania', 'podań');

function medInfo(key) {
  const all = allMeds().filter((m) => medKey(m) === key);
  if (!all.length) return null;

  // Bieżąca kuracja: ostatni ciąg podań bez dłuższej przerwy.
  let i = all.length - 1;
  while (i > 0 && all[i].given - all[i - 1].given <= EPISODE_GAP) i--;
  const course = all.slice(i);
  const last = all[all.length - 1];
  const from = startOfDay(course[0].given);

  /* Kuracja jest bieżąca, dopóki od ostatniej dawki nie minęła przerwa,
     która ją kończy. Potem jej długość liczymy do ostatniej dawki, nie do
     dziś — inaczej jedno podanie z września wyszłoby jako 50. dzień. */
  const ongoing = Date.now() - last.given <= EPISODE_GAP;
  const koniec = ongoing ? startOfDay(Date.now()) : startOfDay(last.given);
  const dni = Math.round((koniec - from) / DAY) + 1;

  /* Średni odstęp to rozstrzał kuracji podzielony na liczbę przerw —
     z definicji średnia z odstępów między kolejnymi dawkami. */
  const avg = course.length > 1
    ? (course[course.length - 1].given - course[0].given) / (course.length - 1)
    : null;

  // Pisownia z NAJNOWSZEGO podania, tak samo jak na kafelkach i w historii.
  return { key, all, course, last, from, dni, ongoing, avg,
           name: labelOfMed(last), color: medColorOfKey(key) };
}

function renderMedInfo() {
  const info = medInfoKey ? medInfo(medInfoKey) : null;
  // Skasowanie ostatniego podania zabiera lekowi rację bytu — panel się zamyka.
  if (!info) { closeMedInfoSheet(); return; }

  const now = Date.now();
  const body = $('medInfoBody');
  /* render() leci co minutę i po każdej synchronizacji. Podmieniamy tylko
     treść wnętrza (panel zostaje odsłonięty, bez animacji) i oddajemy
     pozycję przewijania, żeby lista pod palcem nie skakała. */
  const scroll = body.scrollTop;
  body.textContent = '';

  $('medInfoTitle').textContent = info.name;
  $('medInfoDot').style.background = info.color;

  const head = document.createElement('div');
  head.className = 'doc-head';
  const h = document.createElement('div');
  h.className = 'doc-day-count';
  const sub = document.createElement('div');
  sub.className = 'doc-sub';

  const pierwsza = info.course[0].given;
  const dataDnia = (ts) => new Date(ts).toLocaleDateString('pl-PL', { day: 'numeric', month: 'long' });

  /* Numer dnia jest kalendarzowy — tak samo jak „dzień choroby” w
     podsumowaniu dla lekarza i tak samo, jak mówi się lekarzowi. Ale sam
     numer kłamie przy kuracji zaczętej wieczorem: czwarty dzień to wtedy
     trzy doby i jeden wieczór. Dlatego w podpisie jest godzina pierwszej
     dawki i rzeczywisty upływ — liczba zostaje, a nic nie udaje. */
  if (info.ongoing) {
    h.textContent = info.dni + '. dzień kuracji';
    sub.textContent = 'od ' + dataDnia(pierwsza) + ', ' + fmtTime(pierwsza) +
      ' · ' + fmtSpanDni(Date.now() - pierwsza);
  } else {
    h.textContent = 'Ostatnia kuracja: ' + odmianaDni(info.dni);
    sub.textContent = info.dni === 1
      ? dataDnia(pierwsza) + ', ' + fmtTime(pierwsza)
      : 'od ' + dataDnia(pierwsza) + ', ' + fmtTime(pierwsza) +
        ' do ' + dataDnia(info.last.given) + ', ' + fmtTime(info.last.given);
  }
  head.append(h, sub);
  body.append(head);

  const fakty = document.createElement('ul');
  fakty.className = 'doc-facts';
  const fakt = (etykieta, tresc) => {
    const li = document.createElement('li');
    const b = document.createElement('b');
    b.textContent = etykieta;
    const span = document.createElement('span');
    span.textContent = tresc;
    li.append(b, span);
    fakty.append(li);
  };

  fakt('Podania', liczPodania(info.course.length) +
    (info.all.length > info.course.length ? ' · łącznie ' + info.all.length : ''));
  // Przy jednej dawce nie ma czego średniować — wiersz wtedy nie powstaje.
  if (info.avg != null) fakt('Odstęp', 'średnio ' + fmtGap(info.avg));
  // Powyżej 5 dni fmtAgo samo zwraca datę — nie dublujemy jej w podpisie.
  fakt('Ostatnie',
    (showsRelative(info.last.given, now) ? fmtAgo(info.last.given, now) + ' · ' : '') +
    describeDay(info.last.given, now) + ' o ' + fmtTime(info.last.given));
  body.append(fakty);

  /* Notatka od lekarza. Jest TYLKO tutaj — nie na kafelkach, nie
     w podsumowaniu dla lekarza i nie w panelu edycji dawki. Pusta notatka
     to jeden nienachalny przycisk, a nie ramka z pustym miejscem. */
  const notatka = medNoteOf(info.key);
  const notTytul = document.createElement('h4');
  notTytul.className = 'sheet-sub';
  notTytul.textContent = 'Notatka';
  body.append(notTytul);

  if (notatka) {
    const box = document.createElement('div');
    box.className = 'med-note';
    // Łamanie linii zachowuje CSS (`white-space: pre-wrap`), więc wystarczy
    // czysty tekst — żadnego wstawiania <br> w HTML.
    box.textContent = notatka.note;
    const edit = document.createElement('button');
    edit.type = 'button';
    edit.className = 'link-btn';
    edit.id = 'medNoteEdit';
    edit.textContent = 'Edytuj notatkę';
    body.append(box, edit);
  } else {
    /* „Dodaj coś, czego jeszcze nie ma” — ta sama forma co „+ Dodaj wpis
       ręcznie” na karcie Sen, czyli `.ghost` na pełną szerokość. */
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'ghost';
    add.id = 'medNoteEdit';
    add.textContent = '+ Dodaj notatkę';
    body.append(add);
  }

  /* Przypomnienia o dawce. Sekcja jest obok notatki, bo jedno i drugie
     dotyczy LEKU, a nie pojedynczej dawki. Pole godziny siedzi w osobnym
     panelu (jak notatka) — wnętrze tego panelu jest przebudowywane przy
     każdym renderze, więc otwarte pole znikałoby pod palcem. */
  const przyp = medReminderOf(info.key);
  const przypTytul = document.createElement('h4');
  przypTytul.className = 'sheet-sub';
  przypTytul.textContent = 'Przypomnienia';
  body.append(przypTytul);

  if (przyp) {
    const row = document.createElement('label');
    row.className = 'switch-row';
    const span = document.createElement('span');
    span.textContent = 'Dzwoń o tych godzinach';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.id = 'medRemToggle';
    cb.checked = przyp.enabled;
    row.append(span, cb);

    const chips = document.createElement('div');
    chips.className = 'chips rem-times' + (przyp.enabled ? '' : ' off');
    for (const t of przyp.times) {
      const chip = document.createElement('span');
      chip.className = 'chip';
      const name = document.createElement('span');
      name.className = 'chip-name';
      name.textContent = t;
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'chip-del';
      del.dataset.remDel = t;
      del.setAttribute('aria-label', 'Usuń ' + t);
      del.textContent = '×';
      chip.append(name, del);
      chips.append(chip);
    }
    body.append(row, chips);
  }

  /* Powiadomienia są per urządzenie, a harmonogram wspólny — mówimy to
     wprost, ale NIE blokujemy ustawiania godzin: drugi rodzic może mieć
     powiadomienia włączone i to u niego ma zadzwonić. */
  if (!pushHere) {
    const hint = document.createElement('p');
    hint.className = 'hint';
    hint.textContent = 'Na tym urządzeniu powiadomienia są wyłączone — godziny zapiszą się i zadzwonią tam, gdzie są włączone. Włączysz je w Ustawieniach (menu w prawym górnym rogu).';
    body.append(hint);
  }

  const dodaj = document.createElement('button');
  dodaj.type = 'button';
  dodaj.className = 'ghost';
  dodaj.id = 'medRemAdd';
  dodaj.textContent = przyp ? '+ Dodaj godzinę' : '+ Ustaw godzinę';
  body.append(dodaj);

  const tytul = document.createElement('h4');
  tytul.className = 'sheet-sub';
  tytul.textContent = 'Historia podań';
  body.append(tytul);

  const list = document.createElement('ul');
  list.className = 'list';
  let lastDay = null;

  for (let i = info.all.length - 1; i >= 0; i--) {
    const m = info.all[i];
    const day = startOfDay(m.given);
    if (day !== lastDay) {
      lastDay = day;
      const sep = document.createElement('li');
      sep.className = 'day-sep';
      sep.textContent = describeDay(m.given, now) + ' · ' +
        new Date(m.given).toLocaleDateString('pl-PL', { day: 'numeric', month: 'long' });
      list.append(sep);
    }

    const li = document.createElement('li');
    li.dataset.medId = m.id;

    const pill = document.createElement('div');
    pill.className = 'pill med';
    pill.style.background = info.color;

    const box = document.createElement('div');
    box.className = 'entry';
    const title = document.createElement('div');
    title.className = 'entry-time';
    title.textContent = fmtTime(m.given);
    const meta = document.createElement('div');
    meta.className = 'entry-meta';
    // `info.all` to już same podania tego leku, więc poprzednik jest wprost obok.
    meta.textContent = i > 0
      ? fmtGap(m.given - info.all[i - 1].given) + ' po poprzedniej dawce'
      : 'pierwsza dawka';
    box.append(title, meta);

    li.append(pill, box);
    list.append(li);
  }
  body.append(list);

  body.scrollTop = scroll;
}

function openMedInfoSheet(key) {
  // Bez ani jednego podania nie ma o czym mowić — panel się nie otwiera.
  if (!key || !medInfo(key)) return;
  medInfoKey = key;
  renderMedInfo();
  /* Przewinięcie treści na górę MUSI być przed odsłonięciem panelu:
     przy zablokowanym tle (`position: fixed` na body) ustawienie
     `scrollTop` na widocznym elemencie ciągnie za sobą dokument
     i po zamknięciu panelu strona lądowała na samej górze. */
  $('medInfoBody').scrollTop = 0;
  openSheet('medInfoSheet');
}

function closeMedInfoSheet() {
  medInfoKey = null;
  closeSheet('medInfoSheet');
}

/* ------------------------------------------------------------------
   Wejście z powiadomienia. Service worker dokłada do adresu `?med=`
   i `?child=`, a tu zamieniamy to na: przełącz osobę, wejdź na kartę
   „Leki” i otwórz panel tego leku. Bez tego kliknięcie w „Floxal 20:00”
   zostawiałoby użytkownika na ekranie startowym z pytaniem „to który?”.

   Osoba to ustawienie urządzenia, więc przestawiamy ją tylko wtedy, gdy
   przyszła w adresie i faktycznie istnieje.
   ------------------------------------------------------------------ */
function goToMed(key, child) {
  if (!key) return;
  if (child && allKids().some((k) => k.id === child)) {
    ui.child = child;
    saveUi();
    applyTabVisibility();
    render();
  }
  if (!curHiddenTabs().includes('meds')) activateTab('meds');
  // Lek bez ani jednego podania nie ma panelu — wtedy zostaje sama karta.
  openMedInfoSheet(key);
}

function openMedFromLink() {
  let params;
  try { params = new URL(location.href).searchParams; } catch { return; }
  const key = params.get('med');
  if (!key) return;
  goToMed(key, params.get('child') || '');
  /* Adres czyścimy, żeby odświeżenie strony nie otwierało panelu po raz
     kolejny — a `replaceState` nie dokłada wpisu do historii, więc
     systemowe „wstecz” dalej wychodzi z apki, a nie wraca tu. */
  try { history.replaceState(null, '', location.pathname); } catch {}
}

/* ------------------------------------------------------------------
   Edycja notatki siedzi w OSOBNYM panelu `.sheet`, a nie w polu wstawionym
   do `medInfoBody`. To celowe: wnętrze panelu leku jest przebudowywane przy
   każdym `render()` (co minutę i po każdej synchronizacji), więc pole
   wpisane w nie zniknęłoby użytkownikowi spod palca w połowie zdania.
   Osobny panel żyje poza przebudowywanym drzewem i nic go nie rusza.
   ------------------------------------------------------------------ */
let medNoteKey = null;   // medKey edytowanej notatki albo null

function openMedNoteSheet(key) {
  if (!key) return;
  medNoteKey = key;
  const cur = medNoteOf(key);
  const info = medInfo(key);
  $('medNoteTitle').textContent = info ? 'Notatka — ' + info.name : 'Notatka';
  $('medNoteText').value = cur ? cur.note : '';
  $('medNoteErr').textContent = '';
  $('medNoteDelete').classList.toggle('hidden', !cur);
  openSheet('medNoteSheet');
  setTimeout(() => $('medNoteText').focus(), 50);
}

const closeMedNoteSheet = () => {
  closeSheet('medNoteSheet');
  medNoteKey = null;
};

function saveMedNoteSheet() {
  if (!medNoteKey) return closeMedNoteSheet();
  saveMedNote(medNoteKey, $('medNoteText').value);
  closeMedNoteSheet();
}

function deleteMedNoteSheet() {
  if (!medNoteKey) return closeMedNoteSheet();
  deleteMedNote(medNoteKey);
  closeMedNoteSheet();
}

// ---------- panel „wszystkie leki” ----------

/* ------------------------------------------------------------------
   Lista wszystkich leków osoby, od ostatnio podanego.

   Powód istnienia: „kiedy ostatnio podawano lek X” to cecha LEKU, a nie
   zdarzenie w strumieniu. Kafelki pokazują tylko ostatni tydzień, a
   historia podań jest chronologiczna — antybiotyk podany dziesięć dni
   temu wymagał przewijania stu kilkudziesięciu wierszy. Tutaj stoi
   w pierwszej garści pozycji.

   Grupowanie po `medKey`, dokładnie jak `medInfo`, więc liczby zgadzają
   się z panelem szczegółów. Zero wyliczeń poza zapisanymi faktami —
   żadnych progów ani „pora na kolejną dawkę”, patrz README.
   ------------------------------------------------------------------ */
function medAllList() {
  const groups = new Map();
  for (const m of allMeds()) {
    const key = medKey(m);
    const g = groups.get(key);
    // allMeds() jest chronologiczne, wiec zostaje pisownia i czas
    // z NAJNOWSZEGO podania — ta sama, co na kafelkach i w historii.
    if (g) { g.count++; g.last = m.given; g.name = labelOfMed(m); }
    else groups.set(key, { key, name: labelOfMed(m), count: 1, last: m.given });
  }
  return [...groups.values()].sort((a, b) => b.last - a.last);
}

function renderMedAll() {
  const now = Date.now();
  const leki = medAllList();
  const body = $('medAllBody');
  /* Pole szukania leży POZA przebudowywanym wnętrzem, więc render() co
     minutę nie czyści wpisanej frazy ani nie zabiera fokusu. Pozycję
     przewijania oddajemy z tego samego powodu co w panelu leku. */
  const scroll = body.scrollTop;
  body.textContent = '';

  const fraza = $('medAllSearch').value;
  const widoczne = leki.filter((g) => pasujeNazwa(g.name, fraza));

  $('medAllSearch').classList.toggle('hidden', !leki.length);

  if (!widoczne.length) {
    const p = document.createElement('p');
    p.className = 'empty';
    p.textContent = leki.length
      ? 'Żaden lek nie pasuje do szukanej nazwy.'
      : 'Brak zapisanych podań.';
    body.append(p);
    body.scrollTop = scroll;
    return;
  }

  const list = document.createElement('ul');
  list.className = 'list';

  for (const g of widoczne) {
    const li = document.createElement('li');
    li.dataset.medKey = g.key;

    const pill = document.createElement('div');
    pill.className = 'pill med';
    pill.style.background = medColorOfKey(g.key);

    const box = document.createElement('div');
    box.className = 'entry';
    const title = document.createElement('div');
    title.className = 'entry-time';
    title.textContent = g.name;
    const meta = document.createElement('div');
    meta.className = 'entry-meta';
    // „Ile temu” i dokładna data obok siebie: pierwsze czyta się szybciej,
    // drugie jest tym, co się mówi lekarzowi.
    meta.textContent = fmtAgoKrotko(g.last, now) + ' · ' +
      fmtShortDate(g.last) + ' ' + fmtTime(g.last);
    box.append(title, meta);

    const count = document.createElement('div');
    count.className = 'med-all-count';
    // Słownie, nie „×20” — liczba bez jednostki czyta się jak liczba dni.
    count.textContent = liczPodania(g.count);

    li.append(pill, box, count);
    list.append(li);
  }

  body.append(list);
  body.scrollTop = scroll;
}

function openMedAllSheet() {
  $('medAllSearch').value = '';
  renderMedAll();
  /* Przewinięcie treści na górę MUSI być przed odsłonięciem panelu —
     z tego samego powodu co w `openMedInfoSheet`. */
  $('medAllBody').scrollTop = 0;
  openSheet('medAllSheet');
}

const closeMedAllSheet = () => closeSheet('medAllSheet');

// ---------- szybki pomiar temperatury ----------

let tempPrefill = null;

function openTempSheet() {
  const prev = lastFever();
  const now = Date.now();
  // Start od ostatniego pomiaru — kolejny zwykle jest blisko poprzedniego.
  $('tempValue').value = (prev && now - prev.at <= 2 * DAY ? prev.value : 38).toFixed(1);
  $('tempAt').value = toLocalInput(now);
  tempPrefill = { value: $('tempAt').value, ts: now };
  $('tempErr').textContent = '';
  openSheet('tempSheet');
  setTimeout(() => $('tempValue').select(), 50);
}

const closeTempSheet = () => closeSheet('tempSheet');

function stepTemp(delta) {
  const v = parseFloat(String($('tempValue').value).replace(',', '.'));
  const base = Number.isFinite(v) ? v : 38;
  $('tempValue').value = Math.min(45, Math.max(30, base + delta)).toFixed(1);
}

function saveTempSheet() {
  const value = parseFloat(String($('tempValue').value).replace(',', '.'));
  const raw = $('tempAt').value;
  const at = tempPrefill && raw === tempPrefill.value ? tempPrefill.ts : fromLocalInput(raw);
  const err = $('tempErr');

  if (!Number.isFinite(value)) { err.textContent = 'Podaj temperaturę.'; return; }
  if (value < 30 || value > 45) { err.textContent = 'Temperatura poza zakresem termometru.'; return; }
  if (!Number.isFinite(at)) { err.textContent = 'Podaj godzinę pomiaru.'; return; }
  if (at > Date.now() + 5 * MIN) { err.textContent = 'Pomiar w przyszłości.'; return; }

  act('symp', 'Zapisano: ' + fmtTemp(value), { id: uid(), at, kind: 'fever', name: '', value, note: '', deleted: false });
  closeTempSheet();
}

// ---------- panel objawu ----------

function buildKindSelect() {
  const sel = $('sickKind');
  if (sel.children.length) return;
  for (const [kind, label] of SYMPTOM_PRESETS) {
    const o = document.createElement('option');
    o.value = kind;
    o.textContent = kind === 'other' ? 'Inne' : label;
    sel.append(o);
  }
}

// Pola zależne od rodzaju: nazwa tylko dla „inne”, temperatura dla gorączki.
function syncSickFields() {
  const kind = $('sickKind').value;
  $('sickNameRow').classList.toggle('hidden', kind !== 'other');
  $('sickValueRow').classList.toggle('hidden', kind !== 'fever');
  renderChips('sickChips');
}

let sickPrefill = null;

function openSickSheet(id, kindForNew) {
  buildKindSelect();
  editingSymp = id;
  const s = id ? state.symptoms[id] : null;
  const ts = s ? s.at : Date.now();

  $('sickSheetTitle').textContent = s ? 'Edytuj wpis' : 'Nowy objaw';
  $('sickKind').value = s ? s.kind : (kindForNew || 'other');
  $('sickName').value = s && s.kind === 'other' ? s.name : '';
  $('sickValue').value = s && s.value != null ? s.value : '';
  $('sickAt').value = toLocalInput(ts);
  $('sickNote').value = s ? s.note || '' : '';
  sickPrefill = { value: $('sickAt').value, ts };
  $('sickErr').textContent = '';
  $('sickDelete').classList.toggle('hidden', !s);
  /* Przy nowym wpisie rodzaj jest już wybrany tapnięciem w kafelek, więc
     lista rozwijana tylko zaśmieca panel. Przy edycji zostaje — bez niej
     nie dałoby się poprawić źle klikniętego objawu. */
  $('sickKindRow').classList.toggle('hidden', !s);

  syncSickFields();
  loadSuggestions();
  openSheet('sickSheet');
  if (!s && $('sickKind').value === 'other') setTimeout(() => $('sickName').focus(), 50);
}

const closeSickSheet = () => {
  closeSheet('sickSheet');
  editingSymp = null;
};

function saveSickSheet() {
  const kind = $('sickKind').value;
  const name = $('sickName').value.trim();
  const raw = $('sickAt').value;
  const at = sickPrefill && raw === sickPrefill.value ? sickPrefill.ts : fromLocalInput(raw);
  const err = $('sickErr');

  if (!Number.isFinite(at)) { err.textContent = 'Podaj godzinę.'; return; }
  if (at > Date.now() + 5 * MIN) { err.textContent = 'Wpis w przyszłości.'; return; }
  if (kind === 'other' && !name) { err.textContent = 'Podaj nazwę objawu.'; return; }

  let value = null;
  if (kind === 'fever') {
    value = parseFloat(String($('sickValue').value).replace(',', '.'));
    if (!Number.isFinite(value)) { err.textContent = 'Podaj temperaturę.'; return; }
    if (value < 30 || value > 45) { err.textContent = 'Temperatura poza zakresem termometru.'; return; }
  }

  const base = editingSymp ? state.symptoms[editingSymp] : { id: uid(), deleted: false };
  const zapis = { ...base, at, kind, name: kind === 'other' ? name : '', value, note: $('sickNote').value.trim() };
  act('symp', (editingSymp ? 'Zapisano: ' : 'Dodano: ') + symptomLabel(zapis), zapis);
  if (kind === 'other') rememberName('symptom', name);
  closeSickSheet();
}

function deleteSickSheet() {
  if (!editingSymp) return closeSickSheet();
  act('symp', 'Usunięto wpis', { ...state.symptoms[editingSymp], deleted: true });
  closeSickSheet();
}

// ---------- panel osoby ----------

/* W nagłówku stoi dopełniacz („Dzienniczek Pawła”), bo to brzmi jak
   zdanie, a nie jak etykieta. Strzałki otwierają listę; na telefonie
   to samo robi przesunięcie palcem w górę/dół po nagłówku. */
function renderBrand() {
  const kid = curKid();
  const label = kid ? (kid.gen || kid.name || '') : '';
  const el = $('brandKid');
  el.textContent = label;
  el.classList.toggle('hidden', !label);
  // Osoba bez imienia: zamiast pustego „Dzienniczek” podpowiedź, gdzie je
  // ustawić. Dotknięcie idzie w ten sam przycisk, a `openKidSheet` sam
  // otwiera formularz imienia, gdy wybrana osoba go nie ma.
  const noName = !!kid && !kid.name;
  $('brandSetName').classList.toggle('hidden', !noName);
  $('kidBtn').setAttribute('aria-label',
    label ? 'Osoba: ' + label + ' — zmień' : noName ? 'Ustaw imię osoby' : 'Wybierz osobę');
}

// Czy użytkownik tknął pole dopełniacza — jeśli nie, podpowiedź
// przeliczamy przy każdej literze imienia.
let kidGenTouched = false;
let editingKid = null;   // id edytowanej osoby albo null (nowa)

function renderKidList() {
  const box = $('kidList');
  box.textContent = '';
  const cur = curChildId();
  for (const k of allKids()) {
    const row = document.createElement('div');
    row.className = 'kid-row' + (k.id === cur ? ' active' : '');

    const pick = document.createElement('button');
    pick.type = 'button';
    pick.className = 'kid-pick';
    pick.dataset.pick = k.id;
    pick.textContent = k.name || 'Bez imienia';

    const edit = document.createElement('button');
    edit.type = 'button';
    edit.className = 'kid-edit';
    edit.dataset.edit = k.id;
    edit.setAttribute('aria-label', 'Zmień imię: ' + (k.name || 'bez imienia'));
    edit.textContent = 'Zmień';

    row.append(pick, edit);
    box.append(row);
  }
}

function openKidSheet() {
  closeKidForm();
  renderKidList();
  $('kidErr').textContent = '';
  // Pierwsza osoba powstaje bez imienia (migracja starej bazy) —
  // otwieramy od razu jej formularz, żeby nie trzeba było szukać.
  const kid = curKid();
  if (kid && !kid.name) openKidForm(kid.id);
  openSheet('kidSheet');
}

const closeKidSheet = () => closeSheet('kidSheet');

function openKidForm(id) {
  editingKid = id;
  const kid = id ? state.kids[id] : null;
  // Dopełniacz wpisany ręcznie zostaje nietknięty, ale taki, który sam
  // wyszedł z reguł, dalej idzie za imieniem — poprawka literówki
  // w imieniu nie zostawia wtedy starej odmiany w nagłówku.
  kidGenTouched = !!(kid && kid.gen && kid.gen !== genitive(kid.name));
  $('kidFormTitle').textContent = kid ? 'Imię osoby' : 'Nowa osoba';
  $('kidNameInput').value = kid ? kid.name || '' : '';
  $('kidGenInput').value = kid ? kid.gen || '' : '';
  // Ostatniej osoby nie da się usunąć — apka bez osoby nie ma co pokazać.
  $('kidDelete').classList.toggle('hidden', !kid || allKids().length < 2);
  $('kidForm').classList.remove('hidden');
  $('kidMainActions').classList.add('hidden');
  $('kidErr').textContent = '';
  $('kidNameInput').focus();
}

function closeKidForm() {
  editingKid = null;
  $('kidForm').classList.add('hidden');
  $('kidMainActions').classList.remove('hidden');
  $('kidErr').textContent = '';
}

function selectKid(id) {
  if (id === curChildId()) return;
  ui.child = id;
  saveUi();
  // Podpowiedzi nazw są per osoba — przeładowujemy lokalną kopię i listę.
  loadSuggCache();
  render();
  // Nowa osoba moze miec inny zestaw kart niz poprzednia.
  applyTabVisibility();
  loadSuggestions();
}

function saveKidForm() {
  const name = $('kidNameInput').value.trim();
  if (!name) {
    $('kidErr').textContent = 'Podaj imię.';
    return;
  }
  const gen = $('kidGenInput').value.trim() || genitive(name);
  const prev = editingKid ? state.kids[editingKid] : null;
  const kid = prev
    ? { ...prev, name, gen }
    : { id: newChildId(), name, gen, pos: allKids().length, deleted: false };
  commitKid(kid);
  closeKidForm();
  // Nowa osoba od razu staje się wybraną — po dodaniu chce się do niej wpisywać.
  if (prev) render();
  else selectKid(kid.id);
  renderKidList();
  showToast(prev ? 'Zapisano imię' : 'Dodano: ' + name);
}

function deleteKid() {
  const kid = editingKid ? state.kids[editingKid] : null;
  if (!kid || allKids().length < 2) return;
  const label = kid.name || 'bez imienia';
  if (!confirm('Usunąć osobę „' + label + '”? Jej wpisy zostają w bazie, ale znikną z apki.')) return;
  commitKid({ ...kid, deleted: true });
  // Ukrycia usunietej osoby sa juz nikomu niepotrzebne — `little-diary.ui` nie ma puchnac.
  if (ui.child === kid.id) ui.child = null;
  delete ui.hiddenTabsByChild[kid.id];
  saveUi();
  loadSuggCache();
  closeKidForm();
  renderKidList();
  render();
  loadSuggestions();
  showToast('Usunięto osobę');
}

// Szybka zmiana: strzałki w nagłówku i pionowy swipe chodzą po liście w kółko.
function stepKid(dir) {
  const kids = allKids();
  if (kids.length < 2) return false;
  const i = kids.findIndex((k) => k.id === curChildId());
  const next = kids[((i < 0 ? 0 : i) + dir + kids.length) % kids.length];
  selectKid(next.id);
  // Bez dymka — imię nowej osoby i tak wjeżdża do nagłówka, więc
  // powiadomienie tylko powtarzałoby to, co widać, i zasłaniało ekran.
  return true;
}

// ---------- powitanie ----------

/* Jednorazowy panel przy pierwszym uruchomieniu: pierwsza (jedyna) osoba
   nie ma imienia i nie ma jeszcze zadnych zapisow.

   Sprawdzamy to WYLACZNIE po udanym syncu, nigdy na samych lokalnych
   danych: swiezy telefon drugiego rodzica ma pusty cache i do pierwszej
   odpowiedzi serwera nie wie, ze imie juz istnieje. Kiedy sync pokaze imie
   albo jakiekolwiek zapisy, znacznik `welcomeDone` (ustawienie urzadzenia,
   `little-diary.ui`) zapada na stale i panel juz nie wroci. */
function hasAnyRecords() {
  return Object.keys(state.events).length > 0 ||
    Object.keys(state.meds).length > 0 ||
    Object.keys(state.symptoms).length > 0;
}

function markWelcomeDone() {
  if (ui.welcomeDone) return;
  ui.welcomeDone = true;
  saveUi();
}

function maybeWelcome() {
  if (ui.welcomeDone) return;
  const kids = allKids();
  if (kids.length !== 1 || kids[0].name || hasAnyRecords()) {
    // Imie doszlo z drugiego telefonu, gdy powitanie juz stoi — zdejmujemy je.
    if (sheetStack.includes('welcomeSheet')) closeSheet('welcomeSheet');
    markWelcomeDone();
    return;
  }
  // Nie wchodzimy na inny otwarty panel; sprobujemy przy nastepnym syncu.
  if (sheetStack.length) return;
  $('welcomeName').value = '';
  $('welcomeErr').textContent = '';
  openSheet('welcomeSheet');
  $('welcomeName').focus();
}

function saveWelcome() {
  const name = $('welcomeName').value.trim();
  if (!name) {
    $('welcomeErr').textContent = 'Podaj imię albo wybierz „Pomiń”.';
    return;
  }
  const kid = allKids()[0];
  markWelcomeDone();
  closeSheet('welcomeSheet');
  // Ta sama droga co zapis w panelu „Osoby”: commitKid -> kolejka -> sync.
  if (kid) commitKid({ ...kid, name, gen: genitive(name) });
  render();
  showToast('Zapisano imię');
}

function skipWelcome() {
  markWelcomeDone();
  closeSheet('welcomeSheet');
  render();
}

// ---------- klawiatura na telefonie ----------

/* Na iOS otwarcie klawiatury NIE zmniejsza viewportu layoutowego, więc
   `position: fixed` nadal rozciąga panel na cały ekran, a jego dół —
   z przyciskami Anuluj i Zapisz — chowa się pod klawiaturą. Jedyne,
   co o tym wie, to visualViewport; przepisujemy go do zmiennych CSS,
   z których korzysta `.sheet`. */
function syncViewport() {
  const vv = window.visualViewport;
  if (!vv) return;
  const root = document.documentElement.style;
  root.setProperty('--vvh', vv.height + 'px');
  root.setProperty('--vvtop', vv.offsetTop + 'px');
}

if (window.visualViewport) {
  visualViewport.addEventListener('resize', syncViewport);
  visualViewport.addEventListener('scroll', syncViewport);
  syncViewport();
}
// Zapasowo także `window.resize` — nie każda przeglądarka wysyła przy
// zmianie rozmiaru zdarzenie z visualViewport, a wtedy panel zostałby
// z poprzednią wysokością.
window.addEventListener('resize', syncViewport);

/* Samo zmieszczenie panelu nie wystarczy — pole, w które właśnie
   kliknięto, może zostać poza widokiem. Czekamy, aż klawiatura skończy
   wjeżdżać, i dociągamy je na środek. */
document.addEventListener('focusin', (ev) => {
  const pole = ev.target.closest('input, select, textarea');
  if (!pole || !pole.closest('.sheet')) return;
  // Klawiatura wjeżdża z animacją i bywa, że zdarzenie o zmianie
  // widocznego obszaru przychodzi po niej — przeliczamy kilka razy,
  // zamiast zgadywać jeden moment.
  for (const t of [50, 250, 500]) setTimeout(syncViewport, t);
  setTimeout(() => pole.scrollIntoView({ block: 'center', behavior: 'smooth' }), 350);
});

// ---------- znikający dymek ----------

/* Moment, w ktorym czlowiek orientuje sie, ze tapnal nie ten kafelek, to
   zwykle szosta–dziesiata sekunda: wzrok wraca na liste i widzi zla nazwe.
   Pieciosekundowe okno gaslo dokladnie wtedy, gdy bylo potrzebne. */
const TOAST_UNDO_MS = 10000;  // tyle trwa okno na „Cofnij”
const TOAST_INFO_MS = 3000;   // zwykłe powiadomienie bez akcji

let toastTimer = null;
/* Odliczanie staje, gdy karta idzie w tło — telefon odłożony ekranem w dół
   zjadał całe okno na cofnięcie. Trzymamy pasek i moment zniknięcia; reszta
   jest w `visibilitychange`. */
let toastBar = null;
let toastDue = 0;
let toastLeft = 0;

function pauseToast() {
  if (!toastDue) return;
  clearTimeout(toastTimer);
  toastLeft = Math.max(0, toastDue - Date.now());
  if (toastBar) toastBar.style.animationPlayState = 'paused';
}

function resumeToast() {
  if (!toastDue || !toastLeft) return;
  toastDue = Date.now() + toastLeft;
  toastTimer = setTimeout(hideToast, toastLeft);
  toastLeft = 0;
  if (toastBar) toastBar.style.animationPlayState = '';
}

function hideToast() {
  const el = $('toast');
  clearTimeout(toastTimer);
  toastBar = null;
  toastDue = 0;
  toastLeft = 0;
  el.classList.remove('show');
  setTimeout(() => el.classList.add('hidden'), 250);
}

function showToast(text, undoFn) {
  const el = $('toast');
  const ms = undoFn ? TOAST_UNDO_MS : TOAST_INFO_MS;

  el.textContent = '';

  const msg = document.createElement('span');
  msg.className = 'toast-msg';
  msg.textContent = text;
  el.append(msg);

  if (undoFn) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-undo';
    btn.textContent = 'Cofnij';
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      hideToast();
      undoFn();
    });
    el.append(btn);
  }

  // Pasek odlicza czas, jaki został na cofnięcie. Element jest tworzony
  // od nowa przy każdym dymku, więc animacja startuje od zera sama.
  const bar = document.createElement('i');
  bar.className = 'toast-bar';
  bar.style.animationDuration = ms + 'ms';
  el.append(bar);
  toastBar = bar;
  toastDue = Date.now() + ms;
  toastLeft = 0;

  // Tylko dymek z przyciskiem ma łapać dotyk — informacyjny nie może
  // przechwytywać kliknięć w to, co jest pod nim.
  el.classList.toggle('actionable', !!undoFn);
  el.classList.remove('hidden');

  // restart animacji wjazdu, gdy dymek jest już widoczny
  el.classList.remove('show');
  void el.offsetWidth;
  el.classList.add('show');

  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, ms);
}

// ---------- logowanie ----------

function showLogin() {
  $('login').classList.remove('hidden');
  $('app').classList.add('hidden');
}

function showApp() {
  $('login').classList.add('hidden');
  $('app').classList.remove('hidden');
}

async function doLogin() {
  const btn = $('loginBtn');
  btn.disabled = true;
  $('loginErr').textContent = '';
  try {
    const res = await fetch('api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: $('password').value }),
    });
    if (!res.ok) {
      $('loginErr').textContent =
        res.status === 401 ? 'Złe hasło.' :
        res.status === 429 ? 'Za dużo prób. Spróbuj za 10 minut.' :
        'Błąd logowania.';
      return;
    }
    $('password').value = '';
    showApp();
    await sync();
  } catch {
    $('loginErr').textContent = 'Brak połączenia.';
  } finally {
    btn.disabled = false;
  }
}

// ---------- podpięcie zdarzeń ----------

$('toggle').addEventListener('click', () => {
  if (navigator.vibrate) navigator.vibrate(12);
  toggleSleep();
});

$('nudge').addEventListener('click', (ev) => {
  const b = ev.target.closest('[data-adjust]');
  if (b) nudge(Number(b.dataset.adjust));
});

$('typeSwitch').addEventListener('click', (ev) => {
  const b = ev.target.closest('[data-type]');
  if (b) setType(b.dataset.type);
});

$('clockTap').addEventListener('click', openClock);
$('clockCancel').addEventListener('click', closeClock);
$('clockSave').addEventListener('click', saveClock);
$('clockSheet').addEventListener('click', (ev) => { if (ev.target.id === 'clockSheet') closeClock(); });
$('clockInput').addEventListener('input', () => {
  $('clockErr').textContent = '';
  $('clockWhen').textContent = describeClock(resolveClock($('clockInput').value, Date.now()), Date.now());
});

/* Jedna delegacja na calej liscie dni: wiersze i przycisk sa odbudowywane
   przy kazdym renderze, wiec nie da sie podpiac sluchaczy do konkretnych
   elementow. Wpis jest wazniejszy od naglowka — stukniecie w niego nie
   moze po drodze zwinac dnia. */
$('daysList').addEventListener('click', (ev) => {
  const add = ev.target.closest('.add-manual');
  if (add) return openEditor(null, Number(add.dataset.day));
  const entry = ev.target.closest('li[data-id]');
  if (entry) return openEditor(entry.dataset.id);
  const head = ev.target.closest('.day-head');
  if (head) toggleDay(Number(head.closest('li[data-day]').dataset.day));
});
$('editCancel').addEventListener('click', closeEditor);
$('editSave').addEventListener('click', saveEditor);
$('editDelete').addEventListener('click', deleteEditor);
$('editor').addEventListener('click', (ev) => { if (ev.target.id === 'editor') closeEditor(); });

$('editType').addEventListener('click', (ev) => {
  const b = ev.target.closest('[data-type]');
  if (!b) return;
  for (const x of $('editType').children) x.classList.toggle('active', x === b);
});

$('symptomGrid').addEventListener('click', (ev) => {
  const b = ev.target.closest('[data-kind]');
  if (!b) return;
  if (navigator.vibrate) navigator.vibrate(12);
  addSymptom(b.dataset.kind);
});

$('sickList').addEventListener('click', (ev) => {
  const li = ev.target.closest('li[data-symp-id], li[data-med-id]');
  if (!li) return;
  if (li.dataset.sympId) openSickSheet(li.dataset.sympId);
  else openMedSheet(li.dataset.medId);
});

$('medsFilterBtn').addEventListener('click', toggleMedsFilter);
$('doctorBtn').addEventListener('click', openDoctor);
$('doctorClose').addEventListener('click', closeDoctor);
$('doctorCopy').addEventListener('click', copyDoctor);
$('doctorSheet').addEventListener('click', (ev) => { if (ev.target.id === 'doctorSheet') closeDoctor(); });

$('tempMinus').addEventListener('click', () => stepTemp(-0.1));
$('tempPlus').addEventListener('click', () => stepTemp(0.1));
$('tempCancel').addEventListener('click', closeTempSheet);
$('tempSave').addEventListener('click', saveTempSheet);
$('tempSheet').addEventListener('click', (ev) => { if (ev.target.id === 'tempSheet') closeTempSheet(); });
$('tempValue').addEventListener('keydown', (ev) => { if (ev.key === 'Enter') saveTempSheet(); });

$('sickKind').addEventListener('change', syncSickFields);
$('sickCancel').addEventListener('click', closeSickSheet);
$('sickSave').addEventListener('click', saveSickSheet);
$('sickDelete').addEventListener('click', deleteSickSheet);
$('sickSheet').addEventListener('click', (ev) => { if (ev.target.id === 'sickSheet') closeSickSheet(); });

$('medButtons').addEventListener('click', (ev) => {
  const b = ev.target.closest('[data-kind]');
  if (!b) return;
  /* Po otwarciu menu kafelka (przytrzymanie, prawy przycisk) kliknięcie
     połykamy — kafelek nie może przy okazji zapisać dawki. */
  if (medTileSwallowClick) { medTileSwallowClick = false; return; }
  if (navigator.vibrate) navigator.vibrate(12);
  // Presety i własne leki zapisują się jednym tapnięciem; „Inne” musi
  // najpierw zapytać o nazwę.
  if (b.dataset.kind === 'other') openMedSheet(null);
  else if (b.dataset.kind === 'own') giveMedByName(b.dataset.medName);
  else giveMed(b.dataset.kind);
});

$('medList').addEventListener('click', (ev) => {
  const btn = ev.target.closest('.row-act');
  if (btn) { runRowAction(btn); return; }
  /* Po przeciagnieciu nie otwieramy panelu — klikniecie bez ruchu
     dziala jak dotad. */
  if (rowSwallowClick) { rowSwallowClick = false; return; }
  const li = ev.target.closest('li[data-med-id]');
  if (!li) return;
  closeRow(false);
  /* Tapniecie w wiersz otwiera szczegoly LEKU. Edycja tej konkretnej dawki
     jest pod olowkiem odslanianym gestem — po to ten gest powstal. */
  const m = state.meds[li.dataset.medId];
  if (m) openMedInfoSheet(medKey(m));
});

$('medMenuInfo').addEventListener('click', medMenuOpenInfo);
$('medMenuDose').addEventListener('click', medMenuAddDose);
$('medMenuHide').addEventListener('click', medMenuHide);
$('medMenuClose').addEventListener('click', closeMedMenu);
$('medMenuSheet').addEventListener('click', (ev) => {
  if (ev.target.id === 'medMenuSheet') closeMedMenu();
});

$('medAllBtn').addEventListener('click', openMedAllSheet);
$('medAllClose').addEventListener('click', closeMedAllSheet);
$('medAllSheet').addEventListener('click', (ev) => {
  if (ev.target.id === 'medAllSheet') closeMedAllSheet();
});
// Filtrowanie w miarę pisania: przebudowujemy samą listę, bez pola.
$('medAllSearch').addEventListener('input', renderMedAll);
/* Delegacja, bo lista jest odbudowywana przy każdym renderze. Panel
   szczegółów staje NAD tą listą — mechanika stosu paneli jest w
   `openSheet`, więc tu nie ma nic do zrobienia poza wywołaniem. */
$('medAllBody').addEventListener('click', (ev) => {
  const li = ev.target.closest('li[data-med-key]');
  if (li) openMedInfoSheet(li.dataset.medKey);
});

/* Filtr historii podań nie trzyma własnego stanu: źródłem prawdy jest
   wartość pola, a `renderMeds` ją czyta. Dzięki temu render() co 15 s
   (synchronizacja) ani co minutę nie czyści wpisanej frazy. */
$('medHistSearch').addEventListener('input', renderMeds);

$('medInfoClose').addEventListener('click', closeMedInfoSheet);
$('medInfoSheet').addEventListener('click', (ev) => {
  if (ev.target.id === 'medInfoSheet') closeMedInfoSheet();
});

/* Delegacja, bo wnetrze panelu jest odbudowywane przy kazdym renderze:
   pozycja w historii otwiera edycje TEJ dawki, a przycisk notatki —
   panel notatki o leku. */
$('medInfoBody').addEventListener('click', (ev) => {
  if (ev.target.closest('#medNoteEdit')) return openMedNoteSheet(medInfoKey);
  if (ev.target.closest('#medRemAdd')) return openMedRemSheet(medInfoKey);
  const del = ev.target.closest('[data-rem-del]');
  if (del) return removeMedReminderTime(medInfoKey, del.dataset.remDel);
  const li = ev.target.closest('li[data-med-id]');
  if (li) openMedSheet(li.dataset.medId);
});

// Przełącznik jest odbudowywany przy każdym renderze, więc słuchamy go
// z delegacji — osobny `addEventListener` zginąłby razem z elementem.
$('medInfoBody').addEventListener('change', (ev) => {
  if (ev.target.id === 'medRemToggle') toggleMedReminder(medInfoKey, ev.target.checked);
});

/* Godzinę wpisuje się w OSOBNYM panelu, z tego samego powodu co notatkę:
   pole wstawione w `medInfoBody` ginęłoby przy najbliższym renderze. */
let medRemKey = null;

function openMedRemSheet(key) {
  if (!key) return;
  medRemKey = key;
  const info = medInfo(key);
  $('medRemTitle').textContent = info ? 'Godzina — ' + info.name : 'Godzina';
  const cur = medReminderOf(key);
  $('medRemCount').textContent = cur
    ? 'Ustawione: ' + cur.times.join(', ')
    : 'Przypomnienie zadzwoni o tej godzinie codziennie.';
  $('medRemTime').value = '08:00';
  $('medRemErr').textContent = '';
  openSheet('medRemSheet');
}

const closeMedRemSheet = () => {
  closeSheet('medRemSheet');
  medRemKey = null;
};

function saveMedRemSheet() {
  if (!medRemKey) return closeMedRemSheet();
  const v = $('medRemTime').value;
  if (!TIME_RE.test(v)) {
    $('medRemErr').textContent = 'Podaj godzinę.';
    return;
  }
  addMedReminderTime(medRemKey, v);
  closeMedRemSheet();
}

$('medRemCancel').addEventListener('click', closeMedRemSheet);
$('medRemSave').addEventListener('click', saveMedRemSheet);
$('medRemSheet').addEventListener('click', (ev) => {
  if (ev.target.id === 'medRemSheet') closeMedRemSheet();
});

$('medNoteCancel').addEventListener('click', closeMedNoteSheet);
$('medNoteSave').addEventListener('click', saveMedNoteSheet);
$('medNoteDelete').addEventListener('click', deleteMedNoteSheet);
$('medNoteSheet').addEventListener('click', (ev) => {
  if (ev.target.id === 'medNoteSheet') closeMedNoteSheet();
});

$('medCancel').addEventListener('click', closeMedSheet);
$('medSave').addEventListener('click', saveMedSheet);
$('medDelete').addEventListener('click', deleteMedSheet);
$('medSheet').addEventListener('click', (ev) => { if (ev.target.id === 'medSheet') closeMedSheet(); });
$('medName').addEventListener('keydown', (ev) => { if (ev.key === 'Enter') saveMedSheet(); });
$('medName').addEventListener('input', () => renderChips('medChips'));
$('sickName').addEventListener('input', () => renderChips('sickChips'));
$('medChips').addEventListener('click', onChipClick);
$('sickChips').addEventListener('click', onChipClick);

/* Kolejność zakładek. Klucze (`today`, `meds`, `sick`) są
   CELOWO niezmienne — to one siedzą w zapisanych ustawieniach na
   telefonach. Zmiana nazwy widocznej na pasku albo przestawienie
   kolejności nie może ruszyć tych kluczy, bo ktoś, kto ukrył kartę,
   straciłby swoje ustawienie albo ukryłaby mu się inna zakładka. */
const VIEWS = ['today', 'meds', 'sick'];

// ---------- ustawienia urządzenia ----------

/* Celowo osobny klucz i ZERO synchronizacji: to, że jedno z rodziców
   nie używa karty „Sen”, nie znaczy, że ma zniknąć drugiemu z telefonu. */
const UI_KEY = 'little-diary.ui';
const UI_KEY_OLD = 'sen.ui';
const TAB_LABELS = {
  today: 'Sen',
  meds: 'Leki',
  // Krotko, zeby przy 320 px etykieta nie lamala sie na dwie linie —
  // naglowek widoku i tak brzmi „Przebieg choroby”.
  sick: 'Choroba',
};

/* Ukryte karty sa per osoba, bo „Przebieg Choroby” ma sens glownie dla
   tego dziecka, ktore wlasnie choruje — ale dalej per urzadzenie, wiec
   mapa siedzi w `little-diary.ui`, a nie w synchronizowanej bazie.
   `hiddenTabs` to osierocony, globalny format z poprzedniej wersji;
   trzymamy go w `hiddenTabsToMigrate` do czasu, gdy znana bedzie lista
   osob (patrz `migrateHiddenTabs`). */
/* Ukryte kafelki lekow: per osoba i per lek, dokladnie jak `hiddenTabsByChild`
   — ustawienie TEGO urzadzenia, poza synchronizacja i poza baza.

   Mapa `hiddenMedsByChild[childId][medKey]` trzyma TIMESTAMP ukrycia, a nie
   zwykla flage. Kafelek uznajemy za ukryty tylko dopoki nie ma podania tego
   leku NOWSZEGO niz ten moment, czyli ponowne podanie samo przywraca kafelek.
   Timestamp jest tu po to, zeby dzialalo to rowniez dla dawki zapisanej na
   drugim telefonie: przyjdzie synchronizacja, podanie bedzie nowsze niz
   ukrycie i kafelek wroci sam, bez zadnej wymiany ustawien miedzy telefonami.
   Zadne podanie nie jest przy tym kasowane — ukryty jest wylacznie kafelek. */
/* `pushWasOn` to pamiec o tym, ze TO urzadzenie kiedys mialo dzialajaca
   subskrypcje push. Jest ustawieniem urzadzenia dokladnie jak subskrypcja:
   nie synchronizujemy go, bo na drugim telefonie nic nie znaczy.
   Po co: zgoda na powiadomienia bywa cofana nie przez uzytkownika (Android
   odbiera uprawnienia uspionym apkom, MIUI czysci je przy sprzataniu),
   przegladarka uniewaznia wtedy subskrypcje, a cisza wyglada tak samo jak
   „nie bylo o czym przypominac”. Znacznik pozwala odrozniac „dzialalo
   i przestalo” (ostrzegamy) od „nigdy tu tego nie chcialem” (milczymy). */
/* `welcomeDone`: powitanie (imie pierwszej osoby) zostalo juz zalatwione
   albo pominiete na TYM urzadzeniu — patrz `maybeWelcome`. */
const defaultUi = () => ({ hiddenTabsByChild: {}, hiddenTabsToMigrate: null, hiddenMedsByChild: {}, child: null, hideMeds: false, pushWasOn: false, welcomeDone: false });

let ui = defaultUi();

// Lista ukrytych kart nie moze zjesc wszystkich — apka bez zadnej karty
// jest martwa, wiec uszkodzony albo stary wpis czyscimy do zera ukryc.
function sanitizeHidden(list) {
  const hidden = Array.isArray(list) ? [...new Set(list.filter((v) => VIEWS.includes(v)))] : [];
  return hidden.length >= VIEWS.length ? [] : hidden;
}

function loadUi() {
  // Zawsze startujemy od stanu domyślnego. Bez tego ponowne wywołanie
  // przy pustej pamięci zostawiało poprzednio wczytane ukrycia.
  ui = defaultUi();
  try {
    const raw = localStorage.getItem(UI_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      // Wybrana osoba też jest ustawieniem urządzenia, nie synchronizujemy jej.
      if (typeof parsed.child === 'string' && parsed.child) ui.child = parsed.child;
      // Ukrycie leków na osi czasu zostaje globalne, dla całego urządzenia.
      ui.hideMeds = parsed.hideMeds === true;
      // Czy to urządzenie kiedyś miało działającą subskrypcję push.
      ui.pushWasOn = parsed.pushWasOn === true;
      ui.welcomeDone = parsed.welcomeDone === true;
      const byChild = parsed.hiddenTabsByChild;
      if (byChild && typeof byChild === 'object' && !Array.isArray(byChild)) {
        for (const [id, list] of Object.entries(byChild)) {
          if (id) ui.hiddenTabsByChild[id] = sanitizeHidden(list);
        }
      }
      /* Stare, globalne ukrycia (albo znacznik z poprzedniego uruchomienia,
         ktoremu nie udalo sie jeszcze zmaterializowac) odkladamy na boku.
         Przy swiezej instalacji `loadUi()` biegnie, zanim pierwszy sync
         przyniesie liste osob, wiec nie ma komu ich przepisac od razu. */
      const legacy = Array.isArray(parsed.hiddenTabsToMigrate)
        ? parsed.hiddenTabsToMigrate
        : byChild === undefined
          ? parsed.hiddenTabs
          : null;
      if (Array.isArray(legacy)) ui.hiddenTabsToMigrate = sanitizeHidden(legacy);

      // Ukryte kafelki: mapa osoba -> (medKey -> timestamp ukrycia).
      const meds = parsed.hiddenMedsByChild;
      if (meds && typeof meds === 'object' && !Array.isArray(meds)) {
        for (const [id, map] of Object.entries(meds)) {
          if (!id || !map || typeof map !== 'object' || Array.isArray(map)) continue;
          const clean = {};
          for (const [key, at] of Object.entries(map)) {
            if (key && Number.isFinite(at)) clean[key] = at;
          }
          ui.hiddenMedsByChild[id] = clean;
        }
      }
    }
  } catch {}
}

const saveUi = () => { try { localStorage.setItem(UI_KEY, JSON.stringify(ui)); } catch {} };

/* Znacznik stawiamy, ILEKROC widzimy aktywna subskrypcje — nie tylko przy
   kliknieciu w przelacznik. Dzieki temu urzadzenia, ktore maja powiadomienia
   wlaczone od dawna, dostana go same przy najblizszym uruchomieniu.
   Czysci go WYLACZNIE swiadome wylaczenie przelacznika w Ustawieniach:
   to decyzja uzytkownika, a nie awaria, wiec ostrzezenie ma nie wracac. */
function setPushWasOn(on) {
  if (ui.pushWasOn === on) return;
  ui.pushWasOn = on;
  saveUi();
}

/* Przepisuje stare, globalne ukrycia na kazda osobe istniejaca w chwili
   migracji — po aktualizacji nic nie ma sie samo odkryc ani schowac.
   Osoby dodane pozniej startuja z pelnym zestawem kart, dlatego po
   zapisaniu kasujemy znacznik: drugi raz migracja juz nie pobiegnie. */
function migrateHiddenTabs() {
  const pending = ui.hiddenTabsToMigrate;
  if (!Array.isArray(pending)) return false;
  const kids = allKids();
  if (!kids.length) return false;   // lista osob dojdzie z pierwszym syncem
  for (const k of kids) {
    if (!ui.hiddenTabsByChild[k.id]) ui.hiddenTabsByChild[k.id] = [...pending];
  }
  ui.hiddenTabsToMigrate = null;
  saveUi();
  return true;
}

const hiddenTabsFor = (childId) => ui.hiddenTabsByChild[childId] || [];
const curHiddenTabs = () => hiddenTabsFor(curChildId());

const visibleTabs = () => VIEWS.filter((v) => !curHiddenTabs().includes(v));

const hiddenMedsFor = (childId) => ui.hiddenMedsByChild[childId] || {};

/* Ukrycie wygasa samo: wystarczy jedno podanie nowsze niz moment ukrycia.
   Dlatego nie kasujemy wpisu z `little-diary.ui` — zostaje, ale przestaje dzialac. */
function medTileHidden(key) {
  const at = hiddenMedsFor(curChildId())[key];
  if (!Number.isFinite(at)) return false;
  const last = lastMedOfKey(key);
  return !(last && last.given > at);
}

function hideMedTile(key) {
  const child = curChildId();
  const map = (ui.hiddenMedsByChild[child] = { ...hiddenMedsFor(child) });
  map[key] = Date.now();
  saveUi();
}

function unhideMedTile(key) {
  const child = curChildId();
  const map = { ...hiddenMedsFor(child) };
  delete map[key];
  ui.hiddenMedsByChild[child] = map;
  saveUi();
}

/* Nazwy lekow ukrytych u biezacej osoby. Ida do podpowiedzi w panelu
   „Inne…”, bo kafelek wraca TYLKO przez podanie leku — bez tego ukrycie
   Paracetamolu zamykaloby droge powrotu (presetu nie da sie wpisac
   z podpowiedzi, bo `rememberName` zapamietuje same leki „inne”). */
function hiddenMedNames() {
  const out = [];
  for (const key of Object.keys(hiddenMedsFor(curChildId()))) {
    if (!medTileHidden(key)) continue;
    const last = lastMedOfKey(key);
    const name = last ? labelOfMed(last) : MED_PRESETS[key];
    if (name) out.push(name);
  }
  return out;
}

function activateTab(view) {
  closeRow(false);
  for (const b of document.querySelectorAll('.tabs button')) {
    const on = b.dataset.view === view;
    b.classList.toggle('active', on);
    // Stan nie moze siedziec wylacznie w klasie CSS — czytnik ekranu widzi
    // tylko to. `aria-current` jest dokladnie na jednym przycisku.
    if (on) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  }
  for (const v of VIEWS) $('view-' + v).classList.toggle('hidden', v !== view);
}

function applyTabVisibility() {
  const shown = visibleTabs();
  const hidden = curHiddenTabs();
  for (const b of document.querySelectorAll('.tabs button')) {
    b.classList.toggle('hidden', hidden.includes(b.dataset.view));
  }
  // Gdy schowano kartę akurat otwartą, przeskakujemy na pierwszą widoczną.
  const active = document.querySelector('.tabs button.active:not(.hidden)');
  if (!active) activateTab(shown[0]);
}

function openMenu() {
  const box = $('tabToggles');
  box.textContent = '';
  // Checkboxy dotycza jednej osoby, wiec naglowek musi mowic czyjej.
  const kid = curKid();
  $('tabTogglesTitle').textContent = kid && kid.name ? 'Widoczne karty \u2014 ' + kid.name : 'Widoczne karty';
  const hidden = curHiddenTabs();
  for (const v of VIEWS) {
    const row = document.createElement('label');
    row.className = 'switch-row';
    const span = document.createElement('span');
    span.textContent = TAB_LABELS[v];
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.dataset.tab = v;
    cb.checked = !hidden.includes(v);
    row.append(span, cb);
    box.append(row);
  }
  $('menuErr').textContent = '';
  openSheet('menuSheet');
  // Stan zgody mogl sie zmienic w ustawieniach przegladarki, poza apka -
  // odczytujemy go przy kazdym otwarciu panelu, a nie raz na start.
  renderPushState();
}

const closeMenu = () => closeSheet('menuSheet');

function toggleTab(view, visible) {
  const hidden = curHiddenTabs();
  const next = visible
    ? hidden.filter((v) => v !== view)
    : [...new Set([...hidden, view])];

  // Limit liczymy dla biezacej osoby — reszta ma wlasne listy.
  if (next.length >= VIEWS.length) {
    $('menuErr').textContent = 'Przynajmniej jedna karta musi zostać.';
    const cb = $('tabToggles').querySelector(`[data-tab="${view}"]`);
    if (cb) cb.checked = true;
    return;
  }
  $('menuErr').textContent = '';
  ui.hiddenTabsByChild[curChildId()] = next;
  saveUi();
  applyTabVisibility();
}

/* Link „Konto i hasło” w Ustawieniach. Adres przychodzi z serwera w odpowiedzi
   sync tylko wtedy, gdy ustawiono APP_ACCOUNT_URL; brak pola chowa link.
   Serwer juz go sprawdzil, ale do `href` i tak puszczamy tylko `/sciezke`
   albo `https://`. */
function setAccountUrl(url) {
  const ok = typeof url === 'string' &&
    ((url.startsWith('/') && !url.startsWith('//') && !url.startsWith('/\\')) ||
     /^https:\/\/\S+$/i.test(url));
  const a = $('accountLink');
  if (ok) a.setAttribute('href', url); else a.setAttribute('href', '#');
  a.classList.toggle('hidden', !ok);
}

async function logout() {
  // Przy zewnętrznym logowaniu (APP_LOGIN_URL) serwer zwraca jego adres —
  // po wylogowaniu idziemy tam, a nie na nasz ekran hasła.
  let loginUrl = null;
  try {
    const res = await fetch('api/logout', { method: 'POST' });
    loginUrl = (await res.json()).loginUrl;
  } catch {}
  // Kasujemy klucze w obu nazwach — stare zostaly po poprzedniej nazwie
  // projektu i bez tego wylogowanie zostawialoby dane na urzadzeniu.
  localStorage.removeItem(KEY);
  localStorage.removeItem(KEY_OLD);
  for (const k of Object.keys(localStorage)) {
    if (k.startsWith(SUGG_PREFIX) || k.startsWith(SUGG_PREFIX_OLD)) localStorage.removeItem(k);
  }
  if (typeof loginUrl === 'string' && loginUrl) location.href = loginUrl;
  else location.reload();
}

/* Przesunięcie palcem zmienia kartę: w lewo — następna, w prawo —
   poprzednia (jak przewijanie stron). Kolejność bierzemy z paska, więc
   ukryte karty są pomijane.

   Karta jedzie za palcem, a sąsiednia jest wyrenderowana obok i wjeżdża
   razem z nią — bez mignięcia przy przełączeniu. Po puszczeniu karta
   dojeżdża do końca, gdy przesunięto ją o ćwierć ekranu albo rzucono
   szybkim ruchem; inaczej wraca na miejsce. Na skrajnej karcie ruch jest
   stłumiony („gumka”), żeby było widać, że dalej nic nie ma.

   Kierunek ustalamy po pierwszych kilkunastu pikselach: pionowy ruch to
   zwykłe przewijanie i gest się wyłącza, poziomy blokuje przewijanie. */
const SWIPE_LOCK = 10;       // px, po których rozstrzygamy kierunek
const SWIPE_RATIO = 1.2;     // poziom musi przeważać nad pionem
const SWIPE_COMMIT = 0.25;   // część szerokości, od której przełączamy
const SWIPE_FLING = 0.5;     // px/ms — szybki rzut przełącza mimo krótkiej drogi
const SWIPE_EDGE = 24;       // px od krawędzi ekranu (systemowe „wstecz” w iOS)
const SWIPE_GAP = 32;        // odstęp między kartami w trakcie przesuwania
const SWIPE_MS = 220;

let swipe = null;
let swipeAnimating = false;

const tabOrder = () =>
  [...document.querySelectorAll('.tabs button[data-view]:not(.hidden)')].map((b) => b.dataset.view);

const activeView = () => {
  const b = document.querySelector('.tabs button.active');
  return b ? b.dataset.view : null;
};

const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

function neighbourOf(view, dir) {
  const order = tabOrder();
  const i = order.indexOf(view);
  return i < 0 ? null : order[i + dir] || null;
}

// Sąsiad stoi obok bieżącej karty, w tym samym miejscu dokumentu.
function placeNeighbour(cur, view) {
  const el = $('view-' + view);
  el.classList.remove('hidden');
  el.classList.add('swipe-peer');
  el.style.top = cur.offsetTop + 'px';
  el.style.left = cur.offsetLeft + 'px';
  el.style.width = cur.offsetWidth + 'px';
  return el;
}

function setOffsets(s, dx) {
  s.cur.style.transform = `translate3d(${dx}px,0,0)`;
  if (s.peer) s.peer.style.transform = `translate3d(${dx + s.dir * (s.width + SWIPE_GAP)}px,0,0)`;
}

function clearSwipeStyles(el) {
  if (!el) return;
  el.classList.remove('swipe-peer', 'swipe-anim');
  el.style.transform = el.style.top = el.style.left = el.style.width = '';
}

function finishSwipe(commit) {
  const s = swipe;
  swipe = null;
  const done = () => {
    clearSwipeStyles(s.cur);
    if (s.peer) {
      clearSwipeStyles(s.peer);
      if (commit) activateTab(s.peerView);
      else s.peer.classList.add('hidden');
    }
    swipeAnimating = false;
  };
  const target = commit ? -s.dir * (s.width + SWIPE_GAP) : 0;
  if (reducedMotion()) return done();

  swipeAnimating = true;
  for (const el of [s.cur, s.peer]) if (el) el.classList.add('swipe-anim');
  setOffsets(s, target);
  // transitionend potrafi nie przyjść (karta już stała w miejscu) — stąd timer.
  setTimeout(done, SWIPE_MS + 30);
}

/* Nasłuch na całym dokumencie, nie na <main>: <main> kończy się razem
   z treścią, więc na karcie z jednym wpisem puste tło pod nim nie łapało
   gestu. Ekran logowania i otwarte panele odpadają osobno. */
document.addEventListener('touchstart', (ev) => {
  if (swipe || swipeAnimating) return;
  if (ev.touches.length !== 1) return;
  if ($('app').classList.contains('hidden')) return;
  if (document.querySelector('.sheet:not(.hidden)')) return;
  const t = ev.touches[0];
  if (t.clientX < SWIPE_EDGE || t.clientX > window.innerWidth - SWIPE_EDGE) return;
  // Nagłówek ma własny gest (pionowy, zmiana osoby) — patrz niżej.
  /* `.swipe-row` (wiersz Historii podan) ma wlasny gest na Pointer Events
     i pierwszenstwo: start na wierszu nie przelacza zakladki. */
  if (ev.target.closest('input, select, textarea, .sheet, .tabs, .topbar, .swipe-row')) return;
  const view = activeView();
  if (!view) return;
  swipe = { x: t.clientX, y: t.clientY, view, cur: $('view-' + view), locked: false,
            dir: 0, peer: null, peerView: null, width: 0, lastX: t.clientX, lastAt: Date.now(), v: 0 };
}, { passive: true });

document.addEventListener('touchmove', (ev) => {
  const s = swipe;
  if (!s) return;
  const t = ev.touches[0];
  const dx = t.clientX - s.x;
  const dy = t.clientY - s.y;

  if (!s.locked) {
    if (Math.abs(dx) < SWIPE_LOCK && Math.abs(dy) < SWIPE_LOCK) return;
    if (Math.abs(dx) < Math.abs(dy) * SWIPE_RATIO) { swipe = null; return; }   // to przewijanie
    s.locked = true;
    s.width = s.cur.offsetWidth;
  }
  ev.preventDefault();   // poziomy gest — strona nie przewija się w pionie

  // Kierunek może się zmienić w trakcie (palec wraca) — wtedy podmieniamy sąsiada.
  const dir = dx < 0 ? 1 : -1;
  if (dir !== s.dir) {
    if (s.peer) { clearSwipeStyles(s.peer); s.peer.classList.add('hidden'); }
    s.dir = dir;
    s.peerView = neighbourOf(s.view, dir);
    s.peer = s.peerView ? placeNeighbour(s.cur, s.peerView) : null;
  }

  const now = Date.now();
  if (now > s.lastAt) s.v = (t.clientX - s.lastX) / (now - s.lastAt);
  s.lastX = t.clientX;
  s.lastAt = now;

  setOffsets(s, s.peer ? dx : dx / 3);
}, { passive: false });

document.addEventListener('touchend', (ev) => {
  const s = swipe;
  if (!s) return;
  if (!s.locked) { swipe = null; return; }
  const dx = ev.changedTouches[0].clientX - s.x;
  const far = Math.abs(dx) > s.width * SWIPE_COMMIT;
  const flung = Math.abs(s.v) > SWIPE_FLING && Math.sign(s.v) === Math.sign(dx);
  finishSwipe(!!s.peer && (far || flung));
}, { passive: true });

document.addEventListener('touchcancel', () => {
  if (swipe && swipe.locked) finishSwipe(false);
  else swipe = null;
}, { passive: true });

document.querySelector('.tabs').addEventListener('click', (ev) => {
  const b = ev.target.closest('[data-view]');
  if (!b) return;
  activateTab(b.dataset.view);
  // Pełne przerysowanie leci raz na minutę, więc karta mogłaby pokazać
  // stan sprzed chwili. Przy wejściu odświeżamy ją od razu.
  render();
});

$('kidBtn').addEventListener('click', openKidSheet);
$('kidClose').addEventListener('click', closeKidSheet);
$('kidAdd').addEventListener('click', () => openKidForm(null));
$('kidFormCancel').addEventListener('click', closeKidForm);
$('kidSave').addEventListener('click', saveKidForm);
$('kidDelete').addEventListener('click', deleteKid);
$('kidSheet').addEventListener('click', (ev) => { if (ev.target.id === 'kidSheet') closeKidSheet(); });

$('kidList').addEventListener('click', (ev) => {
  const edit = ev.target.closest('[data-edit]');
  if (edit) return openKidForm(edit.dataset.edit);
  const pick = ev.target.closest('[data-pick]');
  if (!pick) return;
  selectKid(pick.dataset.pick);
  closeKidSheet();
});

for (const el of [$('kidNameInput'), $('kidGenInput')]) {
  el.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') saveKidForm(); });
}
$('kidGenInput').addEventListener('input', () => { kidGenTouched = true; });
$('kidNameInput').addEventListener('input', () => {
  if (!kidGenTouched) $('kidGenInput').value = genitive($('kidNameInput').value);
});

/* Pionowy swipe po nagłówku = szybka zmiana osoby. Celowo TYLKO po
   nagłówku: globalny gest poziomy (przełączanie kart) i zwykłe
   przewijanie strony zostają nietknięte — nagłówek jest wykluczony
   z tamtego nasłuchu, a tu reagujemy wyłącznie na ruch pionowy. */
/* 56 px, a nie 24: 24 px to mniej niz odruchowe szarpniecie przy
   przewijaniu, a gest zmienia osobe — czyli KAZDY nastepny zapis
   trafialby do innego dziecka. */
const KID_SWIPE_MIN = 56;   // px, od których uznajemy gest
const KID_SWIPE_LOCK = 8;   // px, po których blokujemy przewijanie
const topbarEl = document.querySelector('.topbar');
let kidSwipe = null;

topbarEl.addEventListener('touchstart', (ev) => {
  if (ev.touches.length !== 1) return;
  if (document.querySelector('.sheet:not(.hidden)')) return;
  kidSwipe = { x: ev.touches[0].clientX, y: ev.touches[0].clientY };
}, { passive: true });

topbarEl.addEventListener('touchmove', (ev) => {
  if (!kidSwipe) return;
  const dy = ev.touches[0].clientY - kidSwipe.y;
  const dx = ev.touches[0].clientX - kidSwipe.x;
  if (Math.abs(dy) > KID_SWIPE_LOCK && Math.abs(dy) > Math.abs(dx)) ev.preventDefault();
}, { passive: false });

topbarEl.addEventListener('touchend', (ev) => {
  const s = kidSwipe;
  kidSwipe = null;
  if (!s) return;
  const t = ev.changedTouches[0];
  const dy = t.clientY - s.y;
  if (Math.abs(dy) < KID_SWIPE_MIN || Math.abs(dy) <= Math.abs(t.clientX - s.x)) return;
  // W górę = następna osoba, jak przy przewijaniu listy.
  if (stepKid(dy < 0 ? 1 : -1) && navigator.vibrate) navigator.vibrate(12);
}, { passive: true });

topbarEl.addEventListener('touchcancel', () => { kidSwipe = null; }, { passive: true });

$('menuBtn').addEventListener('click', openMenu);
// Jedno tapniecie z ostrzezenia wprost do Ustawien — zamiast slownej
// instrukcji „wejdz w menu w prawym gornym rogu”.
$('medPushWarn').addEventListener('click', openMenu);
$('menuClose').addEventListener('click', closeMenu);
$('menuSheet').addEventListener('click', (ev) => { if (ev.target.id === 'menuSheet') closeMenu(); });
$('logoutBtn').addEventListener('click', logout);
$('welcomeSave').addEventListener('click', saveWelcome);
$('welcomeSkip').addEventListener('click', skipWelcome);
$('welcomeName').addEventListener('keydown', (ev) => { if (ev.key === 'Enter') saveWelcome(); });

/* ------------------------------------------------------------------
   Panele modalne: wyjścia wspólne dla wszystkich.

   Mapa jest tu, a nie przy `openSheet`, bo część `close*` to `const`
   (nie podnoszą się jak deklaracje funkcji) — w tym miejscu pliku są już
   wszystkie. Escape i „wstecz” wołają dokładnie to, co przycisk Anuluj,
   więc stan edycji sprząta się tak samo.
   ------------------------------------------------------------------ */
const SHEET_CLOSE = {
  clockSheet: closeClock,
  editor: closeEditor,
  medSheet: closeMedSheet,
  medAllSheet: closeMedAllSheet,
  medInfoSheet: closeMedInfoSheet,
  medNoteSheet: closeMedNoteSheet,
  medRemSheet: closeMedRemSheet,
  medMenuSheet: closeMedMenu,
  doctorSheet: closeDoctor,
  tempSheet: closeTempSheet,
  sickSheet: closeSickSheet,
  kidSheet: closeKidSheet,
  menuSheet: closeMenu,
  welcomeSheet: skipWelcome,
};

// Escape zdejmuje panel z wierzchu, a nie wszystkie naraz.
document.addEventListener('keydown', (ev) => {
  if (ev.key !== 'Escape' || ev.defaultPrevented) return;
  if (closeTopSheet()) ev.preventDefault();
});

/* Systemowe „wstecz” na Androidzie: wpis historii już zniknął, więc tu
   tylko zmniejszamy licznik i zdejmujemy wierzchni panel — bez
   `history.go`, inaczej wyszlibyśmy z apki. Gdy nic naszego nie stoi
   w historii, nie ruszamy nawigacji w ogóle. */
window.addEventListener('popstate', () => {
  if (sheetHistorySkip > 0) { sheetHistorySkip--; return; }
  if (!sheetHistoryDepth) return;
  sheetHistoryDepth--;
  closeTopSheet();
});

$('tabToggles').addEventListener('change', (ev) => {
  const cb = ev.target.closest('[data-tab]');
  if (cb) toggleTab(cb.dataset.tab, cb.checked);
});

$('loginBtn').addEventListener('click', doLogin);
$('password').addEventListener('keydown', (ev) => { if (ev.key === 'Enter') doLogin(); });

/* Powrót z tła: najpierw dociągamy to, co zapisał drugi telefon, a potem
   nadrabiamy zegary i widok — w tle stoją (patrz pętla sekundowa niżej),
   więc bez tego przez chwilę widać nieaktualną godzinę. */
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { pauseToast(); return; }
  resumeToast();
  sync();
  catchUpClocks();
  /* Zgode mozna cofnac poza apka (ustawienia przegladarki, sprzatanie
     uprawnien w systemie), a wtedy przegladarka uniewaznia subskrypcje
     po cichu. Sprawdzamy to przy kazdym powrocie na karte — nie w
     renderze, bo `getSubscription()` jest asynchroniczne. */
  refreshPushHere();
});
window.addEventListener('online', sync);

// ---------- powiadomienia push ----------

/* Subskrypcja push jest własnością TEJ przeglądarki na TYM urządzeniu —
   przeglądarka wiąże ją z instalacją service workera, a nie z kontem.
   Dlatego nic z tego nie idzie do `little-diary.ui` ani do synchronizacji: stanem
   jest to, co zwróci `pushManager.getSubscription()`, a serwer trzyma
   listę adresów urządzeń. Włączenie na telefonie nie włącza na laptopie.

   Zgody prosimy WYŁĄCZNIE z kliknięcia w przełącznik. Przeglądarki
   odrzucają `requestPermission()` bez gestu użytkownika (na iOS bez
   wyjątków), a odmowa nie da się już cofnąć z kodu — drugiego pytania
   nie będzie. */

const pushSupported = () =>
  'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

let pushBusy = false;

/* Czy powiadomienia działają NA TYM urządzeniu. Panel leku musi to
   wiedzieć, żeby napisać jednym zdaniem, że godziny zadzwonią gdzie
   indziej — a sprawdzenie subskrypcji jest asynchroniczne, więc render
   (synchroniczny, co minutę) czyta gotową flagę. */
let pushHere = false;

/* Dopoki pierwsze (asynchroniczne) sprawdzenie nie wrocilo, stan jest
   NIEZNANY — a nie „wylaczone”. Bez tego ostrzezenie na karcie Leki
   mrugneloby przy kazdym starcie na urzadzeniu, na ktorym powiadomienia
   dzialaja: render leci przed odpowiedzia `getSubscription()`. */
let pushChecked = false;

async function refreshPushHere() {
  if (!pushSupported() || Notification.permission !== 'granted') {
    applyPushHere(false);
    return;
  }
  applyPushHere(!!(await currentPushSub()));
}

/* Jedyne miejsce, w którym zmienia się `pushHere` — i jedyne, które stawia
   znacznik „to urządzenie miało subskrypcję”. Dzięki temu każda ścieżka
   (start, powrót na kartę, przełącznik w Ustawieniach) działa tak samo,
   a ostrzeżenie na karcie Leki znika albo pojawia się od razu, bez
   przeładowania strony. */
function applyPushHere(on) {
  pushChecked = true;
  if (on) setPushWasOn(true);
  if (on !== pushHere) {
    pushHere = on;
    if (medInfoKey) renderMedInfo();
  }
  renderMedPushWarn();
}

// Klucz publiczny VAPID przychodzi z serwera w base64url; `subscribe()`
// chce surowych bajtów. Na sztywno go nie zaszywamy — produkcja ma inny
// niż środowisko lokalne.
function b64urlToBytes(s) {
  const pad = '='.repeat((4 - (s.length % 4)) % 4);
  const raw = atob((s + pad).replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
  return out;
}

async function currentPushSub() {
  if (!pushSupported()) return null;
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    return reg ? await reg.pushManager.getSubscription() : null;
  } catch {
    return null;
  }
}

/* Trzy stany, które użytkownik musi rozróżnić: wyłączone (da się włączyć),
   włączone, zablokowane w przeglądarce (apka jest bezsilna). Czwarty —
   brak obsługi push w ogóle — też musi dać czytelny komunikat, a nie
   wyjątek: w tej apce panel Ustawień nie ma prawa się wywrócić. */
async function renderPushState() {
  const toggle = $('pushToggle');
  const state = $('pushState');
  const test = $('pushTest');

  if (!pushSupported()) {
    toggle.checked = false;
    toggle.disabled = true;
    test.disabled = true;
    applyPushHere(false);
    state.textContent = 'Ta przeglądarka nie obsługuje powiadomień push.';
    return;
  }

  if (Notification.permission === 'denied') {
    toggle.checked = false;
    toggle.disabled = true;
    test.disabled = true;
    applyPushHere(false);
    state.textContent = 'Zablokowane w przeglądarce. Apka nie może poprosić o zgodę drugi raz — trzeba ją odblokować w ustawieniach przeglądarki dla tej strony (ikona obok adresu → Powiadomienia).';
    return;
  }

  const sub = await currentPushSub();
  applyPushHere(!!sub);
  toggle.disabled = pushBusy;
  toggle.checked = !!sub;
  test.disabled = !sub || pushBusy;
  state.textContent = sub
    ? 'Włączone na tym urządzeniu.'
    : 'Wyłączone na tym urządzeniu.';
}

async function enablePush() {
  // `requestPermission` MUSI polecieć w tym samym zdarzeniu co klik —
  // dlatego jest pierwsze, przed jakimkolwiek `await` po sieci.
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') {
    $('menuErr').textContent = perm === 'denied'
      ? 'Przeglądarka zablokowała powiadomienia.'
      : 'Bez zgody przeglądarki nie da się ich włączyć.';
    return;
  }

  const reg = await navigator.serviceWorker.ready;
  const res = await fetch('api/push/key');
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const { key } = await res.json();
  if (!key) throw new Error('brak klucza');

  const sub = await reg.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: b64urlToBytes(key),
  });

  const saved = await fetch('api/push/subscribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(sub.toJSON()),
  });
  // Subskrypcja, o której serwer nie wie, jest martwa — wycofujemy ją
  // w przeglądarce, żeby przełącznik nie kłamał, że jest włączona.
  if (!saved.ok) {
    try { await sub.unsubscribe(); } catch {}
    throw new Error('HTTP ' + saved.status);
  }
}

async function disablePush() {
  const sub = await currentPushSub();
  if (!sub) return;
  // Najpierw serwer: gdyby padła sieć, zostaje subskrypcja w przeglądarce
  // (czyli stan „włączone”), a nie cisza przy wpisie wciąż w bazie.
  const res = await fetch('api/push/unsubscribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ endpoint: sub.endpoint }),
  });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  try { await sub.unsubscribe(); } catch {}
}

async function togglePush(on) {
  if (pushBusy) return;
  pushBusy = true;
  $('pushToggle').disabled = true;
  $('menuErr').textContent = '';
  let wylaczone = false;
  try {
    if (on) await enablePush();
    else {
      await disablePush();
      wylaczone = true;
    }
  } catch (err) {
    $('menuErr').textContent = 'Nie udało się zmienić powiadomień.';
    console.error('push', err);
  } finally {
    pushBusy = false;
    await renderPushState();
    /* Znacznik kasujemy DOPIERO po odświeżeniu stanu: `renderPushState`
       stawia go z powrotem, ilekroć widzi subskrypcję, a tu liczy się
       świadoma decyzja użytkownika — ostrzeżenie na karcie Leki ma po
       niej nie wracać. */
    if (wylaczone) {
      setPushWasOn(false);
      renderMedPushWarn();
    }
  }
}

async function sendTestPush() {
  if (pushBusy) return;
  pushBusy = true;
  $('pushTest').disabled = true;
  $('menuErr').textContent = '';
  try {
    // Celujemy w to urzadzenie, zeby test nie zadzwonil u drugiego rodzica.
    const reg = await navigator.serviceWorker.getRegistration();
    const sub = reg ? await reg.pushManager.getSubscription() : null;
    const res = await fetch('api/push/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint: sub ? sub.endpoint : '' }),
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const out = await res.json();
    showToast(out.sent
      ? 'Wysłano testowe powiadomienie.'
      : 'Nie ma komu wysłać — włącz powiadomienia na tym urządzeniu.');
  } catch (err) {
    $('menuErr').textContent = 'Nie udało się wysłać powiadomienia.';
    console.error('push test', err);
  } finally {
    pushBusy = false;
    await renderPushState();
  }
}

$('pushToggle').addEventListener('change', (ev) => togglePush(ev.target.checked));
$('pushTest').addEventListener('click', sendTestPush);

// ---------- przeniesienie kluczy ze starej nazwy projektu ----------

/* Projekt nazywal sie `sen`, wiec klucze w `localStorage` mialy prefiks
   `sen.`. Nowe maja `little-diary.`. Na telefonach, ktore chodza od
   miesiecy, nie mozemy zgubic ani cache'u, ani ustawien urzadzenia:
   gdy nowego klucza nie ma, a stary jest — przepisujemy zawartosc pod
   nowa nazwe. Starego NIE kasujemy, zeby mozna bylo wrocic do poprzedniej
   wersji apki bez utraty ustawien. */
function migrateStorageKeys() {
  const przepisz = (stary, nowy) => {
    try {
      if (localStorage.getItem(nowy) !== null) return;
      const raw = localStorage.getItem(stary);
      if (raw === null) return;
      localStorage.setItem(nowy, raw);
    } catch {}
  };
  przepisz(KEY_OLD, KEY);
  przepisz(UI_KEY_OLD, UI_KEY);
  try {
    for (const k of Object.keys(localStorage)) {
      if (k.startsWith(SUGG_PREFIX_OLD)) {
        przepisz(k, SUGG_PREFIX + k.slice(SUGG_PREFIX_OLD.length));
      }
    }
  } catch {}
}

// ---------- start ----------

migrateStorageKeys();
load();
loadUi();
migrateHiddenTabs();
loadSuggCache();
render();
applyTabVisibility();
showApp();
sync();
loadSuggestions();
refreshPushHere();
openMedFromLink();

/* Zegary tykają co sekundę, ale pełne przerysowanie dopiero na zmianie
   minuty — reszta interfejsu i tak operuje na minutach. */
let lastRenderedMinute = Math.floor(Date.now() / MIN);

/* W tle nie ma czego odświeżać: nikt tego nie widzi, a pełne przerysowanie
   list kosztuje baterię na telefonie. Synchronizacja niżej jest wstrzymana
   z tego samego powodu. Zaległości nadrabia `catchUpClocks` przy powrocie. */
function catchUpClocks() {
  tickClocks();
  const minute = Math.floor(Date.now() / MIN);
  if (minute !== lastRenderedMinute) {
    lastRenderedMinute = minute;
    render();
  }
}

setInterval(() => { if (!document.hidden) catchUpClocks(); }, 1000);
setInterval(() => { if (!document.hidden) sync(); }, 15000);

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
  // Kliknięcie w powiadomienie przy JUŻ otwartym oknie przychodzi
  // wiadomością — przeładowanie zabrałoby użytkownikowi to, co miał
  // na ekranie.
  navigator.serviceWorker.addEventListener('message', (ev) => {
    const d = ev.data || {};
    if (d.type === 'open-med' && d.medKey) goToMed(d.medKey, d.child);
  });
}
