# Dzienniczek

**A child's sleep, medicine and illness log — as a PWA.**

*Polska wersja: [README.pl.md](README.pl.md)*

> **The app's interface is in Polish** (`Dzienniczek` means "little diary"). This README, the
> configuration and the code comments outside `server/server.js` are the only places you will find
> English — the screens, labels and notification texts are Polish, because the app was built
> for one Polish-speaking household. Nothing in the code depends on the language; it is simply
> not translated.

A private app for two phones: sleep, medicine and the course of an illness in one place. It was
written for the situation it is named after — a sick child, two parents taking turns at night,
and the question "when exactly did she last get the syrup?" asked at 3 a.m. with one hand free.
Everything is one tap away, nothing needs typing, and no entry is ever lost because the phone
had no signal in the child's room.

Three tabs: **Sleep** (fall-asleep button, running counter, night sleep vs. naps, daily totals and
an expandable 14-day list with individual entries), **Medicine** (doses and the interval between
doses of the same preparation) and **Illness** (symptoms with a single tap, temperature with a
chart, a shared timeline of symptoms and doses, and a summary for the paediatrician). Cards can be
hidden in the settings behind the hamburger menu — per device. It installs through "Add to Home
Screen": no App Store, no Apple signing, no developer account.

## What this app deliberately does not do

**The app records facts and replays the user's own settings — nothing more.** It does not compute
doses, it does not suggest when the next one is allowed, it does not interpret symptoms and it
warns about nothing. That is a deliberate design decision, not an omission: any such hint would be
medical advice. The lines on the temperature chart are a scale, not an alarm threshold.

The single exception to "only records" is **dose reminders**, and even they compute nothing: they
ring at the times the user typed in, and at no others. They are not derived from the intervals
between doses, they do not shift after a dose is given, and they do not fall silent because a dose
has already been taken — the app replays a setting, it does not advise. That is why the
notification text reads "Reminder for 20:00" and never "time for a dose".

> **Not a medical device.** This is a personal note-taking app. It is not a medical device, gives
> no medical advice, calculates no dosages and interprets no symptoms. Nothing in it may be used
> as a basis for a treatment decision. Ask a doctor or a pharmacist.

## Screenshots

| | |
|---|---|
| ![Sleep tab](docs/screenshots/01-sen.png) | ![Medicine tab](docs/screenshots/02-leki.png) |
| **Sleep.** Time awake since the last waking, one large "fell asleep" button, quick corrections ("woke up earlier? −5 / −15 / −30 min"), daily totals and a day-by-day list with sleep bars. | **Medicine.** Time since the last dose of anything, then one tile per preparation with "how long ago", the administration history below, and a filter field. Each medicine carries its own colour stripe. |

| | |
|---|---|
| ![Temperature chart](docs/screenshots/03-choroba-wykres-temperatury.png) | ![Medicine details](docs/screenshots/04-panel-leku.png) |
| **Illness, with the temperature chart.** Symptoms are one-tap tiles showing when each was last noted. The chart below plots every measurement on a real day axis, with monotone interpolation and a broken line across gaps (see *The temperature chart*). Under it, the shared timeline of symptoms and doses, plus the "for the doctor" summary. | **Medicine details.** Day of the course, number of doses, average interval, time since the last one, the doctor's instruction for this medicine, and the reminder times for it. |

![All medicines](docs/screenshots/05-wszystkie-leki.png)

**All medicines.** Every preparation ever given to this person, grouped exactly as the details
panel groups them, sorted by most recently given, with the count spelled out ("6 doses", not "×6").
This is the answer to "when did she last get the antibiotic?" when the answer is ten days back and
the dose stream would mean scrolling a hundred rows.

## Quick start

```bash
git clone https://github.com/s-baran/little-diary.git
cd little-diary
cp .env.example .env     # fill in APP_PASSWORD and APP_SECRET
docker compose up -d --build
```

The app is then on `http://localhost:8080/`. Log in with the password you put in `APP_PASSWORD`.
Set `APP_PORT` in `.env` to publish a different host port.

Note: the session cookie carries the `Secure` flag, so the app works over HTTPS or on `localhost`
— not over plain HTTP on a LAN address.

### Demo data

