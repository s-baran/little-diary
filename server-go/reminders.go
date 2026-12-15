// Little Diary - backend w Go, wymienny z server/server.js.
// Copyright (C) 2026 Szymon Baran. AGPL-3.0-or-later, patrz LICENSE.

package main

/* Przypomnienia o dawce: STALE GODZINY ustawione przez uzytkownika. Serwer
   nie patrzy na ostatnia dawke i niczego nie przesuwa - to bylaby logika
   dawkowania, ktorej apka swiadomie nie ma (patrz README).

   Godziny liczymy w strefie APP_TZ (domyslnie Europe/Warsaw). Baza stref jest
   wbudowana w plik binarny (time/tzdata), bo obraz `scratch` nie ma
   /usr/share/zoneinfo. Arytmetyka sciany zegara jest przepisana z Node krok
   w krok (tzOffset/tzStamp), zeby oba backendy dzwonily w tej samej chwili
   takze w dni zmiany czasu. */

import (
	"database/sql"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
	_ "time/tzdata"
)

const (
	schedTick       = 30 * time.Second
	schedCatchupMs  = 10 * 60 * 1000 // starsze godziny po przestoju sa pomijane
	pendingWindowMs = 5 * 60 * 1000  // tyle SW ma na dopytanie o tresc
	firesKeepDays   = 7
	appTZDefault    = "Europe/Warsaw"
)

/*
pickTimeZone: zla nazwa strefy konczy sie glosnym ostrzezeniem przy

	starcie i odwrotem do domyslnej - a nie bledem w tle, po godzinach.
*/
func pickTimeZone(want string) *time.Location {
	name := jsTrim(want)
	if name != "" && name != "Local" {
		if loc, err := time.LoadLocation(name); err == nil {
			return loc
		}
	}
	if name != "" {
		logErr("APP_TZ: nieznana strefa czasowa \"%s\" - uzywam %s", name, appTZDefault)
	}
	loc, err := time.LoadLocation(appTZDefault)
	if err != nil {
		fatalf("brak bazy stref czasowych: %v", err)
	}
	return loc
}

type clock struct{ loc *time.Location }

// tzOffset: przesuniecie strefy (ms) w danej chwili.
func (c clock) tzOffset(ts int64) int64 {
	_, off := time.UnixMilli(ts).In(c.loc).Zone()
	return int64(off) * 1000
}

/*
tzStamp: ze sciany zegara w strefie na znacznik UTC. Dwa przebiegi, jak

	w Node: przy zmianie czasu drugi poprawia pierwszy. 02:30 w marcu (godzina,
	ktorej nie ma) wypada o 03:30, a w pazdzierniku bierzemy drugie
	wystapienie 02:30.
*/
func (c clock) tzStamp(y, mo, d, hh, mm int) int64 {
	wall := time.Date(y, time.Month(mo), d, hh, mm, 0, 0, time.UTC).UnixMilli()
	ts := wall - c.tzOffset(wall)
	return wall - c.tzOffset(ts)
}

// dayKey: dzien LOKALNY (o 00:30 czasu polskiego trwa juz nastepny dzien).
func (c clock) dayKey(ts int64) string {
	return time.UnixMilli(ts).In(c.loc).Format("2006-01-02")
}

func dayKeyParts(key string) (y, mo, d int) {
	p := strings.Split(key, "-")
	if len(p) == 3 {
		y, _ = strconv.Atoi(p[0])
		mo, _ = strconv.Atoi(p[1])
		d, _ = strconv.Atoi(p[2])
	}
	return
}

var medLabels = map[string]string{"paracetamol": "Paracetamol", "ibuprom": "Ibuprom"}

// labelOf: pisownia z chwili zapisu, a gdy jej nie ma - odtworzona z klucza.
func labelOf(key, label string) string {
	if label != "" {
		return label
	}
	if l, ok := medLabels[key]; ok {
		return l
	}
	if strings.HasPrefix(key, "other:") {
		return key[6:]
	}
	return "Lek"
}

type scheduler struct {
	s    *server
	busy sync.Mutex
}

func (sc *scheduler) run() {
	// Pierwszy przebieg zaraz po starcie - przypomnienie wymagalne w chwili
	// restartu nie czeka pol minuty.
	time.AfterFunc(time.Second, sc.tick)
	go func() {
		for range time.Tick(schedTick) {
			sc.tick()
		}
	}()
}

