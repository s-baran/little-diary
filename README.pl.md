# Dzienniczek

**Dzienniczek dziecka — sen, leki i przebieg choroby — jako PWA.**

*English version: [README.md](README.md)*

Prywatna apka na dwa telefony. Powstała do sytuacji, od której wzięła nazwę: chore dziecko, dwoje
rodziców zmieniających się w nocy i pytanie „o której dokładnie dostała ostatnio syrop?” zadawane
o 3 w nocy, jedną wolną ręką. Wszystko jest o jedno tapnięcie, nic nie wymaga pisania, a żaden
wpis nie ginie przez to, że w pokoju dziecka nie było zasięgu.

Trzy zakładki: **Sen** (przycisk zaśnięcia, licznik, sen nocny/drzemki, sumy dobowe i rozwijana
lista 14 dni z pojedynczymi wpisami), **Leki** (podania i odstępy między dawkami tego samego
preparatu) oraz **Przebieg Choroby** (objawy jednym tapnięciem, temperatura z wykresem, wspólna oś
czasu z lekami i podsumowanie dla pediatry). Karty można ukrywać w ustawieniach pod hamburgerem —
per urządzenie. Instaluje się przez „Dodaj do ekranu początkowego" — bez App Store, bez podpisów
Apple, bez konta developerskiego.

## Czego ta apka świadomie nie robi

Apka **zapisuje fakty i odtwarza ustawienia użytkownika — nic więcej**. Nie liczy dawek, nie
podpowiada, kiedy wolno podać kolejną, nie interpretuje objawów i nie ostrzega przed niczym — to
świadoma decyzja, bo takie podpowiedzi byłyby poradą medyczną. Linie na wykresie temperatury są
wyłącznie podziałką, nie progiem alarmowym.

Jedyny wyjątek od „tylko zapisuje” to **przypomnienia o dawce**, a i one niczego nie liczą: dzwonią
o godzinach, które użytkownik sam wpisał, i o żadnych innych. Nie są wyliczane z odstępów między
dawkami, nie przesuwają się po podaniu leku i nie milkną, gdy dawka już była — apka odtwarza
ustawienie, a nie doradza. Treść powiadomienia mówi więc „Przypomnienie na 20:00”, a nigdy „czas
podać” czy „pora na dawkę”.

> **To nie jest wyrób medyczny.** To prywatny notatnik. Nie jest wyrobem medycznym, nie udziela
> porad, nie liczy dawek i nie interpretuje objawów. Nic z jego zawartości nie może być podstawą
> decyzji o leczeniu. Pytaj lekarza albo farmaceuty.

## Zrzuty ekranu

| | |
|---|---|
| ![Zakładka Sen](docs/screenshots/01-sen.png) | ![Zakładka Leki](docs/screenshots/02-leki.png) |
| **Sen.** Czas od ostatniego obudzenia, jeden duży przycisk „Zasnęło”, szybkie korekty („obudziło się wcześniej? −5 / −15 / −30 min”), sumy dobowe i lista dni z paskami snu. | **Leki.** Czas od ostatniego podania czegokolwiek, dalej kafelek na preparat z „ile temu”, pod spodem historia podań i pole filtrowania. Każdy lek ma własny pasek koloru. |

| | |
|---|---|
| ![Wykres temperatury](docs/screenshots/03-choroba-wykres-temperatury.png) | ![Panel leku](docs/screenshots/04-panel-leku.png) |
| **Choroba z wykresem temperatury.** Objawy to kafelki na jedno tapnięcie z informacją, kiedy ostatnio były. Wykres rysuje każdy pomiar na prawdziwej osi dni, interpolacją monotoniczną i z linią przerwaną na lukach (patrz *Wykres temperatury*). Niżej wspólna oś czasu objawów i leków oraz tryb „Dla lekarza”. | **Panel leku.** Dzień kuracji, liczba podań, średni odstęp, czas od ostatniego, zalecenie lekarza dla tego leku i godziny przypomnień. |

![Wszystkie leki](docs/screenshots/05-wszystkie-leki.png)

**Wszystkie leki.** Każdy preparat kiedykolwiek podany tej osobie, grupowany dokładnie tak jak w
panelu szczegółów, posortowany od ostatnio podanego, z liczbą podań słownie („6 podań”, nie „×6”).
To jest odpowiedź na „kiedy ostatnio dostała antybiotyk?”, gdy odpowiedź leży dziesięć dni wstecz,
a strumień podań znaczyłby przewinięcie stu wierszy.

## Uruchomienie lokalne

```bash
git clone https://github.com/s-baran/little-diary.git
cd little-diary
cp .env.example .env     # uzupełnij APP_PASSWORD i APP_SECRET
docker compose up -d --build
```

Apka stoi wtedy na `http://localhost:8080/`. Logujesz się hasłem z `APP_PASSWORD`. Inny port na
hoście ustawia `APP_PORT` w `.env`.

Uwaga: cookie ma flagę `Secure`, więc apka działa po HTTPS albo na `localhost` — nie po zwykłym
HTTP na adresie w sieci lokalnej.

### Dane demonstracyjne

Świeża instalacja pokazuje puste karty. `tools/seed-demo.js` wypełnia bazę **wymyślonymi** wpisami
— dwoje dzieci (Ola i Kuba), około tygodnia snu, podań i objawów, krzywa temperatury, jedna notatka
lekarska i jeden harmonogram przypomnień. Skrypt nigdy nie kopiuje niczyjej prawdziwej historii,
generuje wszystko od zera i zawsze względem chwili uruchomienia:

```bash
docker compose run --rm -v "$PWD/tools:/app/tools" little-diary node tools/seed-demo.js
```

