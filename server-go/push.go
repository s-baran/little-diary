// Little Diary - backend w Go, wymienny z server/server.js.
// Copyright (C) 2026 Szymon Baran. AGPL-3.0-or-later, patrz LICENSE.

package main

/* Powiadomienia push: VAPID (JWT ES256) i wysylka SYGNALU bez tresci,
   dokladnie jak w Node. Szczegoly przypomnienia service worker dopytuje
   osobnym `fetch` do /api/push/pending, juz po zalogowanej sesji.

   Klucze VAPID siedza w tabeli `push_keys` (base64url: publiczny jako
   65-bajtowy punkt P-256, prywatny jako PKCS#8 DER) - ten sam zapis
   w obu backendach, wiec przejscie z Node na Go (i z powrotem) nie
   uniewaznia subskrypcji na telefonach. Klucz PRYWATNY nie opuszcza serwera. */

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"database/sql"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
)

type vapidKeys struct {
	publicKey  string // base64url, 65 bajtow 0x04||x||y
	privateKey *ecdsa.PrivateKey
	source     string
}

// b64decode jak Buffer.from(s, 'base64url') w Node: przyjmuje tez '+', '/'
// i dopelnienie '='.
func b64decode(s string) ([]byte, error) {
	s = strings.TrimRight(s, "=")
	s = strings.NewReplacer("+", "-", "/", "_").Replace(s)
	return base64.RawURLEncoding.DecodeString(s)
}

var b64 = base64.RawURLEncoding.EncodeToString

func parsePrivateKey(b64der string) (*ecdsa.PrivateKey, error) {
	der, err := b64decode(b64der)
	if err != nil {
		return nil, err
	}
	k, err := x509.ParsePKCS8PrivateKey(der)
	if err != nil {
		return nil, err
	}
	ec, ok := k.(*ecdsa.PrivateKey)
	if !ok || ec.Curve != elliptic.P256() {
		return nil, errors.New("klucz VAPID to nie P-256")
	}
	return ec, nil
}

func rawPublicKey(k *ecdsa.PrivateKey) ([]byte, error) {
	pub, err := k.PublicKey.ECDH()
	if err != nil {
		return nil, err
	}
	return pub.Bytes(), nil
}

/*
Pierwszenstwo maja zmienne VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY. Bez nich

	para z bazy, a gdy jej nie ma - nowa para, zapisana RAZ w bazie.
*/
func loadVapid(db *sql.DB, envPub, envPriv string) (*vapidKeys, error) {
	if envPub != "" && envPriv != "" {
		k, err := parsePrivateKey(envPriv)
		if err != nil {
			return nil, fmt.Errorf("VAPID_PRIVATE_KEY: %w", err)
		}
		return &vapidKeys{publicKey: envPub, privateKey: k, source: "env"}, nil
	}

	var pub, priv string
	err := db.QueryRow("SELECT public_key, private_key FROM push_keys WHERE id = ?", "vapid").Scan(&pub, &priv)
	if err == nil {
		k, err := parsePrivateKey(priv)
		if err != nil {
			return nil, fmt.Errorf("push_keys: %w", err)
		}
		return &vapidKeys{publicKey: pub, privateKey: k, source: "db"}, nil
	}
	if err != sql.ErrNoRows {
		return nil, err
	}

	k, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	raw, err := rawPublicKey(k)
	if err != nil {
		return nil, err
	}
	der, err := x509.MarshalPKCS8PrivateKey(k)
	if err != nil {
		return nil, err
	}
	pub = b64(raw)
	if _, err := db.Exec("INSERT INTO push_keys (id, public_key, private_key, created) VALUES (?, ?, ?, ?)",
		"vapid", pub, b64(der), nowMs()); err != nil {
		return nil, err
	}
	fmt.Println("push: wygenerowano nowa pare kluczy VAPID i zapisano w bazie")
	return &vapidKeys{publicKey: pub, privateKey: k, source: "db"}, nil
}

// `exp` nie moze byc dalej niz 24 h.
const vapidTTL = 12 * 3600

// origin to `new URL(endpoint).origin`: schemat i host malymi literami,
// bez domyslnego portu.
func origin(u *url.URL) string {
	host := strings.ToLower(u.Hostname())
	if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	if p := u.Port(); p != "" && !(u.Scheme == "https" && p == "443") && !(u.Scheme == "http" && p == "80") {
		host += ":" + p
	}
	return u.Scheme + "://" + host
}

