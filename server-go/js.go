// Little Diary - backend w Go, wymienny z server/server.js.
// Copyright (C) 2026 Szymon Baran. AGPL-3.0-or-later, patrz LICENSE.

package main

/* Pomocniki odtwarzajace semantyke JavaScriptu z server.js.

   Backend w Node waliduje JSON-a operatorami JS (`typeof`, `Number.isFinite`,
   prawdziwosc wartosci, `.length` w jednostkach UTF-16, `.trim()`), a te
   zachowania sa czescia umowy: ten sam wpis ma byc przyjety albo odrzucony
   przez oba backendy. Zamiast przepisywac walidacje "po gotowemu" na typy Go,
   dekodujemy cialo do `any` (liczby jako float64, jak w JS) i sprawdzamy je
   tymi samymi regulami. */

import (
	"bytes"
	"encoding/json"
	"errors"
	"math"
	"regexp"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

// parseJSON dziala jak JSON.parse: liczby to float64 (takze poza zakresem:
// 1e400 to +Inf, jak w JS), reszta to map/slice/string/bool/nil.
func parseJSON(data []byte) (any, error) {
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return nil, err
	}
	// JSON.parse nie przyjmuje niczego po wartosci (poza bialymi znakami).
	if _, err := dec.Token(); err == nil {
		return nil, errors.New("smieci po wartosci JSON")
	}
	return numbersToFloat(v), nil
}

func numbersToFloat(v any) any {
	switch x := v.(type) {
	case json.Number:
		f, err := strconv.ParseFloat(string(x), 64)
		if err != nil && !errors.Is(err, strconv.ErrRange) {
			return math.NaN()
		}
		return f
	case map[string]any:
		for k, e := range x {
			x[k] = numbersToFloat(e)
		}
		return x
	case []any:
		for i, e := range x {
			x[i] = numbersToFloat(e)
		}
		return x
	}
	return v
}

// prop to `obj.name` w JS. Tylko obiekty maja wlasnosci, o ktore pytamy;
// dla tablic, napisow i liczb wynik to undefined (tu: nil). Brak klucza
// i `null` sa nierozroznialne, tak jak przy porownaniu `!= null`.
func prop(v any, name string) any {
	if m, ok := v.(map[string]any); ok {
		return m[name]
	}
	return nil
}

// isObject to `v && typeof v === 'object'` (tablica tez jest obiektem).
func isObject(v any) bool {
	switch v.(type) {
	case map[string]any, []any:
		return true
	}
	return false
}

// truthy to prawdziwosc wartosci w JS.
func truthy(v any) bool {
	switch x := v.(type) {
	case nil:
		return false
	case bool:
		return x
	case float64:
		return x != 0 && !math.IsNaN(x)
	case string:
		return x != ""
	}
	return true
}

// finite to `Number.isFinite(v)`: tylko liczba, bez NaN i nieskonczonosci.
func finite(v any) (float64, bool) {
	f, ok := v.(float64)
	if !ok || math.IsNaN(f) || math.IsInf(f, 0) {
		return 0, false
	}
	return f, true
}

// arrayOf to `Array.isArray(v) ? v : []`.
func arrayOf(v any) []any {
	if a, ok := v.([]any); ok {
		return a
	}
	return nil
}

// numberString to `String(liczba)` w JS (ten sam zapis, co w JSON.stringify).
func numberString(f float64) string {
	switch {
	case math.IsNaN(f):
		return "NaN"
	case math.IsInf(f, 1):
		return "Infinity"
	case math.IsInf(f, -1):
		return "-Infinity"
	case f == 0:
		return "0"
	}
	b, _ := json.Marshal(f)
	return string(b)
}

// jsString to `String(v)` dla wartosci z JSON-a.
func jsString(v any) string {
	switch x := v.(type) {
	case nil:
		return "null"
	case bool:
		if x {
			return "true"
		}
		return "false"
	case float64:
		return numberString(x)
	case string:
		return x
	case []any:
		parts := make([]string, len(x))
		for i, e := range x {
			if e != nil {
				parts[i] = jsString(e)
			}
		}
		return strings.Join(parts, ",")
	}
	return "[object Object]"
}

// jsLen to `s.length`, czyli liczba jednostek UTF-16, a nie bajtow czy runow.
func jsLen(s string) int {
	n := 0
	for _, r := range s {
		if r > 0xFFFF {
			n += 2
		} else {
			n++
		}
	}
	return n
}