(Katalog `tools` nie jest w obrazie, stąd podmontowanie go z repozytorium.) Skrypt odmawia ruszania
bazy, która ma już wpisy; `--force` nadpisuje mimo to. Bez compose, na gotowym obrazie i własnym
katalogu danych:

```bash
docker run --rm -v "$PWD/tools:/app/tools" -v "$PWD/data:/data" \
  -e APP_PASSWORD=x -e APP_SECRET=x little-diary:latest node tools/seed-demo.js
```

Żeby zacząć od zera: zatrzymaj kontener i skasuj `data/little-diary.db`.

### Bez compose

```bash
docker run --rm -p 8080:8080 -e APP_PASSWORD=test -e APP_SECRET=abc $(docker build -q -f server/Dockerfile .)
```

### Regeneracja ikon

```bash
node tools/gen-icons.js
```

## Konfiguracja

Cała siedzi w `.env` (kopia `.env.example`). `.env` nie trafia do repozytorium.

| Zmienna | Domyślnie | Do czego |
|---|---|---|
| `APP_PASSWORD` | — (wymagane) | Wspólne hasło do apki. Wpisywane raz na urządzenie, potem cookie trzyma 400 dni. |
| `APP_SECRET` | — (wymagane) | Klucz do podpisywania cookie (`openssl rand -hex 32`). Zmiana wylogowuje wszystkie urządzenia. |
| `APP_PORT` | `8080` | Port na hoście publikowany przez `docker-compose.yml`. Kontener zawsze nasłuchuje na 8080. |
| `APP_URL` | adres repozytorium | Adres tej instancji. Idzie w pole `sub` nagłówka VAPID — patrz *Powiadomienia push*. Musi być poprawnym `https:` albo `mailto:` URI i świadomie nie jest e-mailem rodzica. |
| `APP_TZ` | `Europe/Warsaw` | Strefa czasowa (IANA), w której liczone są godziny przypomnień o dawce. Nieznana nazwa daje ostrzeżenie w logu i odwrót do `Europe/Warsaw`, żeby harmonogram nie rozjechał się po cichu. |
| `APP_LOGIN_URL` | puste | Opcjonalna zewnętrzna strona logowania (panel kont, Authelia…). Ścieżka zaczynająca się od `/` albo URL `https:`; cokolwiek innego daje ostrzeżenie w logu i jest ignorowane. Patrz *Uwierzytelnianie*. |
| `APP_ACCOUNT_URL` | puste | Opcjonalna zewnętrzna strona konta (zmiana hasła itp.), pokazywana w Ustawieniach jako link „Konto i hasło”. Format i walidacja jak w `APP_LOGIN_URL`. |
| `APP_TRUST_PROXY` | wyłączone | `1` = adres klienta do limitu prób logowania z `X-Real-IP`, a bez niego z ostatniego adresu `X-Forwarded-For` (dopisanego przez proxy). Włącz **tylko za reverse proxy**, które samo ustawia te nagłówki; bez proxy każdy może je podrobić i obejść limit, więc domyślnie liczy się adres połączenia. Patrz *Uwierzytelnianie*. |
| `WEB_DIR` | `public/` obok `server.js` | Katalog z plikami frontendu. W kontenerze niepotrzebny (obraz trzyma je w `/app/public`); przydaje się przy uruchamianiu `server/server.js` prosto z repozytorium, np. testy API ustawiają go na `web/`. |

Klucze VAPID (`VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`) są opcjonalne; bez nich serwer generuje parę
raz i trzyma ją w bazie — patrz *Gdzie mieszka klucz prywatny*.

## Dlaczego PWA, a nie apka natywna

Zakres funkcji to lista zdarzeń z timestampami i licznik — nic tu nie potrzebuje natywnych API. PWA
daje pełny ekran, własną ikonę i działanie offline, a przy tym omija cały łańcuch: macOS do buildu,
podpisy, 7-dniowe wygasanie profili deweloperskich, sideloading. Aktualizacja to deploy na serwer,
nie ponowna instalacja na każdym telefonie.

## Architektura

```
przeglądarka (PWA)  ──HTTPS──>  nginx  ──>  kontener little-diary  ──>  SQLite
   localStorage                                Node 24
   + service worker                         (bez zależności npm)
```

- **Backend**: jeden plik `server/server.js`. Zero zależności z npm — SQLite pochodzi z modułu
  `node:sqlite` wbudowanego w Node 24.
- **Alternatywny backend**: `server-go/`, ta sama umowa w Go (patrz *Alternatywny backend w Go*).
- **Frontend**: czysty JS, bez frameworka i bez build stepu. `web/` jest serwowane jak leży.
- **Ikony**: generowane skryptem `tools/gen-icons.js` (własny writer PNG na `zlib`), żeby nie
  trzymać binariów bez źródła.

### Model danych

Dwie tabele, bo to dwa różne kształty zdarzenia — sen jest przedziałem, lek punktem w czasie:

```
events  (id TEXT PK, start INTEGER, finish INTEGER NULL, type TEXT, note TEXT, child TEXT, deleted INTEGER, rev INTEGER)
meds    (id TEXT PK, given INTEGER, kind TEXT, name TEXT, child TEXT, deleted INTEGER, rev INTEGER)
symptoms(id TEXT PK, at INTEGER, kind TEXT, name TEXT, value REAL NULL, note TEXT, child TEXT, deleted INTEGER, rev INTEGER)
```

`finish IS NULL` oznacza sen trwający teraz. `type` to `night` albo `nap`. Usuwanie jest miękkie
(`deleted`), bo inaczej skasowany wpis wracałby przy synchronizacji z drugiego telefonu.

