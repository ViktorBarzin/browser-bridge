package store

import (
	"encoding/json"
	"strconv"

	"github.com/ViktorBarzin/browser-bridge/internal/wire"
)

// Every record carries an integer Version. A conditional write compares that
// integer and nothing else. Section 8.2 of docs/protocol.md says why: a
// compare-and-set against serialised JSON is correct only if every round trip
// through every encoder produces byte-identical output, and when it stops
// doing so every write conflicts and the system spins instead of failing.

// BrowserRecord is bb:browser:<browserId>.
type BrowserRecord struct {
	BrowserID string
	Version   int64
	Owner     string
	KeyHash   string
	Label     string
	// Settings is the decoded settingsJson field. SettingsVersion counts
	// changes to it alone, because Version moves on every liveness
	// heartbeat and the SSE settings frame needs a number that climbs only
	// when the settings do.
	Settings        wire.Settings
	SettingsVersion int
	ExtVersion      string
	EnrolledAt      int64
	LastSeenAt      int64
	StopEpoch       int
	// ResumedEpoch is the stop epoch the extension has come back for. A
	// browser is stopped while StopEpoch is ahead of it.
	ResumedEpoch int64
	RevokedAt    int64
}

// Revoked reports whether this enrolment was revoked.
func (b *BrowserRecord) Revoked() bool { return b != nil && b.RevokedAt > 0 }

// Stopped reports whether the kill switch was pulled and the extension has
// not connected since. An extension does not reconnect after a local stop
// until the human resumes, so a new stream is what clears this.
func (b *BrowserRecord) Stopped() bool {
	return b != nil && int64(b.StopEpoch) > b.ResumedEpoch
}

// SessionRecord is bb:sess:<sessionId>.
type SessionRecord struct {
	SessionID  string
	Version    int64
	Owner      string
	BrowserID  string
	OSUser     string
	CurrentTab string
	GroupColor string
	CreatedAt  int64
	DeadlineAt int64
}

// ActionRecord is bb:act:<actionId>.
type ActionRecord struct {
	ActionID   string
	Version    int64
	SessionID  string
	BrowserID  string
	Owner      string
	Type       wire.ActionType
	ParamsJSON json.RawMessage
	Tab        string
	Lane       wire.Lane
	State      wire.ActionState
	CreatedAt  int64
	TimeoutMs  int
	ExpiresAt  int64
	DeadlineAt int64
	StartedAt  int64
	SentAt     int64
}

// ResultRecord is bb:res:<actionId>.
type ResultRecord struct {
	ActionID   string
	Version    int64
	Ok         bool
	ResultJSON json.RawMessage
	ErrCode    wire.ErrorCode
	ErrMsg     string
	ErrHint    string
	BlobID     string
	TabJSON    json.RawMessage
	FinishedAt int64
	// DeliveredAt is set by the first read of a finished action, which is what
	// lets the server drop it from the active index promptly.
	DeliveredAt int64
	// StoppedFirst marks a result that arrived after the kill switch had
	// already cancelled its action.
	StoppedFirst bool
	DeadlineAt   int64
	Fingerprint  string
}

// TokenRecord is bb:token:<sha256hex>.
type TokenRecord struct {
	Version   int64
	Owner     string
	OSUser    string
	CreatedAt int64
}

// QueueStateRecord is bb:queuestate:<browserId>, which has a 25 second TTL so
// it clears itself when the extension stops reporting.
type QueueStateRecord struct {
	QueueDepth    int
	OffQueueCount int
	CurrentAction string
	AttachedTabs  int
	At            int64
}

// BrowserView is one row of GET /v1/browsers: the record plus the live state
// that does not live in it.
type BrowserView struct {
	BrowserRecord
	Default    bool
	Live       bool
	QueueDepth int
	ExpiresAt  int64
	Stopped    bool
}

// Wire turns a view into the protocol's browser object.
func (v BrowserView) Wire() wire.Browser {
	return wire.Browser{
		BrowserID:        v.BrowserID,
		Label:            v.Label,
		Default:          v.Default,
		Live:             v.Live,
		LastSeenAt:       v.LastSeenAt,
		EnrolledAt:       v.EnrolledAt,
		ExpiresAt:        v.ExpiresAt,
		ExtensionVersion: v.ExtVersion,
		QueueDepth:       v.QueueDepth,
		StopEpoch:        v.StopEpoch,
		Stopped:          v.Stopped,
	}
}