// jsSlice to `s.slice(0, n)` liczone w jednostkach UTF-16. Gdy ciecie wypada
// w polowie pary zastepczej, JS zostawia samotny surogat, ktory przy zapisie
// do bazy staje sie U+FFFD - robimy to samo.
func jsSlice(s string, n int) string {
	if jsLen(s) <= n {
		return s
	}
	var b strings.Builder
	used := 0
	for _, r := range s {
		w := 1
		if r > 0xFFFF {
			w = 2
		}
		if used+w > n {
			if used < n {
				b.WriteRune(utf8.RuneError)
			}
			break
		}
		b.WriteRune(r)
		used += w
	}
	return b.String()
}

// isJSSpace to zbior znakow `\s` i `trim()` w JS (WhiteSpace + LineTerminator).
// Inny niz unicode.IsSpace: bez U+0085, za to z U+FEFF.
func isJSSpace(r rune) bool {
	switch r {
	case '\t', '\n', '\v', '\f', '\r', ' ', 0xA0, 0x1680, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF:
		return true
	}
	return r >= 0x2000 && r <= 0x200A
}

func jsTrim(s string) string { return strings.TrimFunc(s, isJSSpace) }

// jsLower to `toLocaleLowerCase('pl-PL')`. Polski nie ma wlasnych regul, wiec
// to zwykle mapowanie Unicode plus dwa wyjatki, w ktorych JS rozni sie od
// strings.ToLower: I z kropka (U+0130) i koncowa sigma.
func jsLower(s string) string {
	if !strings.ContainsAny(s, "\u0130\u03a3") {
		return strings.ToLower(s)
	}
	rs := []rune(s)
	var b strings.Builder
	for i, r := range rs {
		switch r {
		case 0x130:
			b.WriteString("i\u0307")
		case 0x3A3:
			if casedBefore(rs, i) && !casedAfter(rs, i) {
				b.WriteRune(0x3C2)
			} else {
				b.WriteRune(0x3C3)
			}
		default:
			b.WriteRune(unicode.ToLower(r))
		}
	}
	return b.String()
}

func isCased(r rune) bool { return unicode.IsUpper(r) || unicode.IsLower(r) || unicode.IsTitle(r) }

func isCaseIgnorable(r rune) bool {
	switch r {
	case '\'', '.', ':', '^', '`', 0xB7, 0x2018, 0x2019, 0x2024, 0x2027:
		return true
	}
	return unicode.In(r, unicode.Mn, unicode.Me, unicode.Cf, unicode.Lm, unicode.Sk)
}

func casedBefore(rs []rune, i int) bool {
	for j := i - 1; j >= 0; j-- {
		if isCaseIgnorable(rs[j]) {
			continue
		}
		return isCased(rs[j])
	}
	return false
}

func casedAfter(rs []rune, i int) bool {
	for j := i + 1; j < len(rs); j++ {
		if isCaseIgnorable(rs[j]) {
			continue
		}
		return isCased(rs[j])
	}
	return false
}

// jsRound to Math.round: polowki w gore (do +Inf), a nie od zera jak math.Round.
func jsRound(f float64) float64 {
	r := math.Floor(f)
	if f-r >= 0.5 {
		r++
	}
	return r
}

var jsDecimalRE = regexp.MustCompile(`^[+-]?([0-9]+\.?[0-9]*|\.[0-9]+)([eE][+-]?[0-9]+)?$`)

// jsNumber to `Number(napis)`: biale znaki obciete, pusty napis to 0,
// 0x/0o/0b, Infinity, a wszystko inne to NaN.
func jsNumber(s string) float64 {
	s = jsTrim(s)
	if s == "" {
		return 0
	}
	switch s {
	case "Infinity", "+Infinity":
		return math.Inf(1)
	case "-Infinity":
		return math.Inf(-1)
	}
	if len(s) > 2 && s[0] == '0' {
		base := 0
		switch s[1] {
		case 'x', 'X':
			base = 16
		case 'o', 'O':
			base = 8
		case 'b', 'B':
			base = 2
		}
		if base != 0 {
			digits := s[2:]
			f := 0.0
			for _, c := range digits {
				d := strings.IndexRune("0123456789abcdef", unicode.ToLower(c))
				if d < 0 || d >= base {
					return math.NaN()
				}
				f = f*float64(base) + float64(d)
			}
			return f
		}
	}
	if !jsDecimalRE.MatchString(s) {
		return math.NaN()
	}
	f, err := strconv.ParseFloat(s, 64)
	if err != nil && !errors.Is(err, strconv.ErrRange) {
		return math.NaN()
	}
	return f
}

func unhex(c byte) int {
	switch {
	case c >= '0' && c <= '9':
		return int(c - '0')
	case c >= 'a' && c <= 'f':
		return int(c-'a') + 10
	case c >= 'A' && c <= 'F':
		return int(c-'A') + 10
	}
	return -1
}

