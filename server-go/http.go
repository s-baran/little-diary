// Little Diary - backend w Go, wymienny z server/server.js.
// Copyright (C) 2026 Szymon Baran. AGPL-3.0-or-later, patrz LICENSE.

package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"
)

const (
	bodyMax = 256 * 1024
	// Ile jeszcze czytamy (i wyrzucamy) po przekroczeniu limitu, zeby klient
	// zdazyl dostac 413, zanim zamkniemy polaczenie.
	bodyDrainMax     = 8 * 1024 * 1024
	bodyDrainTimeout = 10 * time.Second
)

/*
Frontend (web/) nie ma niczego inline, a `fetch` idzie tylko do wlasnego

	originu - CSP jest scisla, bez 'unsafe-inline' i 'unsafe-eval'. Ten sam
	tekst co w server.js.
*/
var csp = strings.Join([]string{
	"default-src 'self'",
	"script-src 'self'",
	"style-src 'self'",
	"img-src 'self'",
	"connect-src 'self'",
	"manifest-src 'self'",
	"worker-src 'self'",
	"object-src 'none'",
	"base-uri 'none'",
	"form-action 'self'",
	"frame-ancestors 'none'",
}, "; ")

func setSecurityHeaders(h http.Header) {
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Referrer-Policy", "same-origin")
	h.Set("X-Frame-Options", "DENY")
	h.Set("Content-Security-Policy", csp)
}

// send to `send` z Node: tekst bez Content-Type (Go nie zgaduje typu).
func send(w http.ResponseWriter, status int, body string) {
	h := w.Header()
	h["Content-Type"] = nil
	h.Set("Content-Length", strconv.Itoa(len(body)))
	w.WriteHeader(status)
	io.WriteString(w, body)
}

// marshalJS to JSON.stringify: bez zamiany <, > i & na \u00XX.
func marshalJS(v any) []byte {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return []byte(`{"error":"blad serializacji"}`)
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n"))
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	data := marshalJS(v)
	h := w.Header()
	h.Set("Content-Type", "application/json; charset=utf-8")
	h.Set("Content-Length", strconv.Itoa(len(data)))
	w.WriteHeader(status)
	w.Write(data)
}

type errBody struct {
	Error    string `json:"error"`
	LoginURL string `json:"loginUrl,omitempty"`
}

func jsonError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, errBody{Error: msg})
}

/*
Za duze cialo: najpierw czytamy i wyrzucamy reszte (do bodyDrainMax albo

	bodyDrainTimeout), potem 413 z `Connection: close`. Zamkniecie gniazda
	z nieprzeczytanymi danymi konczy sie RST, ktory potrafi zjesc odpowiedz
	po stronie klienta - stad to oproznianie, jak w Node.
*/
func rejectTooLarge(w http.ResponseWriter, r *http.Request) {
	rc := http.NewResponseController(w)
	_ = rc.SetReadDeadline(time.Now().Add(bodyDrainTimeout))
	_, _ = io.CopyN(io.Discard, r.Body, bodyDrainMax)
	_ = rc.SetReadDeadline(time.Time{})
	w.Header().Set("Connection", "close")
	writeJSON(w, http.StatusRequestEntityTooLarge, errBody{Error: "payload too large"})
}

var errTooLarge = errors.New("payload too large")

// readBody czyta cialo do limitu; po przekroczeniu sam odpowiada 413
// i zwraca errTooLarge (wtedy handler juz nic nie wysyla).
func readBody(w http.ResponseWriter, r *http.Request, limit int64) ([]byte, error) {
	if r.ContentLength > limit {
		rejectTooLarge(w, r)
		return nil, errTooLarge
	}
	data, err := io.ReadAll(io.LimitReader(r.Body, limit+1))
	if int64(len(data)) > limit {
		rejectTooLarge(w, r)
		return nil, errTooLarge
	}
	return data, err
}

/*
readJSON: cialo + JSON.parse. Zwraca ok=false, gdy odpowiedz juz poszla

	(413 albo 400 "bad json"). Cialo musi byc obiektem JSON: `null`, tablica,
	liczba czy napis to zly JSON (400), tak samo jak w Node (readJsonObject).
*/
func readJSON(w http.ResponseWriter, r *http.Request, limit int64) (any, bool) {
	data, err := readBody(w, r, limit)
	if err == errTooLarge {
		return nil, false
	}
	var v any
	if err == nil {
		v, err = parseJSON(data)
	}
	if _, isObj := v.(map[string]any); err != nil || !isObj {
		jsonError(w, http.StatusBadRequest, "bad json")
		return nil, false
	}
	return v, true
}

