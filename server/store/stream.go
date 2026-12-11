package store

import (
	"context"

	"github.com/ViktorBarzin/browser-bridge/internal/wire"
	"github.com/redis/go-redis/v9"
)

// What the SSE stream needs on top of enqueue and complete: one round trip to
// read a whole active index, the queue position of one action, and the record
// that an extension reconnected after a stop.

// GetActions reads several action records in one round trip, in the order the
// ids were given. An id whose record is gone is skipped rather than returned
// empty: the record's own TTL can run out while the index member lingers, and
// the stream has to send the frames it does have.
func (s *Store) GetActions(ctx context.Context, ids []string) ([]*ActionRecord, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	pipe := s.rdb.Pipeline()
	cmds := make([]*redis.MapStringStringCmd, len(ids))
	for i, id := range ids {
		cmds[i] = pipe.HGetAll(ctx, ActionKey(id))
	}
	if _, err := pipe.Exec(ctx); err != nil && err != redis.Nil {
		return nil, &StoreError{Op: "getActions", Err: err}
	}
	out := make([]*ActionRecord, 0, len(ids))
	for i, cmd := range cmds {
		h, err := cmd.Result()
		if err != nil {
			if err == redis.Nil {
				continue
			}
			return nil, &StoreError{Op: "getActions", Err: err}
		}
		if len(h) == 0 {
			continue
		}
		out = append(out, decodeAction(ids[i], h))
	}
	return out, nil
}

// IndexRank gives an action's position in its browser's active index, zero
// based, which is the queuePosition a poll reports. The second return is
// false when the action is not in the index at all, which is every terminal
// action.
func (s *Store) IndexRank(ctx context.Context, browserID, actionID string) (int, bool, error) {
	rank, err := s.rdb.ZRank(ctx, IndexKey(browserID), actionID).Result()
	switch {
	case err == redis.Nil:
		return 0, false, nil
	case err != nil:
		return 0, false, &StoreError{Op: "indexRank", Err: err}
	}
	return int(rank), true, nil
}

// MarkResumed records that the extension has connected and so has seen every
// stop up to the current epoch. It returns the epoch it recorded.
//
// This is what makes the stopped flag mean "a stop was pulled and the browser
// has not come back" rather than "a stop was pulled once". An extension does
// not reconnect after a local stop until the human resumes, so a new stream
// is the signal.
func (s *Store) MarkResumed(ctx context.Context, browserID string) (int, error) {
	if !wire.ValidBrowserID(browserID) {
		return 0, &BadInputError{What: "browserId " + browserID + " is not well formed", As: wire.CodeBadID}
	}
	reply, err := s.runScript(ctx, scriptMarkResumed, []string{BrowserKey(browserID)})
	if err != nil {
		return 0, err
	}
	switch reply.status {
	case "ok":
		return int(reply.argInt(0)), nil
	case "missing":
		return 0, &MissingError{Kind: "browser", ID: browserID, As: wire.CodeNoBrowser}
	default:
		return 0, &StoreError{Op: scriptMarkResumed, Err: errUnexpected(reply.status)}
	}
}

// SessionForBrowser gives the caller's newest live session against one
// browser, or nil when there is none. Sessions are minted lazily by the first
// action, and reusing one is what carries the current tab from one command to
// the next.
func (s *Store) SessionForBrowser(ctx context.Context, owner, browserID, osUser string) (*SessionRecord, error) {
	sessions, err := s.ListSessions(ctx, owner)
	if err != nil {
		return nil, err
	}
	for _, sess := range sessions {
		if sess.BrowserID == browserID && sess.OSUser == osUser {
			return sess, nil
		}
	}
	return nil, nil
}

// SetCurrentTab moves a session's current tab, which is where an action with
// no --tab lands next. The enqueue script already does this for an action
// that names a tab; this is for the paths that learn the tab afterwards, from
// a result.
func (s *Store) SetCurrentTab(ctx context.Context, sessionID, tab string) error {
	if !wire.ValidSessionID(sessionID) {
		return &BadInputError{What: "sessionId " + sessionID + " is not well formed", As: wire.CodeBadID}
	}
	if tab != "" && !wire.ValidTabHandle(tab) {
		return &BadInputError{What: "tab handle " + tab + " is not well formed", As: wire.CodeBadID}
	}
	// HSET on a missing key would create a session with one field and no
	// deadline, so the existence check is not optional.
	n, err := s.rdb.Exists(ctx, SessionKey(sessionID)).Result()
	if err != nil {
		return &StoreError{Op: "setCurrentTab", Err: err}
	}
	if n == 0 {
		return &MissingError{Kind: "session", ID: sessionID, As: wire.CodeSessionExpired}
	}
	pipe := s.rdb.TxPipeline()
	pipe.HSet(ctx, SessionKey(sessionID), "currentTab", tab)
	pipe.HIncrBy(ctx, SessionKey(sessionID), "ver", 1)
	if _, err := pipe.Exec(ctx); err != nil {
		return &StoreError{Op: "setCurrentTab", Err: err}
	}
	return nil
}

// EnrolmentExpiry gives when a browser's enrolment record falls out of Redis,
// which is what the ready frame reports. Zero means the key has no expiry,
// which should not happen and is reported rather than guessed at.
func (s *Store) EnrolmentExpiry(ctx context.Context, browserID string) (int64, error) {
	ttl, err := s.rdb.PTTL(ctx, BrowserKey(browserID)).Result()
	if err != nil {
		return 0, &StoreError{Op: "enrolmentExpiry", Err: err}
	}
	if ttl <= 0 {
		return 0, nil
	}
	return s.clock() + ttl.Milliseconds(), nil
}
