# Dzienniczek

Dzienniczek dziecka jako PWA. Prywatna apka na dwa telefony — sen, leki i przebieg choroby w jednym miejscu.

Trzy zakładki: **Sen** (przycisk zaśnięcia, licznik, sen nocny/drzemki, sumy dobowe i rozwijana lista 14 dni z pojedynczymi wpisami), **Leki** (podania i odstępy między dawkami tego samego preparatu) oraz **Przebieg Choroby** (objawy jednym tapnięciem, temperatura z wykresem, wspólna oś czasu z lekami i podsumowanie dla pediatry). Karty można ukrywać w ustawieniach pod hamburgerem — per urządzenie. Instaluje się przez „Dodaj do ekranu początkowego" — bez App Store, bez podpisów Apple, bez konta developerskiego.

Apka **zapisuje fakty i odtwarza ustawienia użytkownika — nic więcej**. Nie liczy dawek, nie podpowiada, kiedy wolno podać kolejną, nie interpretuje objawów i nie ostrzega przed niczym — to świadoma decyzja, bo takie podpowiedzi byłyby poradą medyczną. Linie na wykresie temperatury są wyłącznie podziałką, nie progiem alarmowym.

Jedyny wyjątek od „tylko zapisuje” to **przypomnienia o dawce**, a i one niczego nie liczą: dzwonią o godzinach, które użytkownik sam wpisał, i o żadnych innych. Nie są wyliczane z odstępów między dawkami, nie przesuwają się po podaniu leku i nie milkną, gdy dawka już była — apka odtwarza ustawienie, a nie doradza. Treść powiadomienia mówi więc „Przypomnienie na 20:00”, a nigdy „czas podać” czy „pora na dawkę”.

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
events  (id TEXT PK, start INTEGER, finish INTEGER NULL, type TEXT, note TEXT, child TEXT, deleted INTEGER, rev INTEGER)
meds    (id TEXT PK, given INTEGER, kind TEXT, name TEXT, child TEXT, deleted INTEGER, rev INTEGER)
symptoms(id TEXT PK, at INTEGER, kind TEXT, name TEXT, value REAL NULL, note TEXT, child TEXT, deleted INTEGER, rev INTEGER)
```

`finish IS NULL` oznacza sen trwający teraz. `type` to `night` albo `nap`. Usuwanie jest miękkie (`deleted`), bo inaczej skasowany wpis wracałby przy synchronizacji z drugiego telefonu.

W lekach **nazwa jest źródłem prawdy, a `kind` z niej wynika** (`kindFromName`). Dzięki temu przemianowanie wpisu z „Paracetamol" na „Nurofen" samo przestawia go na `other`, bez osobnego przełącznika w formularzu. `kind` służy tylko do szybkich przycisków i kolorów na liście.

W objawach `value` jest wypełnione **tylko dla gorączki** (stopnie C) — reszta to samo „było o tej godzinie”. Oś czasu w zakładce Choroba łączy objawy z lekami, bo w gabinecie liczy się ciąg „39,2 → paracetamol → 38,1”, a nie dwie osobne listy.

### Osoby

Każdy wpis należy do jednej osoby — kolumna `child` z wartością domyślną `main`.

```
children(id TEXT PK, name TEXT, gen TEXT, pos INTEGER, deleted INTEGER, rev INTEGER)
```

`gen` to **dopełniacz** imienia, bo w nagłówku stoi „Dzienniczek Pawła”, a to brzmi jak zdanie, nie jak etykieta. Liczy go klient (`genitive()` w `app.js`) z lokalnych reguł — imienia dziecka nie wysyłamy do żadnego zewnętrznego serwisu. Reguły obsługują spółgłoskę (`Piotr → Piotra`), ruchome „e” (`Paweł → Pawła`, `Marek → Marka`), `-a → -y` (`Anna → Anny`), miękkie `-i` (`Ola → Oli`, `Kasia → Kasi`), `-ia → -ii` (`Maria → Marii`) i odmianę przymiotnikową (`Jerzy → Jerzego`). Trafiają w zdecydowaną większość polskich imion, ale **nie we wszystkie** — dlatego wynik jest zwykłym, edytowalnym polem w formularzu. Dopełniacz wpisany ręcznie przestaje iść za imieniem; wyliczony dalej się przelicza.

Lista osób synchronizuje się jak każda inna tabela. **Wybrana osoba już nie** — to ustawienie urządzenia w `sen.ui`, obok ukrytych kart, żeby każde z rodziców mogło patrzeć na inne dziecko. Usunięcie osoby jest miękkie i nie rusza jej wpisów; ostatniej osoby nie da się usunąć.

Serwer odsyła wpisy **wszystkich** osób, a filtruje je klient (`allEvents()`, `allMeds()`, `allSymptoms()`). Liczniki `rev` są wspólne dla tabeli, więc osobny kursor na osobę znaczyłby przepisanie synchronizacji — przy kilkudziesięciu wpisach na osobę nie ma czego oszczędzać.

Na istniejącej bazie kolumna `child` dochodzi przez `ALTER TABLE` z wartością domyślną, a pierwsza osoba (`main`, imię do uzupełnienia w apce) powstaje sama przy starcie. Żadnej ręcznej migracji.

### Podpowiedzi nazw

Nazwy wpisane ręcznie w „Inne…” (leki i objawy) trafiają do tabeli `suggestions` przez `GET/POST /api/suggestions` i są wspólne dla obu telefonów. Podpowiedzi pojawiają się jako przyciski pod polem nazwy. Literówkę można z nich usunąć krzyżykiem, a zapisane wpisy zostają.

```
suggestions(child TEXT, field TEXT, key TEXT, name TEXT, uses INTEGER, last_used INTEGER, deleted INTEGER)  PK(child, field, key)
```

`child` jest w kluczu od początku, więc każda osoba ma własną listę i podpowiedzi jednej nie przechodzą na drugą. `key` to nazwa po `trim` i małych literach, więc „Nurofen” i „nurofen ” to jeden wpis. Przy założeniu tabeli serwer **jednorazowo** importuje nazwy z istniejącej historii. Nie robi tego przy każdym starcie, bo usunięta literówka by wracała.

Każda tabela ma **własny licznik `rev`**, więc dopisywanie kolejnych rodzajów zapisów nie rusza numeracji już istniejących.

### Notatka o leku

Zalecenie lekarza przypisane do **leku**, nie do dawki — „2×1, 5 ml do oka”. Jedna notatka na parę (osoba, lek), edytowalna, bez historii wersji. Widać ją **wyłącznie** w panelu szczegółów leku; na kafelkach i w podsumowaniu dla pediatry jej nie ma, bo to zapis cudzej decyzji, a nie fakt z przebiegu choroby.

```
med_notes(id TEXT PK, child TEXT, med_key TEXT, note TEXT, deleted INTEGER, rev INTEGER)  UNIQUE(child, med_key)
```

`med_key` to to samo `medKey(m)` co w kliencie: dla presetów sam `kind`, dla reszty `other:` + nazwa małymi literami.

`id` jest **wyliczany** z pary jako `child + '|' + med_key`, a nie losowany na telefonie — i liczy go serwer, ignorując `id` przysłane w żądaniu. Losowy identyfikator znaczyłby, że dwa telefony edytujące tę samą notatkę robią dwa wiersze i jedna z wersji po cichu znika z ekranu. Przy wyliczanym kluczu oba trafiają w ten sam wiersz, a o tym, która wersja zostaje, rozstrzyga serwerowy licznik `rev` — ostatni zapis wygrywa, jak w każdej innej tabeli. Unikalny indeks na parze jest pasem bezpieczeństwa, gdyby `id` kiedyś policzono inaczej.

Pole edycji siedzi w **osobnym panelu**, nie we wnętrzu panelu leku: tamto jest przebudowywane przy każdym renderze (co minutę i po synchronizacji), więc pole wpisane w nie znikałoby w połowie zdania.

### Lista leków i szukanie

„Kiedy ostatnio podawano lek X” to cecha **leku**, a nie zdarzenie w strumieniu — a strumień to jedyne, co pokazywała historia podań. Kafelki obejmują ostatni tydzień, więc antybiotyk sprzed dziesięciu dni wymagał przewinięcia stu kilkudziesięciu wierszy i wejścia w szczegóły. Stąd panel **„Wszystkie leki”** nad historią podań: wszystkie leki osoby, grupowane po `medKey` (dokładnie jak panel szczegółów, więc liczby się zgadzają), posortowane **od ostatnio podanego**. Wiersz niesie kolor leku, nazwę, „ile temu” razem z dokładną datą i liczbę podań słownie — „20 podań”, nie „×20”, bo liczba bez jednostki czytała się jak liczba dni. Tapnięcie otwiera istniejący panel szczegółów, warstwę wyżej (ta sama mechanika stosu co reszta paneli).

Dwa pola szukania — w tym panelu i nad historią podań — dzielą jedną funkcję dopasowania (`pasujeNazwa` / `szukajKey`). Porównanie ignoruje wielkość liter **i polskie znaki**, bo pisząc na telefonie nikt nie sięga po ogonki: `sola` znajduje „Inhalacja solą”. Diakrytyki zdejmuje `normalize('NFD')`, a „ł” osobną podmianą — w Unicode to samodzielna litera bez rozkładu. Filtr historii nie trzyma własnego stanu: źródłem prawdy jest wartość pola, więc `render()` (co minutę i po każdej synchronizacji) go nie czyści. Odstęp „X po poprzedniej dawce” liczy się dalej względem poprzedniej dawki **tego samego leku**, a nie poprzedniego widocznego wiersza — lista do liczenia odstępów zostaje nieprzefiltrowana.

### Czas względny

„Ile temu” ma trzy progi: do doby godziny i minuty, do 5 dni pełne dni, powyżej data z godziną. Bez tego ekran po tygodniu przerwy pokazywał `747h temu`. Tykający zegar w nagłówkach żyje tylko w obrębie doby — dalej ustępuje miejsca dacie ostatniego wpisu. Stuknięcie w podpis z czasem względnym pokazuje dokładną datę w znikającym dymku; kliknięcie jest przechwytywane, żeby nie uruchomiło akcji przycisku pod spodem.

### Ustawienia

Ukrywanie kart siedzi w `localStorage` pod osobnym kluczem `sen.ui` i **nie jest synchronizowane**. To, że jedno z rodziców nie używa karty „Sen”, nie znaczy, że ma zniknąć drugiemu z telefonu. Ukrycie wszystkich kart jest zablokowane.

### Synchronizacja i tryb offline

Jeden endpoint `POST /api/sync` robi wszystko: przyjmuje zmiany i zwraca wszystko, co przyrosło od podanej rewizji.

```json
{ "since": 42, "changes": [], "medsSince": 7, "medsChanges": [], "sympSince": 3, "sympChanges": [],
  "kidsSince": 3, "kidsChanges": [], "medNotesSince": 2, "medNotesChanges": [],
  "medRemindersSince": 1, "medRemindersChanges": [] }