A fresh install shows empty cards. `tools/seed-demo.js` fills the database with **invented**
entries — two children (Ola and Kuba), about a week of sleep, doses and symptoms, a temperature
curve, one doctor's note and one reminder schedule. It never copies anyone's real history; it
generates everything from scratch, always relative to the moment you run it:

```bash
docker compose run --rm -v "$PWD/tools:/app/tools" little-diary node tools/seed-demo.js
```

(The `tools` directory is not part of the image, hence the bind mount.) The script refuses to
touch a database that already has entries; pass `--force` to overwrite anyway. Without compose, on
a built image and your own data directory:

```bash
docker run --rm -v "$PWD/tools:/app/tools" -v "$PWD/data:/data" \
  -e APP_PASSWORD=x -e APP_SECRET=x little-diary:latest node tools/seed-demo.js
```

To start over, stop the container and delete `data/little-diary.db`.

### Without compose

```bash
docker run --rm -p 8080:8080 -e APP_PASSWORD=test -e APP_SECRET=abc $(docker build -q -f server/Dockerfile .)
```

### Regenerating the icons

```bash
node tools/gen-icons.js
```

## Configuration

All of it lives in `.env` (copy `.env.example`). `.env` is not in the repository.

| Variable | Default | What it does |
|---|---|---|
| `APP_PASSWORD` | — (required) | The shared password for the app. Typed once per device; the cookie then lasts 400 days. |
| `APP_SECRET` | — (required) | Key used to sign the session cookie (`openssl rand -hex 32`). Changing it logs every device out. |
| `APP_PORT` | `8080` | Host port published by `docker-compose.yml`. The container always listens on 8080. |
| `APP_URL` | repository address | Address of this instance. Goes into the `sub` field of the VAPID header — see *Push notifications*. Must be a valid `https:` or `mailto:` URI, and deliberately not a parent's e-mail address. |
| `APP_TZ` | `Europe/Warsaw` | IANA time zone in which dose-reminder times are interpreted. An unknown name logs a warning and falls back to `Europe/Warsaw`, so the schedule cannot drift silently. |
| `APP_LOGIN_URL` | empty | Optional external login page (an account panel, Authelia…). Either a path starting with `/` or an `https:` URL; anything else logs a warning and is ignored. See *Authentication*. |
| `APP_ACCOUNT_URL` | empty | Optional external account page (password change etc.), shown as an "Account and password" link in Settings. Same format and validation as `APP_LOGIN_URL`. |
| `APP_TRUST_PROXY` | off | `1` = take the client address for the login rate limit from `X-Real-IP` or, without it, the last address of `X-Forwarded-For` (the one added by the proxy). Turn it on **only behind a reverse proxy** that sets these headers itself; without a proxy anyone could fake them and bypass the limit, so by default the address of the connection is used. See *Authentication*. |
| `WEB_DIR` | `public/` next to `server.js` | Directory with the frontend files. Not needed in the container (the image puts them in `/app/public`); useful when running `server/server.js` straight from the repository, e.g. the API tests set it to `web/`. |

VAPID keys (`VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`) are optional; if absent, the server generates
a pair once and keeps it in the database — see *Where the private key lives*.

## Why a PWA and not a native app

The whole feature set is a list of timestamped events plus a counter — nothing here needs a native
API. A PWA gives a full screen, its own icon and offline operation, while skipping the entire
chain: a macOS machine to build on, signing, developer profiles that expire after seven days,
sideloading. An update is a deploy to the server, not a reinstall on every phone.

## Architecture

```
browser (PWA)  ──HTTPS──>  nginx  ──>  little-diary container  ──>  SQLite
  localStorage                           Node 24
  + service worker                    (no npm dependencies)
```

- **Backend**: a single file, `server/server.js`. Zero npm dependencies — SQLite comes from the `node:sqlite`
  module built into Node 24.
- **Alternative backend**: `server-go/`, the same contract in Go (see *Alternative backend in Go*).
- **Frontend**: plain JS, no framework and no build step. `web/` is served as it lies.
- **Icons**: generated by `tools/gen-icons.js` (a small PNG writer on top of `zlib`), so that no
  binary is kept in the repository without its source.

### Data model

Two shapes of event, so two tables: sleep is an interval, a dose is a point in time.

