package store

import (
	"context"
	"encoding/json"
	"time"

	"github.com/ViktorBarzin/browser-bridge/internal/wire"
)

// The activity mirror is capped live state for the web UI, not history. The
// extension's own 200 entry ring buffer in chrome.storage.local is the one a
// human reads, and it never leaves the machine.

// ActivityCap is how many entries the mirror keeps.
const ActivityCap = 50

// ActivityTTL is how long the mirror lives with nothing pushed to it.
const ActivityTTL = time.Hour

// PushActivity mirrors a batch of entries, newest first, and returns how many
// were accepted.
func (s *Store) PushActivity(ctx context.Context, browserID string, entries []wire.ActivityEntry) (int, error) {
	if !wire.ValidBrowserID(browserID) {
		return 0, &BadInputError{What: "browserId " + browserID + " is not well formed", As: wire.CodeBadID}
	}
	if len(entries) == 0 {
		return 0, nil
	}
	if len(entries) > wire.MaxActivityBatch {
		return 0, &BadInputError{What: "an activity batch carries at most 50 entries"}
	}
	blobs := make([]interface{}, 0, len(entries))
	// LPUSH puts the last argument nearest the head, so the batch goes in
	// oldest first and the newest entry ends up at index 0.
	for _, e := range entries {
		b, err := json.Marshal(e)
		if err != nil {
			return 0, err
		}
		blobs = append(blobs, string(b))
	}
	key := ActivityKey(browserID)
	pipe := s.rdb.TxPipeline()
	pipe.LPush(ctx, key, blobs...)
	pipe.LTrim(ctx, key, 0, ActivityCap-1)
	pipe.Expire(ctx, key, ActivityTTL)
	if _, err := pipe.Exec(ctx); err != nil {
		return 0, &StoreError{Op: "pushActivity", Err: err}
	}
	return len(entries), nil
}

// Activity reads the mirror, newest first.
func (s *Store) Activity(ctx context.Context, browserID string, limit int) ([]wire.ActivityEntry, error) {
	if limit <= 0 {
		limit = wire.DefaultActivityLimit
	}
	if limit > ActivityCap {
		limit = ActivityCap
	}
	raw, err := s.rdb.LRange(ctx, ActivityKey(browserID), 0, int64(limit-1)).Result()
	if err != nil {
		return nil, &StoreError{Op: "activity", Err: err}
	}
	out := make([]wire.ActivityEntry, 0, len(raw))
	for _, item := range raw {
		var e wire.ActivityEntry
		if err := json.Unmarshal([]byte(item), &e); err != nil {
			// One unreadable entry must not blank the feed the human is
			// using to see what an agent did.
			continue
		}
		out = append(out, e)
	}
	return out, nil
}

// DropActivity clears the mirror, which is what activityMirror false means
// once it is turned off.
func (s *Store) DropActivity(ctx context.Context, browserID string) error {
	if err := s.rdb.Del(ctx, ActivityKey(browserID)).Err(); err != nil {
		return &StoreError{Op: "dropActivity", Err: err}
	}
	return nil
}
