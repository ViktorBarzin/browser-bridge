package main

import (
	"bytes"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/ViktorBarzin/browser-bridge/internal/crx"
)

var (
	testKeyOnce sync.Once
	testKey     *rsa.PrivateKey
)

func signingKey(t *testing.T) *rsa.PrivateKey {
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

func keyPEM(t *testing.T, k *rsa.PrivateKey) string {
	t.Helper()
	der, err := x509.MarshalPKCS8PrivateKey(k)
	if err != nil {
		t.Fatalf("marshal key: %v", err)
	}
	return string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}))
}

// dist writes a build directory that looks like the one build.mjs produces.
func dist(t *testing.T, manifest map[string]interface{}) string {
	t.Helper()
	dir := t.TempDir()
	if manifest != nil {
		body, err := json.Marshal(manifest)
		if err != nil {
			t.Fatalf("marshal manifest: %v", err)
		}
		if err := os.WriteFile(filepath.Join(dir, "manifest.json"), body, 0o644); err != nil {
			t.Fatalf("write manifest: %v", err)
		}
	}
	if err := os.WriteFile(filepath.Join(dir, "sw.js"), []byte("console.log('bb')"), 0o644); err != nil {
		t.Fatalf("write sw.js: %v", err)
	}
	return dir
}

func manifestFor(t *testing.T, k *rsa.PrivateKey, version string) map[string]interface{} {
	t.Helper()
	spki, err := crx.PublicKeyDER(k)
	if err != nil {
		t.Fatalf("PublicKeyDER: %v", err)
	}
	return map[string]interface{}{
		"manifest_version": 3,
		"name":             "browser-bridge",
		"version":          version,
		"key":              base64.StdEncoding.EncodeToString(spki),
		"update_url":       "https://browser-bridge.viktorbarzin.me/crx/update.xml",
	}
}

func noEnv(string) string { return "" }

func TestPackWritesASignedCRXAndUpdateManifest(t *testing.T) {
	k := signingKey(t)
	src := dist(t, manifestFor(t, k, "0.1.0"))
	keyFile := filepath.Join(t.TempDir(), "key.pem")
	if err := os.WriteFile(keyFile, []byte(keyPEM(t, k)), 0o600); err != nil {
		t.Fatalf("write key: %v", err)
	}
	out := filepath.Join(t.TempDir(), "crx")

	var log bytes.Buffer
	err := run(options{
		dist:    src,
		keyPath: keyFile,
		out:     out,
		baseURL: "https://browser-bridge.viktorbarzin.me",
		version: "v0.1.0",
	}, noEnv, &log)
	if err != nil {
		t.Fatalf("run: %v\n%s", err, log.String())
	}

	packed, err := os.ReadFile(filepath.Join(out, crxFileName))
	if err != nil {
		t.Fatalf("read crx: %v", err)
	}
	parsed, err := crx.Parse(packed)
	if err != nil {
		t.Fatalf("the packer wrote a CRX it cannot read back: %v", err)
	}
	spki, err := crx.PublicKeyDER(k)
	if err != nil {
		t.Fatalf("PublicKeyDER: %v", err)
	}
	if parsed.ID != crx.ID(spki) {
		t.Fatalf("packed id = %q, want %q", parsed.ID, crx.ID(spki))
	}

	update, err := os.ReadFile(filepath.Join(out, updateFileName))
	if err != nil {
		t.Fatalf("read update.xml: %v", err)
	}
	for _, want := range []string{parsed.ID, "0.1.0", "https://browser-bridge.viktorbarzin.me/crx/" + crxFileName} {
		if !strings.Contains(string(update), want) {
			t.Fatalf("update.xml does not mention %q:\n%s", want, update)
		}
	}
	if !strings.Contains(log.String(), parsed.ID) {
		t.Fatalf("the packer did not print the id it produced:\n%s", log.String())
	}
}

