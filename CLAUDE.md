# CLAUDE.md

Architektura, model danych i decyzje projektowe są w README.md. Czytaj tylko sekcje potrzebne do zadania.

## Mapa kodu

- `server/server.js`: cały backend (Node 24, `node:sqlite`, zero zależności npm). Schemat tabel jest na górze pliku, endpointy w `http.createServer` na dole.
- `web/app.js`: cały frontend (czysty JS, bez build stepu). Sekcje są oznaczone komentarzami `// ---------- nazwa ----------`, szukaj ich grepem zamiast czytać cały plik.
- `web/index.html`, `web/style.css`: widoki (`#view-*`) i panele (`.sheet`).
- `web/sw.js`: tylko cache powłoki apki, `/api/*` nigdy nie jest cache'owane.

## Zasady pracy

- Rozmawiamy po polsku. Komentarze w kodzie piszemy po polsku, a w `server/server.js` bez polskich znaków. Commity po polsku, bez polskich znaków.
- Po zmianie: uruchom lokalnie, przetestuj i zrób commit. **Na produkcję wdrażaj dopiero po akceptacji użytkownika.** Pushuj na GitHub tylko na prośbę.
- Apka tylko zapisuje fakty: żadnych podpowiedzi dawek ani ostrzeżeń medycznych (patrz README).
- Zmiany schematu tylko addytywne (`CREATE TABLE IF NOT EXISTS`, nowe kolumny z wartością domyślną). Na telefonach są stare dane w `localStorage`, a na serwerze żywa baza.
- Apka obsługuje kilkoro dzieci: `events`, `meds`, `symptoms` i `suggestions` mają klucz `child` (pierwsza osoba to `main`), lista osób siedzi w tabeli `children`. Nowe rodzaje zapisów też mają go dostać. Wybrana osoba to ustawienie urządzenia (`little-diary.ui`), nie synchronizujemy jej.

## Wersje i zgodność wstecz

- Wydania oznaczamy tagami `vX.Y.Z` (semver): poprawka → `Z`, nowa funkcja → `Y`. Tag robimy tylko na prośbę użytkownika i pushujemy jawnie po nazwie (`git push origin refs/tags/vX.Y.Z`), nigdy `--tags`.
- Z otagowanych wersji korzystają inne instalacje, więc nie psuj tego, na czym mogą polegać: zmiennych środowiskowych (`APP_PASSWORD`, `APP_SECRET`, `APP_URL`, `APP_TZ`, `APP_LOGIN_URL`, `APP_ACCOUNT_URL`), kształtu `/api/*` (w tym `loginUrl` w odpowiedzi 401 i `accountUrl` w sync), ścieżki danych `/data` i działania na systemie plików tylko do odczytu (zapis wyłącznie w `/data` i `/tmp`). Nowe zmienne mają być opcjonalne, a bez nich apka działa jak dotąd.

## Uruchomienie lokalne

Lokalny Node jest za stary na `node:sqlite`, więc apkę uruchamiamy w Dockerze. Dane trzymaj poza repo, np. w katalogu tymczasowym sesji:

```bash
docker build -f server/Dockerfile -t little-diary:local . && docker run -d --name little-diary-local -p 8080:8080 -e APP_PASSWORD=test -e APP_SECRET=abc -v "<katalog-tymczasowy>:/data" little-diary:local
```

- **Zawsze port 8080 i kontener `little-diary-local`.** Nie zakładaj nowych portów ani równoległych instancji — pracujemy nad jedną rzeczą naraz i równoległe kontenery robią tylko bałagan. Jeśli `little-diary-local` już chodzi, zatrzymaj go (`docker rm -f little-diary-local`) i postaw na nowo.
- Cookie ma flagę `Secure`, więc `curl` po http go nie odeśle. Przekaż token ręcznie: `-H "Cookie: ld_auth=..."` (serwer przyjmuje też stare `sen_auth`).
- `curl` z Git Bash psuje polskie znaki w `-d`. Teksty z polskimi znakami testuj przez przeglądarkę albo `fetch` w konsoli strony.
- Gesty dotykowe testuj w przeglądarce z widokiem mobile, wysyłając syntetyczne `TouchEvent`.

## Testy API

`tests/api/` to testy zgodności API (umowa frontend–backend, później też dla `server-go/`). Harness sam uruchamia backend na wolnym porcie z katalogiem tymczasowym, bez kontenera `little-diary-local`. Po zmianie w `/api/*` uruchom je w Node 24:

```bash
MSYS_NO_PATHCONV=1 docker run --rm -v "$(pwd -W):/w" -w /w node:24-alpine node --test "tests/api/*.test.js"
```

Inny backend: `LD_SERVER_CMD=...`, prawdziwa baza: `LD_TEST_DB=...` (szczegóły w `tests/api/README.md`).

## Wdrożenie (tylko po akceptacji)

Na serwerze nie ma gita: pliki są kopiowane przez `scp` do katalogu z README. Host SSH ma alias w lokalnym `~/.ssh/config`.

**Konkrety tej instalacji — alias hosta, ścieżka, nazwa kontenera, adres, pułapki — są w `CLAUDE.local.md`**, pliku poza repozytorium (jest w `.gitignore`, bo repo jest publiczne). Zacznij od niego. Jeśli go nie ma, zapytaj użytkownika zamiast zgadywać.

**Nie kopiuj `docker-compose.yml`.** Serwer ma własną kopię (bez portu na hoście, podpiętą do sieci reverse proxy); wersja z repozytorium jest samodzielna i nadpisanie nią odpięłoby apkę od proxy. Wdrażamy wyłącznie pliki kodu.

1. Porównaj `sha1sum` plików na serwerze z ostatnim wdrożonym commitem, żeby niczego nie nadpisać w ciemno.
2. Zrób kopię bazy w katalogu `data/` (w kontenerze nie ma `sqlite3`). Nazwę pliku bazy weź z logu startowego (`little-diary: baza = ...`): nowe instalacje mają `little-diary.db`, a te starsze dalej chodzą na `sen.db` — serwer sam wybiera stary plik, gdy nowego nie ma. Nazwa kontenera na serwerze pochodzi z jego własnej kopii `docker-compose.yml`, więc dopóki nie zostanie zaktualizowana, w `docker exec` wpisuj `sen`, a nie `little-diary`:
   `docker exec little-diary node -e "...new DatabaseSync('/data/<plik-bazy>').exec(\"VACUUM INTO '/data/kopia-przed-<opis>-<RRRRMMDD-GGMMSS>.db'\")"`
   Zostawiamy **3 najnowsze kopie**, starsze kasuj bez pytania:
   `cd data && ls -t kopia-przed-*.db | tail -n +4 | xargs -r rm -v`
3. Skopiuj zmienione pliki (lokalnie `server/server.js` i `web/*`; istniejące serwery mają stary układ `server.js` i `public/`, szczegóły w `CLAUDE.local.md`) i uruchom `docker compose up -d --build`. Potem sprawdź `docker logs`, status `healthy` i czy publiczny adres instancji serwuje nowy kod.
