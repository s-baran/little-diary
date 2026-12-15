// Little Diary - backend w Go, wymienny z server/server.js.
// Copyright (C) 2026 Szymon Baran. AGPL-3.0-or-later, patrz LICENSE.

package main

/* Baza SQLite: ta sama co w Node, plik w plik. Schemat jest przepisany
   z server.js slowo w slowo (z tymi samymi wcieciami), bo SQLite trzyma
   tekst CREATE w sqlite_master - baza zalozona przez Go wyglada wtedy
   dokladnie tak, jak zalozona przez Node. Kolejnosc krokow przy starcie
   tez jest ta sama. Zmiany schematu wolno robic tylko addytywnie i zawsze
   w obu backendach naraz. */

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strconv"

	_ "modernc.org/sqlite"
)

const defaultChild = "main"

/*
Projekt nazywal sie wczesniej `sen`, wiec baza lezala w `sen.db`. Gdy

	nowego pliku nie ma, a stary jest - uzywamy starego. Gdy sa oba, nowy ma
	pierwszenstwo. Gdy nie ma zadnego, tworzymy nowy. Jak w pickDbFile z Node.
*/
func pickDbFile(dataDir string) (file, skad string) {
	nowy := filepath.Join(dataDir, "little-diary.db")
	stary := filepath.Join(dataDir, "sen.db")
	if exists(nowy) {
		return nowy, "nowa nazwa"
	}
	if exists(stary) {
		return stary, "stara nazwa (sen.db)"
	}
	return nowy, "nowa nazwa, plik tworzony od zera"
}

func exists(p string) bool {
	_, err := os.Stat(p)
	return err == nil
}

/*
Jedno polaczenie na caly proces. Node obsluguje baze z jednego watku, wiec

	zapis i odczyt nigdy sie nie przeplataja; tu to samo daje pula z jednym
	polaczeniem - zadania czekaja na nie w kolejce, a transakcje sa naturalnie
	szeregowane, bez SQLITE_BUSY. Przy tym ruchu (dwa telefony) to wystarcza.
*/
func openDB(file string) (*sql.DB, error) {
	db, err := sql.Open("sqlite", file+"?_pragma=busy_timeout(5000)")
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	db.SetConnMaxLifetime(0)
	db.SetConnMaxIdleTime(0)
	if err := db.Ping(); err != nil {
		db.Close()
		return nil, err
	}
	return db, nil
}

func mustExec(db *sql.DB, q string, args ...any) {
	if _, err := db.Exec(q, args...); err != nil {
		fatalf("baza: %v\n%s", err, q)
	}
}

func count(db *sql.DB, q string, args ...any) int64 {
	var n int64
	if err := db.QueryRow(q, args...).Scan(&n); err != nil {
		fatalf("baza: %v\n%s", err, q)
	}
	return n
}

