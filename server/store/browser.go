package store

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"strconv"
	"time"

	"github.com/ViktorBarzin/browser-bridge/internal/wire"
	"github.com/redis/go-redis/v9"
)

// EnrolInput is what POST /v1/enrol knows: who is signed in and what they want
// the browser called.
type EnrolInput struct {
	Owner string
	Label string
	// Settings is optional; the zero value takes DefaultSettings.
	Settings *wire.Settings
}

// Enrolment is the credential handed back to the enrolling page, once. The key
// is never stored and never returned again.
type Enrolment struct {
	BrowserID  string
	BrowserKey string
	ExpiresAt  int64
	Default    bool
}

// EnrolBrowser mints a browser credential for an already authenticated owner.
// The caller has established who that is; this function never decides it.
func (s *Store) EnrolBrowser(ctx context.Context, in EnrolInput) (*Enrolment, error) {
	if in.Owner == "" {
		return nil, &BadInputError{What: "enrolment needs an owner"}
	}
	browserID, err := NewBrowserID()
	if err != nil {
		return nil, err
	}
	browserKey, err := NewBrowserSecret()
	if err != nil {
		return nil, err
	}
	settings := DefaultSettings()
	if in.Settings != nil {
		settings = *in.Settings
	}
	settingsJSON, err := json.Marshal(settings)
	if err != nil {
		return nil, err
	}
	now := s.clock()

	reply, err := s.runScript(ctx, scriptEnrolBrowser,
		[]string{BrowserKey(browserID), UserBrowsersKey(in.Owner), UserDefaultKey(in.Owner)},
		in.Owner, HashSecret(browserID, browserKey), in.Label, string(settingsJSON),
		strconv.FormatInt(now, 10), strconv.Itoa(wire.EnrolmentTTLMs), browserID)
	if err != nil {
		return nil, err
	}
	switch reply.status {
	case "ok":
		return &Enrolment{
			BrowserID:  browserID,
			BrowserKey: browserKey,
			ExpiresAt:  now + wire.EnrolmentTTLMs,
			Default:    reply.arg(0) == "1",
		}, nil
	case "duplicate":
		// 128 bits of randomness collided, or the clock ran backwards through
		// a restore. Either way the caller should retry rather than take over
		// somebody else's record.
		return nil, &ConflictError{Kind: "browser", ID: browserID, Expected: 0, Actual: 1}
	default:
		return nil, &StoreError{Op: scriptEnrolBrowser, Err: errUnexpected(reply.status)}
	}
}

// GetBrowser reads one enrolment record.
func (s *Store) GetBrowser(ctx context.Context, browserID string) (*BrowserRecord, error) {
	if !wire.ValidBrowserID(browserID) {
		return nil, &BadInputError{What: "browserId " + browserID + " is not well formed", As: wire.CodeBadID}
	}
	h, ok, err := s.hgetall(ctx, "getBrowser", BrowserKey(browserID))
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, &MissingError{Kind: "browser", ID: browserID, As: wire.CodeNoBrowser}
	}
	return decodeBrowser(browserID, h), nil
}

// AuthenticateBrowser resolves the BROWSER credential. A revoked enrolment
// answers revoked rather than bad_credential, because the extension should
// stop retrying and say why.
func (s *Store) AuthenticateBrowser(ctx context.Context, browserID, browserKey string) (*BrowserRecord, error) {
	rec, err := s.GetBrowser(ctx, browserID)
	if err != nil {
		return nil, err
	}
	if rec.Revoked() {
		return nil, &RevokedError{BrowserID: browserID}
	}
	if !SecretEqual(rec.KeyHash, HashSecret(browserID, browserKey)) {
		return nil, &CredentialError{What: "browser key did not match", As: wire.CodeBadCredential}
	}
	return rec, nil
}