// readJSONLoose: jak w /api/push/test i /pending - puste cialo to `{}`,
// a smieci to brak danych (bez bledu). ok=false tylko po 413.
func readJSONLoose(w http.ResponseWriter, r *http.Request, limit int64) (any, bool) {
	data, err := readBody(w, r, limit)
	if err == errTooLarge {
		return nil, false
	}
	if err != nil {
		return nil, true
	}
	if len(data) == 0 {
		data = []byte("{}")
	}
	v, _ := parseJSON(data)
	return v, true
}

// ---------- routing ----------

func (s *server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	setSecurityHeaders(w.Header())

	urlPath, err := decodeURIComponent(urlPathname(r.RequestURI))
	if err != nil {
		send(w, http.StatusBadRequest, "bad request")
		return
	}

	// Zapowiedziane za duze cialo odrzucamy od razu, na kazdej sciezce i przed
	// sprawdzeniem sesji. Cialo bez Content-Length (chunked) pilnuje readBody.
	if r.ContentLength > bodyMax {
		rejectTooLarge(w, r)
		return
	}

	if urlPath == "/api/health" {
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
		return
	}

	if urlPath == "/api/login" && r.Method == http.MethodPost {
		s.handleLogin(w, r)
		return
	}

	if urlPath == "/api/logout" && r.Method == http.MethodPost {
		s.handleLogout(w, r)
		return
	}

	if strings.HasPrefix(urlPath, "/api/") {
		token, present := parseCookies(r).authCookie()
		if !s.auth.tokenValid(token, present) {
			writeJSON(w, http.StatusUnauthorized, errBody{Error: "unauthorized", LoginURL: s.cfg.loginURL})
			return
		}
		switch {
		case urlPath == "/api/sync" && r.Method == http.MethodPost:
			s.handleSync(w, r)
		case urlPath == "/api/suggestions" && r.Method == http.MethodGet:
			s.handleSuggestionsGet(w, r)
		case urlPath == "/api/suggestions" && r.Method == http.MethodPost:
			s.handleSuggestionsPost(w, r)
		case urlPath == "/api/push/key" && r.Method == http.MethodGet:
			writeJSON(w, http.StatusOK, map[string]string{"key": s.vapid.publicKey})
		case urlPath == "/api/push/subscribe" && r.Method == http.MethodPost:
			s.handleSubscribe(w, r)
		case urlPath == "/api/push/unsubscribe" && r.Method == http.MethodPost:
			s.handleUnsubscribe(w, r)
		case urlPath == "/api/push/test" && r.Method == http.MethodPost:
			s.handlePushTest(w, r)
		case urlPath == "/api/push/pending" && r.Method == http.MethodPost:
			s.handlePending(w, r)
		default:
			jsonError(w, http.StatusNotFound, "not found")
		}
		return
	}

	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		send(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	s.web.serve(w, r, urlPath)
}

// ---------- logowanie ----------

func (s *server) handleLogin(w http.ResponseWriter, r *http.Request) {
	ip := clientIP(r, s.cfg.trustProxy)
	if s.throttle.throttled(ip) {
		w.Header().Set("Retry-After", "600")
		jsonError(w, http.StatusTooManyRequests, "Za duzo prob. Sprobuj za 10 minut.")
		return
	}
	body, ok := readJSON(w, r, bodyMax)
	if !ok {
		return
	}
	if !s.auth.passwordMatches(prop(body, "password")) {
		s.throttle.noteFailure(ip)
		jsonError(w, http.StatusUnauthorized, "Zle haslo")
		return
	}
	s.throttle.reset(ip)
	w.Header().Add("Set-Cookie", cookieName+"="+s.auth.makeToken()+"; "+cookieBase+
		"; Max-Age="+strconv.Itoa(tokenDays*86400))
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

type logoutBody struct {
	OK       bool   `json:"ok"`
	LoginURL string `json:"loginUrl,omitempty"`
}

/*
Wylogowanie uniewaznia niesiony token (nowe i stare ciasteczko) po stronie

	serwera, a nie tylko kasuje ciasteczka - inaczej skopiowany token dzialalby
	jeszcze do 400 dni. Zly albo brakujacy token niczego nie wpisuje.
*/
func (s *server) handleLogout(w http.ResponseWriter, r *http.Request) {
	jar := parseCookies(r)
	revoked := 0
	for _, name := range []string{cookieName, cookieNameOld} {
		v, present := jar[name]
		ok, err := s.auth.revokeToken(v, present)
		if err != nil {
			logWarn("sesje: nie udalo sie uniewaznic tokenu: %v", err)
		}
		if ok {
			revoked++
		}
	}
	if revoked > 0 {
		s.auth.pruneRevoked()
	}
	h := w.Header()
	h.Add("Set-Cookie", cookieName+"=; "+cookieBase+"; Max-Age=0")
	h.Add("Set-Cookie", cookieNameOld+"=; "+cookieBase+"; Max-Age=0")
	writeJSON(w, http.StatusOK, logoutBody{OK: true, LoginURL: s.cfg.loginURL})
}