W lekach **nazwa jest źródłem prawdy, a `kind` z niej wynika** (`kindFromName`). Dzięki temu
przemianowanie wpisu z „Paracetamol" na „Ibuprom" samo przestawia go do właściwej grupy, bez
osobnego przełącznika w formularzu. `kind` służy tylko do szybkich przycisków i kolorów na liście.

W objawach `value` jest wypełnione **tylko dla gorączki** (stopnie C) — reszta to samo „było o tej
godzinie”. Oś czasu w zakładce Choroba łączy objawy z lekami, bo w gabinecie liczy się ciąg
„39,2 → paracetamol → 38,1”, a nie dwie osobne listy.

**Zmiany schematu są wyłącznie addytywne** — `CREATE TABLE IF NOT EXISTS`, nowe kolumny z wartością
domyślną, nigdy zmiana nazwy ani skasowanie. Na telefonach, których nikt nie zaktualizuje przez
tygodnie, leżą stare dane w `localStorage`, a na serwerze żywa baza; nie ma okna, w którym dałoby
się wyłączyć jedno i drugie i przekonwertować razem. Każda tabela ma też **własny licznik `rev`**,
więc dopisywanie kolejnych rodzajów zapisów nie rusza numeracji już istniejących.

### Osoby

Każdy wpis należy do jednej osoby — kolumna `child` z wartością domyślną `main`.

```
children(id TEXT PK, name TEXT, gen TEXT, pos INTEGER, deleted INTEGER, rev INTEGER)
```

`gen` to **dopełniacz** imienia, bo w nagłówku stoi „Dzienniczek Oli”, a to brzmi jak zdanie, nie
jak etykieta. Liczy go klient (`genitive()` w `app.js`) z lokalnych reguł — imienia dziecka nie
wysyłamy do żadnego zewnętrznego serwisu. Reguły obsługują spółgłoskę (`Piotr → Piotra`), ruchome
„e” (`Paweł → Pawła`, `Marek → Marka`), `-a → -y` (`Anna → Anny`), miękkie `-i` (`Ola → Oli`,
`Kasia → Kasi`), `-ia → -ii` (`Maria → Marii`) i odmianę przymiotnikową (`Jerzy → Jerzego`).
Trafiają w zdecydowaną większość polskich imion, ale **nie we wszystkie** — dlatego wynik jest
zwykłym, edytowalnym polem w formularzu. Dopełniacz wpisany ręcznie przestaje iść za imieniem;
wyliczony dalej się przelicza.

Lista osób synchronizuje się jak każda inna tabela. **Wybrana osoba już nie** — to ustawienie
urządzenia w `little-diary.ui`, obok ukrytych kart, żeby każde z rodziców mogło patrzeć na inne dziecko.
Usunięcie osoby jest miękkie i nie rusza jej wpisów; ostatniej osoby nie da się usunąć.

Serwer odsyła wpisy **wszystkich** osób, a filtruje je klient (`allEvents()`, `allMeds()`,
`allSymptoms()`). Liczniki `rev` są wspólne dla tabeli, więc osobny kursor na osobę znaczyłby
przepisanie synchronizacji — przy kilkudziesięciu wpisach na osobę nie ma czego oszczędzać.

Na istniejącej bazie kolumna `child` dochodzi przez `ALTER TABLE` z wartością domyślną, a pierwsza
osoba (`main`, imię do uzupełnienia w apce) powstaje sama przy starcie. Żadnej ręcznej migracji.

### Podpowiedzi nazw

Nazwy wpisane ręcznie w „Inne…” (leki i objawy) trafiają do tabeli `suggestions` przez
`GET/POST /api/suggestions` i są wspólne dla obu telefonów. Podpowiedzi pojawiają się jako przyciski
pod polem nazwy. Literówkę można z nich usunąć krzyżykiem, a zapisane wpisy zostają.

```
suggestions(child TEXT, field TEXT, key TEXT, name TEXT, uses INTEGER, last_used INTEGER, deleted INTEGER)  PK(child, field, key)
```

`child` jest w kluczu od początku, więc każda osoba ma własną listę i podpowiedzi jednej nie
przechodzą na drugą. `key` to nazwa po `trim` i małych literach, więc „Ibuprom” i „ibuprom ” to
jeden wpis. Przy założeniu tabeli serwer **jednorazowo** importuje nazwy z istniejącej historii.
Nie robi tego przy każdym starcie, bo usunięta literówka by wracała.

### Notatka o leku

Zalecenie lekarza przypisane do **leku**, nie do dawki — „2×1, 5 ml do oka”. Jedna notatka na parę
(osoba, lek), edytowalna, bez historii wersji. Widać ją **wyłącznie** w panelu szczegółów leku; na
kafelkach i w podsumowaniu dla pediatry jej nie ma, bo to zapis cudzej decyzji, a nie fakt z
przebiegu choroby.

```
med_notes(id TEXT PK, child TEXT, med_key TEXT, note TEXT, deleted INTEGER, rev INTEGER)  UNIQUE(child, med_key)
```

`med_key` to to samo `medKey(m)` co w kliencie: dla presetów sam `kind`, dla reszty `other:` + nazwa
małymi literami.

`id` jest **wyliczany** z pary jako `child + '|' + med_key`, a nie losowany na telefonie — i liczy
go serwer, ignorując `id` przysłane w żądaniu. Losowy identyfikator znaczyłby, że dwa telefony
edytujące tę samą notatkę robią dwa wiersze i jedna z wersji po cichu znika z ekranu. Przy
wyliczanym kluczu oba trafiają w ten sam wiersz, a o tym, która wersja zostaje, rozstrzyga serwerowy
licznik `rev` — ostatni zapis wygrywa, jak w każdej innej tabeli. Unikalny indeks na parze jest
pasem bezpieczeństwa, gdyby `id` kiedyś policzono inaczej.

