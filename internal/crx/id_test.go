package crx

import (
	"encoding/base64"
	"strings"
	"testing"
)

// pinnedKey is the public half of the browser-bridge signing key, exactly as
// extension/manifest.json pins it. The id it derives is the one the installer
// writes into Chrome's forcelist, so a change here is a change every installed
// browser notices.
const pinnedKey = "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA5dERUH8vQ/Bdg7oCWX4RISQp4wMIjzP9xd08eSCSmLy5qSGbcjHtuNakSgVv9UHJuvPwfSesv/9VCqBsNlMai5xkfd0AX4KvAUT4fXJTKs6DOjt4XTQ5Gd8U8d4prLp2XcjlE4LhaaoShFjR70V3da67CU0xcaJRDCI9iSgPG2vCVJSkemVYPqofhvd2Yz+kKtVQQfH3fDfN9pWMa5R0R0Hgk285tpR0BEN5mEV3Y/kJjgA6TE0DmKxL7rl3yMaXdzGIUP6GKLbbe7cjr+xmFZJgFYOCEWBsjMbw5yUgafSWQCZz+vs+yjipQjETyr/ZQbGtwU/87EpiC5khCcc79wIDAQAB"

const pinnedID = "hleocpbgnegeofflmfijfanenkmcndai"

func TestIDFromPinnedKey(t *testing.T) {
	spki, err := base64.StdEncoding.DecodeString(pinnedKey)
	if err != nil {
		t.Fatalf("the pinned key is not base64: %v", err)
	}
	if got := ID(spki); got != pinnedID {
		t.Fatalf("ID(pinned key) = %q, want %q", got, pinnedID)
	}
}

// idFromHash is the half of the derivation that maps bytes to Chrome's own
// alphabet. It is separate so every hex digit can be covered, which a real
// SHA-256 never lets a test choose.
func TestIDFromHash(t *testing.T) {
	tests := []struct {
		name string
		hash []byte
		want string
	}{
		{"allZero", make([]byte, 16), strings.Repeat("a", 32)},
		{"allFF", bytes16(0xff), strings.Repeat("p", 32)},
		{"eachNibble", []byte{0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00}, "abcdefghijklmnopaaaaaaaaaaaaaaaa"},
		{"ignoresTail", append(bytes16(0x00), 0xff, 0xff, 0xff, 0xff), strings.Repeat("a", 32)},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := idFromHash(tt.hash); got != tt.want {
				t.Fatalf("idFromHash = %q, want %q", got, tt.want)
			}
		})
	}
}

func TestIDFromHashShortInput(t *testing.T) {
	if got := idFromHash([]byte{1, 2, 3}); got != "" {
		t.Fatalf("a hash shorter than 16 bytes should derive nothing, got %q", got)
	}
}

func TestValidID(t *testing.T) {
	tests := []struct {
		name string
		id   string
		want bool
	}{
		{"pinned", pinnedID, true},
		{"allA", strings.Repeat("a", 32), true},
		{"allP", strings.Repeat("p", 32), true},
		{"empty", "", false},
		{"short", strings.Repeat("a", 31), false},
		{"long", strings.Repeat("a", 33), false},
		{"uppercase", strings.Repeat("A", 32), false},
		{"pastP", strings.Repeat("q", 32), false},
		{"digit", strings.Repeat("a", 31) + "1", false},
		{"hyphen", strings.Repeat("a", 31) + "-", false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := ValidID(tt.id); got != tt.want {
				t.Fatalf("ValidID(%q) = %v, want %v", tt.id, got, tt.want)
			}
		})
	}
}

func bytes16(b byte) []byte {
	out := make([]byte, 16)
	for i := range out {
		out[i] = b
	}
	return out
}
