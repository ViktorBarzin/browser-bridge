package crx

import (
	"crypto/rsa"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
)

// Manifest is the part of an extension's manifest.json the build depends on.
// Everything else passes through untouched: the file Chrome loads is the file
// a human reads, copied rather than generated.
type Manifest struct {
	Name string `json:"name"`
	// Version is Chrome's own version format, one to four dot-separated
	// integers. Chrome installs an update when this rises, so it is what
	// the release tag has to agree with.
	Version string `json:"version"`
	// Key is the base64 SubjectPublicKeyInfo pinned in the manifest. It is
	// what makes an unpacked install and a CRX install share one id.
	Key string `json:"key"`
	// UpdateURL is where the installed extension looks for updates. Chrome
	// uses the policy's URL for the first install only and this one after
	// that, so an extension published without it installs once and never
	// updates again.
	UpdateURL string `json:"update_url"`
}

// LoadManifest reads and validates a manifest.json.
func LoadManifest(path string) (*Manifest, error) {
	body, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("the manifest could not be read: %w", err)
	}
	m, err := ParseManifest(body)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	return m, nil
}

// ParseManifest validates the three fields the packer cannot work without.
func ParseManifest(body []byte) (*Manifest, error) {
	var m Manifest
	if err := json.Unmarshal(body, &m); err != nil {
		return nil, fmt.Errorf("the manifest could not be read as JSON: %w", err)
	}
	if m.Version == "" {
		return nil, errors.New("the manifest has no version, and Chrome needs one to decide an update")
	}
	if !ValidVersion(m.Version) {
		return nil, fmt.Errorf("the manifest version %q is not Chrome's format, which is one to four integers separated by dots", m.Version)
	}
	if m.Key == "" {
		return nil, errors.New("the manifest has no key, so an unpacked install and a CRX install would get different extension ids")
	}
	if _, err := m.SPKI(); err != nil {
		return nil, err
	}
	return &m, nil
}

// SPKI decodes the pinned public key.
func (m *Manifest) SPKI() ([]byte, error) {
	der, err := base64.StdEncoding.DecodeString(m.Key)
	if err != nil {
		return nil, fmt.Errorf("the manifest key is not base64: %w", err)
	}
	if _, err := x509.ParsePKIXPublicKey(der); err != nil {
		return nil, fmt.Errorf("the manifest key is not a DER public key: %w", err)
	}
	return der, nil
}

// ID is the extension id the pinned key derives.
func (m *Manifest) ID() (string, error) {
	der, err := m.SPKI()
	if err != nil {
		return "", err
	}
	return ID(der), nil
}

// CheckSigningKey reports whether key is the private half of the manifest's
// pinned public key. Signing with anything else produces a CRX Chrome
// refuses, and the refusal is a line in chrome://policy rather than anything
// the installer can see.
func (m *Manifest) CheckSigningKey(key *rsa.PrivateKey) error {
	pinned, err := m.SPKI()
	if err != nil {
		return err
	}
	signing, err := PublicKeyDER(key)
	if err != nil {
		return err
	}
	if base64.StdEncoding.EncodeToString(pinned) == base64.StdEncoding.EncodeToString(signing) {
		return nil
	}
	return fmt.Errorf("the manifest pins the key for extension %s and the signing key derives %s: sign with the key from Vault at secret/browser-bridge, field crx_signing_key",
		ID(pinned), ID(signing))
}

// CheckVersion reports whether want, which may carry the tag's leading v,
// is the version the manifest declares.
func (m *Manifest) CheckVersion(want string) error {
	got := NormalizeVersion(want)
	if got == "" {
		return errors.New("no version was given to check the manifest against")
	}
	if !ValidVersion(got) {
		return fmt.Errorf("%q is not a version Chrome can read, which is one to four integers separated by dots", want)
	}
	if got != m.Version {
		return fmt.Errorf("the release says version %s and the extension manifest says %s: one tag drives both, so bump extension/manifest.json", got, m.Version)
	}
	return nil
}

// NormalizeVersion strips the whitespace and the leading v a git tag carries.
func NormalizeVersion(s string) string {
	return strings.TrimPrefix(strings.TrimSpace(s), "v")
}

// ValidVersion reports whether s is a version Chrome accepts: one to four
// integers from 0 to 65535, separated by dots, with no leading zeros. A
// semver pre-release suffix is not one of them, which is why this project
// tags releases without one.
func ValidVersion(s string) bool {
	parts := strings.Split(s, ".")
	if len(parts) == 0 || len(parts) > 4 {
		return false
	}
	for _, p := range parts {
		if p == "" || len(p) > 5 {
			return false
		}
		if len(p) > 1 && p[0] == '0' {
			return false
		}
		n, err := strconv.Atoi(p)
		if err != nil || n < 0 || n > 65535 {
			return false
		}
	}
	return true
}
