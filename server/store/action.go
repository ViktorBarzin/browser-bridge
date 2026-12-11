package store

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strconv"
	"time"

	"github.com/ViktorBarzin/browser-bridge/internal/wire"
	"github.com/redis/go-redis/v9"
)

// SweepScanLimit is how many index members one sweep looks at, oldest first.
const SweepScanLimit = 200

// EnqueueInput is one POST /v1/actions, already validated and resolved.
type EnqueueInput struct {
	Session    *SessionRecord
	BrowserID  string
	Owner      string
	Type       wire.ActionType
	ParamsJSON json.RawMessage
	// Tab may name any tab handle in that browser, including one the human
	// opened. Empty targets the session's current tab.
	Tab  string
	Lane wire.Lane
	// TimeoutMs defaults to the protocol default when zero.
	TimeoutMs int
	// ActionID is usually empty and minted here. A caller supplies one when
	// it has already claimed an idempotency key against it, so a retry that
	// races itself cannot produce two actions.
	ActionID string
}

// EnqueueResult is what POST /v1/actions answers with.
type EnqueueResult struct {
	ActionID   string
	QueueDepth int
	CreatedAt  int64
	// ExpiresAt is the zombie cutoff, not the record TTL.
	ExpiresAt  int64
	DeadlineAt int64
	Lane       wire.Lane
	// SessionVersion is the session's version after the enqueue, so the caller
	// can chain another write without a read.
	SessionVersion int64
}

// EnqueueAction creates one action, indexes it and moves the session's current
// tab, all in one script.
func (s *Store) EnqueueAction(ctx context.Context, in EnqueueInput) (*EnqueueResult, error) {
	if in.Session == nil {
		return nil, &BadInputError{What: "an action needs a session"}
	}
	if !wire.ValidBrowserID(in.BrowserID) {
		return nil, &BadInputError{What: "browserId " + in.BrowserID + " is not well formed", As: wire.CodeBadID}
	}
	if in.Tab != "" && !wire.ValidTabHandle(in.Tab) {
		return nil, &BadInputError{What: "tab handle " + in.Tab + " is not well formed", As: wire.CodeBadID}
	}
	timeout := in.TimeoutMs
	if timeout == 0 {
		timeout = wire.DefaultActionTimeoutMs
	}
	lane := in.Lane
	if lane == "" {
		lane = in.Type.Lane()
	}
	actionID := in.ActionID
	if actionID == "" {
		minted, err := NewActionID()
		if err != nil {
			return nil, err
		}
		actionID = minted
	} else if !wire.ValidActionID(actionID) {
		return nil, &BadInputError{What: "actionId " + actionID + " is not well formed", As: wire.CodeBadID}
	}
	now := s.clock()
	expiresAt := now + int64(timeout) + wire.GraceMs
	// The record lives to its zombie cutoff plus the poll window, so a CLI
	// that asks about an expired action still gets an answer rather than a
	// bare 404.
	deadlineAt := expiresAt + wire.MaxPollWaitMs
	params := string(in.ParamsJSON)
	if params == "" {
		params = "{}"
	}

	reply, err := s.runScript(ctx, scriptEnqueueAction,
		[]string{
			SessionKey(in.Session.SessionID), ActionKey(actionID),
			IndexKey(in.BrowserID), BrowserKey(in.BrowserID),
		},
		strconv.FormatInt(in.Session.Version, 10), actionID, string(in.Type), params,
		in.Tab, string(lane), strconv.FormatInt(now, 10), strconv.Itoa(timeout),
		strconv.FormatInt(expiresAt, 10), strconv.FormatInt(deadlineAt, 10),
		strconv.Itoa(wire.MaxQueueDepth), in.BrowserID, in.Owner,
		strconv.FormatInt(now, 10), in.Session.SessionID)
	if err != nil {
		return nil, err
	}
	switch reply.status {
	case "ok":
		return &EnqueueResult{
			ActionID:       actionID,
			QueueDepth:     int(reply.argInt(0)),
			CreatedAt:      now,
			ExpiresAt:      expiresAt,
			DeadlineAt:     deadlineAt,
			Lane:           lane,
			SessionVersion: reply.argInt(1),
		}, nil
	case "conflict":
		return nil, &ConflictError{
			Kind: "session", ID: in.Session.SessionID,
			Expected: in.Session.Version, Actual: reply.argInt(0),
		}
	case "missing":
		if reply.arg(0) == "session" {
			return nil, &MissingError{Kind: "session", ID: in.Session.SessionID, As: wire.CodeSessionExpired}
		}
		return nil, &MissingError{Kind: "browser", ID: in.BrowserID, As: wire.CodeNoBrowser}
	case "revoked":
		return nil, &RevokedError{BrowserID: in.BrowserID}
	case "notowner":
		return nil, &NotOwnerError{Kind: "browser", ID: in.BrowserID, Owner: in.Owner}
	case "full":
		return nil, &QueueFullError{BrowserID: in.BrowserID, Depth: int(reply.argInt(0)), Max: wire.MaxQueueDepth}
	case "duplicate":
		return nil, &ConflictError{Kind: "action", ID: actionID, Expected: 0, Actual: 1}
	default:
		return nil, &StoreError{Op: scriptEnqueueAction, Err: errUnexpected(reply.status)}
	}
}