```
events  (id TEXT PK, start INTEGER, finish INTEGER NULL, type TEXT, note TEXT, child TEXT, deleted INTEGER, rev INTEGER)
meds    (id TEXT PK, given INTEGER, kind TEXT, name TEXT, child TEXT, deleted INTEGER, rev INTEGER)
symptoms(id TEXT PK, at INTEGER, kind TEXT, name TEXT, value REAL NULL, note TEXT, child TEXT, deleted INTEGER, rev INTEGER)
```

`finish IS NULL` means sleep in progress. `type` is `night` or `nap`. Deletion is soft (`deleted`),
because otherwise a deleted entry would come back on the next sync from the other phone.

For medicines, **the name is the source of truth and `kind` follows from it** (`kindFromName`).
Renaming an entry from "Paracetamol" to "Ibuprom" therefore moves it to the right group on its own,
with no separate selector in the form. `kind` only drives the quick buttons and the colours in the
list.

For symptoms, `value` is filled in **for fever only** (degrees Celsius) — everything else is just
"this happened at this hour". The Illness tab merges symptoms and doses into one timeline, because
in the consulting room what matters is the sequence "39.2 → paracetamol → 38.1", not two separate
lists.

**Schema changes are additive only** — `CREATE TABLE IF NOT EXISTS`, new columns with a default
value, never a rename or a drop. Old entries sit in `localStorage` on phones that may not be
updated for weeks, and a live database sits on the server; there is no migration window in which
both could be taken down and converted together. Every table also has **its own `rev` counter**, so
adding a new kind of record never disturbs the numbering of the existing ones.

### People

Every entry belongs to one person — the `child` column, defaulting to `main`.

```
children(id TEXT PK, name TEXT, gen TEXT, pos INTEGER, deleted INTEGER, rev INTEGER)
```

`gen` is the **genitive** of the name, because the header reads "Dzienniczek Oli" ("Ola's diary")
and that reads like a sentence rather than a label. The client computes it (`genitive()` in
`app.js`) from local rules — a child's name is not sent to any outside service. The rules cover
consonant endings (`Piotr → Piotra`), the fleeting "e" (`Paweł → Pawła`, `Marek → Marka`),
`-a → -y` (`Anna → Anny`), soft `-i` (`Ola → Oli`, `Kasia → Kasi`), `-ia → -ii` (`Maria → Marii`)
and adjectival declension (`Jerzy → Jerzego`). They get the vast majority of Polish given names
right, but **not all of them** — which is why the result is an ordinary, editable field in the
form. A genitive typed by hand stops following the name; a computed one keeps being recomputed.

The list of people syncs like any other table. **The selected person does not** — that is a device
setting in `little-diary.ui`, next to the hidden cards, so that each parent can be looking at a different
child. Deleting a person is soft and leaves their entries alone; the last person cannot be deleted.

The server returns the entries of **all** people and the client filters them (`allEvents()`,
`allMeds()`, `allSymptoms()`). The `rev` counters are per table, so a per-person cursor would mean
rewriting sync — and with a few dozen entries per person there is nothing to save.

On an existing database the `child` column arrives via `ALTER TABLE` with a default value, and the
first person (`main`, name to be filled in inside the app) is created at startup. No manual
migration.

### Name suggestions

Names typed by hand into "Other…" (both medicines and symptoms) go to the `suggestions` table
through `GET/POST /api/suggestions` and are shared between the phones. They appear as buttons under
the name field. A typo can be removed from them with the little cross, and the saved entries stay.

```
suggestions(child TEXT, field TEXT, key TEXT, name TEXT, uses INTEGER, last_used INTEGER, deleted INTEGER)  PK(child, field, key)
```

`child` has been part of the key from the start, so each person has their own list and one child's
suggestions never leak into another's. `key` is the name trimmed and lower-cased, so "Ibuprom" and
"ibuprom " are one entry. When the table is first created, the server imports names from the
existing history **once**. It does not repeat that on every start, because a deleted typo would
keep coming back.

### A note attached to a medicine

The doctor's instruction belongs to the **medicine**, not to a dose — "twice a day, 5 ml, into the
eye". One note per (person, medicine) pair, editable, with no version history. It is visible
**only** in the medicine details panel; it does not appear on the tiles or in the summary for the
paediatrician, because it records someone else's decision rather than a fact about the course of
the illness.

```
med_notes(id TEXT PK, child TEXT, med_key TEXT, note TEXT, deleted INTEGER, rev INTEGER)  UNIQUE(child, med_key)
```

