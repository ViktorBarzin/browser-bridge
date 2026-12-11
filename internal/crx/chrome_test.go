package crx

import (
	"archive/zip"
	"bytes"
	"os"
	"testing"
)

// The reader has to handle Chrome's own output, not only this package's.
// testdata/chrome-packed.crx came out of `google-chrome --pack-extension`;
// testdata/README.md says which build and with what key.
const chromeFixtureID = "dcekckljlhgdfdoapnigdjoboocflhbl"

func TestParseReadsAChromePackedCRX(t *testing.T) {
	body, err := os.ReadFile("testdata/chrome-packed.crx")
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	f, err := Parse(body)
	if err != nil {
		t.Fatalf("Parse: %v", err)
	}
	if f.ID != chromeFixtureID {
		t.Fatalf("id = %q, want %q", f.ID, chromeFixtureID)
	}
	if ID(f.PublicKey) != chromeFixtureID {
		t.Fatal("the id does not follow from the embedded public key")
	}
	r, err := zip.NewReader(bytes.NewReader(f.Archive), int64(len(f.Archive)))
	if err != nil {
		t.Fatalf("the archive inside is not a zip: %v", err)
	}
	if _, err := r.Open("manifest.json"); err != nil {
		t.Fatalf("no manifest.json inside: %v", err)
	}
}

// Chrome's signature has to verify under the same rules this package signs
// with, which is what makes a CRX written here interchangeable with one
// Chrome wrote.
func TestChromePackedCRXFailsWhenTampered(t *testing.T) {
	body, err := os.ReadFile("testdata/chrome-packed.crx")
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	tampered := append([]byte(nil), body...)
	tampered[len(tampered)-1] ^= 0xff
	if _, err := Parse(tampered); err == nil {
		t.Fatal("a tampered Chrome CRX was accepted")
	}
}
