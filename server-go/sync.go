// Little Diary - backend w Go, wymienny z server/server.js.
// Copyright (C) 2026 Szymon Baran. AGPL-3.0-or-later, patrz LICENSE.

package main

/* /api/sync - serce apki. Telefon wysyla kolejke zmian i kursory `*Since`,
   serwer zapisuje wszystko w JEDNEJ transakcji (albo wszystko, albo nic)
   i odsyla wiersze z rev wiekszym niz kursor. Walidacja i ksztalt odpowiedzi
   1:1 z server.js - web/app.js sie nie zmienia. */

import (
	"database/sql"
	"net/http"
	"regexp"
	"sort"
	"strings"
)

const (
	maxSpanMs       = 36 * 3600 * 1000
	medFutureSlack  = 5 * 60 * 1000 // zegar telefonu moze sie spieszyc o minute
	medNoteMax      = 500
	medLabelMax     = 80
	medReminderMax  = 8
	tempMin         = 30.0 // zakres termometru, nie ocena medyczna
	tempMax         = 45.0
	syncChangesMax  = 500
	suggestionLimit = 50
)

var (
	childRE = regexp.MustCompile(`^[a-z0-9_-]{1,32}$`)
	timeRE  = regexp.MustCompile(`^([01][0-9]|2[0-3]):[0-5][0-9]$`)

	eventTypes   = map[string]bool{"night": true, "nap": true}
	medKinds     = map[string]bool{"paracetamol": true, "ibuprom": true, "other": true}
	symptomKinds = map[string]bool{
		"fever": true, "vomit": true, "diarrhea": true, "cough": true, "runny_nose": true,
		"rash": true, "poor_eating": true, "poor_drinking": true, "fussy": true, "other": true,
	}
)

/*
readChild: brak albo pusty napis to pierwsza osoba `main`, poprawny

	identyfikator przechodzi, reszta to blad. Swiadoma roznica wobec Node:
	tam liczba albo `true` przechodza przez wyrazenie regularne po zamianie
	na tekst i koncza sie zapisem "12.0" albo bledem 500 - tu to zwykle 400.
*/
func readChild(v any) (string, bool) {
	if v == nil {
		return defaultChild, true
	}
	s, ok := v.(string)
	if !ok {
		return "", false
	}
	if s == "" {
		return defaultChild, true
	}
	return s, childRE.MatchString(s)
}

func isString(v any) (string, bool) {
	s, ok := v.(string)
	return s, ok
}

// optString: `v != null && (typeof v !== 'string' || v.length > max)` -> zle.
func optStringBad(v any, max int) bool {
	if v == nil {
		return false
	}
	s, ok := v.(string)
	return !ok || jsLen(s) > max
}

func validID(v any) bool {
	s, ok := v.(string)
	return ok && jsLen(s) >= 8 && jsLen(s) <= 64
}

func validateEvent(e any) string {
	if !isObject(e) {
		return "brak obiektu"
	}
	if !validID(prop(e, "id")) {
		return "zly id"
	}
	start, ok := finite(prop(e, "start"))
	if !ok {
		return "zly start"
	}
	if fin := prop(e, "finish"); fin != nil {
		f, ok := finite(fin)
		if !ok {
			return "zly koniec"
		}
		if f < start {
			return "koniec przed startem"
		}
		if f-start > maxSpanMs {
			return "zdarzenie dluzsze niz 36h"
		}
	}
	if t, _ := isString(prop(e, "type")); !eventTypes[t] {
		return "zly typ"
	}
	if optStringBad(prop(e, "note"), 500) {
		return "zla notatka"
	}
	if _, ok := readChild(prop(e, "child")); !ok {
		return "zle dziecko"
	}
	return ""
}

func validateMed(m any) string {
	if !isObject(m) {
		return "brak obiektu"
	}
	if !validID(prop(m, "id")) {
		return "zly id"
	}
	given, ok := finite(prop(m, "given"))
	if !ok {
		return "zla godzina podania"
	}
	if given > float64(nowMs()+medFutureSlack) {
		return "podanie w przyszlosci"
	}
	kind, _ := isString(prop(m, "kind"))
	if !medKinds[kind] {
		return "zly rodzaj leku"
	}
	name, nameIsString := isString(prop(m, "name"))
	if kind == "other" && (!nameIsString || jsTrim(name) == "") {
		return "brak nazwy leku"
	}
	if optStringBad(prop(m, "name"), 80) {
		return "zla nazwa leku"
	}
	if _, ok := readChild(prop(m, "child")); !ok {
		return "zle dziecko"
	}
	return ""
}