`med_key` is the same `medKey(m)` as on the client: for presets just the `kind`, for everything
else `other:` plus the lower-cased name.

`id` is **derived** from the pair as `child + '|' + med_key` rather than randomised on the phone —
and the server derives it, ignoring any `id` sent in the request. A random identifier would mean
that two phones editing the same note produce two rows and one version quietly vanishes from the
screen. With a derived key both hit the same row, and which version survives is settled by the
server-side `rev` counter: last write wins, exactly as in every other table. The unique index on
the pair is a seatbelt in case `id` is ever computed differently.

The editing field lives in a **separate panel**, not inside the medicine panel: that one is rebuilt
on every render (every minute and after each sync), so text typed into it would disappear
mid-sentence.

### The medicine list and search

"When was medicine X last given" is a property of the **medicine**, not an event in the stream —
and the stream was all the dose history showed. The tiles cover the last week, so an antibiotic
given ten days ago meant scrolling a hundred-odd rows and opening the details. Hence the **"All
medicines"** panel above the history: every medicine of that person, grouped by `medKey` (exactly
as the details panel groups them, so the numbers agree), sorted **most recently given first**. Each
row carries the medicine's colour, its name, "how long ago" together with the exact date, and the
number of doses spelled out — "20 doses", not "×20", because a bare number read like a number of
days. Tapping a row opens the existing details panel one layer up (the same panel stack as
everywhere else).

The two search fields — in that panel and above the dose history — share one matching function
(`pasujeNazwa` / `szukajKey`). The comparison ignores case **and Polish diacritics**, because
nobody reaches for accented letters while typing on a phone: `sola` finds "Inhalacja solą". The
diacritics are stripped by `normalize('NFD')`, with "ł" handled by a separate substitution — in
Unicode it is a letter of its own with no decomposition. The history filter keeps no state of its
own: the source of truth is the field's value, so `render()` (every minute and after every sync)
does not clear it. The "X after the previous dose" interval is still computed against the previous
dose **of the same medicine**, not against the previous visible row — the list used for intervals
stays unfiltered.

### The temperature chart

The chart is the one place in the app where a drawing decision could invent data, so both of its
rules exist to prevent exactly that.

**Monotone interpolation (Fritsch–Carlson), not plain smoothing.** The curve is drawn with Bézier
segments, but it is *not* Catmull-Rom and must not be "simplified" into it. The reason is factual,
not aesthetic: ordinary smoothing **overshoots**. Given 38.8 → 38.0 → 37.1 over 48 minutes,
Catmull-Rom would dip below 37.1 or bulge above 38.8 — that is, draw a temperature nobody measured.
The app records facts and adds nothing of its own. So the tangents are zeroed wherever the slope
changes sign (a local extremum then falls exactly on a measured point) and clamped to
3·min(|neighbouring slopes|), the [0,3]×[0,3] square inside the Fritsch–Carlson monotonicity
region. It follows that on every segment the curve stays between the values at its ends.

**The line breaks across a gap longer than 18 hours.** A continuous stroke across a day with no
measurements would suggest a course that is not in the data. 18 hours lets a typical overnight gap
through (the longest in real data was about 15 hours) while stopping a whole skipped day. At 12
hours the chart fell apart into four pieces; at 24 hours the threshold caught nothing short of a
full missing day.

The X axis is a real day axis, so three measurements in one hour and one the next day sit where
they belong rather than at equal spacing. The horizontal grid lines are a scale, not thresholds:
the app marks no "fever" level, for the same reason it gives no advice.

### Medicine colours

The number of medicines is unknown, so a CSS class per medicine makes no sense — the colour is
inline, from an HSL palette.

**The colour is assigned by the order of the first dose ever recorded.** History is stable, so a
medicine keeps its colour forever, and the same colour on every device: no randomness, no
dependence on the clock, nothing stored and nothing to sync. The two presets have fixed hues (285
for Paracetamol, 169 for Ibuprom). Those two hues used to sit at the end of the palette, so with
nine or more custom medicines a custom one was dealt a preset's exact colour. The palette now
avoids both with a margin: every hue is at least 27° away from 285 and from 169, and any two
palette hues at least 28° apart; the order is shuffled so that two *consecutively assigned* colours
land on opposite sides of the wheel. When the palette wraps (more than ten custom medicines) the
lightness changes, because otherwise the eleventh medicine was identical to the first.