Pole edycji siedzi w **osobnym panelu**, nie we wnętrzu panelu leku: tamto jest przebudowywane przy
każdym renderze (co minutę i po synchronizacji), więc pole wpisane w nie znikałoby w połowie zdania.

### Lista leków i szukanie

„Kiedy ostatnio podawano lek X” to cecha **leku**, a nie zdarzenie w strumieniu — a strumień to
jedyne, co pokazywała historia podań. Kafelki obejmują ostatni tydzień, więc antybiotyk sprzed
dziesięciu dni wymagał przewinięcia stu kilkudziesięciu wierszy i wejścia w szczegóły. Stąd panel
**„Wszystkie leki”** nad historią podań: wszystkie leki osoby, grupowane po `medKey` (dokładnie jak
panel szczegółów, więc liczby się zgadzają), posortowane **od ostatnio podanego**. Wiersz niesie
kolor leku, nazwę, „ile temu” razem z dokładną datą i liczbę podań słownie — „20 podań”, nie „×20”,
bo liczba bez jednostki czytała się jak liczba dni. Tapnięcie otwiera istniejący panel szczegółów,
warstwę wyżej (ta sama mechanika stosu co reszta paneli).

Dwa pola szukania — w tym panelu i nad historią podań — dzielą jedną funkcję dopasowania
(`pasujeNazwa` / `szukajKey`). Porównanie ignoruje wielkość liter **i polskie znaki**, bo pisząc na
telefonie nikt nie sięga po ogonki: `sola` znajduje „Inhalacja solą”. Diakrytyki zdejmuje
`normalize('NFD')`, a „ł” osobną podmianą — w Unicode to samodzielna litera bez rozkładu. Filtr
historii nie trzyma własnego stanu: źródłem prawdy jest wartość pola, więc `render()` (co minutę i
po każdej synchronizacji) go nie czyści. Odstęp „X po poprzedniej dawce” liczy się dalej względem
poprzedniej dawki **tego samego leku**, a nie poprzedniego widocznego wiersza — lista do liczenia
odstępów zostaje nieprzefiltrowana.

### Wykres temperatury

Wykres jest jedynym miejscem w apce, w którym decyzja o sposobie rysowania mogłaby wymyślić dane —
i obie jego reguły są po to, żeby tego nie zrobiła.

**Interpolacja monotoniczna (Fritsch–Carlson), nie zwykłe wygładzanie.** Krzywa jest rysowana
odcinkami Béziera, ale *nie* jest Catmullem-Romem i nie wolno jej do niego „uprościć”. Powód jest
merytoryczny, nie estetyczny: zwykłe wygładzanie **przestrzeliwuje**. Przy ciągu
38,8 → 38,0 → 37,1 w 48 minut Catmull-Rom zrobiłby dołek poniżej 37,1 albo garb powyżej 38,8, czyli
narysował temperaturę, której nikt nie zmierzył. Apka zapisuje fakty i niczego nie dopowiada.
Dlatego styczne są zerowane tam, gdzie nachylenie zmienia znak (lokalne ekstremum wypada dokładnie
w zmierzonym punkcie), i ograniczane do 3·min(|nachylenie sąsiednie|) — to kwadrat [0,3]×[0,3]
wewnątrz obszaru monotoniczności Fritscha–Carlsona. Z tego wynika, że na każdym odcinku krzywa
pozostaje między wartościami jego końców.

**Linia urywa się przy przerwie dłuższej niż 18 godzin.** Ciągła kreska przez dobę bez pomiarów
sugerowałaby przebieg, którego w danych nie ma. 18 godzin przepuszcza typową nocną przerwę
(najdłuższa w prawdziwych danych to ok. 15 godz.), a zatrzymuje całą opuszczoną dobę. Przy 12 godz.
wykres rozpadał się na cztery kawałki, przy 24 godz. próg nie łapał już niczego poza pełną dobą.

Oś X jest prawdziwą osią dni, więc trzy pomiary z jednej godziny i jeden z następnego dnia stoją
tam, gdzie powinny, a nie w równych odstępach. Poziome linie siatki są podziałką, nie progami: apka
nie zaznacza poziomu „gorączka”, z tego samego powodu, dla którego nie doradza.

### Kolory leków

Liczba leków jest nieznana, więc klasy CSS per lek nie mają sensu — kolor idzie inline, z palety
HSL.

**Kolor przydziela się według kolejności pierwszego podania w historii.** Historia jest stabilna,
więc lek raz zapisany trzyma swój kolor na zawsze i taki sam na każdym urządzeniu: zero losowości,
zero zależności od zegara, nic do zapisania i nic do synchronizowania. Dwa presety mają odcienie na
stałe (285 dla Paracetamolu, 169 dla Ibupromu). Wcześniej te dwa odcienie stały na końcu palety,
więc przy dziewięciu i więcej własnych lekach własny lek dostawał dokładnie kolor presetu. Teraz
paleta omija oba z zapasem: każdy odcień jest co najmniej 27 stopni od 285 i od 169, a dwa odcienie
palety co najmniej 28 stopni od siebie; kolejność jest poprzestawiana, żeby dwa *kolejno
przydzielone* kolory leżały po przeciwnych stronach koła. Przy zawinięciu palety (więcej niż
dziesięć własnych leków) zmienia się jasność, inaczej jedenasty lek był identyczny z pierwszym.

### Czas względny

