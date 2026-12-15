// Little Diary - backend w Go, wymienny z server/server.js.
// Copyright (C) 2026 Szymon Baran. AGPL-3.0-or-later, patrz LICENSE.

package main

/* Logowanie, ciasteczka i limit prob. Format tokenu i ciasteczek jest
   ten sam co w Node, bo telefony zalogowane na jednym backendzie nie moga
   zostac wylogowane po przejsciu na drugi:

     token = <wygasniecie w ms> "." base64url(HMAC-SHA256(APP_SECRET, <wygasniecie>))

   Ciasteczko `ld_auth`, a stare `sen_auth` dalej jest czytane. */

import (
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"math"
	"net"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Token wazny 400 dni: logowanie o 3 w nocy byloby gorsze niz dlugi token.
const tokenDays = 400

const (
	cookieName    = "ld_auth"
	cookieNameOld = "sen_auth"
	cookieBase    = "Path=/; HttpOnly; Secure; SameSite=Lax"
)

func nowMs() int64 { return time.Now().UnixMilli() }

type auth struct {
	db       *sql.DB
	password string
	secret   string
}

func (a *auth) sign(value string) string {
	m := hmac.New(sha256.New, []byte(a.secret))
	m.Write([]byte(value))
	return base64.RawURLEncoding.EncodeToString(m.Sum(nil))
}

func (a *auth) makeToken() string {
	payload := strconv.FormatInt(nowMs()+tokenDays*86400*1000, 10)
	return payload + "." + a.sign(payload)
}

// tokenSigned: podpis i termin, bez listy uniewaznionych (tokenSigned w Node).
func (a *auth) tokenSigned(token string, present bool) bool {
	if !present {
		return false
	}
	dot := strings.LastIndexByte(token, '.')
	if dot < 1 {
		return false
	}
	mac := []byte(token[dot+1:])
	expected := []byte(a.sign(token[:dot]))
	if len(mac) != len(expected) || subtle.ConstantTimeCompare(mac, expected) != 1 {
		return false
	}
	return jsNumber(token[:dot]) > float64(nowMs())
}

func tokenHash(token string) string {
	h := sha256.Sum256([]byte(token))
	return hex.EncodeToString(h[:])
}

func (a *auth) tokenValid(token string, present bool) bool {
	if !a.tokenSigned(token, present) {
		return false
	}
	var one int
	err := a.db.QueryRow("SELECT 1 FROM revoked_tokens WHERE hash = ?", tokenHash(token)).Scan(&one)
	if err == sql.ErrNoRows {
		return true
	}
	if err != nil {
		// Baza nie odpowiada - bezpieczniej odmowic niz wpuscic.
		logErr("sesje: sprawdzenie revoked_tokens nieudane: %v", err)
		return false
	}
	return false
}

// revokeToken wpisuje wazny token na liste uniewaznionych (wylogowanie).
func (a *auth) revokeToken(token string, present bool) (bool, error) {
	if !a.tokenSigned(token, present) {
		return false, nil
	}
	expires := jsNumber(token[:strings.LastIndexByte(token, '.')])
	if math.IsNaN(expires) || math.IsInf(expires, 0) {
		expires = float64(nowMs() + tokenDays*86400*1000)
	}
	_, err := a.db.Exec("INSERT OR REPLACE INTO revoked_tokens (hash, expires) VALUES (?, ?)",
		tokenHash(token), math.Floor(expires))
	return err == nil, err
}

func (a *auth) pruneRevoked() {
	r, err := a.db.Exec("DELETE FROM revoked_tokens WHERE expires < ?", nowMs())
	if err != nil {
		logWarn("sesje: sprzatanie revoked_tokens nieudane: %v", err)
		return
	}
	if n, _ := r.RowsAffected(); n > 0 {
		fmt.Printf("sesje: usunieto %d wygaslych wpisow z revoked_tokens\n", n)
	}
}

func (a *auth) passwordMatches(given any) bool {
	s := ""
	if given != nil {
		s = jsString(given)
	}
	x := sha256.Sum256([]byte(s))
	y := sha256.Sum256([]byte(a.password))
	return subtle.ConstantTimeCompare(x[:], y[:]) == 1
}

// cookieJar to parseCookies z Node: kolejne `nazwa=wartosc` po `;`,
// pozniejszy duplikat nadpisuje wczesniejszy.
type cookieJar map[string]string

func parseCookies(r *http.Request) cookieJar {
	out := cookieJar{}
	header := strings.Join(r.Header.Values("Cookie"), "; ")
	for _, part := range strings.Split(header, ";") {
		if i := strings.IndexByte(part, '='); i > 0 {
			out[jsTrim(part[:i])] = jsTrim(part[i+1:])
		}
	}
	return out
}

// authCookie to `jar.ld_auth || jar.sen_auth`.
func (j cookieJar) authCookie() (string, bool) {
	if v := j[cookieName]; v != "" {
		return v, true
	}
	v, ok := j[cookieNameOld]
	return v, ok
}

// ---------- limit prob logowania ----------
// Haslo jest krotkie i latwe do wpisania po ciemku, wiec to limitowanie jest
// tym, co realnie chroni endpoint przed zgadywaniem.

const (
	attemptWindow = 10 * time.Minute
	attemptMax    = 10
)

type throttle struct {
	mu   sync.Mutex
	hits map[string][]time.Time
}

func newThrottle() *throttle { return &throttle{hits: map[string][]time.Time{}} }

func (t *throttle) live(ip string, now time.Time) []time.Time {
	var out []time.Time
	for _, h := range t.hits[ip] {
		if now.Sub(h) < attemptWindow {
			out = append(out, h)
		}
	}
	return out
}

func (t *throttle) throttled(ip string) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	hits := t.live(ip, time.Now())
	t.hits[ip] = hits
	return len(hits) >= attemptMax
}