### Relative time

"How long ago" has three thresholds: hours and minutes up to a day, whole days up to five, a date
with the time above that. Without it, the screen after a week's break read `747h ago`. The ticking
clock in the headers only lives within the day — beyond that it gives way to the date of the last
entry. Tapping a relative-time caption shows the exact date in a bubble that fades away; the click
is intercepted so that it does not trigger the button underneath.

### Settings

Hiding cards lives in `localStorage` under a separate `little-diary.ui` key and is **not synced**. The fact
that one parent does not use the "Sleep" card does not mean it should vanish from the other's
phone. Hiding every card is blocked.

### Sync and offline mode

One endpoint, `POST /api/sync`, does everything: it takes changes and returns everything that has
accrued since the given revision.

```json
{ "since": 42, "changes": [], "medsSince": 7, "medsChanges": [], "sympSince": 3, "sympChanges": [],
  "kidsSince": 3, "kidsChanges": [], "medNotesSince": 2, "medNotesChanges": [],
  "medRemindersSince": 1, "medRemindersChanges": [] }
```

All kinds are written in **one transaction** — one rejected entry rolls the whole batch back.
Otherwise the phone would consider part of its queue sent when it never reached the database.

A missing field in the request means "I sent nothing and I know nothing about this collection": the
cursor falls back to `0` and the change list to empty. That way a phone running an older version of
the app behaves exactly as before — simply without that collection — and does not wipe data it
knows nothing about along the way. The same holds in reverse: the client reads only those fields of
the response that actually arrived.

A tap is written to `localStorage` and queued in `pending` **first**, and only then sent to the
server. Reception in a child's bedroom is often poor, and the moment of falling asleep is the one
thing that cannot be reconstructed later. The queue drains itself once the network is back. Polling
every 15 s and on every return to the screen.

The order of changes is settled by the server-side `rev` counter, not by the phone's clock — two
phones whose clocks disagree have no way to fight.

### Authentication

One shared password from `.env`, exchanged for an HMAC-signed cookie valid for 400 days. The long
expiry is deliberate: logging in at 3 a.m. would be worse than a long-lived token on a private app.

The login endpoint allows 10 failed attempts per IP per 10 minutes — that, and not password length,
is what actually protects against guessing. By default the IP is the address of the connection and
`X-Forwarded-For` / `X-Real-IP` are ignored, because without a proxy a client could put anything
there. Behind a reverse proxy every request comes from the proxy, so all users would share one
limit: set `APP_TRUST_PROXY=1` there. The app then takes `X-Real-IP` (nginx:
`proxy_set_header X-Real-IP $remote_addr;`) and, without it, the **last** address of
`X-Forwarded-For` — the one the proxy appended; the start of that list comes from the client and is
ignored.

Logging out revokes the token on the server, not just in the browser: `/api/logout` stores the
SHA-256 of the token carried by the request (`ld_auth` or the old `sen_auth`) in the
`revoked_tokens` table together with the moment the token would have expired anyway, and such a
token is rejected from then on — also after a restart. Other devices stay logged in, and the token
and cookie format did not change. Rows past their expiry are removed at start-up, daily and on
logout.

`APP_LOGIN_URL` is empty by default. When set, the app redirects there instead of showing its
password screen — whenever the server answers 401 and after logging out (local unsynced changes
are kept on a 401). It must point outside the app, otherwise it loops. `APP_PASSWORD` is still
required: the external layer logs in to the app through the ordinary `/api/login`.

`APP_ACCOUNT_URL` is empty by default too. When set (same format as `APP_LOGIN_URL`), the server
adds `accountUrl` to the `/api/sync` response and the app shows an "Account and password" link in
Settings, next to *Log out*. Without the variable the field is absent and nothing changes.

### Push notifications

The server can wake the browser up, and the service worker turns that into a notification. **Dose
reminders** (next section) are built on this foundation.

