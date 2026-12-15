// Little Diary - backend w Go, wymienny z server/server.js.
// Copyright (C) 2026 Szymon Baran. AGPL-3.0-or-later, patrz LICENSE.

package main

/* Pliki frontendu. Zrodla sa dwa:
   - katalog z WEB_DIR (ma pierwszenstwo; tak uruchamiaja backend testy API
     i tak mozna podmienic frontend bez przebudowy),
   - kopia web/ wbudowana w plik binarny przy budowie obrazu (embed_web.go,
     tag `embedweb`).

   Typy MIME i Cache-Control jak w Node: kod (html/js/css/manifest) idzie
   z `no-cache`, wiec przegladarka zawsze dopytuje serwer i poprawka dochodzi
   na telefon od razu; tylko obrazki maja dlugi cache. */

import (
	"crypto/sha256"
	"encoding/hex"
	"io/fs"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
)

var mimeTypes = map[string]string{
	".html":        "text/html; charset=utf-8",
	".js":          "text/javascript; charset=utf-8",
	".css":         "text/css; charset=utf-8",
	".json":        "application/json; charset=utf-8",
	".webmanifest": "application/manifest+json; charset=utf-8",
	".png":         "image/png",
	".svg":         "image/svg+xml",
}

var longCache = map[string]bool{".png": true, ".svg": true}

// extname to path.extname z Node (".png", a dla ".bashrc" pusty napis).
func extname(p string) string {
	base := path.Base(p)
	i := strings.LastIndexByte(base, '.')
	if i <= 0 || base == ".." {
		return ""
	}
	return base[i:]
}

type webFile struct {
	data []byte
	etag string
}

type webSource interface {
	// open zwraca plik albo ok=false (nie ma, katalog, blad odczytu).
	open(rel string) (webFile, bool)
	describe() string
}

type webServer struct{ src webSource }

func (ws webServer) serve(w http.ResponseWriter, r *http.Request, urlPath string) {
	rel := strings.TrimLeft(urlPath, "/")
	if urlPath == "/" {
		rel = "index.html"
	}
	// Nic spoza katalogu frontendu: po rozwinieciu `..` sciezka musi zostac
	// w srodku (jak path.resolve + startsWith w Node).
	if escapes(rel) {
		send(w, http.StatusForbidden, "forbidden")
		return
	}
	clean := path.Join("/", rel)
	f, ok := ws.src.open(strings.TrimPrefix(clean, "/"))
	if !ok {
		send(w, http.StatusNotFound, "not found")
		return
	}
	ext := strings.ToLower(extname(clean))
	h := w.Header()
	if t, ok := mimeTypes[ext]; ok {
		h.Set("Content-Type", t)
	} else {
		h.Set("Content-Type", "application/octet-stream")
	}
	if longCache[ext] {
		h.Set("Cache-Control", "public, max-age=604800")
	} else {
		h.Set("Cache-Control", "no-cache")
	}
	h.Set("ETag", f.etag)

	// Rewalidacja jest tania: niezmieniony plik to 304 bez tresci.
	if strings.Join(r.Header.Values("If-None-Match"), ", ") == f.etag {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	h.Set("Content-Length", strconv.Itoa(len(f.data)))
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		w.Write(f.data)
	}
}

// escapes: czy sciezka wzgledna po rozwinieciu `..` wychodzi ponad korzen.
func escapes(rel string) bool {
	depth := 0
	for _, seg := range strings.Split(rel, "/") {
		switch seg {
		case "", ".":
		case "..":
			depth--
			if depth < 0 {
				return true
			}
		default:
			depth++
		}
	}
	return false
}

// ---------- katalog na dysku (WEB_DIR) ----------

type dirSource struct{ root string }

func (d dirSource) describe() string { return "katalog " + d.root }

func (d dirSource) open(rel string) (webFile, bool) {
	full := filepath.Join(d.root, filepath.FromSlash(rel))
	st, err := os.Stat(full)
	if err != nil || !st.Mode().IsRegular() {
		return webFile{}, false
	}
	data, err := os.ReadFile(full)
	if err != nil {
		return webFile{}, false
	}
	// Ten sam ETag co w Node (rozmiar i mtime w ms, szesnastkowo), wiec
	// przejscie miedzy backendami na tych samych plikach nie psuje cache.
	etag := `"` + strconv.FormatInt(st.Size(), 16) + "-" + strconv.FormatInt(st.ModTime().UnixMilli(), 16) + `"`
	return webFile{data: data, etag: etag}, true
}

// ---------- kopia wbudowana ----------

// Pliki wbudowane nie maja daty modyfikacji, wiec ETag liczymy z tresci.
type embedSource struct{ files map[string]webFile }

func (e embedSource) describe() string { return "wbudowany w plik binarny" }

func (e embedSource) open(rel string) (webFile, bool) {
	f, ok := e.files[rel]
	return f, ok
}

func newEmbedSource(fsys fs.FS) (embedSource, error) {
	files := map[string]webFile{}
	err := fs.WalkDir(fsys, ".", func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		data, err := fs.ReadFile(fsys, p)
		if err != nil {
			return err
		}
		sum := sha256.Sum256(data)
		etag := `"` + strconv.FormatInt(int64(len(data)), 16) + "-" + hex.EncodeToString(sum[:8]) + `"`
		files[p] = webFile{data: data, etag: etag}
		return nil
	})
	return embedSource{files: files}, err
}

// embeddedWeb ustawia embed_web.go, gdy plik binarny jest budowany z tagiem
// `embedweb` (obraz Dockera). Bez tagu frontend musi przyjsc z WEB_DIR.
var embeddedWeb fs.FS
