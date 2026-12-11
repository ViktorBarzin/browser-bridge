package store

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"

	"github.com/ViktorBarzin/browser-bridge/internal/wire"
)

// CLITokenPrefix marks a CLI bearer token. The client treats the token as an
// opaque string, so the prefix buys nothing on the wire; it makes a token
// pasted into the wrong field recognisable in a log or a bug report.
const CLITokenPrefix = "bbt_"

// idBodyBytes is 16 random bytes, which base64url-encodes to the 22 characters
// every prefixed id carries. secretBytes is 32, which encodes to 43.
const (
	idBodyBytes = 16
	secretBytes = 32
)

func randomBase64URL(n int) (string, error) {
	buf := make([]byte, n)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(buf), nil
}

func newPrefixedID(prefix string) (string, error) {
	body, err := randomBase64URL(idBodyBytes)
	if err != nil {
		return "", err
	}
	return prefix + body, nil
}

// NewBrowserID mints a browserId.
func NewBrowserID() (string, error) { return newPrefixedID(wire.PrefixBrowser) }

// NewSessionID mints a sessionId.
func NewSessionID() (string, error) { return newPrefixedID(wire.PrefixSession) }

// NewActionID mints an actionId.
func NewActionID() (string, error) { return newPrefixedID(wire.PrefixAction) }

// NewBlobID mints a blobId.
func NewBlobID() (string, error) { return newPrefixedID(wire.PrefixBlob) }

// NewBrowserSecret mints a browserKey. It is returned to the enrolling page
// once and never stored.
func NewBrowserSecret() (string, error) { return randomBase64URL(secretBytes) }

// NewCLIToken mints a CLI bearer token.
func NewCLIToken() (string, error) {
	body, err := randomBase64URL(secretBytes)
	if err != nil {
		return "", err
	}
	return CLITokenPrefix + body, nil
}

// NewPairCode mints a pair code over the alphabet a human can read off a
// screen. Rejection sampling keeps the draw uniform; a plain modulo over 31
// symbols would bias the first nine.
func NewPairCode() (string, error) {
	const alphabet = wire.PairCodeAlphabet
	n := byte(len(alphabet))
	limit := byte(256 - (256 % int(n)))
	out := make([]byte, 0, wire.PairCodeLen)
	buf := make([]byte, wire.PairCodeLen*2)
	for len(out) < wire.PairCodeLen {
		if _, err := rand.Read(buf); err != nil {
			return "", err
		}
		for _, b := range buf {
			if b >= limit {
				continue
			}
			out = append(out, alphabet[b%n])
			if len(out) == wire.PairCodeLen {
				break
			}
		}
	}
	return string(out), nil
}

// HashSecret is what the server stores in place of a browserKey: lowercase hex
// of sha256(id + ":" + secret), with the id as the salt. The secret itself is
// never written anywhere.
func HashSecret(id, secret string) string {
	sum := sha256.Sum256([]byte(id + ":" + secret))
	return hex.EncodeToString(sum[:])
}

// HashToken is the unsalted digest a CLI token is looked up by. A salted hash
// would need an id the caller does not present.
func HashToken(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

// SecretEqual compares two digests in constant time. Two empty strings are not
// equal, because an absent stored hash must never match an absent presented
// one.
func SecretEqual(a, b string) bool {
	if a == "" || b == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}