**VAPID without a library.** The app has zero npm dependencies, and VAPID is nothing but a JWT
signed with ES256 on the P-256 curve — that is `node:crypto` and two lines of base64url. `web-push`
would contribute nothing here except a dependency. Every request carries
`Authorization: vapid t=<JWT>, k=<public key>`; `aud` is the origin of the subscription endpoint,
`exp` is 12 h ahead (the spec allows up to 24 h), and `sub` is **the address of the app instance,
not an e-mail** — the push service receives that header with every notification, and a parent's
address has no business being there. The address comes from `APP_URL`; without it, the server puts
in the project's repository address, since the spec only requires a valid `https:` or `mailto:`
URI, so push works, it just does not point at a specific installation.

One trap worth remembering: for ECDSA, `crypto.sign` returns a **DER**-encoded signature (~71
bytes) by default, while JWS requires the raw `r||s` form (64 bytes). Without
`dsaEncoding: 'ieee-p1363'` the signature is mathematically correct, but FCM rejects it with
`403 invalid JWT provided` — and that is visible nowhere except the server log.

**Where the private key lives.** If `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` are set, the server
uses them. If not, it generates a pair **once** and stores it in the `push_keys` table in the
database, i.e. in the `data/` volume, outside the repository. The pair has to survive a container
restart, because the browser ties a subscription to the public key as it stood at subscription
time: a different key after a restart means every phone stops receiving. Storing it in the database
was chosen over forcing it into `.env`, because the server has no git and no convenient way to edit
configuration, and pasting keys in by hand at first deploy is exactly the step one forgets. The
private key never leaves through any endpoint and is not in `web/`; the client fetches the
**public** key from `GET /api/push/key` — it cannot be hard-coded, because production has a
different one from a local environment.

