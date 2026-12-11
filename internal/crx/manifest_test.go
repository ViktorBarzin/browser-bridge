package crx

import (
	"encoding/base64"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestParseManifest(t *testing.T) {
	m, err := ParseManifest([]byte(`{
	  "manifest_version": 3,
	  "name": "browser-bridge",
	  "version": "0.1.0",
	  "key": "` + pinnedKey + `",
	  "update_url": "https://browser-bridge.viktorbarzin.me/crx/update.xml"
	}`))
	if err != nil {
		t.Fatalf("ParseManifest: %v", err)
	}
	if m.Name != "browser-bridge" || m.Version != "0.1.0" {
		t.Fatalf("name/version = %q/%q", m.Name, m.Version)
	}
	id, err := m.ID()
	if err != nil {
		t.Fatalf("ID: %v", err)
	}
	if id != pinnedID {
		t.Fatalf("manifest id = %q, want %q", id, pinnedID)
	}
	if m.UpdateURL == "" {
		t.Fatal("update_url was dropped, so the extension would install once and never update")
	}
}

func TestParseManifestRejects(t *testing.T) {
	tests := []struct {
		name string
		in   string
		want string
	}{
		{"notJSON", "{", "could not be read"},
		{"noVersion", `{"name":"x","key":"` + pinnedKey + `"}`, "version"},
		{"noKey", `{"name":"x","version":"0.1.0"}`, "key"},
		{"keyNotBase64", `{"name":"x","version":"0.1.0","key":"!!!!"}`, "base64"},
		{"keyNotAPublicKey", `{"name":"x","version":"0.1.0","key":"aGVsbG8="}`, "public key"},
		{"versionShape", `{"name":"x","version":"0.1.0-rc1","key":"` + pinnedKey + `"}`, "version"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, err := ParseManifest([]byte(tt.in))
			if err == nil {
				t.Fatal("expected an error")
			}
			if !strings.Contains(err.Error(), tt.want) {
				t.Fatalf("error %q does not mention %q", err, tt.want)
			}
		})
	}
}

func TestLoadManifest(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "manifest.json")
	if err := os.WriteFile(path, []byte(`{"name":"x","version":"1.2.3","key":"`+pinnedKey+`"}`), 0o644); err != nil {
		t.Fatalf("write: %v", err)
	}
	m, err := LoadManifest(path)
	if err != nil {
		t.Fatalf("LoadManifest: %v", err)
	}
	if m.Version != "1.2.3" {
		t.Fatalf("version = %q", m.Version)
	}
	if _, err := LoadManifest(filepath.Join(dir, "gone.json")); err == nil {
		t.Fatal("a missing manifest should be an error")
	}
}

// This is the assertion the whole build hangs on: sign with a key whose public
// half is not the one pinned in the manifest and Chrome installs nothing,
// reporting only CRX_REQUIRED_PROOF_MISSING in a place nobody reads.
func TestCheckSigningKey(t *testing.T) {
	k := key(t)
	spki, err := PublicKeyDER(k)
	if err != nil {
		t.Fatalf("PublicKeyDER: %v", err)
	}
	matching := &Manifest{Version: "0.1.0", Key: base64.StdEncoding.EncodeToString(spki)}
	if err := matching.CheckSigningKey(k); err != nil {
		t.Fatalf("a manifest pinning this very key was rejected: %v", err)
	}

	pinned := &Manifest{Version: "0.1.0", Key: pinnedKey}
	err = pinned.CheckSigningKey(k)
	if err == nil {
		t.Fatal("signing with the wrong key was accepted")
	}
	for _, want := range []string{pinnedID, ID(spki)} {
		if !strings.Contains(err.Error(), want) {
			t.Fatalf("error %q should name both ids, missing %q", err, want)
		}
	}
}

func TestCheckVersion(t *testing.T) {
	tests := []struct {
		name     string
		manifest string
		want     string
		ok       bool
	}{
		{"same", "0.1.0", "0.1.0", true},
		{"tagPrefix", "0.1.0", "v0.1.0", true},
		{"whitespace", "0.1.0", " v0.1.0\n", true},
		{"differs", "0.1.0", "v0.2.0", false},
		{"prerelease", "0.1.0", "v0.1.0-rc1", false},
		{"empty", "0.1.0", "", false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			m := &Manifest{Version: tt.manifest, Key: pinnedKey}
			err := m.CheckVersion(tt.want)
			if tt.ok && err != nil {
				t.Fatalf("CheckVersion(%q) = %v, want nil", tt.want, err)
			}
			if !tt.ok && err == nil {
				t.Fatalf("CheckVersion(%q) = nil, want an error", tt.want)
			}
		})
	}
}

func TestValidVersion(t *testing.T) {
	tests := []struct {
		in string
		ok bool
	}{
		{"0.1.0", true},
		{"1.2.3.4", true},
		{"12", true},
		{"65535.65535", true},
		{"", false},
		{"v0.1.0", false},
		{"0.1.0-rc1", false},
		{"1.2.3.4.5", false},
		{"65536.0", false},
		{"1..2", false},
		{"1.2.", false},
		{"01.2", false},
	}
	for _, tt := range tests {
		t.Run(tt.in, func(t *testing.T) {
			if got := ValidVersion(tt.in); got != tt.ok {
				t.Fatalf("ValidVersion(%q) = %v, want %v", tt.in, got, tt.ok)
			}
		})
	}
}