// ListBrowsers gives a user's enrolled browsers, newest seen first, with the
// live state that does not live in the record.
func (s *Store) ListBrowsers(ctx context.Context, owner string) ([]BrowserView, error) {
	ids, err := s.rdb.ZRevRange(ctx, UserBrowsersKey(owner), 0, -1).Result()
	if err != nil && !errorsIsNil(err) {
		return nil, &StoreError{Op: "listBrowsers", Err: err}
	}
	if len(ids) == 0 {
		return nil, nil
	}
	def, err := s.DefaultBrowser(ctx, owner)
	if err != nil {
		return nil, err
	}

	out := make([]BrowserView, 0, len(ids))
	for _, id := range ids {
		rec, err := s.GetBrowser(ctx, id)
		if err != nil {
			if IsMissing(err) {
				// The record's 30 day TTL ran out while the zset member
				// lingered. Drop the member and move on.
				s.rdb.ZRem(ctx, UserBrowsersKey(owner), id)
				continue
			}
			return nil, err
		}
		if rec.Revoked() {
			continue
		}
		live, _, err := s.Live(ctx, id)
		if err != nil {
			return nil, err
		}
		depth, err := s.QueueDepth(ctx, id)
		if err != nil {
			return nil, err
		}
		ttl, err := s.rdb.PTTL(ctx, BrowserKey(id)).Result()
		if err != nil {
			return nil, &StoreError{Op: "listBrowsers", Err: err}
		}
		expiresAt := int64(0)
		if ttl > 0 {
			expiresAt = s.clock() + ttl.Milliseconds()
		}
		out = append(out, BrowserView{
			BrowserRecord: *rec,
			Default:       id == def,
			Live:          live,
			QueueDepth:    depth,
			ExpiresAt:     expiresAt,
			// The field shadows BrowserRecord.Stopped, so it has to be
			// filled here or every reader of the view sees false however
			// many times the kill switch was pulled.
			Stopped: rec.Stopped(),
		})
	}
	return out, nil
}

// DefaultBrowser gives the browserId an agent gets when it names none, or an
// empty string when the user has not got one.
func (s *Store) DefaultBrowser(ctx context.Context, owner string) (string, error) {
	v, err := s.rdb.Get(ctx, UserDefaultKey(owner)).Result()
	switch {
	case err == redis.Nil:
		return "", nil
	case err != nil:
		return "", &StoreError{Op: "defaultBrowser", Err: err}
	}
	return v, nil
}

// SetDefaultBrowser marks one of the caller's browsers as their default.
func (s *Store) SetDefaultBrowser(ctx context.Context, owner, browserID string) error {
	if !wire.ValidBrowserID(browserID) {
		return &BadInputError{What: "browserId " + browserID + " is not well formed", As: wire.CodeBadID}
	}
	reply, err := s.runScript(ctx, scriptSetDefault,
		[]string{BrowserKey(browserID), UserDefaultKey(owner)},
		browserID, owner, strconv.Itoa(wire.EnrolmentTTLMs))
	if err != nil {
		return err
	}
	switch reply.status {
	case "ok":
		return nil
	case "missing":
		return &MissingError{Kind: "browser", ID: browserID, As: wire.CodeNoBrowser}
	case "revoked":
		return &RevokedError{BrowserID: browserID}
	case "notowner":
		return &NotOwnerError{Kind: "browser", ID: browserID, Owner: owner}
	default:
		return &StoreError{Op: scriptSetDefault, Err: errUnexpected(reply.status)}
	}
}

// RevokeBrowser invalidates an enrolment. The stored hash is blanked as well
// as the tombstone written, so a credential presented a millisecond later
// cannot match. The record survives so the extension is told revoked rather
// than no_browser.
func (s *Store) RevokeBrowser(ctx context.Context, owner, browserID string) error {
	if !wire.ValidBrowserID(browserID) {
		return &BadInputError{What: "browserId " + browserID + " is not well formed", As: wire.CodeBadID}
	}
	reply, err := s.runScript(ctx, scriptRevokeBrowser,
		[]string{BrowserKey(browserID), UserBrowsersKey(owner), UserDefaultKey(owner), LiveKey(browserID)},
		strconv.FormatInt(s.clock(), 10), browserID, owner)
	if err != nil {
		return err
	}
	switch reply.status {
	case "ok":
		return nil
	case "missing":
		return &MissingError{Kind: "browser", ID: browserID, As: wire.CodeNoBrowser}
	case "notowner":
		return &NotOwnerError{Kind: "browser", ID: browserID, Owner: owner}
	default:
		return &StoreError{Op: scriptRevokeBrowser, Err: errUnexpected(reply.status)}
	}
}

