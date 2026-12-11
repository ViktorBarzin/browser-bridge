package crx

import (
	"bytes"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/binary"
	"errors"
	"fmt"
)

// The CRX3 container, from components/crx_file/crx3.proto:
//
//	"Cr24" | uint32le format version | uint32le header length | header | zip
//
// The header is a CrxFileHeader message. Only two of its fields matter here,
// and both are length-delimited, so the whole encoder is one varint routine.
const (
	magic         = "Cr24"
	formatVersion = 3

	// signatureContext prefixes the bytes every signature covers. The
	// trailing NUL is part of it.
	signatureContext = "CRX3 SignedData\x00"

	// CrxFileHeader fields.
	fieldSHA256WithRSA    = 2
	fieldSignedHeaderData = 10000
	// AsymmetricKeyProof fields.
	fieldPublicKey = 1
	fieldSignature = 2
	// SignedData fields.
	fieldCRXID = 1
)

// File is a parsed CRX3 whose signature has been checked.
type File struct {
	// ID is the extension id Chrome derives from the embedded public key.
	ID string
	// PublicKey is the DER SubjectPublicKeyInfo of the signing key.
	PublicKey []byte
	// Signature is the RSA PKCS#1 v1.5 signature over the signed payload.
	Signature []byte
	// Archive is the zip the CRX carries.
	Archive []byte
}

// Pack signs a zip archive and wraps it in a CRX3 container.
func Pack(archive []byte, key *rsa.PrivateKey) ([]byte, error) {
	if len(archive) == 0 {
		return nil, errors.New("there is nothing to pack: the archive is empty")
	}
	spki, err := PublicKeyDER(key)
	if err != nil {
		return nil, err
	}
	sum := sha256.Sum256(spki)
	signedData := protoField(fieldCRXID, sum[:idBytes])

	digest := sha256.Sum256(signedPayload(signedData, archive))
	// PKCS#1 v1.5, not PSS. crx3.proto's comment says PSS and is wrong for
	// what Chrome writes and verifies: crx_creator.cc and crx_verifier.cc
	// both use RSA_PKCS1_SHA256, and a PSS signature fails to install.
	signature, err := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, digest[:])
	if err != nil {
		return nil, fmt.Errorf("the archive could not be signed: %w", err)
	}

	proof := append(protoField(fieldPublicKey, spki), protoField(fieldSignature, signature)...)
	header := append(protoField(fieldSHA256WithRSA, proof), protoField(fieldSignedHeaderData, signedData)...)

	var out bytes.Buffer
	out.Grow(12 + len(header) + len(archive))
	out.WriteString(magic)
	_ = binary.Write(&out, binary.LittleEndian, uint32(formatVersion))
	_ = binary.Write(&out, binary.LittleEndian, uint32(len(header)))
	out.Write(header)
	out.Write(archive)
	return out.Bytes(), nil
}

