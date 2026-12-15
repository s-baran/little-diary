// Little Diary - backend w Go, wymienny z server/server.js.
// Copyright (C) 2026 Szymon Baran.
//
// This program is free software: you can redistribute it and/or modify it
// under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or (at your
// option) any later version. See <https://www.gnu.org/licenses/>.

/* Backend w Go, wymienny 1:1 z server/server.js: ta sama baza SQLite (tabele,
   kolumny, plik little-diary.db albo stary sen.db), te same ciasteczka
   i tokeny, te same zmienne srodowiskowe, ten sam ksztalt /api/* i te same
   klucze VAPID. Umowe sprawdzaja testy w tests/api/, uruchamiane na obu
   backendach.

   Podkomendy (obraz nie ma powloki ani Node):
     little-diary            serwer
     little-diary health     healthcheck kontenera: GET /api/health
     little-diary backup F   kopia bazy (VACUUM INTO F) przy dzialajacym serwerze */

package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"syscall"
	"time"
)

type config struct {
	port       int
	dataDir    string
	password   string
	secret     string
	webDir     string
	loginURL   string
	accountURL string
	trustProxy bool
	vapidSub   string
}

type server struct {
	cfg        config
	db         *sql.DB
	auth       *auth
	throttle   *throttle
	vapid      *vapidKeys
	clock      clock
	web        webServer
	pushClient *http.Client
}

func fatalf(format string, args ...any) {
	fmt.Fprintf(os.Stderr, format+"\n", args...)
	os.Exit(1)
}

// pickExternalUrl: tylko sciezka lokalna (`/...`, ale nie `//...` ani `/\...`)
// albo URL https - nic innego nie trafi do `location.href` w kliencie.
func pickExternalURL(raw, name string) string {
	v := jsTrim(raw)
	if v == "" {
		return ""
	}
	if v[0] == '/' && !(len(v) > 1 && (v[1] == '/' || v[1] == '\\')) {
		return v
	}
	if len(v) > 8 && equalFoldASCII(v[:8], "https://") && !containsJSSpace(v) {
		return v
	}
	logWarn("little-diary: %s ma zly format (dozwolone: /sciezka albo https://...) - ignoruje", name)
	return ""
}

func equalFoldASCII(a, b string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := 0; i < len(a); i++ {
		x, y := a[i], b[i]
		if 'A' <= x && x <= 'Z' {
			x += 'a' - 'A'
		}
		if 'A' <= y && y <= 'Z' {
			y += 'a' - 'A'
		}
		if x != y {
			return false
		}
	}
	return true
}

func containsJSSpace(s string) bool {
	for _, r := range s {
		if isJSSpace(r) {
			return true
		}
	}
	return false
}

func main() {
	if len(os.Args) > 1 {
		switch os.Args[1] {
		case "health":
			os.Exit(health())
		case "backup":
			if len(os.Args) != 3 {
				fatalf("uzycie: little-diary backup /data/kopia.db")
			}
			os.Exit(backup(os.Args[2]))
		default:
			fatalf("nieznana podkomenda %q (dostepne: health, backup)", os.Args[1])
		}
	}
	serve()
}

func envPort() int {
	raw := os.Getenv("PORT")
	if raw == "" {
		return 8080
	}
	p, err := strconv.Atoi(jsTrim(raw))
	if err != nil || p < 0 || p > 65535 {
		fatalf("PORT: zla wartosc %q", raw)
	}
	return p
}

func envDataDir() string {
	if d := os.Getenv("DATA_DIR"); d != "" {
		return d
	}
	return "/data"
}

