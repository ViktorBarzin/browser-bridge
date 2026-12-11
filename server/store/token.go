package store

import (
	"context"
	"strconv"

	"github.com/ViktorBarzin/browser-bridge/internal/wire"
)

// CLI tokens. The provisioner mints one per OS user and writes it to
// ~/.config/browser-bridge/token at mode 0600. The server stores only
// sha256(token), unsalted, because the bearer is all the caller presents and
// there is no id to salt with.
//
// bb:tokenuser:<osUser> is the one key outside section 8.1's schema. It holds
// the current token's hash so DELETE /v1/admin/tokens/{osUser} can find the
// record, and so a re-provision retires the previous token instead of leaving
// two live credentials for one user.

// MintCLIToken provisions a token for one OS user, retiring whatever token
// that user held. The token is returned once and never again.
func (s *Store) MintCLIToken(ctx context.Context, owner, osUser string) (string, error) {
	if owner == "" || osUser == "" {
		return "", &BadInputError{What: "a CLI token needs both an owner and an OS user"}
	}
	token, err := NewCLIToken()
	if err != nil {
		return "", err
	}
	if err := s.putCLIToken(ctx, owner, osUser, token); err != nil {
		return "", err
	}
	return token, nil
}

// RegisterCLIToken stores a token the caller chose rather than one this
// store generated: the owner token a token-mode server takes from
// BB_OWNER_TOKEN at boot. It retires the OS user's previous token the same
// way MintCLIToken does, and registering the token the user already holds
// changes nothing, so every restart can call it.
func (s *Store) RegisterCLIToken(ctx context.Context, owner, osUser, token string) error {
	if owner == "" || osUser == "" || token == "" {
		return &BadInputError{What: "registering a CLI token needs an owner, an OS user and the token"}
	}
	return s.putCLIToken(ctx, owner, osUser, token)
}

func (s *Store) putCLIToken(ctx context.Context, owner, osUser, token string) error {
	hash := HashToken(token)
	reply, err := s.runScript(ctx, scriptMintToken,
		[]string{TokenUserKey(osUser), TokenKey(hash)},
		owner, osUser, strconv.FormatInt(s.clock(), 10), hash, Prefix)
	if err != nil {
		return err
	}
	if reply.status != "ok" {
		return &StoreError{Op: scriptMintToken, Err: errUnexpected(reply.status)}
	}
	return nil
}

// LookupToken resolves a CLI bearer to its owner. An unknown token is
// bad_credential rather than a miss, because the caller presented something
// and it did not work.
func (s *Store) LookupToken(ctx context.Context, token string) (*TokenRecord, error) {
	if token == "" {
		return nil, &CredentialError{What: "no token presented", As: wire.CodeNoCredential}
	}
	h, ok, err := s.hgetall(ctx, "lookupToken", TokenKey(HashToken(token)))
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, &CredentialError{What: "token not recognised", As: wire.CodeBadCredential}
	}
	return &TokenRecord{
		Version:   atoi64(h["ver"]),
		Owner:     h["owner"],
		OSUser:    h["osUser"],
		CreatedAt: atoi64(h["createdAt"]),
	}, nil
}

// RevokeCLIToken drops one OS user's token.
func (s *Store) RevokeCLIToken(ctx context.Context, osUser string) error {
	if osUser == "" {
		return &BadInputError{What: "revoking a token needs an OS user"}
	}
	reply, err := s.runScript(ctx, scriptRevokeToken, []string{TokenUserKey(osUser)}, Prefix)
	if err != nil {
		return err
	}
	switch reply.status {
	case "ok":
		return nil
	case "missing":
		return &CredentialError{What: "no token for " + osUser, As: wire.CodeNoCredential}
	default:
		return &StoreError{Op: scriptRevokeToken, Err: errUnexpected(reply.status)}
	}
}
