package crx

import (
	"bytes"
	"crypto/rsa"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"fmt"
)

// minKeyBits is the smallest signing key this packer will use. Chrome accepts
// smaller ones; we do not, because the key outlives every installed browser
// and cannot be rotated without every one of them losing its enrolment.
const minKeyBits = 2048

// ParsePrivateKey reads the CRX signing key from PEM. Both the PKCS#1 form
// openssl genrsa writes and the PKCS#8 form openssl genpkey writes are
// accepted, because both are in circulation and the difference is invisible
// to whoever pastes one into Vault.
func ParsePrivateKey(data []byte) (*rsa.PrivateKey, error) {
	block, _ := pem.Decode(bytes.TrimSpace(data))
	if block == nil {
		return nil, errors.New("the signing key has no PEM block, so it is not a key file: expected a line reading BEGIN PRIVATE KEY or BEGIN RSA PRIVATE KEY")
	}
	var key *rsa.PrivateKey
	if k, err := x509.ParsePKCS8PrivateKey(block.Bytes); err == nil {
		rsaKey, ok := k.(*rsa.PrivateKey)
		if !ok {
			return nil, fmt.Errorf("the signing key is %T, and CRX3 signing here is RSA", k)
		}
		key = rsaKey
	} else if k, err := x509.ParsePKCS1PrivateKey(block.Bytes); err == nil {
		key = k
	} else {
		return nil, fmt.Errorf("the %s block could not be read as a PKCS#1 or PKCS#8 private key", block.Type)
	}
	if bits := key.N.BitLen(); bits < minKeyBits {
		return nil, fmt.Errorf("the signing key is %d bits, and this packer requires at least %d", bits, minKeyBits)
	}
	return key, nil
}

// PublicKeyDER returns the X.509 SubjectPublicKeyInfo Chrome hashes to get
// the extension id and embeds in the CRX header.
func PublicKeyDER(key *rsa.PrivateKey) ([]byte, error) {
	der, err := x509.MarshalPKIXPublicKey(&key.PublicKey)
	if err != nil {
		return nil, fmt.Errorf("the signing key has no encodable public half: %w", err)
	}
	return der, nil
}
