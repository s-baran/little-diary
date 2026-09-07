'use strict';

/* ------------------------------------------------------------------
   Dwa rodzaje zapisów, celowo trzymane osobno:
   - sen  {id, start, finish|null, type, deleted}  — przedział czasu
   - lek  {id, given, kind, name, deleted}         — punkt w czasie

   Serwer jest źródłem prawdy, ale każda zmiana ląduje najpierw lokalnie
   i trafia do kolejki `pending` — dzięki temu kliknięcie działa też
   w pokoju bez zasięgu i dosynchronizuje się później.
   ------------------------------------------------------------------ */

const KEY = 'sen.v1';
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const $ = (id) => document.getElementById(id);

let state = { rev: 0, events: {}, pending: {}, medsRev: 0, meds: {}, medsPending: {} };
let editing = null;      // id edytowanego wpisu snu albo null (nowy)
let editingMed = null;   // id edytowanego leku albo null (nowe podanie)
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
      };
    }
  } catch {
    // Uszkodzony cache nie może zablokować apki — serwer i tak ma wszystko.
  }
}

function save() {
  try { localStorage.setItem(KEY, JSON.stringify(state)); } catch {}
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
    .filter((e) => !e.deleted)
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

function commit(ev) {
  state.events[ev.id] = ev;
  state.pending[ev.id] = ev;
  save();
  render();
  sync();
}

function toggleSleep() {
  const now = Date.now();
  const cur = currentSleep();
  if (cur) {
    commit({ ...cur, finish: now });
  } else {
    commit({ id: uid(), start: now, finish: null, type: autoType(now), note: '', deleted: false });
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
    commit({ ...cur, start, type: cur.type });
  } else {
    const last = lastFinished();
    if (!last) return;
    const finish = Math.max(last.start + MIN, Math.min(Date.now(), last.finish + delta));
    commit({ ...last, finish });
  }
}

function setType(type) {
  const target = currentSleep() || lastFinished();
  if (target && target.type !== type) commit({ ...target, type });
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
    .filter((m) => !m.deleted)
    .sort((a, b) => a.given - b.given);

const lastMed = () => {
  const all = allMeds();
  return all.length ? all[all.length - 1] : null;
};

function lastMedOfKind(kind) {
  const all = allMeds().filter((m) => m.kind === kind);
  return all.length ? all[all.length - 1] : null;
}

const medLabel = (m) => m.name || MED_PRESETS[m.kind] || 'Lek';

function commitMed(m) {
  state.meds[m.id] = m;
  state.medsPending[m.id] = m;
  save();
  render();
  sync();
}

function giveMed(kind) {
  const now = Date.now();
  commitMed({ id: uid(), given: now, kind, name: MED_PRESETS[kind], deleted: false });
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
  if (sent.length || sentMeds.length) setDot('busy');

  try {
    const res = await fetch('api/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        since: state.rev,
        changes: sent,
        medsSince: state.medsRev,
        medsChanges: sentMeds,
      }),
    });

    if (res.status === 401) {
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
    for (const e of data.events) state.events[e.id] = e;
    state.rev = data.rev;
    // Starszy serwer nie odeśle tych pól — wtedy zostawiamy stan bez zmian.
    if (Array.isArray(data.meds)) for (const m of data.meds) state.meds[m.id] = m;
    if (Number.isFinite(data.medsRev)) state.medsRev = data.medsRev;

    lastError = null;
    setDot('ok');
    save();
    render();
  } catch (err) {
    lastError = err;
    setDot('off');
  } finally {
    syncing = false;
  }
}

// ---------- widok ----------

function render() {
  renderToday();
  renderMeds();
  renderHistory();
}

