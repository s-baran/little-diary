# Sen

Rejestr snu dziecka jako PWA. Prywatna apka na dwa telefony — mocno uproszczony Napper.

Jeden duży przycisk **Zasnęło / Obudziło się**, licznik na żywo, podział na sen nocny i drzemki, sumy dobowe i historia 14 dni. Osobna zakładka **Leki** rejestruje podania (paracetamol / ibuprom / dowolna nazwa) wraz z czasem od ostatniej dawki. Instaluje się przez „Dodaj do ekranu początkowego" — bez App Store, bez podpisów Apple, bez konta developerskiego.

Apka **tylko zapisuje fakty**. Nie liczy dawek, nie podpowiada, kiedy wolno podać kolejną, i nie ostrzega przed niczym — to świadoma decyzja, bo takie podpowiedzi byłyby poradą medyczną.

## Dlaczego PWA, a nie apka natywna

Zakres funkcji to lista zdarzeń z timestampami i licznik — nic tu nie potrzebuje natywnych API. PWA daje pełny ekran, własną ikonę i działanie offline, a przy tym omija cały łańcuch: macOS do buildu, podpisy, 7-dniowe wygasanie profili deweloperskich, sideloading. Aktualizacja to deploy na serwer, nie ponowna instalacja na każdym telefonie.

## Architektura

```
przeglądarka (PWA)  ──HTTPS──>  nginx  ──>  kontener sen  ──>  SQLite
   localStorage                                Node 24
   + service worker                         (bez zależności npm)
```

- **Backend**: jeden plik `server.js`. Zero zależności z npm — SQLite pochodzi z modułu `node:sqlite` wbudowanego w Node 24.
- **Frontend**: czysty JS, bez frameworka i bez build stepu. `public/` jest serwowane jak leży.
- **Ikony**: generowane skryptem `tools/gen-icons.js` (własny writer PNG na `zlib`), żeby nie trzymać binariów bez źródła.

### Model danych

Dwie tabele, bo to dwa różne kształty zdarzenia — sen jest przedziałem, lek punktem w czasie:

```
events(id TEXT PK, start INTEGER, finish INTEGER NULL, type TEXT, note TEXT, deleted INTEGER, rev INTEGER)
meds  (id TEXT PK, given INTEGER, kind TEXT, name TEXT, deleted INTEGER, rev INTEGER)
```

`finish IS NULL` oznacza sen trwający teraz. `type` to `night` albo `nap`. Usuwanie jest miękkie (`deleted`), bo inaczej skasowany wpis wracałby przy synchronizacji z drugiego telefonu.

W lekach **nazwa jest źródłem prawdy, a `kind` z niej wynika** (`kindFromName`). Dzięki temu przemianowanie wpisu z „Paracetamol" na „Nurofen" samo przestawia go na `other`, bez osobnego przełącznika w formularzu. `kind` służy tylko do szybkich przycisków i kolorów na liście.

Każda tabela ma **własny licznik `rev`**, więc dopisanie leków nie ruszyło numeracji istniejących zapisów snu.

### Synchronizacja i tryb offline

Jeden endpoint `POST /api/sync` robi wszystko: przyjmuje zmiany i zwraca wszystko, co przyrosło od podanej rewizji.

```json
{ "since": 42, "changes": [ /* sen */ ], "medsSince": 7, "medsChanges": [ /* leki */ ] }
```

Sen i leki zapisują się w **jednej transakcji** — odrzucenie jednego wpisu cofa całą paczkę. Inaczej telefon uznałby część kolejki za wysłaną, choć nie trafiła do bazy.

Kliknięcie **najpierw** zapisuje się w `localStorage` i trafia do kolejki `pending`, a dopiero potem leci na serwer. W pokoju dziecka bywa słaby zasięg, a moment zaśnięcia to jedyna rzecz, której nie da się odtworzyć później. Po powrocie sieci kolejka sama się opróżnia. Odpytywanie co 15 s i przy każdym powrocie na ekran.

Kolejność zmian rozstrzyga serwerowy licznik `rev`, nie zegar telefonu — dwa telefony z rozjechanym czasem nie mają jak się pobić.

### Uwierzytelnianie

Jedno wspólne hasło z `.env`, wymieniane na podpisane HMAC-iem cookie ważne 400 dni. Długi termin jest celowy: logowanie o 3 w nocy byłoby gorsze niż długo żyjący token na prywatnej apce.

Endpoint logowania ma limit 10 nieudanych prób na IP w 10 minut — to on, a nie długość hasła, realnie chroni przed zgadywaniem.

## Uruchomienie lokalnie

```bash
cp .env.example .env    # uzupełnij APP_PASSWORD i APP_SECRET
docker compose up -d --build
```

Domyślnie kontener nie wystawia portu na hosta (ruch idzie przez nginx). Do testów lokalnych:

```bash
docker run --rm -p 8080:8080 -e APP_PASSWORD=test -e APP_SECRET=abc $(docker build -q .)
```

Uwaga: cookie ma flagę `Secure`, więc apka działa tylko po HTTPS albo na `localhost`.

Regeneracja ikon po zmianie kolorów:

```bash
node tools/gen-icons.js
```

## Wdrożenie

Stoi pod `example.com/sen/` jako **osobny projekt compose** w `/srv/sen/`, celowo nie dopisany do istniejącego stacka — żeby operacje na tej apce nie mogły dotknąć sąsiednich kontenerów. Podpina się jedynie do istniejącej sieci Dockera, by nginx widział ją po nazwie.

```bash
docker compose up -d --build
```

### Dwie pułapki, które warto znać

**Podkatalog zamiast subdomeny.** Certyfikat pokrywa tylko domenę główną. Apka używa wyłącznie ścieżek względnych, więc przeniesienie na subdomenę nie wymaga zmian w kodzie — wystarczy nowy vhost.

**Upstream przez zmienną w nginx.** Zwykłe `proxy_pass http://sen:8080` sprawia, że nginx **nie wstanie**, gdy kontener jest zatrzymany (`host not found in upstream`). Dlatego:

```nginx
location ^~ /sen/ {
    resolver 127.0.0.11 valid=10s ipv6=off;
    set $sen_upstream http://sen:8080;
    rewrite ^/sen/(.*)$ /$1 break;
    proxy_pass $sen_upstream;
}
```

Nazwa rozwiązywana w trakcie żądania, a nie przy starcie — padnięta apka daje 502 tylko na swojej ścieżce, zamiast kłaść cały serwer.

### Cache

Kod (HTML/JS/CSS) idzie z `Cache-Control: no-cache` i ETagiem — przeglądarka pyta o świeżość przy każdym wejściu, ale niezmieniony plik to puste 304. Długi cache dostają tylko ikony. Bez tego wdrożona poprawka potrafi nie dotrzeć na telefon nawet przez dobę.

## Kopia zapasowa

Cały stan to jeden plik SQLite:

```bash
sqlite3 data/sen.db ".backup kopia.db"
```

Automatycznego backupu **nie ma** — świadoma decyzja.