func validateSymptom(s any) string {
	if !isObject(s) {
		return "brak obiektu"
	}
	if !validID(prop(s, "id")) {
		return "zly id"
	}
	at, ok := finite(prop(s, "at"))
	if !ok {
		return "zla godzina"
	}
	if at > float64(nowMs()+medFutureSlack) {
		return "wpis w przyszlosci"
	}
	kind, _ := isString(prop(s, "kind"))
	if !symptomKinds[kind] {
		return "zly rodzaj objawu"
	}
	name, nameIsString := isString(prop(s, "name"))
	if kind == "other" && (!nameIsString || jsTrim(name) == "") {
		return "brak nazwy objawu"
	}
	if optStringBad(prop(s, "name"), 80) {
		return "zla nazwa objawu"
	}
	value := prop(s, "value")
	if kind == "fever" {
		v, ok := finite(value)
		if !ok {
			return "brak temperatury"
		}
		if v < tempMin || v > tempMax {
			return "temperatura poza zakresem termometru"
		}
	}
	if value != nil {
		if _, ok := finite(value); !ok {
			return "zla wartosc"
		}
	}
	if optStringBad(prop(s, "note"), 500) {
		return "zla notatka"
	}
	if _, ok := readChild(prop(s, "child")); !ok {
		return "zle dziecko"
	}
	return ""
}

func validateKid(c any) string {
	if !isObject(c) {
		return "brak obiektu"
	}
	if id, ok := isString(prop(c, "id")); !ok || !childRE.MatchString(id) {
		return "zly id"
	}
	if name, ok := isString(prop(c, "name")); !ok || jsLen(name) > 40 {
		return "zle imie"
	}
	if optStringBad(prop(c, "gen"), 40) {
		return "zla odmiana"
	}
	if pos := prop(c, "pos"); pos != nil {
		if _, ok := finite(pos); !ok {
			return "zla pozycja"
		}
	}
	return ""
}

/*
Klucz leku z klienta (`medKey(m)`): sam `kind` presetu albo 'other:' +

	nazwa. Znaki kontrolne odrzucamy, zeby klucz zostal czytelny w bazie.
*/
func medKeyError(v any) string {
	key, ok := v.(string)
	if !ok || key == "" || jsLen(key) > 96 {
		return "zly klucz leku"
	}
	for _, r := range key {
		if r < 0x20 {
			return "zly klucz leku"
		}
	}
	if !medKinds[key] && !strings.HasPrefix(key, "other:") {
		return "zly klucz leku"
	}
	if key == "other:" {
		return "zly klucz leku"
	}
	return ""
}

func validateMedNote(n any) string {
	if !isObject(n) {
		return "brak obiektu"
	}
	if bad := medKeyError(prop(n, "medKey")); bad != "" {
		return bad
	}
	if optStringBad(prop(n, "note"), medNoteMax) {
		return "zla notatka"
	}
	if _, ok := readChild(prop(n, "child")); !ok {
		return "zle dziecko"
	}
	return ""
}

func validateMedReminder(r any) string {
	if !isObject(r) {
		return "brak obiektu"
	}
	if bad := medKeyError(prop(r, "medKey")); bad != "" {
		return bad
	}
	times := prop(r, "times")
	if times != nil {
		list, ok := times.([]any)
		if !ok {
			return "zla lista godzin"
		}
		if len(list) > 64 {
			return "za duzo godzin"
		}
		for _, t := range list {
			if s, ok := t.(string); !ok || !timeRE.MatchString(s) {
				return "zla godzina (oczekuje HH:MM)"
			}
		}
	}
	if optStringBad(prop(r, "label"), medLabelMax) {
		return "zla nazwa leku"
	}
	if _, ok := readChild(prop(r, "child")); !ok {
		return "zle dziecko"
	}
	return ""
}

/*
Godziny przypomnienia normalizuje serwer: bez duplikatow, rosnaco,

	najwyzej 8 - dwa telefony z tymi samymi godzinami daja ten sam wiersz.
*/
func normalizeTimes(v any) []string {
	seen := map[string]bool{}
	out := []string{}
	for _, t := range arrayOf(v) {
		if s, ok := t.(string); ok && timeRE.MatchString(s) && !seen[s] {
			seen[s] = true
			out = append(out, s)
		}
	}
	sort.Strings(out)
	if len(out) > medReminderMax {
		out = out[:medReminderMax]
	}
	return out
}

