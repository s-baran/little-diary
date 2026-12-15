// Little Diary - backend w Go, wymienny z server/server.js.
// Copyright (C) 2026 Szymon Baran. AGPL-3.0-or-later, patrz LICENSE.

package main

/* Szyfrowanie tresci powiadomienia push (RFC 8291, kodowanie aes128gcm
   z RFC 8188) na bibliotece standardowej.

   UWAGA: dzis NIEUZYWANE w wysylce. Backend w Node wysyla push BEZ tresci
   (pusty POST, bez Content-Encoding) i to jest umowa, ktora sprawdzaja
   testy API - Go robi to samo. Ta funkcja jest gotowym, przetestowanym
   (wektor z RFC 8291, dodatek A) klockiem na dzien, w ktorym oba backendy
   zaczna wysylac tresc. Klucze `p256dh` i `auth` subskrypcji sa juz w bazie,
   wiec wtedy nie trzeba bedzie subskrybowac telefonow od nowa. */

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"errors"
)

// Rozmiar rekordu: jeden rekord na cala tresc (powiadomienia sa krotkie).
const pushRecordSize = 4096

// encryptPush szyfruje tresc dla subskrypcji (klucze p256dh i auth
// w base64url, tak jak leza w push_subs). Wynik to gotowe cialo zadania
// z naglowkiem `Content-Encoding: aes128gcm`.
func encryptPush(p256dh, authSecret string, plaintext []byte) ([]byte, error) {
	ua, err := b64decode(p256dh)
	if err != nil {
		return nil, err
	}
	auth, err := b64decode(authSecret)
	if err != nil {
		return nil, err
	}
	asKey, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		return nil, err
	}
	return encryptPushWith(ua, auth, plaintext, asKey, salt)
}

// encryptPushWith: wersja z jawnym kluczem nadawcy i sola (do testu z RFC).
func encryptPushWith(uaPublic, authSecret, plaintext []byte, asKey *ecdh.PrivateKey, salt []byte) ([]byte, error) {
	if len(authSecret) != 16 || len(salt) != 16 {
		return nil, errors.New("zly rozmiar auth albo soli")
	}
	if len(plaintext)+17 > pushRecordSize {
		return nil, errors.New("tresc za dluga na jeden rekord")
	}
	uaKey, err := ecdh.P256().NewPublicKey(uaPublic)
	if err != nil {
		return nil, err
	}
	shared, err := asKey.ECDH(uaKey)
	if err != nil {
		return nil, err
	}
	asPublic := asKey.PublicKey().Bytes()

	// IKM = HKDF(auth, ecdh, "WebPush: info" || 0x00 || ua_public || as_public, 32)
	keyInfo := append(append([]byte("WebPush: info\x00"), uaPublic...), asPublic...)
	prkKey, err := hkdf.Extract(sha256.New, shared, authSecret)
	if err != nil {
		return nil, err
	}
	ikm, err := hkdf.Expand(sha256.New, prkKey, string(keyInfo), 32)
	if err != nil {
		return nil, err
	}
	prk, err := hkdf.Extract(sha256.New, ikm, salt)
	if err != nil {
		return nil, err
	}
	cek, err := hkdf.Expand(sha256.New, prk, "Content-Encoding: aes128gcm\x00", 16)
	if err != nil {
		return nil, err
	}
	nonce, err := hkdf.Expand(sha256.New, prk, "Content-Encoding: nonce\x00", 12)
	if err != nil {
		return nil, err
	}

	block, err := aes.NewCipher(cek)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	// Ostatni (i jedyny) rekord konczy sie ogranicznikiem 0x02.
	record := gcm.Seal(nil, nonce, append(append([]byte{}, plaintext...), 0x02), nil)

	// Naglowek: sol(16) || rs(4) || idlen(1) || keyid (= klucz publiczny nadawcy).
	out := make([]byte, 0, 21+len(asPublic)+len(record))
	out = append(out, salt...)
	out = binary.BigEndian.AppendUint32(out, pushRecordSize)
	out = append(out, byte(len(asPublic)))
	out = append(out, asPublic...)
	return append(out, record...), nil
}
