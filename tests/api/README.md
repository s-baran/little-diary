# Testy zgodności API

Umowa między frontendem (`web/`) a backendem. Testy widzą backend wyłącznie
z zewnątrz, przez HTTP, tak jak przeglądarka i service worker. Ten sam zestaw
ma przechodzić na backendzie w Node (`server/server.js`) i na backendzie w Go
(`server-go/`), dzięki czemu oba są wymienne: ta sama baza, ciasteczka, klucze
VAPID i kształt odpowiedzi.

Zero zależności: `node:test`, `node:assert`, `fetch`, `node:child_process`,
`node:crypto`. Bez npm.

## Uruchomienie

Potrzebny Node 24 (`node:sqlite` w backendzie i w teście prawdziwej bazy).
Lokalny Node bywa za stary, więc najprościej w kontenerze (Git Bash):

```bash
MSYS_NO_PATHCONV=1 docker run --rm -v "$(pwd -W):/w" -w /w node:24-alpine \
  node --test "tests/api/*.test.js"
```

Testy nie potrzebują portów hosta: harness sam uruchamia backend jako proces
potomny, na wolnym porcie i ze świeżym katalogiem danych (`fs.mkdtempSync`),
czeka na `/api/health`, a po teście zabija proces i usuwa katalog.

### Zmienne

| Zmienna | Domyślnie | Znaczenie |
|---|---|---|
| `LD_SERVER_CMD` | `node server/server.js` | Polecenie uruchamiające backend, z katalogu repo. Dzielone po spacjach (ścieżki ze spacjami nieobsługiwane). |
| `LD_TEST_DB` | puste | Plik prawdziwej bazy do testu `realdb.test.js`. Bez zmiennej test jest pomijany. |

Backend dostaje od harnessu: `PORT`, `DATA_DIR`, `WEB_DIR=<repo>/web`,
`APP_PASSWORD`, `APP_SECRET`, `NODE_EXTRA_CA_CERTS` i `SSL_CERT_FILE`
(certyfikat fałszywej usługi push), plus zmienne zależne od testu
(`APP_LOGIN_URL`, `APP_ACCOUNT_URL`, `APP_TZ`, `APP_URL`, `VAPID_*`).

### Backend w Go

```bash
go build -o /tmp/ld ./server-go && LD_SERVER_CMD=/tmp/ld node --test "tests/api/*.test.js"
```

Backend w Go musi czytać `WEB_DIR` (albo mieć frontend wbudowany) i ufać
certyfikatom z `SSL_CERT_FILE` (domyślne zachowanie `crypto/x509` na Linuksie).

### Prawdziwa baza

```bash
MSYS_NO_PATHCONV=1 docker run --rm -v "$(pwd -W):/w" -v "<katalog z kopią>:/db:ro" -w /w \
  -e LD_TEST_DB=/db/sen.db node:24-alpine node --test tests/api/realdb.test.js
```

Test kopiuje plik (z `-wal`/`-shm`, jeśli są) do katalogu tymczasowego pod
nazwą, której użyje backend (`sen.db` albo `little-diary.db`), liczy wiersze,
loguje się, robi pełny sync, porównuje długości list z liczbą wierszy
i sprawdza, że klucz VAPID z `/api/push/key` to ten z tabeli `push_keys`.
Oryginał nie jest otwierany do zapisu. Bazy nie pobieramy z serwera
produkcyjnego w ramach testów — plik dostarcza człowiek.

## Co pokrywa

