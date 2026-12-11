package store

import (
	"context"
	"strconv"
	"time"
)

// Allowance is one rate-limit decision.
type Allowance struct {
	Allowed bool
	// RetryAfter is how long until the window rolls over. It is set whether or
	// not the request was allowed, so a caller can always set Retry-After on a
	// refusal.
	RetryAfter time.Duration
	// Count is how many requests this bucket has seen in the window,
	// including this one.
	Count int
}

// RateLimit is a fixed window counter over bb:rate:<bucket>. The window starts
// when traffic starts rather than on a wall clock boundary, so a burst that
// straddles a minute boundary is not counted twice.
//
// It is deliberately not a token bucket. The routes that need limiting here
// are a Chrome updater polling on its own schedule and a pair-code redemption
// a human types, and for both of those a fixed window is honest and cheap.
func (s *Store) RateLimit(ctx context.Context, bucket string, limit int, window time.Duration) (Allowance, error) {
	if limit <= 0 {
		return Allowance{Allowed: false}, &BadInputError{What: "a rate limit needs a positive cap"}
	}
	reply, err := s.runScript(ctx, scriptRateLimit,
		[]string{RateKey(bucket)},
		strconv.Itoa(limit), strconv.FormatInt(window.Milliseconds(), 10))
	if err != nil {
		return Allowance{}, err
	}
	out := Allowance{
		RetryAfter: time.Duration(reply.argInt(0)) * time.Millisecond,
		Count:      int(reply.argInt(1)),
	}
	switch reply.status {
	case "ok":
		out.Allowed = true
		return out, nil
	case "limited":
		out.Allowed = false
		if out.RetryAfter <= 0 {
			out.RetryAfter = window
		}
		return out, nil
	default:
		return out, &StoreError{Op: scriptRateLimit, Err: errUnexpected(reply.status)}
	}
}