func atoi64(s string) int64 {
	n, _ := strconv.ParseInt(s, 10, 64)
	return n
}

func atoi(s string) int {
	n, _ := strconv.Atoi(s)
	return n
}

func decodeBrowser(id string, h map[string]string) *BrowserRecord {
	rec := &BrowserRecord{
		BrowserID:    id,
		Version:      atoi64(h["ver"]),
		Owner:        h["owner"],
		KeyHash:      h["keyHash"],
		Label:        h["label"],
		ExtVersion:   h["extVersion"],
		EnrolledAt:   atoi64(h["enrolledAt"]),
		LastSeenAt:   atoi64(h["lastSeenAt"]),
		StopEpoch:    atoi(h["stopEpoch"]),
		ResumedEpoch: atoi64(h["resumedEpoch"]),
		RevokedAt:    atoi64(h["revokedAt"]),
	}
	rec.SettingsVersion = atoi(h["settingsVer"])
	if rec.SettingsVersion < 1 {
		rec.SettingsVersion = 1
	}
	rec.Settings = DefaultSettings()
	if raw := h["settingsJson"]; raw != "" {
		// A settings blob that will not parse falls back to the defaults
		// rather than failing the read. Losing a preference is recoverable;
		// locking a human out of their own settings page is not.
		_ = json.Unmarshal([]byte(raw), &rec.Settings)
	}
	return rec
}

func decodeSession(id string, h map[string]string) *SessionRecord {
	return &SessionRecord{
		SessionID:  id,
		Version:    atoi64(h["ver"]),
		Owner:      h["owner"],
		BrowserID:  h["browserId"],
		OSUser:     h["osUser"],
		CurrentTab: h["currentTab"],
		GroupColor: h["groupColor"],
		CreatedAt:  atoi64(h["createdAt"]),
		DeadlineAt: atoi64(h["deadlineAt"]),
	}
}

func decodeAction(id string, h map[string]string) *ActionRecord {
	rec := &ActionRecord{
		ActionID:   id,
		Version:    atoi64(h["ver"]),
		SessionID:  h["sessionId"],
		BrowserID:  h["browserId"],
		Owner:      h["owner"],
		Type:       wire.ActionType(h["type"]),
		Tab:        h["tab"],
		Lane:       wire.Lane(h["lane"]),
		State:      wire.ActionState(h["state"]),
		CreatedAt:  atoi64(h["createdAt"]),
		TimeoutMs:  atoi(h["timeoutMs"]),
		ExpiresAt:  atoi64(h["expiresAt"]),
		DeadlineAt: atoi64(h["deadlineAt"]),
		StartedAt:  atoi64(h["startedAt"]),
		SentAt:     atoi64(h["sentAt"]),
	}
	if raw := h["paramsJson"]; raw != "" {
		rec.ParamsJSON = json.RawMessage(raw)
	}
	return rec
}

func decodeResult(id string, h map[string]string) *ResultRecord {
	rec := &ResultRecord{
		ActionID:     id,
		Version:      atoi64(h["ver"]),
		Ok:           h["ok"] == "1",
		ErrCode:      wire.ErrorCode(h["errCode"]),
		ErrMsg:       h["errMsg"],
		ErrHint:      h["errHint"],
		BlobID:       h["blobId"],
		FinishedAt:   atoi64(h["finishedAt"]),
		DeliveredAt:  atoi64(h["deliveredAt"]),
		StoppedFirst: h["stoppedFirst"] == "1",
		DeadlineAt:   atoi64(h["deadlineAt"]),
		Fingerprint:  h["fingerprint"],
	}
	if raw := h["resultJson"]; raw != "" {
		rec.ResultJSON = json.RawMessage(raw)
	}
	if raw := h["tabJson"]; raw != "" {
		rec.TabJSON = json.RawMessage(raw)
	}
	return rec
}

// DefaultSettings is what a new enrolment gets. Cursor overlay and tab
// grouping are on, because visibility is what stands in for an approval gate.
func DefaultSettings() wire.Settings {
	return wire.Settings{
		CursorOverlay:  true,
		GroupAgentTabs: true,
		GroupColor:     "cyan",
		IdleDetachMs:   600000,
		ActivityMirror: true,
	}
}
