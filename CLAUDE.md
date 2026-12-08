# CLAUDE.md

Architektura, model danych i decyzje projektowe są w README.md. Czytaj tylko sekcje potrzebne do zadania.

## Mapa kodu

- `server.js`: cały backend (Node 24, `node:sqlite`, zero zależności npm). Schemat tabel jest na górze pliku, endpointy w `http.createServer` na dole.
- `public/app.js`: cały frontend (czysty JS, bez build stepu). Sekcje są oznaczone komentarzami `// ---------- nazwa ----------`, szukaj ich grepem zamiast czytać cały plik.
- `public/index.html`, `public/style.css`: widoki (`#view-*`) i panele (`.sheet`).
- `public/sw.js`: tylko cache powłoki apki, `/api/*` nigdy nie jest cache'owane.

## Zasady pracy

- Rozmawiamy po polsku. Komentarze w kodzie piszemy po polsku, a w `server.js` bez polskich znaków. Commity po polsku, bez polskich znaków.
- Po zmianie: uruchom lokalnie, przetestuj i zrób commit. **Na produkcję wdrażaj dopiero po akceptacji użytkownika.** Pushuj na GitHub tylko na prośbę.
- Apka tylko zapisuje fakty: żadnych podpowiedzi dawek ani ostrzeżeń medycznych (patrz README).
- Zmiany schematu tylko addytywne (`CREATE TABLE IF NOT EXISTS`, nowe kolumny z wartością domyślną). Na telefonach są stare dane w `localStorage`, a na serwerze żywa baza.
- Apka obsługuje kilkoro dzieci: `events`, `meds`, `symptoms` i `suggestions` mają klucz `child` (pierwsza osoba to `main`), lista osób siedzi w tabeli `children`. Nowe rodzaje zapisów też mają go dostać. Wybrana osoba to ustawienie urządzenia (`sen.ui`), nie synchronizujemy jej.

## Uruchomienie lokalne

Lokalny Node jest za stary na `node:sqlite`, więc apkę uruchamiamy w Dockerze. Dane trzymaj poza repo, np. w katalogu tymczasowym sesji:

```bash
docker build -t sen:local . && docker run -d --name sen-local -p 8080:8080 -e APP_PASSWORD=test -e APP_SECRET=abc -v "<katalog-tymczasowy>:/data" sen:local
```

- **Zawsze port 8080 i kontener `sen-local`.** Nie zakładaj nowych portów ani równoległych instancji — pracujemy nad jedną rzeczą naraz i równoległe kontenery robią tylko bałagan. Jeśli `sen-local` już chodzi, zatrzymaj go (`docker rm -f sen-local`) i postaw na nowo.
- Cookie ma flagę `Secure`, więc `curl` po http go nie odeśle. Przekaż token ręcznie: `-H "Cookie: sen_auth=..."`.
- `curl` z Git Bash psuje polskie znaki w `-d`. Teksty z polskimi znakami testuj przez przeglądarkę albo `fetch` w konsoli strony.
- Gesty dotykowe testuj w przeglądarce z widokiem mobile, wysyłając syntetyczne `TouchEvent`.

## Wdrożenie (tylko po akceptacji)

Na serwerze nie ma gita: pliki są kopiowane przez `scp` do katalogu z README. Host SSH ma alias w lokalnym `~/.ssh/config`. Jeśli go nie znasz, zapytaj użytkownika.

**Nie kopiuj `docker-compose.yml`.** Serwer ma własną kopię (bez portu na hoście, podpiętą do sieci reverse proxy); wersja z repozytorium jest samodzielna i nadpisanie nią odpięłoby apkę od proxy. Wdrażamy wyłącznie pliki kodu.

1. Porównaj `sha1sum` plików na serwerze z ostatnim wdrożonym commitem, żeby niczego nie nadpisać w ciemno.
2. Zrób kopię bazy w katalogu `data/` (w kontenerze nie ma `sqlite3`):
   `docker exec sen node -e "...new DatabaseSync('/data/sen.db').exec(\"VACUUM INTO '/data/kopia-przed-<opis>-<RRRRMMDD-GGMMSS>.db'\")"`
   Zostawiamy **3 najnowsze kopie**, starsze kasuj bez pytania:
   `cd data && ls -t kopia-przed-*.db | tail -n +4 | xargs -r rm -v`
3. Skopiuj zmienione pliki i uruchom `docker compose up -d --build`. Potem sprawdź `docker logs`, status `healthy` i czy publiczny adres instancji serwuje nowy kod.