**Push without a payload — on purpose.** A notification with content has to be encrypted with
aes128gcm (ECDH against the device's `p256dh` key plus HKDF with `auth`): roughly 150 lines of
fiddly cryptography in which a mistake does not fail loudly but quietly turns notifications into
nothing. So only the signal is sent, and the service worker asks the server for the details with an
ordinary `fetch` to `/api`, inside the already-authenticated session. The `p256dh` and `auth` keys
are stored all the same — without them, adding payloads later would mean re-subscribing on every
device.

**A subscription is per device and per browser**, not per account. The browser binds it to the
service worker installation, so turning notifications on on the phone does not turn them on on the
laptop, and vice versa. That is why the state of the toggle in Settings is whatever
`pushManager.getSubscription()` returns, and not anything from `little-diary.ui` or from sync; the server
keeps a list of device endpoints in `push_subs`, with no person key. Permission is requested only
from a click on the toggle: without a user gesture browsers reject `requestPermission()`, and once
permission has been denied it cannot be requested from code again — at which point the app says
plainly that it has to be unblocked in the browser's settings.

A `404` or `410` from the push service means a dead subscription (app uninstalled, permission
revoked) — the row is then deleted. Any other error only goes to the log: a temporary FCM outage
must not delete working subscriptions.

Two tables, both created with `CREATE TABLE IF NOT EXISTS` — existing ones are left alone:

```
push_keys(id TEXT PK, public_key TEXT, private_key TEXT, created INTEGER)
push_subs(endpoint TEXT PK, p256dh TEXT, auth TEXT, created INTEGER)
```

The endpoint address is unique per device and browser, so it is the primary key: re-saving the same
subscription updates the row instead of making a duplicate.

Endpoints (cookie-authenticated, like the rest of `/api`): `GET /api/push/key`,
`POST /api/push/subscribe`, `POST /api/push/unsubscribe`, `POST /api/push/test`,
`POST /api/push/pending`.

### Dose reminders

A reminder is a **fixed set of times of day** for a given medicine — "08:00 and 20:00". Not an
interval since the last dose, not a one-off date. It belongs to the (person, medicine) pair and is
identified by the same `medKey` as the note. The times are set in the medicine details panel, next
to the note; the time field sits in a **separate panel**, because the inside of the medicine panel
is rebuilt on every render.

**A reminder rings at its set time regardless of when the last dose was given.** It is not
suppressed by a dose, it does not shift, and it computes no intervals — that would be dosing logic,
which this app deliberately does not have. If a reminder stayed silent because "a dose was already
given", the app would start deciding whether the next one is allowed. It does not decide.

**Reminders do sync** — they are data about a child's treatment, not a device setting, so they ring
on **all** stored subscriptions. The notifications themselves stay per device: the times can be set
on a phone that has notifications switched off, and they will ring where they are switched on (the
panel says so in one sentence and does not block the setting).

```
med_reminders(id TEXT PK, child TEXT, med_key TEXT, label TEXT, times TEXT, enabled INTEGER, deleted INTEGER, rev INTEGER)  UNIQUE(child, med_key)
med_reminder_fires(id TEXT PK, day TEXT, at TEXT, child TEXT, med_key TEXT, label TEXT, fired INTEGER)
```

`id` is **derived** from the pair as `child + '|' + med_key`, for exactly the same reason as in the
notes: two phones setting the same schedule must hit one row. `times` is a comma-separated list of
`HH:MM`, normalised server-side (no duplicates, ascending, at most 8 entries) — so two phones
saving the same times in a different order produce an identical row. `label` holds the medicine's
spelling, because the server composes the notification text and `other:floxal` would yield a
lower-cased name. A schedule with no times at all is stored as `deleted`.

**Time zones are where a feature like this quietly breaks.** The container runs on UTC, and "20:00"
means 20:00 local time — that is 19:00 UTC in winter and 18:00 UTC in summer. No manual arithmetic
on hours and no fixed `+1`: the only source of truth is Node's time-zone database, read through
`Intl.DateTimeFormat` with the configured `timeZone` (`Europe/Warsaw` by default, `APP_TZ` to change
it). `tzOffset(ts)` computes the offset **for a given instant**, and `tzStamp(y, m, d, hh, mm)` goes
from wall clock to a UTC timestamp in two passes — the second corrects an offset computed at the
wrong point on the axis, which matters precisely on the day the clocks change. The day that decides
"has this time already happened today" is **local** as well, not UTC: at 00:30 local it is already
the next day, while in UTC it is still the previous one.

Two days a year are odd by definition and stay that way: on the last Sunday of March the hour
`02:00–02:59` does not exist (the reminder falls at the equivalent instant), and on the last Sunday
of October it happens twice — we take the second occurrence, and the day marker makes sure it does
not ring twice.

**The loop and double firing.** The server checks every 30 s which times are due. Before sending,
it inserts a row into `med_reminder_fires` keyed by (person, medicine, time, local day) with
`ON CONFLICT DO NOTHING`: whoever created that row is the one who sends. The row is in the database,
so it **survives a container restart** — after a restart the same time does not ring a second time
that day.

**No avalanche after downtime.** Only a time from the last **10 minutes** is due; anything older is
skipped. A container that was down for several hours therefore does not fire every missed reminder
at once on start-up. A skipped time gets a row with `fired = 0`, so it reaches the log **once**
rather than on every pass of the loop. With no subscriptions at all, nothing is sent.

**The notification text.** The push carries no payload, so the service worker asks
`POST /api/push/pending` with its own subscription endpoint (`pushManager.getSubscription()`); the
server recognises the device by it, and an unknown endpoint gets neutral text. The response is
`{ title, body, pending, child?, medKey? }`. A single reminder gives `Syrop na kaszel` /
`Przypomnienie na 20:00` (with the child's name appended when there is more than one child), and
several from the same minute are combined into one notification with a list. Only the last 5
minutes count — a push with no pending reminder (a test one, say) or a missing network gives
`Dzienniczek` / `Powiadomienie z Dzienniczka.`, never the text of an hour ago. Tapping it opens the
app straight on that medicine's panel (`?med=`, and a message to an already-open tab rather than a
reload).

## Deployment

The app runs as a **separate compose project**, deliberately not appended to any existing stack, so
that operations on it cannot touch neighbouring containers.

```bash
docker compose up -d --build
```

**The `docker-compose.yml` in the repository is the standalone variant** (port 8080 on the host, no
external network), so that `docker compose up` works for anyone after a fresh clone.

### Behind a reverse proxy

On a server exposed to the internet the app sits behind a reverse proxy (e.g. nginx in a
container): it publishes no host port and only attaches to an existing Docker network, so that the
proxy can see it by name. A template with placeholder network names is in
`docker-compose.proxy.example.yml` — copy it **on the server** as `docker-compose.yml`, replace the
placeholders and add a vhost. Such a copy lives only on the server; deployment copies application
code and never overwrites it, because the standalone version from the repository would unplug the
app from the proxy.

#### Two traps worth knowing

**A subdirectory instead of a subdomain.** A certificate may cover only the main domain. The app
uses relative paths exclusively, so moving it to a subdomain needs no code change — just a new
vhost.

**Upstream through a variable in nginx.** A plain `proxy_pass http://little-diary:8080` means nginx **will
not start** while the container is stopped (`host not found in upstream`). Hence:

```nginx
location ^~ /dzienniczek/ {
    resolver 127.0.0.11 valid=10s ipv6=off;
    set $ld_upstream http://little-diary:8080;
    rewrite ^/dzienniczek/(.*)$ /$1 break;
    proxy_set_header X-Forwarded-For $remote_addr;   # with APP_TRUST_PROXY=1
    proxy_pass $ld_upstream;
}
```

The name is resolved during the request rather than at start-up, so a dead app returns 502 on its
own path instead of taking the whole server down.

**`APP_TRUST_PROXY=1` behind the proxy.** Without it the login rate limit sees only the proxy's
address, so ten wrong passwords from anyone lock everyone out for ten minutes. The template
`docker-compose.proxy.example.yml` sets it; the standalone `docker-compose.yml` deliberately does
not.

### Alternative backend in Go

`server-go/` is a second backend, interchangeable 1:1 with `server/server.js`: the same SQLite
database (tables, columns, `little-diary.db` or the old `sen.db`), the same cookies and tokens, the
same environment variables, the same `/api/*` and the same VAPID keys from `push_keys`, so phones
stay logged in and keep their push subscriptions when an installation switches in either direction.
Both backends pass the same API tests in `tests/api/`. The Node backend remains the default.

It uses the Go standard library plus a single dependency, `modernc.org/sqlite` (pure Go, no cgo).
The image is built `FROM scratch` (about 20 MB instead of about 240 MB), runs as UID 1000 like the `node`
user, so an existing `data/` directory works as is, and runs on a read-only file system (writes
only to `/data` and `/tmp`). The frontend is embedded in the binary at build time; `WEB_DIR`, if
set, takes precedence.

```bash
docker build -f server-go/Dockerfile -t little-diary:go .
docker run --rm -p 8080:8080 -e APP_PASSWORD=test -e APP_SECRET=abc little-diary:go
```

In compose, set `dockerfile: server-go/Dockerfile`. The image has no shell and no Node, so the
health check and the database backup are subcommands of the binary:
`docker exec <container> /little-diary backup /data/backup.db` (`VACUUM INTO`, safe while the app
is running).

### Cache

Code (HTML/JS/CSS) is served with `Cache-Control: no-cache` and an ETag — the browser asks about
freshness on every visit, but an unchanged file is an empty 304. Only icons get a long cache.
Without this, a deployed fix can fail to reach a phone for a day or more.

### Security headers

Every response carries `X-Content-Type-Options: nosniff`, `Referrer-Policy: same-origin`,
`X-Frame-Options: DENY` and a strict Content Security Policy: `default-src 'self'`, no
`'unsafe-inline'` and no `'unsafe-eval'`, `object-src 'none'`, `base-uri 'none'`,
`form-action 'self'`, `frame-ancestors 'none'`. The frontend has no inline scripts, inline styles
or `on*=` attributes, and only talks to its own origin; keep it that way, or the policy has to be
relaxed. A body over 256 KB gets `413` (JSON `{error}`) before the connection is closed.

## Backup

The entire state is one SQLite file:

```bash
sqlite3 data/little-diary.db ".backup backup.db"
```

There is **no** automatic backup — a deliberate decision.

## Built with Claude Code

The app was developed in a pair-programming workflow with Claude Code. `CLAUDE.md` holds the
working rules given to the model — code map, conventions, deployment rules. The design decisions
and the reasoning behind them are documented in this README; commits carry `Co-Authored-By`
trailers.

## License

AGPL-3.0 — see [LICENSE](LICENSE).

In plain words: you may use the app, study it, change it and pass it on. The one real condition
is that the source stays open. If you run a modified version as a service other people reach
over a network, you have to make the source code of **your** version available to those users,
under the same license. That network clause is the point of the AGPL and the difference from the
plain GPL, where you only owe the source to people you hand the program to. For that reason the
app itself carries a "Kod źródłowy" link to this repository in Settings.

The copyright belongs to the author (Szymon Baran), so he is free to grant separate commercial
licenses on request — ask if the AGPL does not fit what you have in mind.
