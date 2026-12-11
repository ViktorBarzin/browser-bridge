package crx

import (
	"bytes"
	"crypto"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/binary"
	"strings"
	"testing"
)

func TestPackHeaderLayout(t *testing.T) {
	k := key(t)
	archive := []byte("PK\x03\x04 pretend this is a zip")
	out, err := Pack(archive, k)
	if err != nil {
		t.Fatalf("Pack: %v", err)
	}
	if got := string(out[:4]); got != "Cr24" {
		t.Fatalf("magic = %q, want Cr24", got)
	}
	if got := binary.LittleEndian.Uint32(out[4:8]); got != 3 {
		t.Fatalf("format version = %d, want 3", got)
	}
	headerLen := binary.LittleEndian.Uint32(out[8:12])
	if int(12+headerLen) >= len(out) {
		t.Fatalf("header length %d does not leave room for the archive in %d bytes", headerLen, len(out))
	}
	if !bytes.Equal(out[12+headerLen:], archive) {
		t.Fatal("the bytes after the header are not the archive that went in")
	}
}

// The signature is over a payload with a documented shape. This recomputes it
// from the spec rather than from the packer, so a change to either side shows
// up here instead of in Chrome.
func TestPackSignatureCoversTheDocumentedPayload(t *testing.T) {
	k := key(t)
	archive := []byte("zip bytes")
	out, err := Pack(archive, k)
	if err != nil {
		t.Fatalf("Pack: %v", err)
	}
	f, err := Parse(out)
	if err != nil {
		t.Fatalf("Parse: %v", err)
	}

	spki, err := PublicKeyDER(k)
	if err != nil {
		t.Fatalf("PublicKeyDER: %v", err)
	}
	crxID := sha256.Sum256(spki)
	signedData := protoField(1, crxID[:16])

	var payload bytes.Buffer
	payload.WriteString("CRX3 SignedData\x00")
	_ = binary.Write(&payload, binary.LittleEndian, uint32(len(signedData)))
	payload.Write(signedData)
	payload.Write(archive)
	sum := sha256.Sum256(payload.Bytes())

	if err := rsa.VerifyPKCS1v15(&k.PublicKey, crypto.SHA256, sum[:], f.Signature); err != nil {
		t.Fatalf("the signature does not verify over the documented payload: %v", err)
	}
	// Measured in docs/research-chrome-install.md: Chrome writes and reads
	// PKCS#1 v1.5 here, whatever crx3.proto's comment says about PSS.
	if err := rsa.VerifyPSS(&k.PublicKey, crypto.SHA256, sum[:], f.Signature, nil); err == nil {
		t.Fatal("the signature verified as PSS, so the padding is wrong for Chrome")
	}
}

func TestParseRoundTrip(t *testing.T) {
	k := key(t)
	archive := bytes.Repeat([]byte("extension bytes "), 100)
	out, err := Pack(archive, k)
	if err != nil {
		t.Fatalf("Pack: %v", err)
	}
	f, err := Parse(out)
	if err != nil {
		t.Fatalf("Parse: %v", err)
	}
	spki, err := PublicKeyDER(k)
	if err != nil {
		t.Fatalf("PublicKeyDER: %v", err)
	}
	if f.ID != ID(spki) {
		t.Fatalf("Parse read id %q, want %q", f.ID, ID(spki))
	}
	if !bytes.Equal(f.PublicKey, spki) {
		t.Fatal("the embedded public key is not the signing key's")
	}
	if !bytes.Equal(f.Archive, archive) {
		t.Fatal("the archive did not survive the round trip")
	}
}

func TestParseRejects(t *testing.T) {
	k := key(t)
	good, err := Pack([]byte("zip bytes here"), k)
	if err != nil {
		t.Fatalf("Pack: %v", err)
	}
	corrupt := func(mutate func([]byte)) []byte {
		c := append([]byte(nil), good...)
		mutate(c)
		return c
	}
	headerLen := binary.LittleEndian.Uint32(good[8:12])

	tests := []struct {
		name string
		in   []byte
		want string
	}{
		{"empty", nil, "too short"},
		{"badMagic", corrupt(func(b []byte) { b[0] = 'X' }), "Cr24"},
		{"wrongFormatVersion", corrupt(func(b []byte) { b[4] = 2 }), "version 3"},
		{"headerLongerThanFile", corrupt(func(b []byte) {
			binary.LittleEndian.PutUint32(b[8:12], 1<<20)
		}), "header"},
		{"tamperedArchive", corrupt(func(b []byte) { b[len(b)-1] ^= 0xff }), "signature"},
		{"tamperedSignature", corrupt(func(b []byte) { b[12+headerLen-1] ^= 0xff }), "signature"},
		{"archiveRemoved", good[:12+headerLen], "signature"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, err := Parse(tt.in)
			if err == nil {
				t.Fatal("expected an error")
			}
			if !strings.Contains(err.Error(), tt.want) {
				t.Fatalf("error %q does not mention %q", err, tt.want)
			}
		})
	}
}

// Field 10000 needs a three byte varint tag. A packer that only handles small
// field numbers writes a header Chrome cannot read, and the only symptom is
// CRX_HEADER_INVALID at install time.
func TestProtoFieldTagVarint(t *testing.T) {
	tests := []struct {
		name  string
		field int
		body  []byte
		want  []byte
	}{
		{"field1", 1, []byte{0xaa}, []byte{0x0a, 0x01, 0xaa}},
		{"field2", 2, []byte{}, []byte{0x12, 0x00}},
		{"field10000", 10000, []byte{0x01}, []byte{0x82, 0xf1, 0x04, 0x01, 0x01}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := protoField(tt.field, tt.body); !bytes.Equal(got, tt.want) {
				t.Fatalf("protoField(%d) = % x, want % x", tt.field, got, tt.want)
			}
		})
	}
}

func TestPackRejectsAnEmptyArchive(t *testing.T) {
	if _, err := Pack(nil, key(t)); err == nil {
		t.Fatal("packing nothing should be an error, not a valid empty extension")
	}
}