function renderToday() {
  const now = Date.now();
  const cur = currentSleep();
  const last = lastFinished();

  document.body.classList.toggle('sleeping', !!cur);
  document.body.classList.toggle('awake', !cur);

  if (cur) {
    $('stateLabel').textContent = cur.type === 'night' ? 'Śpi — sen nocny' : 'Śpi — drzemka';
    $('timer').textContent = fmtClockDur(now - cur.start);
    $('since').textContent = 'zasnęło o ' + fmtTime(cur.start);
    $('toggleText').textContent = 'Obudziło się';
    $('nudgeLabel').textContent = 'Zasnęło wcześniej?';
  } else if (last) {
    $('stateLabel').textContent = 'Nie śpi';
    $('timer').textContent = fmtClockDur(now - last.finish);
    $('since').textContent = 'obudziło się o ' + fmtTime(last.finish);
    $('toggleText').textContent = 'Zasnęło';
    $('nudgeLabel').textContent = 'Obudziło się wcześniej?';
  } else {
    $('stateLabel').textContent = 'Brak wpisów';
    $('timer').textContent = '--:--';
    $('since').textContent = 'Kliknij, gdy dziecko zaśnie';
    $('toggleText').textContent = 'Zasnęło';
    $('nudgeLabel').textContent = '';
  }

  // Bez żadnego wpisu nie ma czego edytować — zegar przestaje być klikalny.
  $('clockTap').disabled = !cur && !last;
  $('nudge').classList.toggle('hidden', !cur && !last);
  $('typeSwitch').classList.toggle('hidden', !cur && !last);

  const activeType = (cur || last || {}).type;
  for (const b of $('typeSwitch').children) {
    b.classList.toggle('active', b.dataset.type === activeType);
  }

  const d0 = startOfDay(now);
  const d1 = d0 + DAY;
  const sleep = sleepIn(d0, d1);
  $('statSleep').textContent = fmtDur(sleep);
  $('statNaps').textContent = fmtDur(sleepIn(d0, d1, 'nap'));
  $('statNight').textContent = fmtDur(sleepIn(d0, d1, 'night'));
  $('statAwake').textContent = fmtDur(Math.min(now, d1) - d0 - sleep);

  const todays = allEvents()
    .filter((e) => (e.finish == null ? now : e.finish) > d0 && e.start < d1)
    .reverse();

  const list = $('todayList');
  list.textContent = '';

  if (!todays.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'Jeszcze nic dziś nie zapisano.';
    list.append(li);
    return;
  }

  for (const e of todays) {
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
    list.append(li);
  }
}

function renderMeds() {
  const now = Date.now();
  const last = lastMed();

  if (last) {
    $('medLabel').textContent = 'Od ostatniego leku';
    $('medTimer').textContent = fmtClockDur(now - last.given);
    $('medSince').textContent = medLabel(last) + ' · ' + describeDay(last.given, now) + ' o ' + fmtTime(last.given);
  } else {
    $('medLabel').textContent = 'Leki';
    $('medTimer').textContent = '--:--';
    $('medSince').textContent = 'Nic jeszcze nie podano';
  }

  // Pod każdym przyciskiem: kiedy ostatnio podano właśnie ten lek.
  for (const el of document.querySelectorAll('[data-last]')) {
    const kind = el.dataset.last;
    const m = lastMedOfKind(kind);
    el.textContent = m ? fmtDur(now - m.given) + ' temu' : 'nie podawano';
  }

  const list = $('medList');
  list.textContent = '';
  const meds = allMeds().slice().reverse();

  if (!meds.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'Brak zapisanych podań.';
    list.append(li);
    return;
  }

  const chrono = allMeds();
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

    const idx = chrono.findIndex((x) => x.id === m.id);
    const prev = idx > 0 ? chrono[idx - 1] : null;

    const li = document.createElement('li');
    li.dataset.medId = m.id;

    const pill = document.createElement('div');
    pill.className = 'pill med ' + m.kind;

    const box = document.createElement('div');
    box.className = 'entry';

    const title = document.createElement('div');
    title.className = 'entry-time';
    title.textContent = medLabel(m);

    const meta = document.createElement('div');
    meta.className = 'entry-meta';
    meta.textContent = prev ? fmtDur(m.given - prev.given) + ' po poprzednim' : 'pierwsze podanie';

    const when = document.createElement('div');
    when.className = 'entry-dur';
    when.textContent = fmtTime(m.given);

    box.append(title, meta);
    li.append(pill, box, when);
    list.append(li);
  }
}