type liveReminder struct {
	child, key, label, times string
}

func (sc *scheduler) tick() {
	if !sc.busy.TryLock() {
		return
	}
	defer sc.busy.Unlock()
	defer func() {
		// Blad w jednym przebiegu nie moze zabic petli - jutro ma dzwonic dalej.
		if e := recover(); e != nil {
			logErr("przypomnienia: przebieg nieudany %v", e)
		}
	}()
	if err := sc.tickOnce(); err != nil {
		logErr("przypomnienia: przebieg nieudany %v", err)
	}
}

func (sc *scheduler) tickOnce() error {
	db := sc.s.db
	var list []liveReminder
	rows, err := db.Query("SELECT child, med_key, label, times FROM med_reminders WHERE deleted = 0 AND enabled = 1 AND times <> ''")
	if err != nil {
		return err
	}
	for rows.Next() {
		var r liveReminder
		var label, times sql.NullString
		if err := rows.Scan(&r.child, &r.key, &label, &times); err != nil {
			rows.Close()
			return err
		}
		r.label, r.times = label.String, times.String
		list = append(list, r)
	}
	rows.Close()
	if len(list) == 0 {
		return nil
	}

	c := sc.s.clock
	now := nowMs()
	today := c.dayKey(now)
	// Godzina sprzed polnocy jest wymagalna juz w nowym dniu lokalnym, wiec
	// okno nadrabiania musi siegac takze dnia poprzedniego.
	yesterday := c.dayKey(now - 86400000)
	days := []string{today}
	if yesterday != today {
		days = append(days, yesterday)
	}

	fired := 0
	var skipped []string
	for _, r := range list {
		for _, t := range splitTimes(r.times) {
			hh, _ := strconv.Atoi(t[:2])
			mm, _ := strconv.Atoi(t[3:5])
			for _, day := range days {
				y, mo, d := dayKeyParts(day)
				due := c.tzStamp(y, mo, d, hh, mm)
				if due > now {
					continue
				}
				late := now-due > schedCatchupMs
				firedAt := now
				if late {
					firedAt = 0
				}
				/* Wiersz zakladamy ZAWSZE, takze dla pominietego: kto go
				   zalozyl, ten wysyla, a wiersz przezywa restart - nie ma
				   podwojnego dzwonka ani lawiny po przestoju. */
				res, err := db.Exec(`
  INSERT INTO med_reminder_fires (id, day, at, child, med_key, label, fired)
  VALUES (?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO NOTHING
`, r.child+"|"+r.key+"|"+t+"|"+day, day, t, r.child, r.key, labelOf(r.key, r.label), firedAt)
				if err != nil {
					return err
				}
				if n, _ := res.RowsAffected(); n == 0 {
					continue
				}
				if late {
					skipped = append(skipped, labelOf(r.key, r.label)+" "+t+" ("+day+")")
				} else {
					fired++
				}
			}
		}
	}

	if len(skipped) > 0 {
		fmt.Printf("przypomnienia: pominieto %d zaleglych poza oknem %d min: %s\n",
			len(skipped), schedCatchupMs/60000, strings.Join(skipped, ", "))
	}
	if fired == 0 {
		return nil
	}
	// Push jest bez tresci, wiec jeden sygnal wystarczy nawet na kilka
	// przypomnien w tej samej minucie.
	var subs int64
	if err := db.QueryRow("SELECT COUNT(*) FROM push_subs").Scan(&subs); err != nil {
		return err
	}
	if subs == 0 {
		fmt.Printf("przypomnienia: %d wymagalnych, ale nie ma ani jednej subskrypcji\n", fired)
		return nil
	}
	out, err := sc.s.pushToAll("", false)
	if err != nil {
		return err
	}
	fmt.Printf("przypomnienia: %d wymagalnych, push -> wyslane %d, bledy %d, martwe %d\n",
		fired, out.Sent, out.Failed, out.Gone)
	return nil
}

// Sprzatanie starych znacznikow: raz przy starcie i raz na dobe.
func (s *server) pruneFires() {
	cut := s.clock.dayKey(nowMs() - firesKeepDays*86400000)
	res, err := s.db.Exec("DELETE FROM med_reminder_fires WHERE day < ?", cut)
	if err != nil {
		logErr("przypomnienia: sprzatanie nieudane %v", err)
		return
	}
	if n, _ := res.RowsAffected(); n > 0 {
		fmt.Printf("przypomnienia: skasowano %d znacznikow starszych niz %s\n", n, cut)
	}
}