// ClaimAction marks an action running as it goes out on the stream.
func (s *Store) ClaimAction(ctx context.Context, actionID string, expectedVer, startedAt, sentAt int64) (int64, error) {
	if !wire.ValidActionID(actionID) {
		return 0, &BadInputError{What: "actionId " + actionID + " is not well formed", As: wire.CodeBadID}
	}
	reply, err := s.runScript(ctx, scriptClaimAction,
		[]string{ActionKey(actionID)},
		strconv.FormatInt(expectedVer, 10), strconv.FormatInt(startedAt, 10), strconv.FormatInt(sentAt, 10))
	if err != nil {
		return 0, err
	}
	switch reply.status {
	case "ok":
		return reply.argInt(0), nil
	case "missing":
		return 0, &MissingError{Kind: "action", ID: actionID, As: wire.CodeNoAction}
	case "conflict":
		return 0, &ConflictError{Kind: "action", ID: actionID, Expected: expectedVer, Actual: reply.argInt(0)}
	default:
		return 0, &StoreError{Op: scriptClaimAction, Err: errUnexpected(reply.status)}
	}
}

// CompleteInput is one POST /v1/results.
type CompleteInput struct {
	ActionID    string
	BrowserID   string
	ExpectedVer int64
	Ok          bool
	ResultJSON  json.RawMessage
	ErrCode     wire.ErrorCode
	ErrMsg      string
	ErrHint     string
	BlobID      string
	TabJSON     json.RawMessage
	FinishedAt  int64
}

// fingerprint tells an idempotent retry from a genuinely different second
// result. It is never a compare-and-set value and no write is conditional on
// it, which is the difference between this and the design that livelocks.
func (in CompleteInput) fingerprint() string {
	h := sha256.New()
	fmt.Fprintf(h, "%s\x00%t\x00%s\x00%s\x00%s\x00%s\x00%s",
		in.ActionID, in.Ok, in.ResultJSON, in.ErrCode, in.ErrMsg, in.ErrHint, in.BlobID)
	return hex.EncodeToString(h.Sum(nil))
}

// CompleteOutcome says how a result landed.
type CompleteOutcome int

const (
	// CompleteStored is the ordinary case: the result was recorded and the
	// action is done.
	CompleteStored CompleteOutcome = iota
	// CompleteDuplicate means the same result was already recorded, which
	// makes a retry after a lost response safe.
	CompleteDuplicate
	// CompleteStoppedFirst means the kill switch had already cancelled the
	// action. The result is recorded anyway so the human can see what ran
	// before the stop landed, and the state stays stopped.
	CompleteStoppedFirst
)

// String names the outcome.
func (o CompleteOutcome) String() string {
	switch o {
	case CompleteStored:
		return "stored"
	case CompleteDuplicate:
		return "duplicate"
	case CompleteStoppedFirst:
		return "stoppedFirst"
	default:
		return "unknown"
	}
}

// CompleteAction records a result and drops the action from the active index.
func (s *Store) CompleteAction(ctx context.Context, in CompleteInput) (CompleteOutcome, error) {
	if !wire.ValidActionID(in.ActionID) {
		return CompleteStored, &BadInputError{What: "actionId " + in.ActionID + " is not well formed", As: wire.CodeBadID}
	}
	reply, err := s.runScript(ctx, scriptCompleteAcion,
		[]string{ActionKey(in.ActionID), ResultKey(in.ActionID), IndexKey(in.BrowserID)},
		strconv.FormatInt(in.ExpectedVer, 10), boolArg(in.Ok), string(in.ResultJSON),
		string(in.ErrCode), in.ErrMsg, in.ErrHint, in.BlobID, string(in.TabJSON),
		strconv.FormatInt(in.FinishedAt, 10), in.fingerprint(), in.ActionID)
	if err != nil {
		return CompleteStored, err
	}
	switch reply.status {
	case "ok":
		return CompleteStored, nil
	case "duplicate":
		return CompleteDuplicate, nil
	case "stopped":
		return CompleteStoppedFirst, nil
	case "missing":
		return CompleteStored, &MissingError{Kind: "action", ID: in.ActionID, As: wire.CodeNoAction}
	case "expired":
		return CompleteStored, &ExpiredError{ActionID: in.ActionID}
	case "complete":
		return CompleteStored, &AlreadyCompleteError{ActionID: in.ActionID}
	case "conflict":
		return CompleteStored, &ConflictError{
			Kind: "action", ID: in.ActionID,
			Expected: in.ExpectedVer, Actual: reply.argInt(0),
		}
	default:
		return CompleteStored, &StoreError{Op: scriptCompleteAcion, Err: errUnexpected(reply.status)}
	}
}