„Ile temu” ma trzy progi: do doby godziny i minuty, do 5 dni pełne dni, powyżej data z godziną. Bez
tego ekran po tygodniu przerwy pokazywał `747h temu`. Tykający zegar w nagłówkach żyje tylko w
obrębie doby — dalej ustępuje miejsca dacie ostatniego wpisu. Stuknięcie w podpis z czasem względnym
pokazuje dokładną datę w znikającym dymku; kliknięcie jest przechwytywane, żeby nie uruchomiło
akcji przycisku pod spodem.

### Ustawienia

Ukrywanie kart siedzi w `localStorage` pod osobnym kluczem `little-diary.ui` i **nie jest synchronizowane**.
To, że jedno z rodziców nie używa karty „Sen”, nie znaczy, że ma zniknąć drugiemu z telefonu.
Ukrycie wszystkich kart jest zablokowane.

### Synchronizacja i tryb offline

Jeden endpoint `POST /api/sync` robi wszystko: przyjmuje zmiany i zwraca wszystko, co przyrosło od
podanej rewizji.

```json
{ "since": 42, "changes": [], "medsSince": 7, "medsChanges": [], "sympSince": 3, "sympChanges": [],
  "kidsSince": 3, "kidsChanges": [], "medNotesSince": 2, "medNotesChanges": [],
  "medRemindersSince": 1, "medRemindersChanges": [] }
```

Wszystkie rodzaje zapisują się w **jednej transakcji** — odrzucenie jednego wpisu cofa całą paczkę.
Inaczej telefon uznałby część kolejki za wysłaną, choć nie trafiła do bazy.

Brak pola w żądaniu znaczy „nic nie przysłałem i nic nie wiem o tej kolekcji”: kursor spada na `0`,
lista zmian na pustą. Dzięki temu telefon ze starszą wersją apki działa dokładnie jak dotąd — po
prostu bez tej kolekcji — i nie kasuje przy okazji danych, o których nie wie. Tak samo w drugą
stronę: klient czyta z odpowiedzi tylko te pola, które faktycznie przyszły.

Kliknięcie **najpierw** zapisuje się w `localStorage` i trafia do kolejki `pending`, a dopiero potem
leci na serwer. W pokoju dziecka bywa słaby zasięg, a moment zaśnięcia to jedyna rzecz, której nie
da się odtworzyć później. Po powrocie sieci kolejka sama się opróżnia. Odpytywanie co 15 s i przy
każdym powrocie na ekran.

Kolejność zmian rozstrzyga serwerowy licznik `rev`, nie zegar telefonu — dwa telefony z rozjechanym
czasem nie mają jak się pobić.

### Uwierzytelnianie

Jedno wspólne hasło z `.env`, wymieniane na podpisane HMAC-iem cookie ważne 400 dni. Długi termin
jest celowy: logowanie o 3 w nocy byłoby gorsze niż długo żyjący token na prywatnej apce.

Endpoint logowania ma limit 10 nieudanych prób na IP w 10 minut — to on, a nie długość hasła,
realnie chroni przed zgadywaniem. Domyślnie IP to adres połączenia, a `X-Forwarded-For` /
`X-Real-IP` są ignorowane, bo bez proxy klient może tam wpisać cokolwiek. Za reverse proxy każde
żądanie przychodzi od proxy, więc wszyscy dzieliliby jeden limit: tam ustaw `APP_TRUST_PROXY=1`,
a apka weźmie `X-Real-IP` (nginx: `proxy_set_header X-Real-IP $remote_addr;`), a bez niego
**ostatni** adres z `X-Forwarded-For` — ten dopisany przez proxy. Początek tej listy podaje klient,
więc jest pomijany.

Wylogowanie unieważnia token na serwerze, a nie tylko w przeglądarce: `/api/logout` zapisuje
SHA-256 niesionego tokenu (`ld_auth` albo stare `sen_auth`) w tabeli `revoked_tokens` razem
z chwilą, w której token i tak by wygasł, i od tej pory taki token jest odrzucany — także po
restarcie. Inne urządzenia zostają zalogowane, a format tokenu i ciasteczka się nie zmienił.
Wiersze po terminie znikają przy starcie, raz na dobę i przy wylogowaniu.

`APP_LOGIN_URL` domyślnie jest puste. Gdy jest ustawione, apka zamiast ekranu hasła przekierowuje
tam — przy każdej odpowiedzi 401 i po wylogowaniu (przy 401 niewysłane lokalne zmiany zostają).
Adres musi wskazywać poza apkę, inaczej powstanie pętla. `APP_PASSWORD` dalej jest wymagane:
zewnętrzna warstwa loguje się do apki zwykłym `/api/login`.

`APP_ACCOUNT_URL` też domyślnie jest puste. Gdy jest ustawione (format jak w `APP_LOGIN_URL`),
serwer dokłada `accountUrl` do odpowiedzi `/api/sync`, a apka pokazuje w Ustawieniach, obok
*Wyloguj*, link „Konto i hasło”. Bez zmiennej pola nie ma i nic się nie zmienia.

### Powiadomienia push

Serwer umie obudzić przeglądarkę, a service worker pokazuje z tego powiadomienie. Na tym fundamencie
stoją **przypomnienia o dawce** (osobna sekcja niżej).

**VAPID bez biblioteki.** Apka ma zero zależności npm, a VAPID to w całości JWT podpisany ES256 na
krzywej P-256, czyli `node:crypto` i dwie linijki base64url — `web-push` nie wniósłby tu nic poza
zależnością. Do każdego żądania idzie nagłówek `Authorization: vapid t=<JWT>, k=<klucz publiczny>`;
`aud` to origin endpointu subskrypcji, `exp` jest 12 h do przodu (limit specyfikacji to 24 h), a
`sub` to **adres instancji apki, a nie e-mail** — usługa push dostaje ten nagłówek przy każdym
powiadomieniu i adres rodzica nie ma czego tam szukać. Adres bierze się ze zmiennej `APP_URL`; gdy
jej nie ma, serwer wstawia adres repozytorium projektu — specyfikacja wymaga tu jedynie poprawnego
`https:` albo `mailto:` URI, więc push działa, tylko nie wskazuje na konkretną instalację.