// SettingsPatch is a partial settings update. Give it either a typed Patch or
// a RawJSON object; RawJSON wins when both are set, which is what lets a
// handler forward exactly the fields the caller sent without inventing the
// ones they left out.
type SettingsPatch struct {
	Patch   wire.SettingsPatch
	RawJSON string
	Label   *string
}

func (p SettingsPatch) json() (string, error) {
	if p.RawJSON != "" {
		return p.RawJSON, nil
	}
	b, err := json.Marshal(p.Patch)
	if err != nil {
		return "", err
	}
	return string(b), nil
}

// MergeBrowserSettings applies a partial update field by field under the
// version check, so two open settings tabs cannot revert each other's
// unrelated fields.
func (s *Store) MergeBrowserSettings(ctx context.Context, browserID string, expectedVer int64, patch SettingsPatch) (*BrowserRecord, error) {
	if !wire.ValidBrowserID(browserID) {
		return nil, &BadInputError{What: "browserId " + browserID + " is not well formed", As: wire.CodeBadID}
	}
	patchJSON, err := patch.json()
	if err != nil {
		return nil, err
	}
	label := ""
	setLabel := false
	if patch.Label != nil {
		label, setLabel = *patch.Label, true
	}
	reply, err := s.runScript(ctx, scriptMergeSettings,
		[]string{BrowserKey(browserID)},
		strconv.FormatInt(expectedVer, 10), patchJSON, label, boolArg(setLabel))
	if err != nil {
		return nil, err
	}
	switch reply.status {
	case "ok":
		return s.GetBrowser(ctx, browserID)
	case "conflict":
		return nil, &ConflictError{Kind: "browser", ID: browserID, Expected: expectedVer, Actual: reply.argInt(0)}
	case "missing":
		return nil, &MissingError{Kind: "browser", ID: browserID, As: wire.CodeNoBrowser}
	case "badpatch":
		return nil, &BadInputError{What: "the settings patch is not a JSON object"}
	default:
		return nil, &StoreError{Op: scriptMergeSettings, Err: errUnexpected(reply.status)}
	}
}

// TouchLiveness writes the liveness key and refreshes the enrolment. It is the
// stream's heartbeat, so it is deliberately not version checked: it must
// always land, and a settings merge that races it simply retries.
func (s *Store) TouchLiveness(ctx context.Context, browserID, owner, streamNonce, extVersion string) (int64, error) {
	if !wire.ValidBrowserID(browserID) {
		return 0, &BadInputError{What: "browserId " + browserID + " is not well formed", As: wire.CodeBadID}
	}
	now := s.clock()
	reply, err := s.runScript(ctx, scriptTouchLiveness,
		[]string{LiveKey(browserID), BrowserKey(browserID), UserBrowsersKey(owner)},
		streamNonce, strconv.Itoa(wire.LivenessTTLMs), strconv.FormatInt(now, 10),
		strconv.Itoa(wire.EnrolmentTTLMs), browserID, extVersion)
	if err != nil {
		return 0, err
	}
	switch reply.status {
	case "ok":
		return reply.argInt(1), nil
	case "missing":
		return 0, &MissingError{Kind: "browser", ID: browserID, As: wire.CodeNoBrowser}
	case "revoked":
		return 0, &RevokedError{BrowserID: browserID}
	default:
		return 0, &StoreError{Op: scriptTouchLiveness, Err: errUnexpected(reply.status)}
	}
}

// Live reads the liveness key, which is the only thing that decides whether a
// browser is connected. The enrolment record's existence must never be read as
// liveness. The second return is the stream nonce, so a superseded stream can
// tell that it lost.
func (s *Store) Live(ctx context.Context, browserID string) (bool, string, error) {
	v, err := s.rdb.Get(ctx, LiveKey(browserID)).Result()
	switch {
	case err == redis.Nil:
		return false, "", nil
	case err != nil:
		return false, "", &StoreError{Op: "live", Err: err}
	}
	return true, v, nil
}

