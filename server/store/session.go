package store

import (
	"context"
	"strconv"

	"github.com/ViktorBarzin/browser-bridge/internal/wire"
)

// CreateSessionInput is what the first action from a CLI token knows.
type CreateSessionInput struct {
	Owner     string
	BrowserID string
	OSUser    string
	// GroupColor is the tab group colour this session's created tabs get, so
	// two agents on one browser are visibly different.
	GroupColor string
}

// CreateSession mints an agent session bound to one browser. Sessions expire
// 24 hours after creation, not after last use, so an agent holding an attached
// tab across the boundary is detached rather than silently extended.
func (s *Store) CreateSession(ctx context.Context, in CreateSessionInput) (*SessionRecord, error) {
	if in.Owner == "" {
		return nil, &BadInputError{What: "a session needs an owner"}
	}
	if !wire.ValidBrowserID(in.BrowserID) {
		return nil, &BadInputError{What: "browserId " + in.BrowserID + " is not well formed", As: wire.CodeBadID}
	}
	sessionID, err := NewSessionID()
	if err != nil {
		return nil, err
	}
	now := s.clock()
	deadline := now + wire.SessionTTLMs

	reply, err := s.runScript(ctx, scriptBindSession,
		[]string{SessionKey(sessionID), BrowserKey(in.BrowserID), UserSessionsKey(in.Owner)},
		"0", in.BrowserID, in.Owner, strconv.FormatInt(now, 10), strconv.FormatInt(deadline, 10),
		sessionID, in.OSUser, in.GroupColor, strconv.FormatInt(now, 10))
	if err != nil {
		return nil, err
	}
	switch reply.status {
	case "ok":
		return &SessionRecord{
			SessionID:  sessionID,
			Version:    reply.argInt(0),
			Owner:      in.Owner,
			BrowserID:  in.BrowserID,
			OSUser:     in.OSUser,
			GroupColor: in.GroupColor,
			CreatedAt:  now,
			DeadlineAt: deadline,
		}, nil
	case "missing":
		return nil, &MissingError{Kind: "browser", ID: in.BrowserID, As: wire.CodeNoBrowser}
	case "revoked":
		return nil, &RevokedError{BrowserID: in.BrowserID}
	case "notowner":
		return nil, &NotOwnerError{Kind: "browser", ID: in.BrowserID, Owner: in.Owner}
	case "conflict":
		return nil, &ConflictError{Kind: "session", ID: sessionID, Expected: 0, Actual: reply.argInt(0)}
	default:
		return nil, &StoreError{Op: scriptBindSession, Err: errUnexpected(reply.status)}
	}
}

// BindSession points an existing session at a different browser, under the
// version check.
func (s *Store) BindSession(ctx context.Context, sess *SessionRecord, browserID string) (int64, error) {
	if sess == nil {
		return 0, &BadInputError{What: "no session to bind"}
	}
	if !wire.ValidBrowserID(browserID) {
		return 0, &BadInputError{What: "browserId " + browserID + " is not well formed", As: wire.CodeBadID}
	}
	now := s.clock()
	reply, err := s.runScript(ctx, scriptBindSession,
		[]string{SessionKey(sess.SessionID), BrowserKey(browserID), UserSessionsKey(sess.Owner)},
		strconv.FormatInt(sess.Version, 10), browserID, sess.Owner,
		strconv.FormatInt(sess.CreatedAt, 10), strconv.FormatInt(sess.DeadlineAt, 10),
		sess.SessionID, sess.OSUser, sess.GroupColor, strconv.FormatInt(now, 10))
	if err != nil {
		return 0, err
	}
	switch reply.status {
	case "ok":
		return reply.argInt(0), nil
	case "missing":
		if reply.arg(0) == "session" {
			return 0, &MissingError{Kind: "session", ID: sess.SessionID, As: wire.CodeSessionExpired}
		}
		return 0, &MissingError{Kind: "browser", ID: browserID, As: wire.CodeNoBrowser}
	case "revoked":
		return 0, &RevokedError{BrowserID: browserID}
	case "notowner":
		return 0, &NotOwnerError{Kind: "browser", ID: browserID, Owner: sess.Owner}
	case "conflict":
		return 0, &ConflictError{Kind: "session", ID: sess.SessionID, Expected: sess.Version, Actual: reply.argInt(0)}
	default:
		return 0, &StoreError{Op: scriptBindSession, Err: errUnexpected(reply.status)}
	}
}

// GetSession reads one agent session. A session past its 24 hours is simply
// gone, and the caller reports session_expired.
func (s *Store) GetSession(ctx context.Context, sessionID string) (*SessionRecord, error) {
	if !wire.ValidSessionID(sessionID) {
		return nil, &BadInputError{What: "sessionId " + sessionID + " is not well formed", As: wire.CodeBadID}
	}
	h, ok, err := s.hgetall(ctx, "getSession", SessionKey(sessionID))
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, &MissingError{Kind: "session", ID: sessionID, As: wire.CodeSessionExpired}
	}
	return decodeSession(sessionID, h), nil
}

// ListSessions gives a user's live sessions, newest first.
func (s *Store) ListSessions(ctx context.Context, owner string) ([]*SessionRecord, error) {
	ids, err := s.rdb.ZRevRange(ctx, UserSessionsKey(owner), 0, -1).Result()
	if err != nil && !errorsIsNil(err) {
		return nil, &StoreError{Op: "listSessions", Err: err}
	}
	out := make([]*SessionRecord, 0, len(ids))
	for _, id := range ids {
		rec, err := s.GetSession(ctx, id)
		if err != nil {
			if IsMissing(err) {
				s.rdb.ZRem(ctx, UserSessionsKey(owner), id)
				continue
			}
			return nil, err
		}
		out = append(out, rec)
	}
	return out, nil
}
