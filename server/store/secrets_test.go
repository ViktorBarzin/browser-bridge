package store

import (
	"strings"
	"testing"

	"github.com/ViktorBarzin/browser-bridge/internal/wire"
)

func TestMintedIdentifiersAreWellFormed(t *testing.T) {
	cases := []struct {
		name  string
		mint  func() (string, error)
		valid func(string) bool
	}{
		{"browserId", NewBrowserID, wire.ValidBrowserID},
		{"sessionId", NewSessionID, wire.ValidSessionID},
		{"actionId", NewActionID, wire.ValidActionID},
		{"blobId", NewBlobID, wire.ValidBlobID},
		{"browserKey", NewBrowserSecret, wire.ValidBrowserKey},
		{"pairCode", NewPairCode, wire.ValidPairCode},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			seen := map[string]bool{}
			for i := 0; i < 500; i++ {
				got, err := c.mint()
				if err != nil {
					t.Fatalf("mint: %v", err)
				}
				if !c.valid(got) {
					t.Fatalf("%q is not a well-formed %s", got, c.name)
				}
				if seen[got] {
					t.Fatalf("%q minted twice in 500 draws", got)
				}
				seen[got] = true
			}
		})
	}
}

func TestMintedCLITokenCarriesItsPrefix(t *testing.T) {
	tok, err := NewCLIToken()
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	if !strings.HasPrefix(tok, CLITokenPrefix) {
		t.Fatalf("%q has no %q prefix", tok, CLITokenPrefix)
	}
	if got, want := len(tok), len(CLITokenPrefix)+43; got != want {
		t.Fatalf("token length %d, want %d", got, want)
	}
}

func TestSecretHashSaltsWithTheID(t *testing.T) {
	// Same secret under two ids must hash differently, which is the whole
	// point of using the id as the salt.
	a := HashSecret("b_aaaaaaaaaaaaaaaaaaaaaa", "sekrit")
	b := HashSecret("b_bbbbbbbbbbbbbbbbbbbbbb", "sekrit")
	if a == b {
		t.Fatal("two ids with the same secret hashed alike")
	}
	if len(a) != 64 {
		t.Fatalf("hash is %d chars, want 64 hex", len(a))
	}
	if strings.ToLower(a) != a {
		t.Fatalf("hash %q is not lowercase hex", a)
	}
	if again := HashSecret("b_aaaaaaaaaaaaaaaaaaaaaa", "sekrit"); again != a {
		t.Fatal("hashing is not deterministic")
	}
}

func TestTokenHashIsUnsalted(t *testing.T) {
	// The token key is bb:token:<sha256(token)>, so the server can find a
	// record from the bearer alone. There is no id to salt with.
	h := HashToken("bbt_something")
	if len(h) != 64 {
		t.Fatalf("hash is %d chars, want 64 hex", len(h))
	}
	if h == HashToken("bbt_somethinX") {
		t.Fatal("two different tokens hashed alike")
	}
}

func TestSecretEqualIsConstantTimeAndCorrect(t *testing.T) {
	cases := []struct {
		name string
		a, b string
		want bool
	}{
		{"equal", "abc", "abc", true},
		{"different", "abc", "abd", false},
		{"differentLength", "abc", "abcd", false},
		{"bothEmpty", "", "", false},
		{"oneEmpty", "abc", "", false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := SecretEqual(c.a, c.b); got != c.want {
				t.Fatalf("SecretEqual(%q,%q) = %v, want %v", c.a, c.b, got, c.want)
			}
		})
	}
}

func TestPairCodeUsesOnlyTheReadableAlphabet(t *testing.T) {
	for i := 0; i < 2000; i++ {
		code, err := NewPairCode()
		if err != nil {
			t.Fatalf("mint: %v", err)
		}
		for _, r := range code {
			if !strings.ContainsRune(wire.PairCodeAlphabet, r) {
				t.Fatalf("code %q carries %q, which is not in the alphabet", code, r)
			}
		}
	}
}
