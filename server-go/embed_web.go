// Little Diary - backend w Go, wymienny z server/server.js.
// Copyright (C) 2026 Szymon Baran. AGPL-3.0-or-later, patrz LICENSE.

//go:build embedweb

package main

/* Frontend wbudowany w plik binarny. `go:embed` nie siega poza katalog
   modulu, a web/ lezy obok server-go/, wiec Dockerfile kopiuje web/ do
   server-go/web/ i buduje z tagiem `embedweb`. Bez tagu (np. przy testach
   API) ten plik nie istnieje, a frontend przychodzi z WEB_DIR. Kopia
   server-go/web/ jest w .gitignore. */

import (
	"embed"
	"io/fs"
)

//go:embed all:web
var webFS embed.FS

func init() {
	sub, err := fs.Sub(webFS, "web")
	if err != nil {
		panic(err)
	}
	embeddedWeb = sub
}