// CancelAction turns a queued action into cancelled. A running action cannot
// be recalled, so it reports already_running and the caller should wait or
// pull the kill switch.
//
// The read and the write are one script under the version the read returned.
// Two round trips let the stream's delivery pass claim the action in between:
// the caller was answered `cancelled`, the extension clicked anyway, and the
// result that came back was refused as already_complete, so nothing recorded
// what the click did.
func (s *Store) CancelAction(ctx context.Context, actionID string) (wire.ActionState, error) {
	act, err := s.GetAction(ctx, actionID)
	if err != nil {
		return "", err
	}
	reply, err := s.runScript(ctx, scriptCancelAction,
		[]string{ActionKey(actionID), IndexKey(act.BrowserID)},
		actionID, strconv.FormatInt(act.Version, 10), strconv.FormatInt(s.clock(), 10))
	if err != nil {
		return "", err
	}
	switch reply.status {
	case "ok":
		return wire.StateCancelled, nil
	case "terminal":
		return wire.ActionState(reply.arg(0)), nil
	case "running":
		return wire.StateRunning, &BadInputError{
			What: "action " + actionID + " is already running", As: wire.CodeAlreadyRunning}
	case "missing":
		return "", &MissingError{Kind: "action", ID: actionID, As: wire.CodeNoAction}
	case "conflict":
		// The action moved under the read. Whatever it is now, it is not the
		// queued action the caller asked to cancel.
		return "", &ConflictError{
			Kind: "action", ID: actionID, Expected: act.Version, Actual: reply.argInt(0)}
	default:
		return "", &StoreError{Op: scriptCancelAction, Err: errUnexpected(reply.status)}
	}
}

// SweepExpired marks every zombie action in one browser's index. An action
// with no createdAt counts as already expired, because replaying it would
// re-execute a stale navigation hours later.
func (s *Store) SweepExpired(ctx context.Context, browserID string) ([]string, error) {
	if !wire.ValidBrowserID(browserID) {
		return nil, &BadInputError{What: "browserId " + browserID + " is not well formed", As: wire.CodeBadID}
	}
	reply, err := s.runScript(ctx, scriptSweepExpired,
		[]string{IndexKey(browserID)},
		strconv.FormatInt(s.clock(), 10), strconv.Itoa(wire.GraceMs),
		strconv.Itoa(wire.DefaultActionTimeoutMs), strconv.Itoa(SweepScanLimit), Prefix)
	if err != nil {
		return nil, err
	}
	if reply.status != "ok" {
		return nil, &StoreError{Op: scriptSweepExpired, Err: errUnexpected(reply.status)}
	}
	return reply.list, nil
}

// PullStop is the kill switch. It bumps the browser's stop epoch and cancels
// everything in the index, whether or not the browser is live, so a stop
// issued while a laptop is shut does not evaporate when the laptop wakes.
func (s *Store) PullStop(ctx context.Context, browserID string) (epoch int, cancelled int, err error) {
	if !wire.ValidBrowserID(browserID) {
		return 0, 0, &BadInputError{What: "browserId " + browserID + " is not well formed", As: wire.CodeBadID}
	}
	reply, err := s.runScript(ctx, scriptPullStop,
		[]string{BrowserKey(browserID), IndexKey(browserID)},
		strconv.FormatInt(s.clock(), 10), Prefix, "1",
		string(wire.CodeStopped),
		"the kill switch was pulled while this action was in flight",
		"resume from the toolbar popup, then retry")
	if err != nil {
		return 0, 0, err
	}
	switch reply.status {
	case "ok":
		return int(reply.argInt(0)), int(reply.argInt(1)), nil
	case "missing":
		return 0, 0, &MissingError{Kind: "browser", ID: browserID, As: wire.CodeNoBrowser}
	default:
		return 0, 0, &StoreError{Op: scriptPullStop, Err: errUnexpected(reply.status)}
	}
}

