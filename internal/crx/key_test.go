package crx

import (
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/base64"
	"encoding/pem"
	"strings"
	"sync"
	"testing"
)

// One key for the whole package. Generating an RSA-2048 key costs about a
// tenth of a second and every test that signs needs one.
var (
	testKeyOnce sync.Once
	testKey     *rsa.PrivateKey
)

func key(t *testing.T) *rsa.PrivateKey {
	t.Helper()
	testKeyOnce.Do(func() {
		k, err := rsa.GenerateKey(rand.Reader, 2048)
		if err != nil {
			panic(err)
		}
		testKey = k
	})
	return testKey
}

func TestParsePrivateKeyForms(t *testing.T) {
	k := key(t)
	pkcs1 := pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(k)})
	pkcs8Bytes, err := x509.MarshalPKCS8PrivateKey(k)
	if err != nil {
		t.Fatalf("marshal pkcs8: %v", err)
	}
	pkcs8 := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: pkcs8Bytes})

	tests := []struct {
		name string
		in   []byte
	}{
		{"pkcs1", pkcs1},
		{"pkcs8", pkcs8},
		{"leadingWhitespace", append([]byte("\n  \n"), pkcs8...)},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := ParsePrivateKey(tt.in)
			if err != nil {
				t.Fatalf("ParsePrivateKey: %v", err)
			}
			if got.N.Cmp(k.N) != 0 {
				t.Fatal("parsed a different key from the one encoded")
			}
		})
	}
}

func TestParsePrivateKeyRejects(t *testing.T) {
	ec := pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: []byte("not really a key")})
	short, err := rsa.GenerateKey(rand.Reader, 1024)
	if err != nil {
		t.Fatalf("generate short key: %v", err)
	}
	shortPEM := pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(short)})

	tests := []struct {
		name string
		in   []byte
		want string
	}{
		{"empty", nil, "no PEM"},
		{"notPEM", []byte("hello"), "no PEM"},
		{"garbageBody", ec, "could not be read"},
		{"tooShort", shortPEM, "2048"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, err := ParsePrivateKey(tt.in)
			if err == nil {
				t.Fatal("expected an error")
			}
			if !strings.Contains(err.Error(), tt.want) {
				t.Fatalf("error %q does not mention %q", err, tt.want)
			}
		})
	}
}

func TestPublicKeyDERMatchesID(t *testing.T) {
	k := key(t)
	spki, err := PublicKeyDER(k)
	if err != nil {
		t.Fatalf("PublicKeyDER: %v", err)
	}
	want, err := x509.MarshalPKIXPublicKey(&k.PublicKey)
	if err != nil {
		t.Fatalf("MarshalPKIXPublicKey: %v", err)
	}
	if base64.StdEncoding.EncodeToString(spki) != base64.StdEncoding.EncodeToString(want) {
		t.Fatal("PublicKeyDER is not the X.509 SubjectPublicKeyInfo Chrome hashes")
	}
	if !ValidID(ID(spki)) {
		t.Fatalf("the derived id %q is not a valid extension id", ID(spki))
	}
}