Jedna pułapka warta zapamiętania: `crypto.sign` dla ECDSA domyślnie zwraca podpis w **DER**
(~71 bajtów), a JWS wymaga postaci surowej `r||s` (64 bajty). Bez `dsaEncoding: 'ieee-p1363'` podpis
jest matematycznie poprawny, ale FCM odrzuca go z `403 invalid JWT provided` — i nie widać tego
nigdzie poza logiem serwera.

**Gdzie mieszka klucz prywatny.** Jeśli są zmienne `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY`, serwer
bierze je. Jeśli nie — generuje parę **raz** i zapisuje w tabeli `push_keys` w bazie, czyli w
wolumenie `data/`, poza repozytorium. Para musi przeżyć restart kontenera, bo przeglądarka wiąże
subskrypcję z kluczem publicznym z chwili zapisu: inny klucz po restarcie = wszystkie telefony
przestają odbierać. Zapis w bazie wybrano zamiast wymuszania `.env`, bo na serwerze nie ma gita ani
wygodnej edycji konfiguracji, a ręczne wklejenie kluczy przy pierwszym wdrożeniu to dokładnie ten
krok, o którym się zapomina. Klucz prywatny nie wychodzi żadnym endpointem i nie ma go w `web/`;
klucz **publiczny** klient pobiera z `GET /api/push/key` — na sztywno zaszyty być nie może, bo
produkcja ma inny niż środowisko lokalne.

**Push bez treści — świadomie.** Powiadomienie z treścią trzeba zaszyfrować aes128gcm (ECDH z
kluczem `p256dh` urządzenia plus HKDF z `auth`): ~150 linii drobiazgowej kryptografii, w której błąd
nie wywala się głośno, tylko po cichu zamienia powiadomienia w nic. Wysyłamy więc sam sygnał, a
service worker dopyta serwer o szczegóły zwykłym `fetch` do `/api`, już po zalogowanej sesji. Klucze
`p256dh` i `auth` mimo to zapisujemy — bez nich dołożenie treści w przyszłości znaczyłoby ponowną
subskrypcję na każdym urządzeniu.

**Subskrypcja jest per urządzenie i per przeglądarka**, nie per konto. Przeglądarka wiąże ją z
instalacją service workera, więc włączenie powiadomień na telefonie nie włącza ich na laptopie — i
odwrotnie. Dlatego stanem przełącznika w Ustawieniach jest to, co zwróci
`pushManager.getSubscription()`, a nie nic z `little-diary.ui` ani z synchronizacji; serwer trzyma w
`push_subs` listę adresów urządzeń, bez klucza osoby. Zgody pytamy wyłącznie z kliknięcia w
przełącznik: bez gestu użytkownika przeglądarki odrzucają `requestPermission()`, a raz odmówionej
zgody nie da się już poprosić z kodu — wtedy apka mówi wprost, że trzeba ją odblokować w
ustawieniach przeglądarki.

Odpowiedź `404` lub `410` z usługi push znaczy martwą subskrypcję (apka odinstalowana, zgoda
odwołana) — wiersz jest wtedy kasowany z bazy. Każdy inny błąd tylko ląduje w logu: chwilowa awaria
FCM nie może kasować działających subskrypcji.

Dwie tabele, obie zakładane przez `CREATE TABLE IF NOT EXISTS` — istniejących nie ruszamy:

```
push_keys(id TEXT PK, public_key TEXT, private_key TEXT, created INTEGER)
push_subs(endpoint TEXT PK, p256dh TEXT, auth TEXT, created INTEGER)
```

Adres endpointu jest unikalny per urządzenie i przeglądarka, więc jest kluczem głównym: ponowny
zapis tej samej subskrypcji aktualizuje wiersz zamiast robić duplikat.

Endpointy (autoryzacja ciasteczkiem, tak jak reszta `/api`): `GET /api/push/key`,
`POST /api/push/subscribe`, `POST /api/push/unsubscribe`, `POST /api/push/test`,
`POST /api/push/pending`.

### Przypomnienia o dawce

Przypomnienie to **stałe godziny w ciągu doby** dla danego leku — „8:00 i 20:00”. Nie odstęp od
ostatniej dawki, nie jednorazowa data. Należy do pary (osoba, lek) i jest identyfikowane tym samym
`medKey` co notatka. Godziny ustawia się w panelu szczegółów leku, obok notatki; pole godziny siedzi
w **osobnym panelu**, bo wnętrze panelu leku jest przebudowywane przy każdym renderze.

**Przypomnienie dzwoni o ustalonej porze niezależnie od tego, kiedy była ostatnia dawka.** Nie jest
tłumione po podaniu leku, nie przesuwa się i nie liczy odstępów — to byłaby logika dawkowania,
której ta apka świadomie nie ma. Gdyby przypomnienie milczało, bo „dawka już była”, apka zaczęłaby
rozstrzygać, czy wolno podać kolejną. Nie rozstrzyga.

**Przypomnienia się synchronizują** — to dane o leczeniu dziecka, a nie ustawienie urządzenia, więc
dzwonią na **wszystkie** zapisane subskrypcje. Same powiadomienia zostają per urządzenie: godziny
można ustawić na telefonie, który powiadomień nie ma włączonych, i zadzwonią tam, gdzie są włączone
(panel mówi to jednym zdaniem i nie blokuje ustawiania).

