# Backend w Go: obraz bez Node i bez powloki, z frontendem wbudowanym w plik
# binarny. Budowany z kontekstem calego repo (jak server/Dockerfile):
#
#   docker build -f server-go/Dockerfile -t little-diary:go .
#
# Kontekst ogranicza server-go/Dockerfile.dockerignore (ma pierwszenstwo przed
# .dockerignore w korzeniu, ktory wycina server-go/ z obrazu Node).
#
# Zamiennik obrazu z server/Dockerfile: ta sama baza w /data, te same zmienne,
# ten sam port i UID 1000 (jak uzytkownik `node`), wiec istniejacy katalog
# danych dziala bez zmiany wlasciciela.

FROM golang:1.27-alpine AS build
WORKDIR /src/server-go
COPY server-go/go.mod server-go/go.sum ./
RUN go mod download && go mod verify
COPY server-go/ ./
# go:embed nie siega poza katalog modulu, wiec web/ trafia do server-go/web/
# i jest wbudowany dzieki tagowi `embedweb` (embed_web.go).
COPY web ./web
RUN go vet -tags embedweb ./... && go test ./...
RUN CGO_ENABLED=0 go build -trimpath -tags embedweb -ldflags="-s -w" -o /out/little-diary . \
 && mkdir -p /out/data /out/tmp && chmod 1777 /out/tmp

FROM scratch
# Certyfikaty CA do wysylki push (FCM, Mozilla). Baza stref czasowych jest
# wbudowana w plik binarny (time/tzdata).
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=build /out/little-diary /little-diary
COPY --from=build --chown=1000:1000 /out/data /data
# /tmp dla plikow tymczasowych SQLite; przy systemie plikow tylko do odczytu
# podmontuj tmpfs na /tmp (np. `--tmpfs /tmp`).
COPY --from=build /out/tmp /tmp
USER 1000:1000

ENV PORT=8080 \
    DATA_DIR=/data

EXPOSE 8080

# W obrazie nie ma powloki ani curl - healthcheck to podkomenda binarki.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["/little-diary", "health"]

ENTRYPOINT ["/little-diary"]