```

Wszystkie rodzaje zapisują się w **jednej transakcji** — odrzucenie jednego wpisu cofa całą paczkę. Inaczej telefon uznałby część kolejki za wysłaną, choć nie trafiła do bazy.

Brak pola w żądaniu znaczy „nic nie przysłałem i nic nie wiem o tej kolekcji”: kursor spada na `0`, lista zmian na pustą. Dzięki temu telefon ze starszą wersją apki działa dokładnie jak dotąd — po prostu bez tej kolekcji — i nie kasuje przy okazji danych, o których nie wie. Tak samo w drugą stronę: klient czyta z odpowiedzi tylko te pola, które faktycznie przyszły.

Kliknięcie **najpierw** zapisuje się w `localStorage` i trafia do kolejki `pending`, a dopiero potem leci na serwer. W pokoju dziecka bywa słaby zasięg, a moment zaśnięcia to jedyna rzecz, której nie da się odtworzyć później. Po powrocie sieci kolejka sama się opróżnia. Odpytywanie co 15 s i przy każdym powrocie na ekran.

Kolejność zmian rozstrzyga serwerowy licznik `rev`, nie zegar telefonu — dwa telefony z rozjechanym czasem nie mają jak się pobić.

### Uwierzytelnianie

Jedno wspólne hasło z `.env`, wymieniane na podpisane HMAC-iem cookie ważne 400 dni. Długi termin jest celowy: logowanie o 3 w nocy byłoby gorsze niż długo żyjący token na prywatnej apce.

Endpoint logowania ma limit 10 nieudanych prób na IP w 10 minut — to on, a nie długość hasła, realnie chroni przed zgadywaniem.

### Powiadomienia push

Serwer umie obudzić przeglądarkę, a service worker pokazuje z tego powiadomienie. Na tym fundamencie stoją **przypomnienia o dawce** (osobna sekcja niżej).

**VAPID bez biblioteki.** Apka ma zero zależności npm, a VAPID to w całości JWT podpisany ES256 na krzywej P-256, czyli `node:crypto` i dwie linijki base64url — `web-push` nie wniósłby tu nic poza zależnością. Do każdego żądania idzie nagłówek `Authorization: vapid t=<JWT>, k=<klucz publiczny>`; `aud` to origin endpointu subskrypcji, `exp` jest 12 h do przodu (limit specyfikacji to 24 h), a `sub` to **adres instancji apki, a nie e-mail** — usługa push dostaje ten nagłówek przy każdym powiadomieniu i adres rodzica nie ma czego tam szukać. Adres bierze się ze zmiennej `APP_URL`; gdy jej nie ma, serwer wstawia adres repozytorium projektu — specyfikacja wymaga tu jedynie poprawnego `https:` albo `mailto:` URI, więc push działa, tylko nie wskazuje na konkretną instalację.

Jedna pułapka warta zapamiętania: `crypto.sign` dla ECDSA domyślnie zwraca podpis w **DER** (~71 bajtów), a JWS wymaga postaci surowej `r||s` (64 bajty). Bez `dsaEncoding: 'ieee-p1363'` podpis jest matematycznie poprawny, ale FCM odrzuca go z `403 invalid JWT provided` — i nie widać tego nigdzie poza logiem serwera.

**Gdzie mieszka klucz prywatny.** Jeśli są zmienne `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY`, serwer bierze je. Jeśli nie — generuje parę **raz** i zapisuje w tabeli `push_keys` w bazie, czyli w wolumenie `data/`, poza repozytorium. Para musi przeżyć restart kontenera, bo przeglądarka wiąże subskrypcję z kluczem publicznym z chwili zapisu: inny klucz po restarcie = wszystkie telefony przestają odbierać. Zapis w bazie wybrano zamiast wymuszania `.env`, bo na serwerze nie ma gita ani wygodnej edycji konfiguracji, a ręczne wklejenie kluczy przy pierwszym wdrożeniu to dokładnie ten krok, o którym się zapomina. Klucz prywatny nie wychodzi żadnym endpointem i nie ma go w `public/`; klucz **publiczny** klient pobiera z `GET /api/push/key` — na sztywno zaszyty być nie może, bo produkcja ma inny niż środowisko lokalne.

**Push bez treści — świadomie.** Powiadomienie z treścią trzeba zaszyfrować aes128gcm (ECDH z kluczem `p256dh` urządzenia plus HKDF z `auth`): ~150 linii drobiazgowej kryptografii, w której błąd nie wywala się głośno, tylko po cichu zamienia powiadomienia w nic. Wysyłamy więc sam sygnał, a service worker dopyta serwer o szczegóły zwykłym `fetch` do `/api`, już po zalogowanej sesji. Klucze `p256dh` i `auth` mimo to zapisujemy — bez nich dołożenie treści w przyszłości znaczyłoby ponowną subskrypcję na każdym urządzeniu.

**Subskrypcja jest per urządzenie i per przeglądarka**, nie per konto. Przeglądarka wiąże ją z instalacją service workera, więc włączenie powiadomień na telefonie nie włącza ich na laptopie — i odwrotnie. Dlatego stanem przełącznika w Ustawieniach jest to, co zwróci `pushManager.getSubscription()`, a nie nic z `sen.ui` ani z synchronizacji; serwer trzyma w `push_subs` listę adresów urządzeń, bez klucza osoby. Zgody pytamy wyłącznie z kliknięcia w przełącznik: bez gestu użytkownika przeglądarki odrzucają `requestPermission()`, a raz odmówionej zgody nie da się już poprosić z kodu — wtedy apka mówi wprost, że trzeba ją odblokować w ustawieniach przeglądarki.

Odpowiedź `404` lub `410` z usługi push znaczy martwą subskrypcję (apka odinstalowana, zgoda odwołana) — wiersz jest wtedy kasowany z bazy. Każdy inny błąd tylko ląduje w logu: chwilowa awaria FCM nie może kasować działających subskrypcji.

Dwie nowe tabele, obie zakładane przez `CREATE TABLE IF NOT EXISTS` — istniejących nie ruszamy:

```
push_keys(id TEXT PK, public_key TEXT, private_key TEXT, created INTEGER)
push_subs(endpoint TEXT PK, p256dh TEXT, auth TEXT, created INTEGER)
```

Adres endpointu jest unikalny per urządzenie i przeglądarka, więc jest kluczem głównym: ponowny zapis tej samej subskrypcji aktualizuje wiersz zamiast robić duplikat.

Endpointy (autoryzacja ciasteczkiem, tak jak reszta `/api`): `GET /api/push/key`, `POST /api/push/subscribe`, `POST /api/push/unsubscribe`, `POST /api/push/test`, `POST /api/push/pending`.

### Przypomnienia o dawce

Przypomnienie to **stałe godziny w ciągu doby** dla danego leku — „8:00 i 20:00”. Nie odstęp od ostatniej dawki, nie jednorazowa data. Należy do pary (osoba, lek) i jest identyfikowane tym samym `medKey` co notatka. Godziny ustawia się w panelu szczegółów leku, obok notatki; pole godziny siedzi w **osobnym panelu**, bo wnętrze panelu leku jest przebudowywane przy każdym renderze.

**Przypomnienie dzwoni o ustalonej porze niezależnie od tego, kiedy była ostatnia dawka.** Nie jest tłumione po podaniu leku, nie przesuwa się i nie liczy odstępów — to byłaby logika dawkowania, której ta apka świadomie nie ma. Gdyby przypomnienie milczało, bo „dawka już była”, apka zaczęłaby rozstrzygać, czy wolno podać kolejną. Nie rozstrzyga.

**Przypomnienia się synchronizują** — to dane o leczeniu dziecka, a nie ustawienie urządzenia, więc dzwonią na **wszystkie** zapisane subskrypcje. Same powiadomienia zostają per urządzenie: godziny można ustawić na telefonie, który powiadomień nie ma włączonych, i zadzwonią tam, gdzie są włączone (panel mówi to jednym zdaniem i nie blokuje ustawiania).

```
med_reminders(id TEXT PK, child TEXT, med_key TEXT, label TEXT, times TEXT, enabled INTEGER, deleted INTEGER, rev INTEGER)  UNIQUE(child, med_key)
med_reminder_fires(id TEXT PK, day TEXT, at TEXT, child TEXT, med_key TEXT, label TEXT, fired INTEGER)
```

`id` jest **wyliczany** z pary jako `child + '|' + med_key`, dokładnie z tego samego powodu co w notatkach: dwa telefony ustawiające ten sam harmonogram mają trafić w jeden wiersz. `times` to lista `HH:MM` po przecinku, normalizowana po stronie serwera (bez duplikatów, rosnąco, najwyżej 8 pozycji) — więc dwa telefony zapisujące te same godziny w innej kolejności dają identyczny wiersz. `label` trzyma pisownię nazwy leku, bo treść powiadomienia składa serwer, a z `other:floxal` wyszłaby nazwa małymi literami. Harmonogram bez ani jednej godziny jest zapisywany jako `deleted`.

**Strefa czasowa to miejsce, w którym taka funkcja cicho się psuje.** Kontener chodzi na UTC, a „20:00” znaczy 20:00 czasu polskiego — czyli 19:00 UTC zimą i 18:00 UTC latem. Żadnej ręcznej arytmetyki na godzinach i żadnego stałego `+1`: jedynym źródłem prawdy jest baza stref czasowych w Node, czytana przez `Intl.DateTimeFormat` z `timeZone: 'Europe/Warsaw'`. `tzOffset(ts)` liczy przesunięcie **dla danej chwili**, a `tzStamp(y, m, d, hh, mm)` idzie ze ściany zegara na znacznik UTC w dwóch przebiegach — drugi poprawia przesunięcie policzone w złym punkcie osi, co ma znaczenie właśnie w dniu zmiany czasu. Dzień, od którego zależy „czy ta godzina już była dzisiaj”, jest też **lokalny**, nie UTC: o 00:30 czasu polskiego trwa już następny dzień, choć w UTC jeszcze poprzedni.

Dwa dni w roku są nietypowe z definicji i tak zostają: w ostatnią niedzielę marca godzina `02:00–02:59` nie istnieje (przypomnienie wypada o równoważnej chwili), a w ostatnią niedzielę października wypada dwa razy — bierzemy drugie wystąpienie, a znacznik dnia pilnuje, żeby nie zadzwoniło dwukrotnie.

**Pętla i podwójne odpalenie.** Serwer sprawdza co 30 s, które godziny są wymagalne. Przed wysłaniem zakłada wiersz w `med_reminder_fires` na kluczu `(osoba, lek, godzina, dzień lokalny)` przez `ON CONFLICT DO NOTHING`: wysyła ten, kto ten wiersz założył. Wiersz siedzi w bazie, więc **przeżywa restart kontenera** — po restarcie ta sama godzina nie dzwoni drugi raz tego samego dnia.

**Brak lawiny po przestoju.** Wymagalna jest tylko godzina z ostatnich **10 minut**; starsza zostaje pominięta. Kontener wyłączony na kilka godzin nie wysyła więc po starcie wszystkich zaległych przypomnień naraz. Pominięta godzina dostaje wiersz z `fired = 0`, więc trafia do logu **raz**, a nie przy każdym przebiegu pętli. Gdy nie ma ani jednej subskrypcji, nic nie leci.

**Treść powiadomienia.** Push jest bez treści, więc service worker dopytuje `POST /api/push/pending` z własnym adresem subskrypcji (`pushManager.getSubscription()`); serwer po nim rozpoznaje urządzenie, a nieznany adres dostaje tekst neutralny. Odpowiedź to `{ title, body, pending, child?, medKey? }`. Jedno przypomnienie daje `Floxal` / `Przypomnienie na 20:00` (z imieniem po kropce, gdy dzieci jest więcej niż jedno), kilka z tej samej minuty składa się w jedno powiadomienie z listą. Liczy się tylko ostatnie 5 minut — push bez czekającego przypomnienia (np. testowy) albo brak sieci daje `Dzienniczek` / `Powiadomienie z Dzienniczka.`, nigdy treść sprzed godziny. Kliknięcie otwiera apkę od razu na panelu tego leku (`?med=`, a przy już otwartym oknie wiadomość do karty, żeby jej nie przeładować).

## Uruchomienie lokalnie

```bash
cp .env.example .env    # uzupełnij APP_PASSWORD i APP_SECRET
docker compose up -d --build
```

Compose publikuje port **8080** na hoście, więc apka jest od razu na `http://localhost:8080/`. Inny port ustawia `APP_PORT` w `.env`. Bez compose:

```bash
docker run --rm -p 8080:8080 -e APP_PASSWORD=test -e APP_SECRET=abc $(docker build -q .)
```

Uwaga: cookie ma flagę `Secure`, więc apka działa tylko po HTTPS albo na `localhost`.

Regeneracja ikon po zmianie kolorów:

```bash
node tools/gen-icons.js
```

## Wdrożenie

Apka stoi jako **osobny projekt compose**, celowo nie dopisany do żadnego istniejącego stacka — żeby operacje na niej nie mogły dotknąć sąsiednich kontenerów. Na serwerze wystawionym w internecie siedzi za reverse proxy (np. nginx w kontenerze): nie publikuje portu na hoście, a podpina się tylko do istniejącej sieci Dockera, by proxy widziało ją po nazwie.

```bash
docker compose up -d --build
```

**`docker-compose.yml` z repozytorium jest wersją samodzielną** (port 8080 na hoście, bez zewnętrznej sieci), żeby `docker compose up` działał u każdego po świeżym klonie. Instancja za proxy trzyma **własną, lokalną kopię** tego pliku i wdrożenie — kopiowanie plików kodu — **nigdy jej nie nadpisuje**; skopiowanie tam wersji z repozytorium odpięłoby apkę od reverse proxy. Wzór wariantu za proxy, z placeholderami nazw sieci, leży w `docker-compose.proxy.example.yml`.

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