// initSchema zaklada tabele i robi jednorazowe migracje - kroki i kolejnosc
// jak w server.js.
func initSchema(db *sql.DB) {
	mustExec(db, "PRAGMA journal_mode = WAL")
	mustExec(db, `
  CREATE TABLE IF NOT EXISTS events (
    id      TEXT PRIMARY KEY,
    start   INTEGER NOT NULL,
    finish  INTEGER,
    type    TEXT NOT NULL,
    note    TEXT,
    deleted INTEGER NOT NULL DEFAULT 0,
    rev     INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_events_rev ON events(rev);
`)

	// Leki: punkt w czasie, nie przedzial - osobna tabela z wlasnym rev.
	mustExec(db, `
  CREATE TABLE IF NOT EXISTS meds (
    id      TEXT PRIMARY KEY,
    given   INTEGER NOT NULL,
    kind    TEXT NOT NULL,
    name    TEXT,
    deleted INTEGER NOT NULL DEFAULT 0,
    rev     INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_meds_rev ON meds(rev);
`)

	// Objawy; `value` tylko dla goraczki (stopnie C).
	mustExec(db, `
  CREATE TABLE IF NOT EXISTS symptoms (
    id      TEXT PRIMARY KEY,
    at      INTEGER NOT NULL,
    kind    TEXT NOT NULL,
    name    TEXT,
    value   REAL,
    note    TEXT,
    deleted INTEGER NOT NULL DEFAULT 0,
    rev     INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_symptoms_rev ON symptoms(rev);
`)

	// Podpowiedzi nazw. Przy pierwszym zalozeniu tabeli importujemy nazwy
	// z historii (nizej), wiec trzeba wiedziec, czy juz byla.
	suggestionsExisted := count(db, "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'suggestions'") > 0
	mustExec(db, `
  CREATE TABLE IF NOT EXISTS suggestions (
    child     TEXT NOT NULL,
    field     TEXT NOT NULL,
    key       TEXT NOT NULL,
    name      TEXT NOT NULL,
    uses      INTEGER NOT NULL DEFAULT 0,
    last_used INTEGER NOT NULL,
    deleted   INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (child, field, key)
  );
`)

	// Osoby; `gen` to dopelniacz imienia liczony przez klienta.
	mustExec(db, `
  CREATE TABLE IF NOT EXISTS children (
    id      TEXT PRIMARY KEY,
    name    TEXT NOT NULL DEFAULT '',
    gen     TEXT NOT NULL DEFAULT '',
    pos     INTEGER NOT NULL DEFAULT 0,
    deleted INTEGER NOT NULL DEFAULT 0,
    rev     INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_children_rev ON children(rev);
`)

	// Notatka do leku: jedna na pare (osoba, lek), id liczy serwer.
	mustExec(db, `
  CREATE TABLE IF NOT EXISTS med_notes (
    id      TEXT PRIMARY KEY,
    child   TEXT NOT NULL DEFAULT '`+defaultChild+`',
    med_key TEXT NOT NULL,
    note    TEXT NOT NULL DEFAULT '',
    deleted INTEGER NOT NULL DEFAULT 0,
    rev     INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_med_notes_rev ON med_notes(rev);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_med_notes_pair ON med_notes(child, med_key);
`)

	// Przypomnienia o dawce: stale godziny w ciagu doby dla pary (osoba, lek).
	mustExec(db, `
  CREATE TABLE IF NOT EXISTS med_reminders (
    id      TEXT PRIMARY KEY,
    child   TEXT NOT NULL DEFAULT '`+defaultChild+`',
    med_key TEXT NOT NULL,
    label   TEXT NOT NULL DEFAULT '',
    times   TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    deleted INTEGER NOT NULL DEFAULT 0,
    rev     INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_med_reminders_rev ON med_reminders(rev);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_med_reminders_pair ON med_reminders(child, med_key);
`)

	// Znaczniki "ta godzina tego dnia juz obsluzona" - stan serwera, nie dane.
	mustExec(db, `
  CREATE TABLE IF NOT EXISTS med_reminder_fires (
    id      TEXT PRIMARY KEY,
    day     TEXT NOT NULL,
    at      TEXT NOT NULL,
    child   TEXT NOT NULL,
    med_key TEXT NOT NULL,
    label   TEXT NOT NULL DEFAULT '',
    fired   INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_med_reminder_fires_fired ON med_reminder_fires(fired);
`)

	// Klucz osoby w starszych tabelach: kolumna z wartoscia domyslna, wiec
	// stare wpisy same trafiaja do pierwszej osoby.
	for _, t := range []string{"events", "meds", "symptoms"} {
		if !ensureChildColumn(db, t) {
			continue
		}
		if n := count(db, "SELECT COUNT(*) FROM "+t); n > 0 {
			fmt.Printf("osoby: tabela %s dostala kolumne child, %d wierszy przypisano do \"%s\"\n", t, n, defaultChild)
		}
	}

	// Apka bez osoby jest martwa - pierwsza powstaje sama, z pustym imieniem.
	if count(db, "SELECT COUNT(*) FROM children") == 0 {
		mustExec(db, "INSERT INTO children (id, name, gen, pos, deleted, rev) VALUES (?, '', '', 0, 0, 1)", defaultChild)
		fmt.Printf("osoby: zalozono pierwsza osobe \"%s\" (imie do uzupelnienia)\n", defaultChild)
	}

	// Uniewaznione tokeny (wylogowanie): sha256 hex calego tokenu i moment,
	// w ktorym token i tak by wygasl.
	mustExec(db, `
  CREATE TABLE IF NOT EXISTS revoked_tokens (
    hash    TEXT PRIMARY KEY,
    expires INTEGER NOT NULL
  );
`)

	if !suggestionsExisted {
		seedSuggestions(db)
	}

	// Klucze VAPID i subskrypcje push.
	mustExec(db, `
  CREATE TABLE IF NOT EXISTS push_keys (
    id          TEXT PRIMARY KEY,
    public_key  TEXT NOT NULL,
    private_key TEXT NOT NULL,
    created     INTEGER NOT NULL
  );
`)
	mustExec(db, `
  CREATE TABLE IF NOT EXISTS push_subs (
    endpoint TEXT PRIMARY KEY,
    p256dh   TEXT NOT NULL DEFAULT '',
    auth     TEXT NOT NULL DEFAULT '',
    created  INTEGER NOT NULL
  );
`)
}