// DropLiveness clears the liveness key, but only when it still holds this
// stream's nonce. A stream that was superseded must not blank the key its
// successor wrote.
func (s *Store) DropLiveness(ctx context.Context, browserID, streamNonce string) error {
	// One script, because the read and the delete cannot be two round trips.
	// A worker that was idle-killed and reconnected within a second, which
	// is the routine case the MV3 survival mechanisms exist for, had its old
	// stream read its own nonce, decide to delete, and land the DEL after
	// the new stream had written its own. Live() is the only thing that says
	// whether a browser is connected, so every action for the next 30
	// seconds was refused no_browser_live for a Chrome that was open and
	// streaming.
	reply, err := s.runScript(ctx, scriptDropLiveness, []string{LiveKey(browserID)}, streamNonce)
	if err != nil {
		return err
	}
	switch reply.status {
	case "ok", "gone", "superseded":
		return nil
	default:
		return &StoreError{Op: scriptDropLiveness, Err: errUnexpected(reply.status)}
	}
}

// PutQueueState records the extension's queue report. The 25 second TTL means
// it clears itself when the extension stops reporting.
func (s *Store) PutQueueState(ctx context.Context, browserID string, q wire.QueueStateRequest) error {
	key := QueueStateKey(browserID)
	pipe := s.rdb.TxPipeline()
	pipe.HSet(ctx, key,
		"queueDepth", q.QueueDepth,
		"offQueueCount", q.OffQueueCount,
		"currentAction", q.CurrentAction,
		"attachedTabs", q.AttachedTabs,
		"at", s.clock())
	pipe.PExpire(ctx, key, time.Duration(wire.QueueStateTTLMs)*time.Millisecond)
	if _, err := pipe.Exec(ctx); err != nil {
		return &StoreError{Op: "putQueueState", Err: err}
	}
	return nil
}

// QueueState reads the last queue report, or nil when the extension has gone
// quiet for longer than the TTL.
func (s *Store) QueueState(ctx context.Context, browserID string) (*QueueStateRecord, error) {
	h, ok, err := s.hgetall(ctx, "queueState", QueueStateKey(browserID))
	if err != nil || !ok {
		return nil, err
	}
	return &QueueStateRecord{
		QueueDepth:    atoi(h["queueDepth"]),
		OffQueueCount: atoi(h["offQueueCount"]),
		CurrentAction: h["currentAction"],
		AttachedTabs:  atoi(h["attachedTabs"]),
		At:            atoi64(h["at"]),
	}, nil
}

func errorsIsNil(err error) bool { return err == redis.Nil }

// MergeRetries and MergeBackoff are section 8.2's retry budget. Five real
// conflicts in a row means genuine contention, which is worth surfacing rather
// than hiding behind a sixth attempt.
const (
	MergeRetries = 5
	MergeBackoff = 10 * time.Millisecond
)

// MergeBrowserSettingsRetry reads the current version, merges, and retries a
// conflict up to MergeRetries times with a jittered backoff. This is the entry
// point a handler wants: the caller supplies the fields it was given and never
// has to know a version, because the merge is field by field and a retry
// cannot lose a concurrent writer's unrelated change.
func (s *Store) MergeBrowserSettingsRetry(ctx context.Context, browserID string, patch SettingsPatch) (*BrowserRecord, error) {
	var last error
	for attempt := 0; attempt < MergeRetries; attempt++ {
		rec, err := s.GetBrowser(ctx, browserID)
		if err != nil {
			return nil, err
		}
		out, err := s.MergeBrowserSettings(ctx, browserID, rec.Version, patch)
		if err == nil {
			return out, nil
		}
		if !IsConflict(err) {
			return nil, err
		}
		last = err
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(jitter(MergeBackoff)):
		}
	}
	return nil, last
}

// jitter spreads retries so two writers that collided do not collide again on
// the same schedule.
func jitter(d time.Duration) time.Duration {
	var b [2]byte
	if _, err := rand.Read(b[:]); err != nil {
		return d
	}
	frac := float64(uint16(b[0])<<8|uint16(b[1])) / float64(1<<16)
	return time.Duration(float64(d) * (0.5 + frac))
}