/*
Naglowek `Authorization: vapid t=<JWT>, k=<klucz publiczny>`. Podpis JWS

	musi byc surowym r||s (po 32 bajty), a nie DER - inaczej usluga push
	odrzuca go z 401.
*/
func (v *vapidKeys) header(endpoint *url.URL, sub string) (string, error) {
	head := b64([]byte(`{"typ":"JWT","alg":"ES256"}`))
	payload := b64(marshalJS(struct {
		Aud string `json:"aud"`
		Exp int64  `json:"exp"`
		Sub string `json:"sub"`
	}{origin(endpoint), time.Now().Unix() + vapidTTL, sub}))
	input := head + "." + payload
	digest := sha256.Sum256([]byte(input))
	r, s, err := ecdsa.Sign(rand.Reader, v.privateKey, digest[:])
	if err != nil {
		return "", err
	}
	sig := make([]byte, 64)
	r.FillBytes(sig[:32])
	s.FillBytes(sig[32:])
	return "vapid t=" + input + "." + b64(sig) + ", k=" + v.publicKey, nil
}

var pushB64RE = regexp.MustCompile(`^[A-Za-z0-9_-]{0,255}$`)

/*
parseEndpoint: adres musi byc poprawnym URL-em z hostem. Jak `new URL()`

	w Node: biale znaki na brzegach sa obcinane, a po `https:` dowolna liczba
	ukosnikow (takze zadna albo `\`) znaczy to samo co `//`.
*/
func parseEndpoint(s string) (*url.URL, bool) {
	s = strings.TrimFunc(s, func(r rune) bool { return r <= 0x20 })
	if len(s) > 6 && equalFoldASCII(s[:6], "https:") {
		s = "https://" + strings.TrimLeft(s[6:], `/\`)
	}
	u, err := url.Parse(s)
	if err != nil || u.Host == "" || u.Hostname() == "" {
		return nil, false
	}
	return u, true
}

func validateSubscription(s any) string {
	if !isObject(s) {
		return "brak obiektu"
	}
	ep, ok := prop(s, "endpoint").(string)
	if !ok || jsLen(ep) > 1024 {
		return "zly endpoint"
	}
	u, ok := parseEndpoint(ep)
	if !ok {
		return "zly endpoint"
	}
	if u.Scheme != "https" {
		return "endpoint musi byc https"
	}
	keys := prop(s, "keys")
	if p := prop(keys, "p256dh"); p != nil && !pushB64RE.MatchString(jsString(p)) {
		return "zly p256dh"
	}
	if a := prop(keys, "auth"); a != nil && !pushB64RE.MatchString(jsString(a)) {
		return "zly auth"
	}
	return ""
}

// stringOrEmpty to `String(v || ”)`.
func stringOrEmpty(v any) string {
	if !truthy(v) {
		return ""
	}
	return jsString(v)
}

type pushResult struct {
	ok, gone bool
	status   int
}

/*
Jedno zadanie do uslugi push: puste cialo, same naglowki. 404/410 znaczy,

	ze subskrypcja jest martwa (apka odinstalowana, zgoda odwolana) - wtedy
	kasujemy wiersz. Kazdy inny blad tylko logujemy: chwilowa awaria uslugi
	nie moze kasowac dzialajacych subskrypcji.
*/
func (s *server) pushTo(endpoint string) pushResult {
	u, ok := parseEndpoint(endpoint)
	if !ok {
		logErr("push: wysylka nieudana zly adres")
		return pushResult{}
	}
	auth, err := s.vapid.header(u, s.cfg.vapidSub)
	if err != nil {
		logErr("push: wysylka nieudana %v", err)
		return pushResult{}
	}
	req, err := http.NewRequest(http.MethodPost, u.String(), nil)
	if err != nil {
		logErr("push: wysylka nieudana %v", err)
		return pushResult{}
	}
	req.Header.Set("Authorization", auth)
	req.Header.Set("TTL", "3600")
	req.Header.Set("Urgency", "normal")
	res, err := s.pushClient.Do(req)
	if err != nil {
		logErr("push: wysylka nieudana %v", err)
		return pushResult{}
	}
	io.Copy(io.Discard, io.LimitReader(res.Body, 64*1024))
	res.Body.Close()
	if res.StatusCode == 404 || res.StatusCode == 410 {
		if _, err := s.db.Exec("DELETE FROM push_subs WHERE endpoint = ?", endpoint); err != nil {
			logErr("push: kasowanie subskrypcji nieudane %v", err)
		}
		fmt.Printf("push: subskrypcja martwa (HTTP %d), skasowana\n", res.StatusCode)
		return pushResult{status: res.StatusCode, gone: true}
	}
	if res.StatusCode < 200 || res.StatusCode > 299 {
		logErr("push: usluga odrzucila zadanie, HTTP %d", res.StatusCode)
		return pushResult{status: res.StatusCode}
	}
	return pushResult{ok: true, status: res.StatusCode}
}

type pushSummary struct {
	Sent   int `json:"sent"`
	Failed int `json:"failed"`
	Gone   int `json:"gone"`
}

// pushToAll: do wszystkich subskrypcji albo tylko do jednego adresu.
// Liste czytamy w calosci przed wysylka, zeby nie trzymac bazy w trakcie sieci.
func (s *server) pushToAll(only string, onlySet bool) (pushSummary, error) {
	var out pushSummary
	var endpoints []string
	rows, err := s.db.Query("SELECT endpoint FROM push_subs")
	if err != nil {
		return out, err
	}
	for rows.Next() {
		var ep string
		if err := rows.Scan(&ep); err != nil {
			rows.Close()
			return out, err
		}
		if !onlySet || ep == only {
			endpoints = append(endpoints, ep)
		}
	}
	rows.Close()
	for _, ep := range endpoints {
		switch r := s.pushTo(ep); {
		case r.ok:
			out.Sent++
		case r.gone:
			out.Gone++
		default:
			out.Failed++
		}
	}
	return out, nil
}

// ---------- endpointy ----------

func (s *server) handleSubscribe(w http.ResponseWriter, r *http.Request) {
	body, ok := readJSON(w, r, 16*1024)
	if !ok {
		return
	}
	if bad := validateSubscription(body); bad != "" {
		jsonError(w, http.StatusBadRequest, "odrzucona subskrypcja: "+bad)
		return
	}
	keys := prop(body, "keys")
	ep, _ := prop(body, "endpoint").(string)
	_, err := s.db.Exec(`
  INSERT INTO push_subs (endpoint, p256dh, auth, created)
  VALUES (?, ?, ?, ?)
  ON CONFLICT(endpoint) DO UPDATE SET
    p256dh = excluded.p256dh,
    auth = excluded.auth
`, ep, stringOrEmpty(prop(keys, "p256dh")), stringOrEmpty(prop(keys, "auth")), nowMs())
	if err != nil {
		logErr("push: zapis subskrypcji nieudany %v", err)
		jsonError(w, http.StatusInternalServerError, "zapis nieudany")
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *server) handleUnsubscribe(w http.ResponseWriter, r *http.Request) {
	body, ok := readJSON(w, r, 16*1024)
	if !ok {
		return
	}
	ep, isStr := prop(body, "endpoint").(string)
	if !isStr || ep == "" {
		jsonError(w, http.StatusBadRequest, "zly endpoint")
		return
	}
	if _, err := s.db.Exec("DELETE FROM push_subs WHERE endpoint = ?", ep); err != nil {
		logErr("push: kasowanie subskrypcji nieudane %v", err)
		jsonError(w, http.StatusInternalServerError, "zapis nieudany")
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

/*
Push testowy: caly tor przegladarka -> baza -> usluga push -> service

	worker. Z endpointem budzi tylko ten telefon, bez niego - wszystkie.
*/
func (s *server) handlePushTest(w http.ResponseWriter, r *http.Request) {
	body, ok := readJSONLoose(w, r, 16*1024)
	if !ok {
		return
	}
	ep, isStr := prop(body, "endpoint").(string)
	out, err := s.pushToAll(ep, isStr && ep != "")
	if err != nil {
		logErr("push: odczyt subskrypcji nieudany %v", err)
		jsonError(w, http.StatusInternalServerError, "odczyt nieudany")
		return
	}
	writeJSON(w, http.StatusOK, out)
}