func serve() {
	cfg := config{
		port:     envPort(),
		dataDir:  envDataDir(),
		password: os.Getenv("APP_PASSWORD"),
		secret:   os.Getenv("APP_SECRET"),
	}
	if cfg.password == "" || cfg.secret == "" {
		fatalf("APP_PASSWORD / APP_SECRET nie sa ustawione - odmawiam startu.")
	}

	cfg.loginURL = pickExternalURL(os.Getenv("APP_LOGIN_URL"), "APP_LOGIN_URL")
	cfg.accountURL = pickExternalURL(os.Getenv("APP_ACCOUNT_URL"), "APP_ACCOUNT_URL")
	if cfg.accountURL != "" {
		fmt.Println("little-diary: panel konta = " + cfg.accountURL)
	}
	if cfg.loginURL != "" {
		fmt.Println("little-diary: logowanie zewnetrzne = " + cfg.loginURL)
	}

	// Frontend: WEB_DIR ma pierwszenstwo, potem kopia wbudowana.
	var src webSource
	if d := jsTrim(os.Getenv("WEB_DIR")); d != "" {
		abs, err := filepath.Abs(d)
		if err != nil {
			fatalf("WEB_DIR: %v", err)
		}
		src = dirSource{root: abs}
	} else if embeddedWeb != nil {
		es, err := newEmbedSource(embeddedWeb)
		if err != nil {
			fatalf("frontend wbudowany: %v", err)
		}
		src = es
	} else {
		fatalf("brak frontendu: ustaw WEB_DIR albo zbuduj z -tags embedweb (patrz server-go/Dockerfile)")
	}

	if err := os.MkdirAll(cfg.dataDir, 0o755); err != nil {
		fatalf("DATA_DIR: %v", err)
	}
	file, skad := pickDbFile(cfg.dataDir)
	fmt.Printf("little-diary: baza = %s (%s)\n", file, skad)
	db, err := openDB(file)
	if err != nil {
		fatalf("baza: %v", err)
	}
	initSchema(db)

	s := &server{
		cfg:        cfg,
		db:         db,
		auth:       &auth{db: db, password: cfg.password, secret: cfg.secret},
		throttle:   newThrottle(),
		web:        webServer{src: src},
		pushClient: &http.Client{Timeout: 30 * time.Second},
	}
	s.auth.pruneRevoked()

	cfg.trustProxy = trustProxyRE.MatchString(jsTrim(os.Getenv("APP_TRUST_PROXY")))
	if cfg.trustProxy {
		fmt.Println("little-diary: adres klienta z naglowkow proxy (APP_TRUST_PROXY=1)")
	} else {
		fmt.Println("little-diary: adres klienta z gniazda (APP_TRUST_PROXY wylaczone)")
	}

	s.vapid, err = loadVapid(db, jsTrim(os.Getenv("VAPID_PUBLIC_KEY")), jsTrim(os.Getenv("VAPID_PRIVATE_KEY")))
	if err != nil {
		fatalf("push: %v", err)
	}
	// `sub` to adres apki, a NIE e-mail (usluga push dostaje go przy kazdym
	// powiadomieniu). Domyslnie repozytorium projektu.
	cfg.vapidSub = jsTrim(os.Getenv("APP_URL"))
	if cfg.vapidSub == "" {
		cfg.vapidSub = "https://github.com/s-baran/little-diary"
	}

	s.clock = clock{loc: pickTimeZone(os.Getenv("APP_TZ"))}
	fmt.Println("strefa czasowa harmonogramu: " + s.clock.loc.String())
	s.cfg = cfg

	s.pruneFires()
	(&scheduler{s: s}).run()
	go every(24*time.Hour, s.pruneFires)
	go every(24*time.Hour, s.auth.pruneRevoked)
	go every(attemptWindow, s.throttle.sweep)

	srv := &http.Server{
		Addr:              ":" + strconv.Itoa(cfg.port),
		Handler:           s,
		ReadHeaderTimeout: 60 * time.Second,
		IdleTimeout:       5 * time.Second,
		MaxHeaderBytes:    16 << 10,
	}
	// SIGTERM/SIGINT: koniec przyjmowania polaczen, chwila na trwajace
	// zadania, potem zamkniecie bazy (checkpoint WAL).
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGTERM, syscall.SIGINT)
	closed := make(chan struct{})
	go func() {
		<-stop
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		srv.Shutdown(ctx)
		close(closed)
	}()

	fmt.Printf("little-diary: backend w Go, frontend %s\n", src.describe())
	fmt.Printf("little-diary: nasluchuje na %d, dane w %s\n", cfg.port, cfg.dataDir)
	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		fatalf("little-diary: %v", err)
	}
	<-closed
	db.Close()
}

func every(d time.Duration, f func()) {
	for range time.Tick(d) {
		f()
	}
}

// health: healthcheck z Dockerfile (w obrazie nie ma powloki ani curl).
func health() int {
	c := &http.Client{Timeout: 4 * time.Second}
	res, err := c.Get("http://127.0.0.1:" + strconv.Itoa(envPort()) + "/api/health")
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return 1
	}
	return 0
}

/*
backup: kopia bazy przy dzialajacym serwerze, zamiennik

	`docker exec ... node -e "...VACUUM INTO..."` z obrazu Node:
	  docker exec <kontener> /little-diary backup /data/kopia-przed-x.db
	Nie zaklada bazy, gdy jej nie ma.
*/
func backup(dst string) int {
	file, skad := pickDbFile(envDataDir())
	if !exists(file) {
		fmt.Fprintln(os.Stderr, "backup: brak bazy w "+envDataDir())
		return 1
	}
	if exists(dst) {
		fmt.Fprintln(os.Stderr, "backup: plik "+dst+" juz istnieje")
		return 1
	}
	db, err := openDB(file)
	if err != nil {
		fmt.Fprintln(os.Stderr, "backup:", err)
		return 1
	}
	defer db.Close()
	if _, err := db.Exec("VACUUM INTO ?", dst); err != nil {
		fmt.Fprintln(os.Stderr, "backup:", err)
		return 1
	}
	fmt.Printf("backup: %s (%s) -> %s\n", file, skad, dst)
	return 0
}
