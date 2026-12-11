package store

import (
	"context"
	"testing"
	"time"

	"github.com/ViktorBarzin/browser-bridge/internal/wire"
)

// A self-hosted server in token mode has no web UI and no admin to mint the
// owner's first token, so it registers one the operator chose at boot. Every
// restart registers it again, which has to change nothing.

const ownerToken = "owner-token-chosen-by-the-operator-0123456789"

func TestRegisteringACallerSuppliedTokenMakesItWork(t *testing.T) {
	s, _ := newTestStore(t)
	ctx := context.Background()
	if err := s.RegisterCLIToken(ctx, "alice", "alice", ownerToken); err != nil {
		t.Fatalf("RegisterCLIToken: %v", err)
	}
	rec, err := s.LookupToken(ctx, ownerToken)
	if err != nil {
		t.Fatalf("LookupToken: %v", err)
	}
	if rec.Owner != "alice" || rec.OSUser != "alice" || rec.Version != 1 {
		t.Fatalf("record %+v", rec)
	}
}

func TestRegisteringTheSameTokenAgainIsANoOp(t *testing.T) {
	s, mr := newTestStore(t)
	ctx := context.Background()
	if err := s.RegisterCLIToken(ctx, "alice", "alice", ownerToken); err != nil {
		t.Fatalf("first: %v", err)
	}
	advance(t, s, mr, time.Hour)
	if err := s.RegisterCLIToken(ctx, "alice", "alice", ownerToken); err != nil {
		t.Fatalf("second: %v", err)
	}
	rec, err := s.LookupToken(ctx, ownerToken)
	if err != nil {
		t.Fatalf("LookupToken: %v", err)
	}
	if rec.Version != 1 || rec.CreatedAt != testNow {
		t.Fatalf("a restart with the same token rewrote the record: %+v", rec)
	}
}

func TestRegisteringADifferentTokenRetiresTheOldOne(t *testing.T) {
	s, _ := newTestStore(t)
	ctx := context.Background()
	if err := s.RegisterCLIToken(ctx, "alice", "alice", ownerToken); err != nil {
		t.Fatalf("first: %v", err)
	}
	next := ownerToken + "-rotated"
	if err := s.RegisterCLIToken(ctx, "alice", "alice", next); err != nil {
		t.Fatalf("second: %v", err)
	}
	if _, err := s.LookupToken(ctx, ownerToken); ErrorCode(err) != wire.CodeBadCredential {
		t.Fatalf("the old token still works: %v", err)
	}
	if _, err := s.LookupToken(ctx, next); err != nil {
		t.Fatalf("the new token does not work: %v", err)
	}
}

func TestRegisteringAMintedUsersTokenRetiresTheMintedOne(t *testing.T) {
	s, _ := newTestStore(t)
	ctx := context.Background()
	minted, err := s.MintCLIToken(ctx, "alice", "alice")
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	if err := s.RegisterCLIToken(ctx, "alice", "alice", ownerToken); err != nil {
		t.Fatalf("register: %v", err)
	}
	if _, err := s.LookupToken(ctx, minted); ErrorCode(err) != wire.CodeBadCredential {
		t.Fatalf("the minted token still works: %v", err)
	}
}

func TestMovingATokenToAnotherOwnerBumpsItsVersionAndDropsTheOldMapping(t *testing.T) {
	// The operator renames BB_OWNER and keeps the token. The record moves to
	// the new name, and revoking the old name must not cut the token the new
	// one now holds.
	s, _ := newTestStore(t)
	ctx := context.Background()
	if err := s.RegisterCLIToken(ctx, "owner", "owner", ownerToken); err != nil {
		t.Fatalf("first: %v", err)
	}
	if err := s.RegisterCLIToken(ctx, "alice", "alice", ownerToken); err != nil {
		t.Fatalf("second: %v", err)
	}
	rec, err := s.LookupToken(ctx, ownerToken)
	if err != nil {
		t.Fatalf("LookupToken: %v", err)
	}
	if rec.Owner != "alice" || rec.OSUser != "alice" || rec.Version != 2 {
		t.Fatalf("record %+v", rec)
	}
	if err := s.RevokeCLIToken(ctx, "owner"); ErrorCode(err) != wire.CodeNoCredential {
		t.Fatalf("the old name still mapped to a token: %v", err)
	}
	if _, err := s.LookupToken(ctx, ownerToken); err != nil {
		t.Fatalf("revoking the old name cut the token: %v", err)
	}
}

func TestRegisteringNeedsAllThreeParts(t *testing.T) {
	s, _ := newTestStore(t)
	ctx := context.Background()
	for _, c := range [][3]string{{"", "a", ownerToken}, {"a", "", ownerToken}, {"a", "a", ""}} {
		if err := s.RegisterCLIToken(ctx, c[0], c[1], c[2]); ErrorCode(err) != wire.CodeBadRequest {
			t.Fatalf("%q gave %v", c, err)
		}
	}
}

func TestDroppingAnOwnersPairCodesLeavesOthersAlone(t *testing.T) {
	// A removed guest's unredeemed code would otherwise enrol a browser
	// under a name with no token left to revoke it.
	s, _ := newTestStore(t)
	ctx := context.Background()
	theirs1, err := s.CreatePairCode(ctx, "guest-bob", "a")
	if err != nil {
		t.Fatalf("CreatePairCode: %v", err)
	}
	theirs2, _ := s.CreatePairCode(ctx, "guest-bob", "b")
	mine, _ := s.CreatePairCode(ctx, "wizard", "c")

	n, err := s.DropPairCodes(ctx, "guest-bob")
	if err != nil || n != 2 {
		t.Fatalf("dropped %d, %v", n, err)
	}
	for _, code := range []string{theirs1.Code, theirs2.Code} {
		if _, _, err := s.RedeemPairCode(ctx, code, ""); ErrorCode(err) != wire.CodeBadCode {
			t.Fatalf("a dropped code still redeemed: %v", err)
		}
	}
	if _, owner, err := s.RedeemPairCode(ctx, mine.Code, ""); err != nil || owner != "wizard" {
		t.Fatalf("someone else's code: owner %q, %v", owner, err)
	}
	if n, err := s.DropPairCodes(ctx, "guest-bob"); err != nil || n != 0 {
		t.Fatalf("second drop: %d, %v", n, err)
	}
}
