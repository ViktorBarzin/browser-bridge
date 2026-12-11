package store

import (
	"context"
	"encoding/json"
	"strconv"
	"time"

	"github.com/ViktorBarzin/browser-bridge/internal/wire"
	"github.com/redis/go-redis/v9"
)

// The pair code is the fallback for a Chrome that cannot reach Authentik. It
// cannot be started from the browser side: POST /v1/pair takes the CLI
// credential, and the enrolment it produces inherits the owner of that token.
// The browser never says who it belongs to.

// PairCodeTTL is how long a code lives.
const PairCodeTTL = 10 * time.Minute

// PairAttempts is how many wrong guesses a code survives.
const PairAttempts = 5

// CreatePairCode mints a code for an already authenticated owner.
func (s *Store) CreatePairCode(ctx context.Context, owner, label string) (*wire.PairResponse, error) {
	if owner == "" {
		return nil, &BadInputError{What: "a pair code needs an owner"}
	}
	code, err := NewPairCode()
	if err != nil {
		return nil, err
	}
	now := s.clock()
	key := PairKey(code)
	pipe := s.rdb.TxPipeline()
	pipe.HSet(ctx, key,
		"ver", 1,
		"owner", owner,
		"label", label,
		"attemptsLeft", PairAttempts,
		"createdAt", now)
	pipe.PExpire(ctx, key, PairCodeTTL)
	if _, err := pipe.Exec(ctx); err != nil {
		return nil, &StoreError{Op: "createPairCode", Err: err}
	}
	return &wire.PairResponse{
		Code:         code,
		ExpiresAt:    now + PairCodeTTL.Milliseconds(),
		AttemptsLeft: PairAttempts,
	}, nil
}

// DropPairCodes deletes every outstanding pair code owner minted, so a
// removed guest cannot enrol a browser with a code handed out before the
// removal. Codes have no per-owner index; this scans the pair prefix, which
// holds only codes minted in the last ten minutes.
func (s *Store) DropPairCodes(ctx context.Context, owner string) (int, error) {
	if owner == "" {
		return 0, &BadInputError{What: "dropping pair codes needs an owner"}
	}
	dropped := 0
	iter := s.rdb.Scan(ctx, 0, PairKey("*"), 100).Iterator()
	for iter.Next(ctx) {
		key := iter.Val()
		got, err := s.rdb.HGet(ctx, key, "owner").Result()
		if err == redis.Nil {
			continue
		}
		if err != nil {
			return dropped, &StoreError{Op: "dropPairCodes", Err: err}
		}
		if got != owner {
			continue
		}
		n, err := s.rdb.Del(ctx, key).Result()
		if err != nil {
			return dropped, &StoreError{Op: "dropPairCodes", Err: err}
		}
		dropped += int(n)
	}
	if err := iter.Err(); err != nil {
		return dropped, &StoreError{Op: "dropPairCodes", Err: err}
	}
	return dropped, nil
}

// RedeemPairCode turns a code into an enrolment owned by the user behind the
// CLI token that minted it. A code that is not there is bad_code, which is
// also what a wrong guess looks like, so a guesser learns nothing from the
// difference. The code is deleted on success.
func (s *Store) RedeemPairCode(ctx context.Context, code, label string) (*Enrolment, string, error) {
	if !wire.ValidPairCode(code) {
		return nil, "", &CredentialError{What: "that is not a pair code", As: wire.CodeBadCode}
	}
	browserID, err := NewBrowserID()
	if err != nil {
		return nil, "", err
	}
	browserKey, err := NewBrowserSecret()
	if err != nil {
		return nil, "", err
	}
	settingsJSON, err := json.Marshal(DefaultSettings())
	if err != nil {
		return nil, "", err
	}

	// The owner is read inside the script, so the user zset and default key
	// have to be named before it runs. They are derived from the code record,
	// which means one read outside the script; a code that vanishes between
	// the read and the script simply fails as missing.
	owner, err := s.rdb.HGet(ctx, PairKey(code), "owner").Result()
	switch {
	case err == redis.Nil:
		return nil, "", &CredentialError{What: "that code is not valid", As: wire.CodeBadCode}
	case err != nil:
		return nil, "", &StoreError{Op: "redeemPairCode", Err: err}
	case owner == "":
		return nil, "", &CredentialError{What: "that code is not valid", As: wire.CodeBadCode}
	}

	now := s.clock()
	reply, err := s.runScript(ctx, scriptRedeemPair,
		[]string{PairKey(code), BrowserKey(browserID), UserBrowsersKey(owner), UserDefaultKey(owner)},
		strconv.FormatInt(now, 10), HashSecret(browserID, browserKey), label,
		strconv.Itoa(wire.EnrolmentTTLMs), browserID, string(settingsJSON))
	if err != nil {
		return nil, "", err
	}
	switch reply.status {
	case "ok":
		return &Enrolment{
			BrowserID:  browserID,
			BrowserKey: browserKey,
			ExpiresAt:  now + wire.EnrolmentTTLMs,
			Default:    reply.arg(1) == "1",
		}, reply.arg(0), nil
	case "missing":
		return nil, "", &CredentialError{What: "that code is not valid", As: wire.CodeBadCode}
	case "duplicate":
		return nil, "", &ConflictError{Kind: "browser", ID: browserID, Expected: 0, Actual: 1}
	default:
		return nil, "", &StoreError{Op: scriptRedeemPair, Err: errUnexpected(reply.status)}
	}
}

// FailPairAttempt decrements a code's attempt counter and deletes it once the
// attempts run out. It is called when a code exists but something else about
// the redemption did not check out; a code that simply does not exist never
// reaches it, because a wrong code is a missing key.
func (s *Store) FailPairAttempt(ctx context.Context, code string) (int, error) {
	left, err := s.rdb.HIncrBy(ctx, PairKey(code), "attemptsLeft", -1).Result()
	if err != nil {
		return 0, &StoreError{Op: "failPairAttempt", Err: err}
	}
	if left <= 0 {
		if err := s.rdb.Del(ctx, PairKey(code)).Err(); err != nil {
			return 0, &StoreError{Op: "failPairAttempt", Err: err}
		}
		return 0, nil
	}
	return int(left), nil
}
