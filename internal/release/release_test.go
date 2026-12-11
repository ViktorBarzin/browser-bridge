// Package release_test is the check that one version number reaches every
// file that carries one. It has no non-test code: the assertion is the point.
//
// One vX.Y.Z tag drives the server image, the CRX manifest version and the
// verb. The tag comparison happens in CI, which has the tag. The three files
// in the repo are checked here, on every `go test ./...`, so a half-done
// version bump fails before a release rather than during one.
package release_test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/ViktorBarzin/browser-bridge/client"
	"github.com/ViktorBarzin/browser-bridge/internal/crx"
)

const repoRoot = "../.."

func TestOneVersionEverywhere(t *testing.T) {
	sources := []struct {
		name string
		path string
	}{
		{"extension manifest", filepath.Join(repoRoot, "extension", "manifest.json")},
		{"extension package", filepath.Join(repoRoot, "extension", "package.json")},
	}
	for _, s := range sources {
		t.Run(s.name, func(t *testing.T) {
			body, err := os.ReadFile(s.path)
			if err != nil {
				t.Fatalf("read: %v", err)
			}
			var doc struct {
				Version string `json:"version"`
			}
			if err := json.Unmarshal(body, &doc); err != nil {
				t.Fatalf("parse: %v", err)
			}
			if doc.Version != client.Version {
				t.Fatalf("%s says %q and client.Version says %q: bump both, or a release publishes two different versions",
					s.path, doc.Version, client.Version)
			}
		})
	}
}

func TestVersionIsOneChromeCanCompare(t *testing.T) {
	// Chrome decides whether to update by comparing this to what it has, so
	// a pre-release suffix would make every update a no-op.
	if !crx.ValidVersion(client.Version) {
		t.Fatalf("client.Version %q is not one to four integers separated by dots", client.Version)
	}
}

func TestTheManifestPinsTheKeyTheInstallerExpects(t *testing.T) {
	m, err := crx.LoadManifest(filepath.Join(repoRoot, "extension", "manifest.json"))
	if err != nil {
		t.Fatalf("LoadManifest: %v", err)
	}
	id, err := m.ID()
	if err != nil {
		t.Fatalf("ID: %v", err)
	}
	// The id every installed Chrome holds. Changing the pinned key changes
	// this, and every browser silently stops being the extension it enrolled
	// as, so the constant is written out rather than derived.
	const enrolledID = "hleocpbgnegeofflmfijfanenkmcndai"
	if id != enrolledID {
		t.Fatalf("the manifest now pins the key for %s, and every enrolled browser knows this extension as %s", id, enrolledID)
	}
	if m.UpdateURL == "" {
		t.Fatal("the manifest has no update_url, so the extension would install once and never update")
	}
}

// TestTheManifestReferencesNothingThatIsMissing walks every file path the
// manifest names and checks it exists beside the manifest.
//
// v0.1.0 shipped with no icons at all: no `icons`, no `action.default_icon`,
// and no icon files in the repo. Chrome draws a grey puzzle piece for such an
// extension and does not pin it, so it hides inside the puzzle-piece menu,
// which to the person who just installed it looks exactly like the install
// having failed. Nothing caught it, because a manifest with no icons is a
// valid manifest and every test passed.
func TestTheManifestReferencesNothingThatIsMissing(t *testing.T) {
	dir := filepath.Join(repoRoot, "extension")
	raw, err := os.ReadFile(filepath.Join(dir, "manifest.json"))
	if err != nil {
		t.Fatalf("read manifest: %v", err)
	}
	var m struct {
		Icons      map[string]string `json:"icons"`
		Background struct {
			ServiceWorker string `json:"service_worker"`
		} `json:"background"`
		Action struct {
			DefaultPopup string            `json:"default_popup"`
			DefaultIcon  map[string]string `json:"default_icon"`
		} `json:"action"`
	}
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatalf("parse manifest: %v", err)
	}

	// A toolbar extension with no icon is the bug above, so require all three
	// sizes in both places rather than only checking what happens to be there.
	for _, size := range []string{"16", "48", "128"} {
		if m.Icons[size] == "" {
			t.Errorf("manifest has no icons[%q]; Chrome will draw a puzzle piece", size)
		}
		if m.Action.DefaultIcon[size] == "" {
			t.Errorf("manifest has no action.default_icon[%q]; the toolbar button has no icon", size)
		}
	}

	refs := map[string]string{"background.service_worker": m.Background.ServiceWorker}
	if m.Action.DefaultPopup != "" {
		refs["action.default_popup"] = m.Action.DefaultPopup
	}
	for k, v := range m.Icons {
		refs["icons."+k] = v
	}
	for k, v := range m.Action.DefaultIcon {
		refs["action.default_icon."+k] = v
	}

	for field, rel := range refs {
		if rel == "" {
			continue
		}
		// sw.js is emitted by the bundler, so accept its source too.
		if _, err := os.Stat(filepath.Join(dir, rel)); err == nil {
			continue
		}
		if field == "background.service_worker" {
			if _, err := os.Stat(filepath.Join(dir, "src", "sw.ts")); err == nil {
				continue
			}
		}
		t.Errorf("manifest %s points at %q, which does not exist in extension/", field, rel)
	}
}