func splitTimes(s string) []string {
	out := []string{}
	for _, t := range strings.Split(s, ",") {
		if timeRE.MatchString(t) {
			out = append(out, t)
		}
	}
	return out
}

// trimmedOr to `v ? String(v).trim().slice(0, max) : def` (pola juz zwalidowane).
func trimmedOr(v any, max int, def any) any {
	if !truthy(v) {
		return def
	}
	return jsSlice(jsTrim(jsString(v)), max)
}

func boolInt(b bool) int64 {
	if b {
		return 1
	}
	return 0
}

// ---------- ksztalt odpowiedzi ----------

type eventWire struct {
	ID      string `json:"id"`
	Start   sqlNum `json:"start"`
	Finish  sqlNum `json:"finish"`
	Type    string `json:"type"`
	Note    string `json:"note"`
	Child   string `json:"child"`
	Deleted bool   `json:"deleted"`
	Rev     sqlNum `json:"rev"`
}

type medWire struct {
	ID      string `json:"id"`
	Given   sqlNum `json:"given"`
	Kind    string `json:"kind"`
	Name    string `json:"name"`
	Child   string `json:"child"`
	Deleted bool   `json:"deleted"`
	Rev     sqlNum `json:"rev"`
}

type symptomWire struct {
	ID      string `json:"id"`
	At      sqlNum `json:"at"`
	Kind    string `json:"kind"`
	Name    string `json:"name"`
	Value   sqlNum `json:"value"`
	Note    string `json:"note"`
	Child   string `json:"child"`
	Deleted bool   `json:"deleted"`
	Rev     sqlNum `json:"rev"`
}

type kidWire struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Gen     string `json:"gen"`
	Pos     sqlNum `json:"pos"`
	Deleted bool   `json:"deleted"`
	Rev     sqlNum `json:"rev"`
}

type medNoteWire struct {
	ID      string `json:"id"`
	MedKey  string `json:"medKey"`
	Note    string `json:"note"`
	Child   string `json:"child"`
	Deleted bool   `json:"deleted"`
	Rev     sqlNum `json:"rev"`
}

type medReminderWire struct {
	ID      string   `json:"id"`
	MedKey  string   `json:"medKey"`
	Label   string   `json:"label"`
	Times   []string `json:"times"`
	Enabled bool     `json:"enabled"`
	Child   string   `json:"child"`
	Deleted bool     `json:"deleted"`
	Rev     sqlNum   `json:"rev"`
}

type syncResponse struct {
	Rev             int64             `json:"rev"`
	MedsRev         int64             `json:"medsRev"`
	SympRev         int64             `json:"sympRev"`
	KidsRev         int64             `json:"kidsRev"`
	MedNotesRev     int64             `json:"medNotesRev"`
	MedRemindersRev int64             `json:"medRemindersRev"`
	Now             int64             `json:"now"`
	Events          []eventWire       `json:"events"`
	Meds            []medWire         `json:"meds"`
	Symptoms        []symptomWire     `json:"symptoms"`
	Kids            []kidWire         `json:"kids"`
	MedNotes        []medNoteWire     `json:"medNotes"`
	MedReminders    []medReminderWire `json:"medReminders"`
	AccountURL      string            `json:"accountUrl,omitempty"`
}

func headRev(tx *sql.Tx, table string) (int64, error) {
	var n sqlNum
	if err := tx.QueryRow("SELECT COALESCE(MAX(rev), 0) FROM " + table).Scan(&n); err != nil {
		return 0, err
	}
	return int64(n.float()), nil
}