// ---------- tresc dla service workera ----------

type pendingWire struct {
	Title   string `json:"title"`
	Body    string `json:"body"`
	Pending int    `json:"pending"`
	Child   string `json:"child,omitempty"`
	MedKey  string `json:"medKey,omitempty"`
}

var neutralNote = pendingWire{Title: "Dzienniczek", Body: "Powiadomienie z Dzienniczka."}

/*
Tresc odtwarza USTAWIENIE uzytkownika i nic nie doradza: sama nazwa leku

	i godzina. Imie dziecka tylko przy wiecej niz jednej osobie.
*/
func (s *server) pendingNotification(now int64) (pendingWire, error) {
	type fire struct{ at, child, key, label string }
	var list []fire
	rows, err := s.db.Query("SELECT at, child, med_key, label, fired FROM med_reminder_fires WHERE fired >= ? ORDER BY fired DESC, at DESC LIMIT 8",
		now-pendingWindowMs)
	if err != nil {
		return pendingWire{}, err
	}
	for rows.Next() {
		var f fire
		var label sql.NullString
		var firedAt sqlNum
		if err := rows.Scan(&f.at, &f.child, &f.key, &label, &firedAt); err != nil {
			rows.Close()
			return pendingWire{}, err
		}
		f.label = label.String
		list = append(list, f)
	}
	rows.Close()
	if len(list) == 0 {
		return neutralNote, nil
	}

	var kids int64
	if err := s.db.QueryRow("SELECT COUNT(*) FROM children WHERE deleted = 0").Scan(&kids); err != nil {
		return pendingWire{}, err
	}
	nameOf := func(child string) string {
		if kids <= 1 {
			return ""
		}
		var name sql.NullString
		if err := s.db.QueryRow("SELECT name FROM children WHERE id = ?", child).Scan(&name); err != nil {
			return ""
		}
		return name.String
	}

	if len(list) == 1 {
		f := list[0]
		body := "Przypomnienie na " + f.at
		if kid := nameOf(f.child); kid != "" {
			body += " \u00b7 " + kid
		}
		return pendingWire{Title: labelOf(f.key, f.label), Body: body, Pending: 1, Child: f.child, MedKey: f.key}, nil
	}

	// Kilka przypomnien blisko siebie: jedno powiadomienie z lista.
	parts := make([]string, len(list))
	for i, f := range list {
		parts[i] = labelOf(f.key, f.label) + " " + f.at
		if kid := nameOf(f.child); kid != "" {
			parts[i] += " (" + kid + ")"
		}
	}
	return pendingWire{Title: "Przypomnienia", Body: strings.Join(parts, ", "), Pending: len(list),
		Child: list[0].child, MedKey: list[0].key}, nil
}

/*
Co pokazac w powiadomieniu. Adres subskrypcji sprawdzamy w push_subs:

	nieznany adres (subskrypcja wycofana, a push byl juz w drodze) dostaje
	neutralna tresc, a nie szczegoly przypomnienia.
*/
func (s *server) handlePending(w http.ResponseWriter, r *http.Request) {
	body, ok := readJSONLoose(w, r, 16*1024)
	if !ok {
		return
	}
	endpoint, _ := prop(body, "endpoint").(string)
	known := false
	if endpoint != "" {
		var one int
		err := s.db.QueryRow("SELECT 1 FROM push_subs WHERE endpoint = ?", endpoint).Scan(&one)
		if err != nil && err != sql.ErrNoRows {
			logErr("push: odczyt subskrypcji nieudany %v", err)
			jsonError(w, http.StatusInternalServerError, "odczyt nieudany")
			return
		}
		known = err == nil
	}
	if !known {
		writeJSON(w, http.StatusOK, neutralNote)
		return
	}
	note, err := s.pendingNotification(nowMs())
	if err != nil {
		logErr("push: odczyt przypomnien nieudany %v", err)
		jsonError(w, http.StatusInternalServerError, "odczyt nieudany")
		return
	}
	writeJSON(w, http.StatusOK, note)
}