```
med_reminders(id TEXT PK, child TEXT, med_key TEXT, label TEXT, times TEXT, enabled INTEGER, deleted INTEGER, rev INTEGER)  UNIQUE(child, med_key)
med_reminder_fires(id TEXT PK, day TEXT, at TEXT, child TEXT, med_key TEXT, label TEXT, fired INTEGER)
```

`id` jest **wyliczany** z pary jako `child + '|' + med_key`, dokładnie z tego samego powodu co w
notatkach: dwa telefony ustawiające ten sam harmonogram mają trafić w jeden wiersz. `times` to lista
`HH:MM` po przecinku, normalizowana po stronie serwera (bez duplikatów, rosnąco, najwyżej 8 pozycji)
— więc dwa telefony zapisujące te same godziny w innej kolejności dają identyczny wiersz. `label`
trzyma pisownię nazwy leku, bo treść powiadomienia składa serwer, a z `other:floxal` wyszłaby nazwa
małymi literami. Harmonogram bez ani jednej godziny jest zapisywany jako `deleted`.

**Strefa czasowa to miejsce, w którym taka funkcja cicho się psuje.** Kontener chodzi na UTC, a
„20:00” znaczy 20:00 czasu lokalnego — czyli 19:00 UTC zimą i 18:00 UTC latem. Żadnej ręcznej
arytmetyki na godzinach i żadnego stałego `+1`: jedynym źródłem prawdy jest baza stref czasowych w
Node, czytana przez `Intl.DateTimeFormat` ze skonfigurowaną strefą (`Europe/Warsaw` domyślnie,
`APP_TZ` ją zmienia). `tzOffset(ts)` liczy przesunięcie **dla danej chwili**, a
`tzStamp(y, m, d, hh, mm)` idzie ze ściany zegara na znacznik UTC w dwóch przebiegach — drugi
poprawia przesunięcie policzone w złym punkcie osi, co ma znaczenie właśnie w dniu zmiany czasu.
Dzień, od którego zależy „czy ta godzina już była dzisiaj”, jest też **lokalny**, nie UTC: o 00:30
czasu lokalnego trwa już następny dzień, choć w UTC jeszcze poprzedni.

Dwa dni w roku są nietypowe z definicji i tak zostają: w ostatnią niedzielę marca godzina
`02:00–02:59` nie istnieje (przypomnienie wypada o równoważnej chwili), a w ostatnią niedzielę
października wypada dwa razy — bierzemy drugie wystąpienie, a znacznik dnia pilnuje, żeby nie
zadzwoniło dwukrotnie.

**Pętla i podwójne odpalenie.** Serwer sprawdza co 30 s, które godziny są wymagalne. Przed wysłaniem
zakłada wiersz w `med_reminder_fires` na kluczu `(osoba, lek, godzina, dzień lokalny)` przez
`ON CONFLICT DO NOTHING`: wysyła ten, kto ten wiersz założył. Wiersz siedzi w bazie, więc **przeżywa
restart kontenera** — po restarcie ta sama godzina nie dzwoni drugi raz tego samego dnia.

**Brak lawiny po przestoju.** Wymagalna jest tylko godzina z ostatnich **10 minut**; starsza zostaje
pominięta. Kontener wyłączony na kilka godzin nie wysyła więc po starcie wszystkich zaległych
przypomnień naraz. Pominięta godzina dostaje wiersz z `fired = 0`, więc trafia do logu **raz**, a
nie przy każdym przebiegu pętli. Gdy nie ma ani jednej subskrypcji, nic nie leci.

**Treść powiadomienia.** Push jest bez treści, więc service worker dopytuje
`POST /api/push/pending` z własnym adresem subskrypcji (`pushManager.getSubscription()`); serwer po
nim rozpoznaje urządzenie, a nieznany adres dostaje tekst neutralny. Odpowiedź to
`{ title, body, pending, child?, medKey? }`. Jedno przypomnienie daje `Syrop na kaszel` /
`Przypomnienie na 20:00` (z imieniem po kropce, gdy dzieci jest więcej niż jedno), kilka z tej samej
minuty składa się w jedno powiadomienie z listą. Liczy się tylko ostatnie 5 minut — push bez
czekającego przypomnienia (np. testowy) albo brak sieci daje `Dzienniczek` /
`Powiadomienie z Dzienniczka.`, nigdy treść sprzed godziny. Kliknięcie otwiera apkę od razu na
panelu tego leku (`?med=`, a przy już otwartym oknie wiadomość do karty, żeby jej nie przeładować).

## Wdrożenie

Apka stoi jako **osobny projekt compose**, celowo nie dopisany do żadnego istniejącego stacka —
żeby operacje na niej nie mogły dotknąć sąsiednich kontenerów.

```bash
docker compose up -d --build
```

**`docker-compose.yml` z repozytorium jest wersją samodzielną** (port 8080 na hoście, bez
zewnętrznej sieci), żeby `docker compose up` działał u każdego po świeżym klonie.

### Za reverse proxy

Na serwerze wystawionym w internecie apka siedzi za reverse proxy (np. nginx w kontenerze): nie
publikuje portu na hoście, a podpina się tylko do istniejącej sieci Dockera, by proxy widziało ją po
nazwie. Wzór z placeholderami nazw sieci leży w `docker-compose.proxy.example.yml` — kopiuje się go
**na serwerze** jako `docker-compose.yml`, podmienia placeholdery i dopisuje vhost w proxy. Taka
kopia żyje tylko na serwerze; wdrożenie kopiuje pliki kodu i **nigdy jej nie nadpisuje**, bo
samodzielna wersja z repozytorium odpięłaby apkę od reverse proxy.

#### Dwie pułapki, które warto znać