// AbandonQueue empties one browser's active index and writes a result for
// every action in it, without touching the stop epoch. Revocation is the
// caller. The browser is not stopped, it is gone, and an agent long-polling
// one of these actions should be told so now rather than wait out the 90
// second expiry sweep against a browser that will never connect again.
func (s *Store) AbandonQueue(ctx context.Context, browserID string) (int, error) {
	if !wire.ValidBrowserID(browserID) {
		return 0, &BadInputError{What: "browserId " + browserID + " is not well formed", As: wire.CodeBadID}
	}
	reply, err := s.runScript(ctx, scriptPullStop,
		[]string{BrowserKey(browserID), IndexKey(browserID)},
		strconv.FormatInt(s.clock(), 10), Prefix, "0",
		string(wire.CodeRevoked),
		"this browser's enrolment was revoked while the action was in flight",
		"enrol the browser again at /enrol, then retry")
	if err != nil {
		return 0, err
	}
	switch reply.status {
	case "ok":
		return int(reply.argInt(1)), nil
	case "missing":
		return 0, &MissingError{Kind: "browser", ID: browserID, As: wire.CodeNoBrowser}
	default:
		return 0, &StoreError{Op: scriptPullStop, Err: errUnexpected(reply.status)}
	}
}

// GetAction reads one action record.
func (s *Store) GetAction(ctx context.Context, actionID string) (*ActionRecord, error) {
	if !wire.ValidActionID(actionID) {
		return nil, &BadInputError{What: "actionId " + actionID + " is not well formed", As: wire.CodeBadID}
	}
	h, ok, err := s.hgetall(ctx, "getAction", ActionKey(actionID))
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, &MissingError{Kind: "action", ID: actionID, As: wire.CodeNoAction}
	}
	return decodeAction(actionID, h), nil
}

// GetResult reads one result record, or nil when the action has not finished.
func (s *Store) GetResult(ctx context.Context, actionID string) (*ResultRecord, error) {
	if !wire.ValidActionID(actionID) {
		return nil, &BadInputError{What: "actionId " + actionID + " is not well formed", As: wire.CodeBadID}
	}
	h, ok, err := s.hgetall(ctx, "getResult", ResultKey(actionID))
	if err != nil || !ok {
		return nil, err
	}
	return decodeResult(actionID, h), nil
}

// MarkDelivered stamps the first read of a finished action, which is what lets
// the server drop it from the active index promptly. Later reads still get the
// same body until the TTL runs out.
//
// It is a script rather than an HSETNX because complete_action writes the
// field as zero, so "not set yet" is a value rather than an absence, and
// because an HSET against a result that has just expired would recreate the
// key with no deadline on it.
func (s *Store) MarkDelivered(ctx context.Context, actionID string) error {
	if !wire.ValidActionID(actionID) {
		return &BadInputError{What: "actionId " + actionID + " is not well formed", As: wire.CodeBadID}
	}
	reply, err := s.runScript(ctx, scriptMarkDelivered,
		[]string{ResultKey(actionID)}, strconv.FormatInt(s.clock(), 10))
	if err != nil {
		return err
	}
	switch reply.status {
	case "ok", "missing":
		return nil
	default:
		return &StoreError{Op: scriptMarkDelivered, Err: errUnexpected(reply.status)}
	}
}

// QueueDepth is how many actions are in one browser's active index.
func (s *Store) QueueDepth(ctx context.Context, browserID string) (int, error) {
	n, err := s.rdb.ZCard(ctx, IndexKey(browserID)).Result()
	if err != nil {
		return 0, &StoreError{Op: "queueDepth", Err: err}
	}
	return int(n), nil
}

// IndexMembers lists a browser's active actions, oldest first. The stream uses
// it to work out what a reconnect has to replay.
func (s *Store) IndexMembers(ctx context.Context, browserID string) ([]string, error) {
	ids, err := s.rdb.ZRange(ctx, IndexKey(browserID), 0, -1).Result()
	if err != nil {
		return nil, &StoreError{Op: "indexMembers", Err: err}
	}
	return ids, nil
}

// ClaimIdempotencyKey records that a caller-supplied key produced an action.
// It returns the empty string when the key is new, or the actionId the first
// call produced when it is not. Scoped to the session, remembered for ten
// minutes.
func (s *Store) ClaimIdempotencyKey(ctx context.Context, sessionID, key, actionID string) (string, error) {
	if sessionID == "" || key == "" {
		return "", &BadInputError{What: "an idempotency claim needs a session and a key"}
	}
	k := IdemKey(sessionID, key)
	ok, err := s.rdb.SetNX(ctx, k, actionID, IdempotencyTTL).Result()
	if err != nil {
		return "", &StoreError{Op: "claimIdempotencyKey", Err: err}
	}
	if ok {
		return "", nil
	}
	existing, err := s.rdb.Get(ctx, k).Result()
	switch {
	case err == redis.Nil:
		// It expired between the SetNX and the Get. Treat it as new.
		return "", nil
	case err != nil:
		return "", &StoreError{Op: "claimIdempotencyKey", Err: err}
	}
	return existing, nil
}

// IdempotencyTTL is how long a caller-supplied key is remembered.
const IdempotencyTTL = 10 * time.Minute

func errUnexpected(status string) error {
	return fmt.Errorf("script returned an unexpected status %q", status)
}