function renderHistory() {
  const list = $('daysList');
  list.textContent = '';
  const today = startOfDay(Date.now());

  for (let i = 0; i < 14; i++) {
    const d0 = today - i * DAY;
    const d1 = d0 + DAY;
    const total = sleepIn(d0, d1);
    const naps = sleepIn(d0, d1, 'nap');
    const night = sleepIn(d0, d1, 'night');
    if (!total && i > 0) continue;

    const li = document.createElement('li');

    const head = document.createElement('div');
    head.className = 'day-head';

    const name = document.createElement('span');
    name.className = 'day-name';
    name.textContent =
      i === 0 ? 'Dziś' :
      i === 1 ? 'Wczoraj' :
      new Date(d0).toLocaleDateString('pl-PL', { weekday: 'long', day: 'numeric', month: 'short' });

    const tot = document.createElement('span');
    tot.className = 'day-total';
    tot.textContent = fmtDur(total);

    head.append(name, tot);

    const sub = document.createElement('div');
    sub.className = 'day-sub';
    const napCount = allEvents().filter(
      (e) => e.type === 'nap' && e.start >= d0 && e.start < d1
    ).length;
    sub.textContent = `noc ${fmtDur(night)} · drzemki ${fmtDur(naps)} (${napCount})`;

    // Pasek doby: gdzie w ciągu 24h wypadał sen.
    const bar = document.createElement('div');
    bar.className = 'bar';
    for (const e of allEvents()) {
      const end = e.finish == null ? Date.now() : e.finish;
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
    list.append(li);
  }

  if (!list.children.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'Brak historii.';
    list.append(li);
  }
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
  $('clockSheet').classList.remove('hidden');
}

const closeClock = () => $('clockSheet').classList.add('hidden');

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
    commit({ ...t.ev, start: ts });
  } else {
    if (ts < t.ev.start) {
      err.textContent = 'To przed zaśnięciem (' + fmtTime(t.ev.start) + ').';
      return;
    }
    commit({ ...t.ev, finish: ts });
  }
  closeClock();
}

// ---------- panel edycji ----------

function openEditor(id) {
  editing = id;
  const e = id ? state.events[id] : null;
  const now = Date.now();

  $('editTitle').textContent = e ? 'Edytuj wpis' : 'Nowy wpis';
  $('editStart').value = toLocalInput(e ? e.start : now - HOUR);
  $('editEnd').value = e ? (e.finish == null ? '' : toLocalInput(e.finish)) : toLocalInput(now);
  $('editErr').textContent = '';
  $('editDelete').classList.toggle('hidden', !e);

  const type = e ? e.type : autoType(now - HOUR);
  for (const b of $('editType').children) b.classList.toggle('active', b.dataset.type === type);

  $('editor').classList.remove('hidden');
}

const closeEditor = () => {
  $('editor').classList.add('hidden');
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
  commit({ ...base, start, finish, type });
  closeEditor();
}

function deleteEditor() {
  if (!editing) return closeEditor();
  commit({ ...state.events[editing], deleted: true });
  closeEditor();
}

// ---------- panel leku ----------

// Podpowiedzi w polu nazwy: to, co już kiedyś wpisaliśmy ręcznie.
function refreshMedNames() {
  const seen = [];
  for (const m of allMeds()) {
    const n = medLabel(m);
    if (m.kind === 'other' && !seen.includes(n)) seen.push(n);
  }
  const dl = $('medNames');
  dl.textContent = '';
  for (const n of seen.slice(-12)) {
    const opt = document.createElement('option');
    opt.value = n;
    dl.append(opt);
  }
}