**Podkatalog zamiast subdomeny.** Certyfikat potrafi pokrywać tylko domenę główną. Apka używa
wyłącznie ścieżek względnych, więc przeniesienie na subdomenę nie wymaga zmian w kodzie — wystarczy
nowy vhost.

**Upstream przez zmienną w nginx.** Zwykłe `proxy_pass http://little-diary:8080` sprawia, że nginx **nie
wstanie**, gdy kontener jest zatrzymany (`host not found in upstream`). Dlatego:

```nginx
location ^~ /dzienniczek/ {
    resolver 127.0.0.11 valid=10s ipv6=off;
    set $ld_upstream http://little-diary:8080;
    rewrite ^/dzienniczek/(.*)$ /$1 break;
    proxy_set_header X-Forwarded-For $remote_addr;   # przy APP_TRUST_PROXY=1
    proxy_pass $ld_upstream;
}
```

Nazwa rozwiązywana w trakcie żądania, a nie przy starcie — padnięta apka daje 502 tylko na swojej
ścieżce, zamiast kłaść cały serwer.

**`APP_TRUST_PROXY=1` za proxy.** Bez tego limit prób logowania widzi tylko adres proxy, więc
dziesięć złych haseł od kogokolwiek blokuje wszystkich na dziesięć minut. Wzór
`docker-compose.proxy.example.yml` ją ustawia; samodzielny `docker-compose.yml` celowo nie.

### Alternatywny backend w Go

`server-go/` to drugi backend, wymienny 1:1 z `server/server.js`: ta sama baza SQLite (tabele,
kolumny, plik `little-diary.db` albo stary `sen.db`), te same ciasteczka i tokeny, te same zmienne
środowiskowe, ten sam `/api/*` i te same klucze VAPID z `push_keys`. Telefony zostają więc
zalogowane i nie tracą subskrypcji powiadomień, gdy instalacja przechodzi z jednego backendu na
drugi (w obie strony). Oba przechodzą te same testy API z `tests/api/`. Domyślny pozostaje backend
w Node.

Używa biblioteki standardowej Go i jednej zależności, `modernc.org/sqlite` (czyste Go, bez cgo).
Obraz jest budowany `FROM scratch` (ok. 20 MB zamiast ok. 240 MB), działa jako UID 1000 jak użytkownik
`node`, więc istniejący katalog `data/` działa bez zmian, i chodzi na systemie plików tylko do
odczytu (zapis wyłącznie w `/data` i `/tmp`). Frontend jest wbudowany w plik binarny przy budowie
obrazu; ustawiony `WEB_DIR` ma pierwszeństwo.

```bash
docker build -f server-go/Dockerfile -t little-diary:go .
docker run --rm -p 8080:8080 -e APP_PASSWORD=test -e APP_SECRET=abc little-diary:go
```

W compose ustaw `dockerfile: server-go/Dockerfile`. W obrazie nie ma powłoki ani Node, więc
healthcheck i kopia bazy są podkomendami binarki:
`docker exec <kontener> /little-diary backup /data/kopia.db` (`VACUUM INTO`, bezpieczne przy
działającej apce).

### Cache

Kod (HTML/JS/CSS) idzie z `Cache-Control: no-cache` i ETagiem — przeglądarka pyta o świeżość przy
każdym wejściu, ale niezmieniony plik to puste 304. Długi cache dostają tylko ikony. Bez tego
wdrożona poprawka potrafi nie dotrzeć na telefon nawet przez dobę.

### Nagłówki bezpieczeństwa

Każda odpowiedź ma `X-Content-Type-Options: nosniff`, `Referrer-Policy: same-origin`,
`X-Frame-Options: DENY` i ścisłą Content Security Policy: `default-src 'self'`, bez
`'unsafe-inline'` i `'unsafe-eval'`, `object-src 'none'`, `base-uri 'none'`, `form-action 'self'`,
`frame-ancestors 'none'`. Frontend nie ma skryptów ani stylów inline, atrybutów `on*=` i rozmawia
tylko z własnym originem — niech tak zostanie, inaczej politykę trzeba poluzować. Ciało większe niż
256 KB dostaje `413` (JSON `{error}`), zanim połączenie zostanie zamknięte.

## Kopia zapasowa

Cały stan to jeden plik SQLite:

```bash
sqlite3 data/little-diary.db ".backup kopia.db"
```

Automatycznego backupu **nie ma** — świadoma decyzja.

## Zrobione z Claude Code

Apka powstawała w trybie pair programmingu z Claude Code. W `CLAUDE.md` siedzą reguły pracy podane
modelowi — mapa kodu, konwencje, zasady wdrożenia. Decyzje projektowe i stojące za nimi uzasadnienia
są opisane w tym README; commity niosą linie `Co-Authored-By`.

## Licencja

AGPL-3.0 — patrz [LICENSE](LICENSE).

Po ludzku: wolno używać apki, zaglądać jej do środka, zmieniać ją i rozpowszechniać dalej.
Jedyny realny warunek jest taki, że kod ma zostać otwarty. Jeśli uruchomisz zmodyfikowaną wersję
jako usługę, z której ludzie korzystają przez sieć, musisz udostępnić tym użytkownikom kod
źródłowy **swojej** wersji, na tej samej licencji. Ten warunek sieciowy to sedno AGPL i różnica
wobec zwykłego GPL, gdzie kod należy się tylko tym, komu wydajesz sam program. Dlatego w samej
apce, w Ustawieniach, jest odnośnik „Kod źródłowy” prowadzący do tego repozytorium.

Prawa autorskie należą do autora (Szymon Baran), więc może on udzielać osobnych licencji
komercyjnych na życzenie — napisz, jeśli AGPL nie pasuje do tego, co planujesz.