const (
	sqlUpsertEvent = `
  INSERT INTO events (id, start, finish, type, note, child, deleted, rev)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    start = excluded.start, finish = excluded.finish, type = excluded.type,
    note = excluded.note, child = excluded.child,
    deleted = excluded.deleted, rev = excluded.rev
`
	sqlUpsertMed = `
  INSERT INTO meds (id, given, kind, name, child, deleted, rev)
  VALUES (?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    given = excluded.given, kind = excluded.kind, name = excluded.name,
    child = excluded.child, deleted = excluded.deleted, rev = excluded.rev
`
	sqlUpsertSymptom = `
  INSERT INTO symptoms (id, at, kind, name, value, note, child, deleted, rev)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    at = excluded.at, kind = excluded.kind, name = excluded.name,
    value = excluded.value, note = excluded.note, child = excluded.child,
    deleted = excluded.deleted, rev = excluded.rev
`
	sqlUpsertKid = `
  INSERT INTO children (id, name, gen, pos, deleted, rev)
  VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    name = excluded.name, gen = excluded.gen, pos = excluded.pos,
    deleted = excluded.deleted, rev = excluded.rev
`
	sqlUpsertMedNote = `
  INSERT INTO med_notes (id, child, med_key, note, deleted, rev)
  VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    child = excluded.child, med_key = excluded.med_key, note = excluded.note,
    deleted = excluded.deleted, rev = excluded.rev
`
	sqlUpsertMedReminder = `
  INSERT INTO med_reminders (id, child, med_key, label, times, enabled, deleted, rev)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    child = excluded.child, med_key = excluded.med_key, label = excluded.label,
    times = excluded.times, enabled = excluded.enabled,
    deleted = excluded.deleted, rev = excluded.rev
`
)

type syncBatch struct {
	events, meds, symptoms, kids, medNotes, medReminders []any
}

func (b syncBatch) size() int {
	return len(b.events) + len(b.meds) + len(b.symptoms) + len(b.kids) + len(b.medNotes) + len(b.medReminders)
}

func (s *server) handleSync(w http.ResponseWriter, r *http.Request) {
	body, ok := readJSON(w, r, bodyMax)
	if !ok {
		return
	}
	cursor := func(name string) float64 {
		f, _ := finite(prop(body, name))
		return f
	}
	b := syncBatch{
		events:       arrayOf(prop(body, "changes")),
		meds:         arrayOf(prop(body, "medsChanges")),
		symptoms:     arrayOf(prop(body, "sympChanges")),
		kids:         arrayOf(prop(body, "kidsChanges")),
		medNotes:     arrayOf(prop(body, "medNotesChanges")),
		medReminders: arrayOf(prop(body, "medRemindersChanges")),
	}
	if b.size() > syncChangesMax {
		jsonError(w, http.StatusBadRequest, "za duzo zmian")
		return
	}
	checks := []struct {
		list  []any
		valid func(any) string
		what  string
	}{
		{b.events, validateEvent, "odrzucone zdarzenie: "},
		{b.meds, validateMed, "odrzucony lek: "},
		{b.symptoms, validateSymptom, "odrzucony objaw: "},
		{b.kids, validateKid, "odrzucona osoba: "},
		{b.medNotes, validateMedNote, "odrzucona notatka leku: "},
		{b.medReminders, validateMedReminder, "odrzucone przypomnienie: "},
	}
	for _, c := range checks {
		for _, item := range c.list {
			if bad := c.valid(item); bad != "" {
				jsonError(w, http.StatusBadRequest, c.what+bad)
				return
			}
		}
	}

	/* Zapis i odczyt w jednej transakcji: odpowiedz jest spojnym obrazem bazy
	   (rev i listy z tej samej chwili), a blad w polowie cofa cala paczke. */
	tx, err := s.db.Begin()
	if err != nil {
		logErr("sync failed %v", err)
		jsonError(w, http.StatusInternalServerError, "zapis nieudany")
		return
	}
	defer tx.Rollback()
	if b.size() > 0 {
		if err := writeBatch(tx, b); err != nil {
			logErr("sync failed %v", err)
			jsonError(w, http.StatusInternalServerError, "zapis nieudany")
			return
		}
	}
	resp, err := s.readSync(tx, cursor)
	if err == nil {
		err = tx.Commit()
	}
	if err != nil {
		logErr("sync failed %v", err)
		jsonError(w, http.StatusInternalServerError, "zapis nieudany")
		return
	}
	writeJSON(w, http.StatusOK, resp)
}

