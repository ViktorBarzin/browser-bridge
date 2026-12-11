// Command crxpack packs the built extension into a signed CRX3 and writes
// the update manifest Chrome polls.
//
// It is the release step between `node build.mjs` and `docker build`: the
// files it writes are copied into the server image at /srv/crx, which is
// where the two unauthenticated routes serve them from.
//
// Three assertions make it fail loudly rather than publish something Chrome
// will quietly refuse. The signing key must be the private half of the key
// pinned in manifest.json, or the extension id changes and every installed
// browser loses its enrolment. The version in the manifest must match the
// release, because one tag drives the server image, the CRX and the verb.
// And the CRX it wrote is parsed and signature-checked before it exits.
//
//	go run ./cmd/crxpack --dist extension/dist --out crx --version v0.1.0
//
// The key comes from BB_CRX_KEY as PEM, or from --key as a path. It is never
// a positional argument and never lands in the repo: it lives in Vault at
// secret/browser-bridge, field crx_signing_key.
package main

import (
	"crypto/rsa"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"

	"github.com/ViktorBarzin/browser-bridge/internal/crx"
)

const (
	// crxFileName and updateFileName are the two names the server serves
	// under /crx/. They are part of the URL, so they are fixed here.
	crxFileName    = "browser_bridge.crx"
	updateFileName = "update.xml"
	// keyEnvVar carries the signing key as PEM. CI sets it from a secret
	// sourced from Vault, so the key never touches a runner's disk.
	keyEnvVar = "BB_CRX_KEY"
)

type options struct {
	dist     string
	manifest string
	keyPath  string
	out      string
	baseURL  string
	version  string
	expectID string
	printID  bool
}

func main() {
	var o options
	flag.StringVar(&o.dist, "dist", "extension/dist", "the built extension directory")
	flag.StringVar(&o.manifest, "manifest", "", "manifest.json to read (default: the one in --dist)")
	flag.StringVar(&o.keyPath, "key", "", "PEM signing key file (default: the "+keyEnvVar+" environment variable)")
	flag.StringVar(&o.out, "out", "crx", "directory to write "+crxFileName+" and "+updateFileName+" into")
	flag.StringVar(&o.baseURL, "base-url", "https://browser-bridge.viktorbarzin.me", "public origin the update manifest points at")
	flag.StringVar(&o.version, "version", "", "release version to check the manifest against, with or without the leading v")
	flag.StringVar(&o.expectID, "expect-id", "", "extension id the build must produce")
	flag.BoolVar(&o.printID, "print-id", false, "print the extension id the manifest pins and exit, signing nothing")
	flag.Parse()

	if err := run(o, os.Getenv, os.Stdout); err != nil {
		fmt.Fprintf(os.Stderr, "crxpack: %v\n", err)
		os.Exit(1)
	}
}

func run(o options, env func(string) string, stdout io.Writer) error {
	manifestPath := o.manifest
	if manifestPath == "" {
		manifestPath = filepath.Join(o.dist, "manifest.json")
	}
	manifest, err := crx.LoadManifest(manifestPath)
	if err != nil {
		return err
	}
	id, err := manifest.ID()
	if err != nil {
		return err
	}
	if o.expectID != "" && o.expectID != id {
		return fmt.Errorf("the expected extension id is %s and the manifest pins the key for %s", o.expectID, id)
	}
	if o.version != "" {
		if err := manifest.CheckVersion(o.version); err != nil {
			return err
		}
	}
	if o.printID {
		fmt.Fprintln(stdout, id)
		return nil
	}

	key, err := loadKey(o, env)
	if err != nil {
		return err
	}
	if err := manifest.CheckSigningKey(key); err != nil {
		return err
	}

	archive, err := crx.ZipDir(o.dist)
	if err != nil {
		return err
	}
	packed, err := crx.Pack(archive, key)
	if err != nil {
		return err
	}
	// Read back what was written, from the bytes rather than from the
	// intent. A CRX this code cannot parse is one Chrome would refuse with
	// CRX_HEADER_INVALID and no other explanation.
	parsed, err := crx.Parse(packed)
	if err != nil {
		return fmt.Errorf("the packed CRX does not read back: %w", err)
	}
	if parsed.ID != id {
		return fmt.Errorf("the packed CRX carries id %s and the manifest pins %s", parsed.ID, id)
	}

	update, err := crx.UpdateXML(crx.Update{
		ID:       id,
		Codebase: o.baseURL + "/crx/" + crxFileName,
		Version:  manifest.Version,
	})
	if err != nil {
		return err
	}

	if err := os.MkdirAll(o.out, 0o755); err != nil {
		return fmt.Errorf("the output directory could not be created: %w", err)
	}
	crxPath := filepath.Join(o.out, crxFileName)
	if err := os.WriteFile(crxPath, packed, 0o644); err != nil {
		return fmt.Errorf("the CRX could not be written: %w", err)
	}
	updatePath := filepath.Join(o.out, updateFileName)
	if err := os.WriteFile(updatePath, []byte(update), 0o644); err != nil {
		return fmt.Errorf("the update manifest could not be written: %w", err)
	}

	fmt.Fprintf(stdout, "extension id %s\n", id)
	fmt.Fprintf(stdout, "version      %s\n", manifest.Version)
	fmt.Fprintf(stdout, "signed       %s, %d bytes, %d in the archive\n", crxPath, len(packed), len(archive))
	fmt.Fprintf(stdout, "update       %s pointing at %s\n", updatePath, o.baseURL+"/crx/"+crxFileName)
	return nil
}

// loadKey reads the signing key from --key or from the environment. The
// environment wins nothing: --key is checked first because a caller that
// named a file meant that file.
func loadKey(o options, env func(string) string) (*rsa.PrivateKey, error) {
	if o.keyPath != "" {
		body, err := os.ReadFile(o.keyPath)
		if err != nil {
			return nil, fmt.Errorf("the signing key could not be read: %w", err)
		}
		return crx.ParsePrivateKey(body)
	}
	if pemBody := env(keyEnvVar); pemBody != "" {
		return crx.ParsePrivateKey([]byte(pemBody))
	}
	return nil, errors.New("there is no signing key: set " + keyEnvVar + " to the PEM, or pass --key with a path. It lives in Vault at secret/browser-bridge, field crx_signing_key")
}