// decodeURIComponent jak w JS: zly zapis %XX albo bajty, ktore nie skladaja
// sie w poprawny UTF-8, to blad (w Node: URIError -> 400).
func decodeURIComponent(s string) (string, error) {
	if !strings.Contains(s, "%") {
		return s, nil
	}
	out := make([]byte, 0, len(s))
	for i := 0; i < len(s); i++ {
		if s[i] != '%' {
			out = append(out, s[i])
			continue
		}
		if i+2 >= len(s) {
			return "", errors.New("URI malformed")
		}
		h, l := unhex(s[i+1]), unhex(s[i+2])
		if h < 0 || l < 0 {
			return "", errors.New("URI malformed")
		}
		out = append(out, byte(h<<4|l))
		i += 2
	}
	if !utf8.Valid(out) {
		return "", errors.New("URI malformed")
	}
	return string(out), nil
}

// percentDecodeLenient to dekodowanie z URLSearchParams: zly zapis %XX
// zostaje doslownie, a niepoprawny UTF-8 zamienia sie w U+FFFD.
func percentDecodeLenient(s string) string {
	out := make([]byte, 0, len(s))
	for i := 0; i < len(s); i++ {
		if s[i] == '%' && i+2 < len(s) {
			h, l := unhex(s[i+1]), unhex(s[i+2])
			if h >= 0 && l >= 0 {
				out = append(out, byte(h<<4|l))
				i += 2
				continue
			}
		}
		out = append(out, s[i])
	}
	return strings.ToValidUTF8(string(out), "\uFFFD")
}

// splitTarget dzieli surowy cel zadania (np. "/a/b?x=1#f") na sciezke i zapytanie.
func splitTarget(target string) (p, query string) {
	if i := strings.IndexByte(target, '#'); i >= 0 {
		target = target[:i]
	}
	if i := strings.IndexByte(target, '?'); i >= 0 {
		return target[:i], target[i+1:]
	}
	return target, ""
}

/*
urlPathname to `new URL(req.url, 'http://x').pathname` z server.js:

	cel w postaci bezwzglednej (`http://host/p`) i `//host/p` traca czesc
	z hostem, `\` znaczy to samo co `/`, a segmenty `.`/`..` (takze zapisane
	jako %2e) sa rozwijane. Kodowania procentowego nie ruszamy - i tak
	rozkoduje je zaraz decodeURIComponent, tak jak w Node.
*/
func urlPathname(target string) string {
	p, _ := splitTarget(target)
	p = strings.Map(func(r rune) rune {
		if r == '\t' || r == '\n' || r == '\r' {
			return -1
		}
		return r
	}, p)
	p = strings.ReplaceAll(p, `\`, "/")
	if i := strings.Index(p, "://"); i > 0 && isScheme(p[:i]) {
		p = p[i+1:] // zostaje "//host/..."
	}
	if strings.HasPrefix(p, "//") {
		// Schemat specjalny (http): wszystkie ukosniki przed hostem sa pomijane.
		rest := strings.TrimLeft(p, "/")
		if j := strings.IndexByte(rest, '/'); j >= 0 {
			p = rest[j:]
		} else {
			p = "/"
		}
	}
	if !strings.HasPrefix(p, "/") {
		p = "/" + p
	}
	segs := strings.Split(p[1:], "/")
	out := make([]string, 0, len(segs))
	for i, s := range segs {
		last := i == len(segs)-1
		low := strings.ToLower(s)
		switch low {
		case ".", "%2e":
			if last {
				out = append(out, "")
			}
		case "..", ".%2e", "%2e.", "%2e%2e":
			if len(out) > 0 {
				out = out[:len(out)-1]
			}
			if last {
				out = append(out, "")
			}
		default:
			out = append(out, s)
		}
	}
	return "/" + strings.Join(out, "/")
}

func isScheme(s string) bool {
	for i, c := range s {
		alpha := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
		if i == 0 && !alpha {
			return false
		}
		if !alpha && !(c >= '0' && c <= '9') && c != '+' && c != '-' && c != '.' {
			return false
		}
	}
	return s != ""
}

// searchParam to `new URL(req.url, base).searchParams.get(name)`; ok=false,
// gdy parametru nie ma (w JS: null).
func searchParam(target, name string) (string, bool) {
	_, q := splitTarget(target)
	for _, pair := range strings.Split(q, "&") {
		if pair == "" {
			continue
		}
		k, v, _ := strings.Cut(pair, "=")
		k = percentDecodeLenient(strings.ReplaceAll(k, "+", " "))
		if k == name {
			return percentDecodeLenient(strings.ReplaceAll(v, "+", " ")), true
		}
	}
	return "", false
}
