// Package crx packs and signs a Chrome extension into a CRX3 file, derives
// the extension id Chrome will install it under, and renders the update
// manifest Chrome polls.
//
// The format is documented in Chromium's components/crx_file/crx3.proto and
// measured against Chrome 153 in docs/research-chrome-install.md. Two facts
// from that page decide most of this code: the header is five protobuf
// fields, so no protobuf library is needed, and the signature padding is
// PKCS#1 v1.5 rather than the PSS the proto comment claims.
package crx

import (
	"crypto/sha256"
	"encoding/hex"
)

// idBytes is how much of the public key hash becomes the extension id.
// components/crx_file/id_util.cc: "First 16 bytes of SHA256 hashed public key."
const idBytes = 16

// IDLength is how many characters an extension id has.
const IDLength = idBytes * 2

// ID derives the extension id from a DER SubjectPublicKeyInfo. This is the
// same string Chrome shows in chrome://extensions, the string the managed
// policy forcelist names, and the id an unpacked install gets when the same
// public key is pinned as the manifest's "key".
func ID(spki []byte) string {
	sum := sha256.Sum256(spki)
	return idFromHash(sum[:])
}

// idFromHash maps the first 16 bytes of a hash into Chrome's own alphabet:
// each hex digit 0-f becomes a letter a-p.
func idFromHash(hash []byte) string {
	if len(hash) < idBytes {
		return ""
	}
	out := []byte(hex.EncodeToString(hash[:idBytes]))
	for i, c := range out {
		switch {
		case c >= '0' && c <= '9':
			out[i] = 'a' + (c - '0')
		case c >= 'a' && c <= 'f':
			out[i] = 'a' + 10 + (c - 'a')
		}
	}
	return string(out)
}

// ValidID reports whether s has the shape of an extension id: 32 characters
// over a-p. Anything else pins nothing, and Chrome reports that only in
// chrome://policy.
func ValidID(s string) bool {
	if len(s) != IDLength {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < 'a' || s[i] > 'p' {
			return false
		}
	}
	return true
}