// Pole datetime-local ma dokładność do minuty. Gdy użytkownik go nie
// tknie, zapisujemy oryginalny czas co do milisekundy — inaczej lek
// dodany teraz potrafiłby ustawić się przed dawką sprzed kilku sekund.
let medPrefill = null;

function openMedSheet(id) {
  editingMed = id;
  const m = id ? state.meds[id] : null;
  const ts = m ? m.given : Date.now();

  $('medSheetTitle').textContent = m ? 'Edytuj podanie' : 'Inny lek';
  $('medName').value = m ? medLabel(m) : '';
  $('medGiven').value = toLocalInput(ts);
  medPrefill = { value: $('medGiven').value, ts };
  $('medErr').textContent = '';
  $('medDelete').classList.toggle('hidden', !m);

  refreshMedNames();
  $('medSheet').classList.remove('hidden');
  if (!m) setTimeout(() => $('medName').focus(), 50);
}

const closeMedSheet = () => {
  $('medSheet').classList.add('hidden');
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
  commitMed({ ...base, given, name, kind: kindFromName(name) });
  closeMedSheet();
}

function deleteMedSheet() {
  if (!editingMed) return closeMedSheet();
  commitMed({ ...state.meds[editingMed], deleted: true });
  closeMedSheet();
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

$('todayList').addEventListener('click', (ev) => {
  const li = ev.target.closest('li[data-id]');
  if (li) openEditor(li.dataset.id);
});

$('addManual').addEventListener('click', () => openEditor(null));
$('editCancel').addEventListener('click', closeEditor);
$('editSave').addEventListener('click', saveEditor);
$('editDelete').addEventListener('click', deleteEditor);
$('editor').addEventListener('click', (ev) => { if (ev.target.id === 'editor') closeEditor(); });

$('editType').addEventListener('click', (ev) => {
  const b = ev.target.closest('[data-type]');
  if (!b) return;
  for (const x of $('editType').children) x.classList.toggle('active', x === b);
});

$('medButtons').addEventListener('click', (ev) => {
  const b = ev.target.closest('[data-kind]');
  if (!b) return;
  if (navigator.vibrate) navigator.vibrate(12);
  // Leki predefiniowane zapisują się jednym tapnięciem; „Inne” musi
  // najpierw zapytać o nazwę.
  if (b.dataset.kind === 'other') openMedSheet(null);
  else giveMed(b.dataset.kind);
});

$('medList').addEventListener('click', (ev) => {
  const li = ev.target.closest('li[data-med-id]');
  if (li) openMedSheet(li.dataset.medId);
});

$('medCancel').addEventListener('click', closeMedSheet);
$('medSave').addEventListener('click', saveMedSheet);
$('medDelete').addEventListener('click', deleteMedSheet);
$('medSheet').addEventListener('click', (ev) => { if (ev.target.id === 'medSheet') closeMedSheet(); });
$('medName').addEventListener('keydown', (ev) => { if (ev.key === 'Enter') saveMedSheet(); });

const VIEWS = ['today', 'meds', 'history'];

document.querySelector('.tabs').addEventListener('click', (ev) => {
  const b = ev.target.closest('[data-view]');
  if (!b) return;
  for (const x of document.querySelectorAll('.tabs button')) x.classList.toggle('active', x === b);
  for (const v of VIEWS) $('view-' + v).classList.toggle('hidden', b.dataset.view !== v);
});

$('loginBtn').addEventListener('click', doLogin);
$('password').addEventListener('keydown', (ev) => { if (ev.key === 'Enter') doLogin(); });

document.addEventListener('visibilitychange', () => { if (!document.hidden) sync(); });
window.addEventListener('online', sync);

// ---------- start ----------

load();
render();
showApp();
sync();

setInterval(() => { renderToday(); renderMeds(); }, 1000);
setInterval(() => { if (!document.hidden) sync(); }, 15000);

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
}