func (t *throttle) noteFailure(ip string) {
	t.mu.Lock()
	hits := append(t.hits[ip], time.Now())
	t.hits[ip] = hits
	t.mu.Unlock()
	logWarn("nieudane logowanie z %s (%d/%d)", ip, len(hits), attemptMax)
}

func (t *throttle) reset(ip string) {
	t.mu.Lock()
	delete(t.hits, ip)
	t.mu.Unlock()
}

// Sprzatanie, zeby mapa nie rosla w nieskonczonosc przy skanerach.
func (t *throttle) sweep() {
	t.mu.Lock()
	defer t.mu.Unlock()
	now := time.Now()
	for ip := range t.hits {
		if live := t.live(ip, now); len(live) > 0 {
			t.hits[ip] = live
		} else {
			delete(t.hits, ip)
		}
	}
}

var trustProxyRE = regexp.MustCompile(`(?i)^(1|true|yes|on)$`)

/*
Adres klienta do limitu prob. Naglowkom proxy ufamy tylko przy

	APP_TRUST_PROXY=1; wtedy najpierw X-Real-IP, potem OSTATNI adres
	z X-Forwarded-For (poczatek listy podaje klient i moze go podrobic).
	Domyslnie liczy sie adres z gniazda.
*/
func clientIP(r *http.Request, trustProxy bool) string {
	if trustProxy {
		if real := jsTrim(strings.Join(r.Header.Values("X-Real-Ip"), ", ")); real != "" {
			return real
		}
		if fwd := strings.Join(r.Header.Values("X-Forwarded-For"), ", "); jsTrim(fwd) != "" {
			last := ""
			for _, s := range strings.Split(fwd, ",") {
				if s = jsTrim(s); s != "" {
					last = s
				}
			}
			if last != "" {
				return last
			}
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil || host == "" {
		return "unknown"
	}
	return host
}

func logWarn(format string, args ...any) { fmt.Fprintf(os.Stderr, format+"\n", args...) }
func logErr(format string, args ...any)  { fmt.Fprintf(os.Stderr, format+"\n", args...) }
