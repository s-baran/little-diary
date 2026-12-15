// Little Diary - backend w Go, wymienny z server/server.js.
// Copyright (C) 2026 Szymon Baran. AGPL-3.0-or-later, patrz LICENSE.

package main

/* Testy jednostkowe tego, czego testy API (tests/api/) nie widza z zewnatrz:
   semantyki JS w walidacji, arytmetyki zmiany czasu i szyfrowania push.
   Zachowanie HTTP sprawdzaja testy API, wspolne dla Node i Go. */

import (
	"bytes"
	"crypto/ecdh"
	"math"
	"testing"
	"time"
)

// RFC 8291, dodatek A: pelny przyklad szyfrowania powiadomienia.
func TestEncryptPushRFC8291(t *testing.T) {
	dec := func(s string) []byte {
		b, err := b64decode(s)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	asKey, err := ecdh.P256().NewPrivateKey(dec("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"))
	if err != nil {
		t.Fatal(err)
	}
	got, err := encryptPushWith(
		dec("BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4"),
		dec("BTBZMqHH6r4Tts7J_aSIgg"),
		[]byte("When I grow up, I want to be a watermelon"),
		asKey,
		dec("DGv6ra1nlYgDCS1FRnbzlw"),
	)
	if err != nil {
		t.Fatal(err)
	}
	want := dec("DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN")
	if !bytes.Equal(got, want) {
		t.Fatalf("zly szyfrogram:\n got %s\nwant %s", b64(got), b64(want))
	}
}

func TestJSHelpers(t *testing.T) {
	if jsRound(2.5) != 3 || jsRound(-2.5) != -2 || jsRound(-0.4) != 0 || jsRound(0.49999999999999994) != 0 {
		t.Error("jsRound")
	}
	if jsLen("a\U0001F600") != 3 || jsSlice("ab\U0001F600", 3) != "ab\ufffd" || jsSlice("abc", 2) != "ab" {
		t.Error("jsLen/jsSlice")
	}
	if jsTrim("\u00a0\ufeff x \u2028") != "x" || jsTrim("\u0085x") != "\u0085x" {
		t.Error("jsTrim")
	}
	if jsLower("NUROFEN \u0141\u00d3D\u0179") != "nurofen \u0142\u00f3d\u017a" || jsLower("\u039f\u0394\u039f\u03a3") != "\u03bf\u03b4\u03bf\u03c2" {
		t.Error("jsLower")
	}
	for s, want := range map[string]float64{"": 0, " 12 ": 12, "0x10": 16, "1e3": 1000, "1.": 1, "Infinity": math.Inf(1)} {
		if got := jsNumber(s); got != want {
			t.Errorf("jsNumber(%q) = %v", s, got)
		}
	}
	for _, s := range []string{"abc", "1_000", "inf", "nan", "0x1p3", "-0x10"} {
		if !math.IsNaN(jsNumber(s)) {
			t.Errorf("jsNumber(%q) powinno byc NaN", s)
		}
	}
	if jsString([]any{"a", nil, 1.0, true}) != "a,,1,true" || jsString(1e21) != "1e+21" || jsString(map[string]any{}) != "[object Object]" {
		t.Error("jsString")
	}
}

func TestURLPathname(t *testing.T) {
	cases := map[string]string{
		"/":                         "/",
		"/app.js?x=1":               "/app.js",
		"/../server/server.js":      "/server/server.js",
		"/%2e%2e/server/server.js":  "/server/server.js",
		"/a/%2E./b":                 "/b",
		"/..%2fserver":              "/..%2fserver",
		`/..\server\server.js`:      "/server/server.js",
		"//etc/passwd":              "/passwd",
		"///app.js":                 "/",
		"///a/b":                    "/b",
		"http://host/x/../y":        "/y",
		"/a/.":                      "/a/",
		"/a/b/..":                   "/a/",
		"/api/suggestions?child=ab": "/api/suggestions",
	}
	for in, want := range cases {
		if got := urlPathname(in); got != want {
			t.Errorf("urlPathname(%q) = %q, chce %q", in, got, want)
		}
	}
	if _, err := decodeURIComponent("/%E0%A4%A"); err == nil {
		t.Error("decodeURIComponent przyjal zle kodowanie")
	}
	if _, err := decodeURIComponent("/%ED%A0%80"); err == nil {
		t.Error("decodeURIComponent przyjal surogat")
	}
	if v, ok := searchParam("/x?a=1&child=a+b%zz&child=2", "child"); !ok || v != "a b%zz" {
		t.Errorf("searchParam = %q %v", v, ok)
	}
}

// Zmiana czasu w Warszawie: 2026-03-29 (02:00 -> 03:00), 2026-10-25 (03:00 -> 02:00).
func TestTzStampDST(t *testing.T) {
	c := clock{loc: pickTimeZone("Europe/Warsaw")}
	utc := func(s string) int64 {
		tm, err := time.Parse(time.RFC3339, s)
		if err != nil {
			t.Fatal(err)
		}
		return tm.UnixMilli()
	}
	cases := []struct {
		y, mo, d, hh, mm int
		want             string
	}{
		{2026, 1, 15, 20, 0, "2026-01-15T19:00:00Z"},
		{2026, 7, 15, 20, 0, "2026-07-15T18:00:00Z"},
		{2026, 3, 29, 2, 30, "2026-03-29T01:30:00Z"},  // godziny nie ma: 03:30 czasu letniego
		{2026, 10, 25, 2, 30, "2026-10-25T01:30:00Z"}, // dwa razy: drugie wystapienie
		{2026, 1, 1, 0, 30, "2025-12-31T23:30:00Z"},
	}
	for _, k := range cases {
		if got := c.tzStamp(k.y, k.mo, k.d, k.hh, k.mm); got != utc(k.want) {
			t.Errorf("tzStamp(%v) = %s, chce %s", k, time.UnixMilli(got).UTC().Format(time.RFC3339), k.want)
		}
	}
	if c.dayKey(utc("2025-12-31T23:30:00Z")) != "2026-01-01" {
		t.Error("dayKey liczy dzien w UTC zamiast lokalnie")
	}
}
