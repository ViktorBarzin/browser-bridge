package httpapi

import (
	"archive/zip"
	"bytes"
	"encoding/binary"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

// A CRX3 is a header followed by an ordinary zip. Chrome's "Load unpacked"
// wants a directory, so a human on macOS or Windows needs the zip, not the
// CRX: off-store force-install is blocked on both unless the machine is
// MDM-enrolled or domain-joined. Deriving the zip from the CRX at request
// time, rather than packing it separately in CI, is what stops the two ever
// describing different code.
func crxFixture(t *testing.T, payload []byte) []byte {
	t.Helper()
	header := []byte("pretend-this-is-a-protobuf-header")
	out := new(bytes.Buffer)
	out.WriteString("Cr24")
	_ = binary.Write(out, binary.LittleEndian, uint32(3))
	_ = binary.Write(out, binary.LittleEndian, uint32(len(header)))
	out.Write(header)
	out.Write(payload)
	return out.Bytes()
}

func realZip(t *testing.T) []byte {
	t.Helper()
	buf := new(bytes.Buffer)
	zw := zip.NewWriter(buf)
	w, err := zw.Create("manifest.json")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := w.Write([]byte(`{"name":"browser-bridge","version":"0.1.0"}`)); err != nil {
		t.Fatal(err)
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestZIPIsTheCRXWithItsHeaderRemoved(t *testing.T) {
	f := newFixture(t)
	payload := realZip(t)
	if err := os.WriteFile(filepath.Join(f.crx, CRXFileName), crxFixture(t, payload), 0o644); err != nil {
		t.Fatal(err)
	}

	rec := httptest.NewRecorder()
	f.srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/crx/"+ZIPFileName, nil))

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	if got := rec.Header().Get("Content-Type"); got != "application/zip" {
		t.Errorf("Content-Type = %q, want application/zip", got)
	}
	body := rec.Body.Bytes()
	if !bytes.Equal(body, payload) {
		t.Fatalf("body is not the CRX payload: got %d bytes, want %d", len(body), len(payload))
	}
	// It must be a zip a human can actually open.
	zr, err := zip.NewReader(bytes.NewReader(body), int64(len(body)))
	if err != nil {
		t.Fatalf("served bytes are not a readable zip: %v", err)
	}
	if len(zr.File) != 1 || zr.File[0].Name != "manifest.json" {
		t.Fatalf("zip contents = %v, want [manifest.json]", zr.File)
	}
}

func TestZIPIs404WhenNoExtensionIsPublished(t *testing.T) {
	f := newFixture(t)
	// The fixture always lays down a placeholder CRX, so remove it: this
	// test is about a server whose extension has never been signed.
	if err := os.Remove(filepath.Join(f.crx, CRXFileName)); err != nil {
		t.Fatal(err)
	}
	rec := httptest.NewRecorder()
	f.srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/crx/"+ZIPFileName, nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want 404", rec.Code)
	}
}

func TestZIPRejectsACRXItCannotParse(t *testing.T) {
	for _, tc := range []struct {
		name string
		body []byte
	}{
		{"not a crx at all", []byte("PK\x03\x04 just a zip")},
		{"truncated before the header length", []byte("Cr24\x03\x00\x00\x00")},
		{"header longer than the file", func() []byte {
			b := new(bytes.Buffer)
			b.WriteString("Cr24")
			_ = binary.Write(b, binary.LittleEndian, uint32(3))
			_ = binary.Write(b, binary.LittleEndian, uint32(1<<20))
			b.WriteString("short")
			return b.Bytes()
		}()},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			if err := os.WriteFile(filepath.Join(f.crx, CRXFileName), tc.body, 0o644); err != nil {
				t.Fatal(err)
			}
			rec := httptest.NewRecorder()
			f.srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/crx/"+ZIPFileName, nil))
			if rec.Code != http.StatusInternalServerError {
				t.Fatalf("status = %d, want 500", rec.Code)
			}
		})
	}
}

func TestZIPTakesNoCredential(t *testing.T) {
	f := newFixture(t)
	if err := os.WriteFile(filepath.Join(f.crx, CRXFileName), crxFixture(t, realZip(t)), 0o644); err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodGet, "/crx/"+ZIPFileName, nil)
	req.Header.Set("X-Authentik-Username", "someone-forged")
	rec := httptest.NewRecorder()
	f.srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 regardless of a forged identity header", rec.Code)
	}
}