func ensureChildColumn(db *sql.DB, table string) bool {
	rows, err := db.Query("PRAGMA table_info(" + table + ")")
	if err != nil {
		fatalf("baza: %v", err)
	}
	found := false
	for rows.Next() {
		var (
			cid, notnull, pk int64
			name, typ        string
			dflt             any
		)
		if err := rows.Scan(&cid, &name, &typ, &notnull, &dflt, &pk); err != nil {
			fatalf("baza: %v", err)
		}
		if name == "child" {
			found = true
		}
	}
	rows.Close()
	if found {
		return false
	}
	mustExec(db, "ALTER TABLE "+table+" ADD COLUMN child TEXT NOT NULL DEFAULT '"+defaultChild+"'")
	return true
}

// Jednorazowo przy zakladaniu tabeli podpowiedzi: nazwy wpisane dotad
// recznie trafiaja do listy, w kolejnosci czasu (stabilnie, jak sort w JS).
func seedSuggestions(db *sql.DB) {
	type seed struct {
		field, name string
		at          sqlNum
	}
	var list []seed
	for _, q := range []struct{ field, sql string }{
		{"med", "SELECT name, given AS at FROM meds WHERE kind = 'other' AND deleted = 0 AND name IS NOT NULL"},
		{"symptom", "SELECT name, at FROM symptoms WHERE kind = 'other' AND deleted = 0 AND name IS NOT NULL"},
	} {
		rows, err := db.Query(q.sql)
		if err != nil {
			fatalf("baza: %v", err)
		}
		for rows.Next() {
			s := seed{field: q.field}
			if err := rows.Scan(&s.name, &s.at); err != nil {
				fatalf("baza: %v", err)
			}
			list = append(list, s)
		}
		rows.Close()
	}
	sort.SliceStable(list, func(i, j int) bool { return list[i].at.float() < list[j].at.float() })
	tx, err := db.Begin()
	if err != nil {
		fatalf("baza: %v", err)
	}
	for _, s := range list {
		if name := jsTrim(s.name); name != "" {
			if _, err := tx.Exec(sqlAddSuggestion, defaultChild, s.field, suggestionKey(s.name), name, s.at.v); err != nil {
				tx.Rollback()
				fatalf("baza: %v", err)
			}
		}
	}
	if err := tx.Commit(); err != nil {
		fatalf("baza: %v", err)
	}
	if len(list) > 0 {
		fmt.Printf("podpowiedzi: zaimportowano %d wpisow z historii\n", len(list))
	}
}

/*
sqlNum to liczba z bazy w takiej postaci, w jakiej oddaje ja node:sqlite:

	INTEGER jako liczba calkowita, REAL jako ulamek, NULL jako null, a tekst
	(gdyby trafil do kolumny liczbowej) jako tekst. Dzieki temu kazda stara
	baza, nawet z nietypowa wartoscia, daje w JSON-ie to samo co w Node,
	zamiast bledu konwersji.
*/
type sqlNum struct{ v any }

func (n *sqlNum) Scan(src any) error {
	switch x := src.(type) {
	case nil, int64, float64, string:
		n.v = x
	case []byte:
		n.v = string(x)
	case bool:
		if x {
			n.v = int64(1)
		} else {
			n.v = int64(0)
		}
	default:
		n.v = fmt.Sprint(x)
	}
	return nil
}

func (n sqlNum) MarshalJSON() ([]byte, error) {
	switch x := n.v.(type) {
	case nil:
		return []byte("null"), nil
	case int64:
		return strconv.AppendInt(nil, x, 10), nil
	case float64:
		if math.IsNaN(x) || math.IsInf(x, 0) {
			return []byte("null"), nil
		}
		return json.Marshal(x)
	}
	return json.Marshal(n.v)
}

func (n sqlNum) float() float64 {
	switch x := n.v.(type) {
	case int64:
		return float64(x)
	case float64:
		return x
	case string:
		return jsNumber(x)
	}
	return 0
}

// truthy to `!!wartosc` z bazy (np. kolumna deleted).
func (n sqlNum) truthy() bool {
	switch x := n.v.(type) {
	case int64:
		return x != 0
	case float64:
		return x != 0 && !math.IsNaN(x)
	case string:
		return x != ""
	}
	return false
}

// textOr to `r.kolumna || domyslna` dla kolumny tekstowej.
func textOr(s sql.NullString, def string) string {
	if s.Valid && s.String != "" {
		return s.String
	}
	return def
}