func writeBatch(tx *sql.Tx, b syncBatch) error {
	var err error
	exec := func(q string, args ...any) {
		if err == nil {
			_, err = tx.Exec(q, args...)
		}
	}
	rev, herr := headRev(tx, "events")
	if herr != nil {
		return herr
	}
	for _, e := range b.events {
		rev++
		child, _ := readChild(prop(e, "child"))
		var finish any
		if f, ok := finite(prop(e, "finish")); ok {
			finish = jsRound(f)
		}
		start, _ := finite(prop(e, "start"))
		var note any
		if n := prop(e, "note"); truthy(n) {
			note = jsSlice(jsString(n), 500)
		}
		typ, _ := isString(prop(e, "type"))
		id, _ := isString(prop(e, "id"))
		exec(sqlUpsertEvent, id, jsRound(start), finish, typ, note, child, boolInt(truthy(prop(e, "deleted"))), rev)
	}

	mrev, herr := headRev(tx, "meds")
	if herr != nil {
		return herr
	}
	for _, m := range b.meds {
		mrev++
		child, _ := readChild(prop(m, "child"))
		given, _ := finite(prop(m, "given"))
		kind, _ := isString(prop(m, "kind"))
		id, _ := isString(prop(m, "id"))
		exec(sqlUpsertMed, id, jsRound(given), kind, trimmedOr(prop(m, "name"), 80, nil), child,
			boolInt(truthy(prop(m, "deleted"))), mrev)
	}

	srev, herr := headRev(tx, "symptoms")
	if herr != nil {
		return herr
	}
	for _, sy := range b.symptoms {
		srev++
		child, _ := readChild(prop(sy, "child"))
		at, _ := finite(prop(sy, "at"))
		kind, _ := isString(prop(sy, "kind"))
		id, _ := isString(prop(sy, "id"))
		var value any
		if v, ok := finite(prop(sy, "value")); ok {
			value = v
		}
		exec(sqlUpsertSymptom, id, jsRound(at), kind, trimmedOr(prop(sy, "name"), 80, nil), value,
			trimmedOr(prop(sy, "note"), 500, nil), child, boolInt(truthy(prop(sy, "deleted"))), srev)
	}

	krev, herr := headRev(tx, "children")
	if herr != nil {
		return herr
	}
	for _, c := range b.kids {
		krev++
		id, _ := isString(prop(c, "id"))
		name, _ := isString(prop(c, "name"))
		pos := 0.0
		if p, ok := finite(prop(c, "pos")); ok {
			pos = jsRound(p)
		}
		exec(sqlUpsertKid, id, jsSlice(jsTrim(name), 40), trimmedOr(prop(c, "gen"), 40, ""), pos,
			boolInt(truthy(prop(c, "deleted"))), krev)
	}

	// Tozsamosc notatki i przypomnienia liczy serwer z pary (osoba, lek),
	// celowo ignorujac `id` z telefonu - dwa telefony trafiaja w jeden wiersz.
	nrev, herr := headRev(tx, "med_notes")
	if herr != nil {
		return herr
	}
	for _, n := range b.medNotes {
		nrev++
		child, _ := readChild(prop(n, "child"))
		key, _ := isString(prop(n, "medKey"))
		exec(sqlUpsertMedNote, child+"|"+key, child, key, trimmedOr(prop(n, "note"), medNoteMax, ""),
			boolInt(truthy(prop(n, "deleted"))), nrev)
	}

	rrev, herr := headRev(tx, "med_reminders")
	if herr != nil {
		return herr
	}
	for _, rm := range b.medReminders {
		rrev++
		child, _ := readChild(prop(rm, "child"))
		key, _ := isString(prop(rm, "medKey"))
		times := normalizeTimes(prop(rm, "times"))
		enabled := int64(1)
		if v, ok := prop(rm, "enabled").(bool); ok && !v {
			enabled = 0
		}
		// Harmonogram bez godzin nie ma po co istniec - jak usuniety.
		deleted := truthy(prop(rm, "deleted")) || len(times) == 0
		exec(sqlUpsertMedReminder, child+"|"+key, child, key, trimmedOr(prop(rm, "label"), medLabelMax, ""),
			strings.Join(times, ","), enabled, boolInt(deleted), rrev)
	}
	return err
}

