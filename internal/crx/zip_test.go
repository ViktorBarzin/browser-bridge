package crx

import (
	"archive/zip"
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func writeTree(t *testing.T, files map[string]string) string {
	t.Helper()
	dir := t.TempDir()
	for name, body := range files {
		full := filepath.Join(dir, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatalf("mkdir: %v", err)
		}
		if err := os.WriteFile(full, []byte(body), 0o644); err != nil {
			t.Fatalf("write %s: %v", name, err)
		}
	}
	return dir
}

func TestZipDirEntries(t *testing.T) {
	dir := writeTree(t, map[string]string{
		"manifest.json":   `{"name":"x"}`,
		"sw.js":           "console.log(1)",
		"assets/icon.png": "not really a png",
	})
	archive, err := ZipDir(dir)
	if err != nil {
		t.Fatalf("ZipDir: %v", err)
	}
	r, err := zip.NewReader(bytes.NewReader(archive), int64(len(archive)))
	if err != nil {
		t.Fatalf("the archive is not a zip: %v", err)
	}
	var names []string
	for _, f := range r.File {
		names = append(names, f.Name)
	}
	want := []string{"assets/icon.png", "manifest.json", "sw.js"}
	if strings.Join(names, ",") != strings.Join(want, ",") {
		t.Fatalf("entries = %v, want %v (sorted, forward slashes, no directory entries)", names, want)
	}
}

func TestZipDirIsReproducible(t *testing.T) {
	files := map[string]string{"manifest.json": "{}", "a/b/c.js": "x"}
	first, err := ZipDir(writeTree(t, files))
	if err != nil {
		t.Fatalf("ZipDir: %v", err)
	}
	second, err := ZipDir(writeTree(t, files))
	if err != nil {
		t.Fatalf("ZipDir: %v", err)
	}
	if !bytes.Equal(first, second) {
		t.Fatal("two packs of the same tree differ, so the CRX would change without the source changing")
	}
}

func TestZipDirRejects(t *testing.T) {
	t.Run("missingDir", func(t *testing.T) {
		if _, err := ZipDir(filepath.Join(t.TempDir(), "nope")); err == nil {
			t.Fatal("expected an error for a directory that does not exist")
		}
	})
	t.Run("emptyDir", func(t *testing.T) {
		_, err := ZipDir(t.TempDir())
		if err == nil || !strings.Contains(err.Error(), "no files") {
			t.Fatalf("an empty build directory should say so, got %v", err)
		}
	})
	t.Run("noManifestIsStillPacked", func(t *testing.T) {
		// ZipDir knows nothing about extensions. The manifest check lives in
		// the packer, which can say something useful about it.
		if _, err := ZipDir(writeTree(t, map[string]string{"a.txt": "x"})); err != nil {
			t.Fatalf("ZipDir: %v", err)
		}
	})
	t.Run("symlink", func(t *testing.T) {
		dir := writeTree(t, map[string]string{"real.js": "x"})
		if err := os.Symlink(filepath.Join(dir, "real.js"), filepath.Join(dir, "link.js")); err != nil {
			t.Skipf("symlinks unavailable: %v", err)
		}
		_, err := ZipDir(dir)
		if err == nil || !strings.Contains(err.Error(), "symlink") {
			t.Fatalf("a symlink in the build output should be refused, got %v", err)
		}
	})
}

func TestZipDirRoundTripsContent(t *testing.T) {
	body := strings.Repeat("service worker source ", 200)
	archive, err := ZipDir(writeTree(t, map[string]string{"sw.js": body}))
	if err != nil {
		t.Fatalf("ZipDir: %v", err)
	}
	r, err := zip.NewReader(bytes.NewReader(archive), int64(len(archive)))
	if err != nil {
		t.Fatalf("zip.NewReader: %v", err)
	}
	f, err := r.Open("sw.js")
	if err != nil {
		t.Fatalf("open sw.js: %v", err)
	}
	defer func() { _ = f.Close() }()
	var buf bytes.Buffer
	if _, err := buf.ReadFrom(f); err != nil {
		t.Fatalf("read sw.js: %v", err)
	}
	if buf.String() != body {
		t.Fatal("the unpacked file does not match what went in")
	}
	if len(archive) >= len(body) {
		t.Fatalf("archive %d bytes for %d bytes of repetitive source, so nothing was deflated", len(archive), len(body))
	}
}