func TestPackReadsTheKeyFromTheEnvironment(t *testing.T) {
	k := signingKey(t)
	src := dist(t, manifestFor(t, k, "0.1.0"))
	out := filepath.Join(t.TempDir(), "crx")
	env := func(name string) string {
		if name == keyEnvVar {
			return keyPEM(t, k)
		}
		return ""
	}
	var log bytes.Buffer
	if err := run(options{dist: src, out: out, baseURL: "https://example.com"}, env, &log); err != nil {
		t.Fatalf("run: %v\n%s", err, log.String())
	}
	if _, err := os.Stat(filepath.Join(out, crxFileName)); err != nil {
		t.Fatalf("no CRX was written: %v", err)
	}
}

func TestPrintIDNeedsNoKey(t *testing.T) {
	k := signingKey(t)
	src := dist(t, manifestFor(t, k, "0.1.0"))
	out := filepath.Join(t.TempDir(), "crx")
	var log bytes.Buffer
	if err := run(options{dist: src, out: out, printID: true}, noEnv, &log); err != nil {
		t.Fatalf("run: %v", err)
	}
	spki, err := crx.PublicKeyDER(k)
	if err != nil {
		t.Fatalf("PublicKeyDER: %v", err)
	}
	if strings.TrimSpace(log.String()) != crx.ID(spki) {
		t.Fatalf("printed %q, want just the id %q", log.String(), crx.ID(spki))
	}
	if _, err := os.Stat(out); err == nil {
		t.Fatal("printing the id wrote an output directory, which it should not")
	}
}

func TestPackRefuses(t *testing.T) {
	k := signingKey(t)
	other, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("generate: %v", err)
	}
	goodKey := keyPEM(t, k)
	env := func(name string) string {
		if name == keyEnvVar {
			return goodKey
		}
		return ""
	}

	tests := []struct {
		name string
		opts func(t *testing.T) options
		env  func(string) string
		want string
	}{
		{
			name: "noKey",
			opts: func(t *testing.T) options {
				return options{dist: dist(t, manifestFor(t, k, "0.1.0")), out: t.TempDir()}
			},
			env:  noEnv,
			want: keyEnvVar,
		},
		{
			name: "keyFileMissing",
			opts: func(t *testing.T) options {
				return options{dist: dist(t, manifestFor(t, k, "0.1.0")), out: t.TempDir(), keyPath: "/nonexistent/key.pem"}
			},
			env:  noEnv,
			want: "could not be read",
		},
		{
			name: "wrongSigningKey",
			opts: func(t *testing.T) options {
				return options{dist: dist(t, manifestFor(t, other, "0.1.0")), out: t.TempDir()}
			},
			env:  env,
			want: "signing key derives",
		},
		{
			name: "versionDisagrees",
			opts: func(t *testing.T) options {
				return options{dist: dist(t, manifestFor(t, k, "0.1.0")), out: t.TempDir(), version: "v0.2.0"}
			},
			env:  env,
			want: "0.2.0",
		},
		{
			name: "idDisagrees",
			opts: func(t *testing.T) options {
				return options{dist: dist(t, manifestFor(t, k, "0.1.0")), out: t.TempDir(), expectID: strings.Repeat("a", 32)}
			},
			env:  env,
			want: "expected extension id",
		},
		{
			name: "noManifest",
			opts: func(t *testing.T) options {
				return options{dist: dist(t, nil), out: t.TempDir()}
			},
			env:  env,
			want: "manifest",
		},
		{
			name: "noDist",
			opts: func(t *testing.T) options {
				return options{dist: filepath.Join(t.TempDir(), "gone"), out: t.TempDir()}
			},
			env:  env,
			want: "could not be read",
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var log bytes.Buffer
			err := run(tt.opts(t), tt.env, &log)
			if err == nil {
				t.Fatalf("expected an error, got output:\n%s", log.String())
			}
			if !strings.Contains(err.Error(), tt.want) {
				t.Fatalf("error %q does not mention %q", err, tt.want)
			}
		})
	}
}