func (s *server) readSync(tx *sql.Tx, cursor func(string) float64) (*syncResponse, error) {
	out := &syncResponse{
		Events: []eventWire{}, Meds: []medWire{}, Symptoms: []symptomWire{},
		Kids: []kidWire{}, MedNotes: []medNoteWire{}, MedReminders: []medReminderWire{},
		AccountURL: s.cfg.accountURL,
	}
	var err error
	for _, h := range []struct {
		table string
		dst   *int64
	}{
		{"events", &out.Rev}, {"meds", &out.MedsRev}, {"symptoms", &out.SympRev},
		{"children", &out.KidsRev}, {"med_notes", &out.MedNotesRev}, {"med_reminders", &out.MedRemindersRev},
	} {
		if *h.dst, err = headRev(tx, h.table); err != nil {
			return nil, err
		}
	}
	out.Now = nowMs()

	// Odsylamy wpisy WSZYSTKICH osob; filtruje je klient.
	err = queryEach(tx, "SELECT id, start, finish, type, note, child, deleted, rev FROM events WHERE rev > ? ORDER BY rev",
		cursor("since"), func(rows *sql.Rows) error {
			var v eventWire
			var note, child sql.NullString
			var del sqlNum
			if err := rows.Scan(&v.ID, &v.Start, &v.Finish, &v.Type, &note, &child, &del, &v.Rev); err != nil {
				return err
			}
			v.Note, v.Child, v.Deleted = textOr(note, ""), textOr(child, defaultChild), del.truthy()
			out.Events = append(out.Events, v)
			return nil
		})
	if err != nil {
		return nil, err
	}
	err = queryEach(tx, "SELECT id, given, kind, name, child, deleted, rev FROM meds WHERE rev > ? ORDER BY rev",
		cursor("medsSince"), func(rows *sql.Rows) error {
			var v medWire
			var name, child sql.NullString
			var del sqlNum
			if err := rows.Scan(&v.ID, &v.Given, &v.Kind, &name, &child, &del, &v.Rev); err != nil {
				return err
			}
			v.Name, v.Child, v.Deleted = textOr(name, ""), textOr(child, defaultChild), del.truthy()
			out.Meds = append(out.Meds, v)
			return nil
		})
	if err != nil {
		return nil, err
	}
	err = queryEach(tx, "SELECT id, at, kind, name, value, note, child, deleted, rev FROM symptoms WHERE rev > ? ORDER BY rev",
		cursor("sympSince"), func(rows *sql.Rows) error {
			var v symptomWire
			var name, note, child sql.NullString
			var del sqlNum
			if err := rows.Scan(&v.ID, &v.At, &v.Kind, &name, &v.Value, &note, &child, &del, &v.Rev); err != nil {
				return err
			}
			v.Name, v.Note, v.Child, v.Deleted = textOr(name, ""), textOr(note, ""), textOr(child, defaultChild), del.truthy()
			out.Symptoms = append(out.Symptoms, v)
			return nil
		})
	if err != nil {
		return nil, err
	}
	err = queryEach(tx, "SELECT id, name, gen, pos, deleted, rev FROM children WHERE rev > ? ORDER BY rev",
		cursor("kidsSince"), func(rows *sql.Rows) error {
			var v kidWire
			var name, gen sql.NullString
			var del sqlNum
			if err := rows.Scan(&v.ID, &name, &gen, &v.Pos, &del, &v.Rev); err != nil {
				return err
			}
			v.Name, v.Gen, v.Deleted = textOr(name, ""), textOr(gen, ""), del.truthy()
			out.Kids = append(out.Kids, v)
			return nil
		})
	if err != nil {
		return nil, err
	}
	err = queryEach(tx, "SELECT id, child, med_key, note, deleted, rev FROM med_notes WHERE rev > ? ORDER BY rev",
		cursor("medNotesSince"), func(rows *sql.Rows) error {
			var v medNoteWire
			var child, note sql.NullString
			var del sqlNum
			if err := rows.Scan(&v.ID, &child, &v.MedKey, &note, &del, &v.Rev); err != nil {
				return err
			}
			v.Note, v.Child, v.Deleted = textOr(note, ""), textOr(child, defaultChild), del.truthy()
			out.MedNotes = append(out.MedNotes, v)
			return nil
		})
	if err != nil {
		return nil, err
	}
	err = queryEach(tx, "SELECT id, child, med_key, label, times, enabled, deleted, rev FROM med_reminders WHERE rev > ? ORDER BY rev",
		cursor("medRemindersSince"), func(rows *sql.Rows) error {
			var v medReminderWire
			var child, label, times sql.NullString
			var en, del sqlNum
			if err := rows.Scan(&v.ID, &child, &v.MedKey, &label, &times, &en, &del, &v.Rev); err != nil {
				return err
			}
			v.Label, v.Times = textOr(label, ""), splitTimes(times.String)
			v.Enabled, v.Child, v.Deleted = en.truthy(), textOr(child, defaultChild), del.truthy()
			out.MedReminders = append(out.MedReminders, v)
			return nil
		})
	if err != nil {
		return nil, err
	}
	return out, nil
}

type querier interface {
	Query(query string, args ...any) (*sql.Rows, error)
}

func queryEach(q querier, query string, arg any, each func(*sql.Rows) error) error {
	rows, err := q.Query(query, arg)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		if err := each(rows); err != nil {
			return err
		}
	}
	return rows.Err()
}