| Plik | Zakres |
|---|---|
| `static.test.js` | `/api/health`, pliki z `web/`: typy MIME, treść, `Cache-Control`, `ETag`/304, `HEAD`, 404, 4xx dla POST, brak path traversal. |
| `auth.test.js` | Logowanie, flagi ciasteczka `ld_auth`, format tokenu (`wygaśnięcie.HMAC-SHA256(APP_SECRET)`), stare `sen_auth`, odrzucanie złych/wygasłych tokenów, wylogowanie (kasuje oba ciasteczka), trwałość po restarcie i unieważnienie zmianą `APP_SECRET`, limit 10 prób na IP (`X-Forwarded-For`), odmowa startu bez `APP_PASSWORD`/`APP_SECRET`. |
| `external-urls.test.js` | `loginUrl` w 401 i w wylogowaniu przy `APP_LOGIN_URL`, `accountUrl` w sync przy `APP_ACCOUNT_URL`, odrzucanie `//…`, `/\…`, `javascript:`, `http:`, ścieżek względnych. |
| `sync.test.js` | Kształt odpowiedzi, osoba `main` na świeżej bazie, `events`, `meds`, `symptoms`, `kids`, `medNotes` (id liczone przez serwer), `medReminders` (normalizacja godzin, limit 8, `enabled`, pusta lista = usunięte), kursory `*Since`, konflikt (ostatni zapis wygrywa), klucz `child`, nagrobki `deleted`, walidacja i atomowość paczki, limit 500 zmian, trwałość po restarcie. |
| `suggestions.test.js` | `GET`/`POST /api/suggestions`: kształt, kolejność, scalanie wielkości liter, usuwanie, osobne listy osób, walidacja. |
| `push.test.js` | `/api/push/key` (65-bajtowy P-256, trwały po restarcie, pierwszeństwo `VAPID_*` ze zmiennych), zapis/usuwanie subskrypcji, push testowy do fałszywej usługi: `Authorization: vapid t=…, k=…` z weryfikacją podpisu JWT (`aud`, `exp`, `sub` = `APP_URL`), `TTL`, puste ciało; 410 kasuje subskrypcję, 500 nie; walidacja subskrypcji; neutralna treść z `/api/push/pending`. |
| `reminders.test.js` | Harmonogram: przypomnienie na bieżącą minutę dzwoni po restarcie, wyłączone i ustawione w innej strefie nie dzwonią, `/api/push/pending` zwraca treść tylko znanemu urządzeniu, brak podwójnego dzwonka po restarcie. Trzy warianty strefy: domyślna `Europe/Warsaw`, `APP_TZ=Asia/Kolkata`, nieznana `APP_TZ` (odwrót do domyślnej). |
| `errors.test.js` | Zły JSON (400 + `error`), inny `Content-Type` (bez 5xx), brak ciała, za duże ciało (odrzucone, nic nie zapisane, serwer żyje), nieznana ścieżka `/api/…` (401 bez sesji, 404 JSON z sesją), zepsute kodowanie procentowe, brak klucza prywatnego w odpowiedziach. |
| `realdb.test.js` | Kopia prawdziwej bazy (patrz wyżej). |

Fałszywa usługa push działa po **https** na `127.0.0.1`, bo backend przyjmuje
tylko endpointy `https:`. Certyfikat i klucz w `fixtures/` są wyłącznie
testowe (samopodpisane, ważne 100 lat) i niczego nie chronią.

## Czego świadomie nie pokrywa

- **Dokładnych komunikatów błędów** i kolejności kluczy JSON — Go może je mieć
  inne; sprawdzamy statusy, typy i wartości, na których polega `web/app.js`.
- **Akceptacji innego `Content-Type` niż JSON** — Node go ignoruje, Go może
  odrzucać 4xx; klient zawsze wysyła `application/json`.
- **Statusu przy za dużym ciele** — Node zrywa połączenie, Go może dać 413;
  oba są w porządku.
- **Okna nadrabiania (10 min) i okna `pending` (5 min), sprzątania starych
  znaczników, zmiany czasu w marcu/październiku** — wymagałyby przestawiania
  zegara albo haków testowych w serwerze, których celowo nie ma.
- **Imienia dziecka w treści powiadomienia** przy kilku osobach i składania
  kilku przypomnień w jedno — treść jest po polsku i może się różnić
  sformułowaniem.
- **Prawdziwego szyfrowania push i usług FCM/Mozilla** — push jest bez treści,
  a testy nie wychodzą do sieci.
- **Wygasania limitu prób po 10 minutach** — zbyt długie czekanie.
- **Nagłówków bezpieczeństwa (CSP, `X-Content-Type-Options` itp.)** — backend
  w Node ich dziś nie ustawia, więc nie ma czego utrwalać.