// Parse reads a CRX3 and verifies its signature against the public key it
// carries. It is what the packer runs over its own output, so a container
// this code cannot read never reaches a browser.
func Parse(b []byte) (*File, error) {
	if len(b) < 12 {
		return nil, errors.New("the file is too short to be a CRX")
	}
	if string(b[:4]) != magic {
		return nil, fmt.Errorf("the file does not start with %s, so it is not a CRX", magic)
	}
	if v := binary.LittleEndian.Uint32(b[4:8]); v != formatVersion {
		return nil, fmt.Errorf("the file is CRX format %d, and Chrome reads version 3", v)
	}
	headerLen := binary.LittleEndian.Uint32(b[8:12])
	if uint64(12)+uint64(headerLen) > uint64(len(b)) {
		return nil, fmt.Errorf("the header claims %d bytes but only %d are left, so the file is truncated", headerLen, len(b)-12)
	}
	header, archive := b[12:12+headerLen], b[12+headerLen:]

	fields, err := protoFields(header)
	if err != nil {
		return nil, fmt.Errorf("the CRX header could not be read: %w", err)
	}
	var proofs [][]byte
	var signedData []byte
	for _, f := range fields {
		switch f.number {
		case fieldSHA256WithRSA:
			proofs = append(proofs, f.body)
		case fieldSignedHeaderData:
			signedData = f.body
		}
	}
	if len(proofs) == 0 {
		return nil, errors.New("the CRX header carries no RSA signature")
	}

	proofFields, err := protoFields(proofs[0])
	if err != nil {
		return nil, fmt.Errorf("the signature proof could not be read: %w", err)
	}
	var spki, signature []byte
	for _, f := range proofFields {
		switch f.number {
		case fieldPublicKey:
			spki = f.body
		case fieldSignature:
			signature = f.body
		}
	}
	if len(spki) == 0 || len(signature) == 0 {
		return nil, errors.New("the signature proof is missing its public key or its signature")
	}

	pub, err := x509.ParsePKIXPublicKey(spki)
	if err != nil {
		return nil, fmt.Errorf("the embedded public key could not be read: %w", err)
	}
	rsaPub, ok := pub.(*rsa.PublicKey)
	if !ok {
		return nil, fmt.Errorf("the embedded public key is %T, and this reader handles RSA", pub)
	}

	digest := sha256.Sum256(signedPayload(signedData, archive))
	if err := rsa.VerifyPKCS1v15(rsaPub, crypto.SHA256, digest[:], signature); err != nil {
		return nil, fmt.Errorf("the signature does not match the archive: %w", err)
	}

	sum := sha256.Sum256(spki)
	declared, err := protoFields(signedData)
	if err != nil {
		return nil, fmt.Errorf("the signed header could not be read: %w", err)
	}
	for _, f := range declared {
		if f.number == fieldCRXID && !bytes.Equal(f.body, sum[:idBytes]) {
			return nil, errors.New("the id in the signed header is not the one the public key derives")
		}
	}

	return &File{ID: ID(spki), PublicKey: spki, Signature: signature, Archive: archive}, nil
}

// signedPayload is the byte string a CRX signature covers.
func signedPayload(signedData, archive []byte) []byte {
	var buf bytes.Buffer
	buf.Grow(len(signatureContext) + 4 + len(signedData) + len(archive))
	buf.WriteString(signatureContext)
	_ = binary.Write(&buf, binary.LittleEndian, uint32(len(signedData)))
	buf.Write(signedData)
	buf.Write(archive)
	return buf.Bytes()
}

// protoField encodes one length-delimited protobuf field. Field 10000 needs a
// three byte tag, which is the case a hand-rolled encoder gets wrong.
func protoField(number int, body []byte) []byte {
	out := uvarint(uint64(number)<<3 | 2)
	out = append(out, uvarint(uint64(len(body)))...)
	return append(out, body...)
}

func uvarint(n uint64) []byte {
	var out []byte
	for {
		b := byte(n & 0x7f)
		n >>= 7
		if n != 0 {
			b |= 0x80
		}
		out = append(out, b)
		if n == 0 {
			return out
		}
	}
}

type protoEntry struct {
	number int
	body   []byte
}

// protoFields walks a protobuf message and returns its length-delimited
// fields. Other wire types are skipped rather than rejected, so a header
// carrying, say, an ECDSA proof still reads.
func protoFields(b []byte) ([]protoEntry, error) {
	var out []protoEntry
	for len(b) > 0 {
		tag, n := binary.Uvarint(b)
		if n <= 0 {
			return nil, errors.New("a field tag is malformed")
		}
		b = b[n:]
		number, wire := int(tag>>3), tag&7
		switch wire {
		case 0:
			_, n := binary.Uvarint(b)
			if n <= 0 {
				return nil, errors.New("a varint field is malformed")
			}
			b = b[n:]
		case 1:
			if len(b) < 8 {
				return nil, errors.New("a 64 bit field runs past the end")
			}
			b = b[8:]
		case 2:
			length, n := binary.Uvarint(b)
			if n <= 0 {
				return nil, errors.New("a length prefix is malformed")
			}
			b = b[n:]
			if uint64(len(b)) < length {
				return nil, errors.New("a length delimited field runs past the end")
			}
			out = append(out, protoEntry{number: number, body: b[:length]})
			b = b[length:]
		case 5:
			if len(b) < 4 {
				return nil, errors.New("a 32 bit field runs past the end")
			}
			b = b[4:]
		default:
			return nil, fmt.Errorf("wire type %d is not one this reader handles", wire)
		}
	}
	return out, nil
}
