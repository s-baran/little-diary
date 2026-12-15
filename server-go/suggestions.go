// Little Diary - backend w Go, wymienny z server/server.js.
// Copyright (C) 2026 Szymon Baran. AGPL-3.0-or-later, patrz LICENSE.

package main

/* Podpowiedzi nazw wpisywanych recznie ("Inne..." w lekach i objawach).

   GET  /api/suggestions?child=main  -> { child, med: [...], symptom: [...] }
   POST /api/suggestions { child, ops: [{op:'add'|'del', field, name, at}] }

   Operacje ida paczka, bo telefon offline zbiera je w kolejce. Klucz to
   nazwa po trim + malych literach, zeby "nurofen" i "Nurofen " byly jednym
   wpisem; `name` trzyma pisownie z ostatniego uzycia. */

import (
	"net/http"
)

const sqlAddSuggestion = `
  INSERT INTO suggestions (child, field, key, name, uses, last_used, deleted)
  VALUES (?, ?, ?, ?, 1, ?, 0)
  ON CONFLICT(child, field, key) DO UPDATE SET
    name = excluded.name,
    uses = CASE WHEN suggestions.deleted THEN 1 ELSE suggestions.uses + 1 END,
    last_used = MAX(suggestions.last_used, excluded.last_used),
    deleted = 0
`

// suggestionKey: trim + male litery w regulach JS (lower() z SQLite nie zna
// polskich liter).
func suggestionKey(name string) string { return jsLower(jsTrim(name)) }

type suggestionsWire struct {
	Child   string   `json:"child"`
	Med     []string `json:"med"`
	Symptom []string `json:"symptom"`
}

// Najczesciej uzywane na gorze, przy remisie swiezsze.
func (s *server) suggestionsFor(child string) (*suggestionsWire, error) {
	out := &suggestionsWire{Child: child, Med: []string{}, Symptom: []string{}}
	rows, err := s.db.Query(`
  SELECT field, name, uses, last_used FROM suggestions
  WHERE child = ? AND deleted = 0
  ORDER BY uses DESC, last_used DESC
`, child)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var field, name string
		var uses, last sqlNum
		if err := rows.Scan(&field, &name, &uses, &last); err != nil {
			return nil, err
		}
		switch {
		case field == "med" && len(out.Med) < suggestionLimit:
			out.Med = append(out.Med, name)
		case field == "symptom" && len(out.Symptom) < suggestionLimit:
			out.Symptom = append(out.Symptom, name)
		}
	}
	return out, rows.Err()
}

func validateSuggestionOp(o any) string {
	if !isObject(o) {
		return "brak obiektu"
	}
	if op, _ := isString(prop(o, "op")); op != "add" && op != "del" {
		return "zla operacja"
	}
	if f, _ := isString(prop(o, "field")); f != "med" && f != "symptom" {
		return "zle pole"
	}
	if name, ok := isString(prop(o, "name")); !ok || jsTrim(name) == "" || jsLen(name) > 80 {
		return "zla nazwa"
	}
	if at := prop(o, "at"); at != nil {
		if _, ok := finite(at); !ok {
			return "zly czas"
		}
	}
	return ""
}

func (s *server) writeSuggestions(w http.ResponseWriter, child string) {
	out, err := s.suggestionsFor(child)
	if err != nil {
		logErr("suggestions failed %v", err)
		jsonError(w, http.StatusInternalServerError, "odczyt nieudany")
		return
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *server) handleSuggestionsGet(w http.ResponseWriter, r *http.Request) {
	var raw any
	if v, ok := searchParam(r.RequestURI, "child"); ok {
		raw = v
	}
	child, ok := readChild(raw)
	if !ok {
		jsonError(w, http.StatusBadRequest, "zle dziecko")
		return
	}
	s.writeSuggestions(w, child)
}

func (s *server) handleSuggestionsPost(w http.ResponseWriter, r *http.Request) {
	body, ok := readJSON(w, r, 64*1024)
	if !ok {
		return
	}
	child, ok := readChild(prop(body, "child"))
	if !ok {
		jsonError(w, http.StatusBadRequest, "zle dziecko")
		return
	}
	ops := arrayOf(prop(body, "ops"))
	if len(ops) > 200 {
		jsonError(w, http.StatusBadRequest, "za duzo operacji")
		return
	}
	for _, o := range ops {
		if bad := validateSuggestionOp(o); bad != "" {
			jsonError(w, http.StatusBadRequest, "odrzucona podpowiedz: "+bad)
			return
		}
	}
	if len(ops) > 0 {
		if err := s.applySuggestionOps(child, ops); err != nil {
			logErr("suggestions failed %v", err)
			jsonError(w, http.StatusInternalServerError, "zapis nieudany")
			return
		}
	}
	s.writeSuggestions(w, child)
}

func (s *server) applySuggestionOps(child string, ops []any) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, o := range ops {
		raw, _ := isString(prop(o, "name"))
		name := jsTrim(raw)
		field, _ := isString(prop(o, "field"))
		if op, _ := isString(prop(o, "op")); op == "add" {
			// `Math.round(o.at || Date.now())`
			at := float64(nowMs())
			if v := prop(o, "at"); truthy(v) {
				at, _ = finite(v)
			}
			if _, err := tx.Exec(sqlAddSuggestion, child, field, suggestionKey(name), name, jsRound(at)); err != nil {
				return err
			}
		} else {
			if _, err := tx.Exec("UPDATE suggestions SET deleted = 1 WHERE child = ? AND field = ? AND key = ?",
				child, field, suggestionKey(name)); err != nil {
				return err
			}
		}
	}
	return tx.Commit()
}
