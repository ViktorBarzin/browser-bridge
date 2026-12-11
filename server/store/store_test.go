package store

import (
	"context"
	"errors"
	"fmt"
	"math/rand"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ViktorBarzin/browser-bridge/internal/wire"
	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"
)

// The tests run against miniredis rather than a container. It speaks the Lua
// we need, including cjson, and it needs no daemon and no image pull, so the
// suite runs on a box with no network.

const testNow = int64(1758380000000)

func newTestStore(t *testing.T) (*Store, *miniredis.Miniredis) {
	t.Helper()
	mr := miniredis.RunT(t)
	// miniredis compares PEXPIREAT against its own clock, so it has to agree
	// with the store's or every absolute expiry lands in the past and the
	// record vanishes the moment it is written.
	mr.SetTime(time.UnixMilli(testNow))
	rdb := redis.NewClient(&redis.Options{Addr: mr.Addr()})
	t.Cleanup(func() { _ = rdb.Close() })
	s, err := New(rdb, WithClock(func() int64 { return testNow }))
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	return s, mr
}

// advance moves the store's clock and miniredis's together, then expires
// whatever that made stale.
func advance(t *testing.T, s *Store, mr *miniredis.Miniredis, d time.Duration) {
	t.Helper()
	at := testNow + d.Milliseconds()
	s.clock = func() int64 { return at }
	mr.SetTime(time.UnixMilli(at))
	mr.FastForward(d)
}

func mustEnrol(t *testing.T, s *Store, owner, label string) *Enrolment {
	t.Helper()
	e, err := s.EnrolBrowser(context.Background(), EnrolInput{Owner: owner, Label: label})
	if err != nil {
		t.Fatalf("EnrolBrowser: %v", err)
	}
	return e
}

// --- the two failure-mode tests the brief calls for -------------------------

func TestConcurrentWritersProduceExactlyOneWinner(t *testing.T) {
	s, _ := newTestStore(t)
	ctx := context.Background()
	e := mustEnrol(t, s, "wizard", "laptop")

	rec, err := s.GetBrowser(ctx, e.BrowserID)
	if err != nil {
		t.Fatalf("GetBrowser: %v", err)
	}
	startVer := rec.Version

	const writers = 32
	var (
		wg      sync.WaitGroup
		mu      sync.Mutex
		wins    int
		losses  int
		other   []error
		barrier = make(chan struct{})
	)
	for i := 0; i < writers; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			<-barrier
			colour := fmt.Sprintf("colour-%d", i)
			_, err := s.MergeBrowserSettings(ctx, e.BrowserID, startVer, SettingsPatch{
				Patch: wire.SettingsPatch{GroupColor: &colour},
			})
			mu.Lock()
			defer mu.Unlock()
			switch {
			case err == nil:
				wins++
			case IsConflict(err):
				losses++
			default:
				other = append(other, err)
			}
		}(i)
	}
	close(barrier)
	wg.Wait()

	if len(other) > 0 {
		t.Fatalf("unexpected errors: %v", other)
	}
	if wins != 1 {
		t.Fatalf("got %d winners, want exactly 1 (losses %d)", wins, losses)
	}
	if losses != writers-1 {
		t.Fatalf("got %d losers, want %d", losses, writers-1)
	}

	after, err := s.GetBrowser(ctx, e.BrowserID)
	if err != nil {
		t.Fatalf("GetBrowser: %v", err)
	}
	if after.Version != startVer+1 {
		t.Fatalf("version went %d -> %d, want one bump", startVer, after.Version)
	}
}

func TestTheLoserGetsATypedConflictCarryingBothVersions(t *testing.T) {
	s, _ := newTestStore(t)
	ctx := context.Background()
	e := mustEnrol(t, s, "wizard", "laptop")

	rec, err := s.GetBrowser(ctx, e.BrowserID)
	if err != nil {
		t.Fatalf("GetBrowser: %v", err)
	}
	on := true
	if _, err := s.MergeBrowserSettings(ctx, e.BrowserID, rec.Version, SettingsPatch{
		Patch: wire.SettingsPatch{CursorOverlay: &on},
	}); err != nil {
		t.Fatalf("first write: %v", err)
	}

	off := false
	_, err = s.MergeBrowserSettings(ctx, e.BrowserID, rec.Version, SettingsPatch{
		Patch: wire.SettingsPatch{CursorOverlay: &off},
	})
	var conflict *ConflictError
	if !errors.As(err, &conflict) {
		t.Fatalf("got %v (%T), want a *ConflictError", err, err)
	}
	if conflict.Expected != rec.Version || conflict.Actual != rec.Version+1 {
		t.Fatalf("conflict says expected %d actual %d, want %d and %d",
			conflict.Expected, conflict.Actual, rec.Version, rec.Version+1)
	}
	if got := ErrorCode(err); got != wire.CodeVersionConflict {
		t.Fatalf("ErrorCode = %q, want %q", got, wire.CodeVersionConflict)
	}
}

// shuffledSettingsJSON encodes the same logical settings with the keys in a
// different order every call, which is what a compare-and-set against a
// serialised JSON string cannot survive.
func shuffledSettingsJSON(rng *rand.Rand, colour string) string {
	fields := []string{
		`"cursorOverlay":true`,
		`"groupAgentTabs":true`,
		fmt.Sprintf(`"groupColor":%q`, colour),
		`"idleDetachMs":600000`,
		`"activityMirror":true`,
	}
	rng.Shuffle(len(fields), func(i, j int) { fields[i], fields[j] = fields[j], fields[i] })
	return "{" + strings.Join(fields, ",") + "}"
}

func TestReencodingWithADifferentKeyOrderIsNotAConflict(t *testing.T) {
	s, _ := newTestStore(t)
	ctx := context.Background()
	e := mustEnrol(t, s, "wizard", "laptop")

	rng := rand.New(rand.NewSource(7))

	// Prove the test actually exercises the hazard: the same logical value
	// really does serialise to different bytes.
	seen := map[string]bool{}
	for i := 0; i < 20; i++ {
		seen[shuffledSettingsJSON(rng, "cyan")] = true
	}
	if len(seen) < 2 {
		t.Fatal("the shuffled encodings were all identical, so this test proves nothing")
	}

	ver := int64(0)
	if rec, err := s.GetBrowser(ctx, e.BrowserID); err != nil {
		t.Fatalf("GetBrowser: %v", err)
	} else {
		ver = rec.Version
	}

	for i := 0; i < 40; i++ {
		raw := shuffledSettingsJSON(rng, fmt.Sprintf("colour-%d", i))
		out, err := s.MergeBrowserSettings(ctx, e.BrowserID, ver, SettingsPatch{RawJSON: raw})
		if err != nil {
			t.Fatalf("write %d with key order %q: %v", i, raw, err)
		}
		if out.Version != ver+1 {
			t.Fatalf("write %d bumped %d -> %d, want +1", i, ver, out.Version)
		}
		ver = out.Version
	}

	final, err := s.GetBrowser(ctx, e.BrowserID)
	if err != nil {
		t.Fatalf("GetBrowser: %v", err)
	}
	if final.Settings.GroupColor != "colour-39" {
		t.Fatalf("last write did not land, groupColor is %q", final.Settings.GroupColor)
	}
	if !final.Settings.CursorOverlay || final.Settings.IdleDetachMs != 600000 {
		t.Fatalf("merged settings lost a field: %+v", final.Settings)
	}
}

func TestMergeKeepsFieldsTheOtherWriterDidNotTouch(t *testing.T) {
	s, _ := newTestStore(t)
	ctx := context.Background()
	e := mustEnrol(t, s, "wizard", "laptop")

	rec, _ := s.GetBrowser(ctx, e.BrowserID)
	colour := "magenta"
	out, err := s.MergeBrowserSettings(ctx, e.BrowserID, rec.Version, SettingsPatch{
		Patch: wire.SettingsPatch{GroupColor: &colour},
	})
	if err != nil {
		t.Fatalf("first: %v", err)
	}
	idle := 120000
	out, err = s.MergeBrowserSettings(ctx, e.BrowserID, out.Version, SettingsPatch{
		Patch: wire.SettingsPatch{IdleDetachMs: &idle},
	})
	if err != nil {
		t.Fatalf("second: %v", err)
	}
	if out.Settings.GroupColor != "magenta" {
		t.Fatalf("second write reverted groupColor to %q", out.Settings.GroupColor)
	}
	if out.Settings.IdleDetachMs != 120000 {
		t.Fatalf("idleDetachMs is %d", out.Settings.IdleDetachMs)
	}
}

// --- enrolment and the registry --------------------------------------------

func TestEnrolMintsACredentialAndStoresOnlyItsHash(t *testing.T) {
	s, mr := newTestStore(t)

	e := mustEnrol(t, s, "wizard", "laptop")
	if !wire.ValidBrowserID(e.BrowserID) {
		t.Fatalf("browserId %q is not well formed", e.BrowserID)
	}
	if !wire.ValidBrowserKey(e.BrowserKey) {
		t.Fatalf("browserKey %q is not well formed", e.BrowserKey)
	}
	if !e.Default {
		t.Fatal("the first browser a user enrols must be their default")
	}
	if want := testNow + wire.EnrolmentTTLMs; e.ExpiresAt != want {
		t.Fatalf("expiresAt %d, want %d", e.ExpiresAt, want)
	}

	raw := mr.HGet(BrowserKey(e.BrowserID), "keyHash")
	if raw == "" {
		t.Fatal("no keyHash stored")
	}
	if strings.Contains(raw, e.BrowserKey) {
		t.Fatal("the stored hash contains the key itself")
	}
	if raw != HashSecret(e.BrowserID, e.BrowserKey) {
		t.Fatal("the stored hash is not sha256(browserId:browserKey)")
	}
	for _, field := range []string{"ver", "owner", "keyHash", "label", "settingsJson", "enrolledAt", "lastSeenAt", "stopEpoch"} {
		if mr.HGet(BrowserKey(e.BrowserID), field) == "" {
			t.Fatalf("field %q missing from the record", field)
		}
	}
	if ttl := mr.TTL(BrowserKey(e.BrowserID)); ttl != time.Duration(wire.EnrolmentTTLMs)*time.Millisecond {
		t.Fatalf("enrolment TTL is %v, want 30 days", ttl)
	}
}

// The newest enrolment takes the default. An earlier rule
// only set a default when none existed; replacing it is deliberate.
//
// The old rule protected a case that does not happen here: a second machine
// quietly stealing the target from the one you meant. What does happen, on
// every extension change, is a reinstall. Chrome never auto-updates a "Load
// unpacked" extension, and removing it to load a new build clears
// chrome.storage, so it enrols afresh under a new id. Under the old rule the
// default stayed on the dead record and the CLI said "not connected, open
// Chrome on that machine" about a browser that was open and live. That cost
// an afternoon on 2026-09-21.
//
// The rule Viktor set is last one wins: you enrol the Chrome you are sitting
// at, and that is the one an agent drives. `--browser` still targets another.
func TestNewestEnrolmentTakesTheDefault(t *testing.T) {
	s, _ := newTestStore(t)
	first := mustEnrol(t, s, "wizard", "laptop")
	second := mustEnrol(t, s, "wizard", "desktop")
	if !first.Default {
		t.Fatal("the first enrolment should be the default")
	}
	if !second.Default {
		t.Fatal("the newest enrolment should take the default; this is the reinstall trap")
	}
}

func TestAuthenticateBrowser(t *testing.T) {
	s, _ := newTestStore(t)
	ctx := context.Background()
	e := mustEnrol(t, s, "wizard", "laptop")
	other := mustEnrol(t, s, "dave", "laptop")

	cases := []struct {
		name    string
		id, key string
		wantErr wire.ErrorCode
	}{
		{"correct", e.BrowserID, e.BrowserKey, ""},
		{"wrongKey", e.BrowserID, other.BrowserKey, wire.CodeBadCredential},
		{"emptyKey", e.BrowserID, "", wire.CodeBadCredential},
		{"unknownBrowser", "b_aaaaaaaaaaaaaaaaaaaaaa", e.BrowserKey, wire.CodeNoBrowser},
		{"malformedId", "nonsense", e.BrowserKey, wire.CodeBadID},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			rec, err := s.AuthenticateBrowser(ctx, c.id, c.key)
			if c.wantErr == "" {
				if err != nil {
					t.Fatalf("got %v, want success", err)
				}
				if rec.Owner != "wizard" {
					t.Fatalf("owner %q", rec.Owner)
				}
				return
			}
			if got := ErrorCode(err); got != c.wantErr {
				t.Fatalf("got code %q (%v), want %q", got, err, c.wantErr)
			}
		})
	}
}

func TestRevokeInvalidatesTheKeyImmediately(t *testing.T) {
	s, _ := newTestStore(t)
	ctx := context.Background()
	e := mustEnrol(t, s, "wizard", "laptop")

	if _, err := s.AuthenticateBrowser(ctx, e.BrowserID, e.BrowserKey); err != nil {
		t.Fatalf("pre-revoke auth: %v", err)
	}
	if _, err := s.TouchLiveness(ctx, e.BrowserID, "wizard", "nonce-1", "0.1.0"); err != nil {
		t.Fatalf("TouchLiveness: %v", err)
	}
	if live, _, _ := s.Live(ctx, e.BrowserID); !live {
		t.Fatal("browser should be live before the revoke")
	}

	if err := s.RevokeBrowser(ctx, "wizard", e.BrowserID); err != nil {
		t.Fatalf("RevokeBrowser: %v", err)
	}

	_, err := s.AuthenticateBrowser(ctx, e.BrowserID, e.BrowserKey)
	if got := ErrorCode(err); got != wire.CodeRevoked {
		t.Fatalf("post-revoke auth gave %q (%v), want revoked", got, err)
	}
	if live, _, _ := s.Live(ctx, e.BrowserID); live {
		t.Fatal("a revoked browser must not read as live")
	}
	list, err := s.ListBrowsers(ctx, "wizard")
	if err != nil {
		t.Fatalf("ListBrowsers: %v", err)
	}
	if len(list) != 0 {
		t.Fatalf("revoked browser still listed: %+v", list)
	}
	if def, _ := s.DefaultBrowser(ctx, "wizard"); def != "" {
		t.Fatalf("default still points at the revoked browser %q", def)
	}
}

func TestRevokeRefusesAnotherUsersBrowser(t *testing.T) {
	s, _ := newTestStore(t)
	ctx := context.Background()
	e := mustEnrol(t, s, "wizard", "laptop")
	err := s.RevokeBrowser(ctx, "dave", e.BrowserID)
	if got := ErrorCode(err); got != wire.CodeNotOwner {
		t.Fatalf("got %q (%v), want not_owner", got, err)
	}
}

func TestListBrowsersIsNewestSeenFirstAndScopedToTheOwner(t *testing.T) {
	s, mr := newTestStore(t)
	ctx := context.Background()
	a := mustEnrol(t, s, "wizard", "a")
	b := mustEnrol(t, s, "wizard", "b")
	mustEnrol(t, s, "dave", "not mine")

	if _, err := s.TouchLiveness(ctx, b.BrowserID, "wizard", "n", "0.1.0"); err != nil {
		t.Fatalf("touch: %v", err)
	}
	advance(t, s, mr, 5*time.Second)
	if _, err := s.TouchLiveness(ctx, a.BrowserID, "wizard", "n", "0.1.0"); err != nil {
		t.Fatalf("touch: %v", err)
	}

	list, err := s.ListBrowsers(ctx, "wizard")
	if err != nil {
		t.Fatalf("ListBrowsers: %v", err)
	}
	if len(list) != 2 {
		t.Fatalf("got %d browsers, want 2", len(list))
	}
	if list[0].BrowserID != a.BrowserID {
		t.Fatalf("newest-seen browser is not first: %v", list[0].BrowserID)
	}
	if !list[0].Live || !list[1].Live {
		t.Fatalf("both should read live: %+v", list)
	}
	// b enrolled second, so b holds the default: newest enrolment wins. See
	// TestNewestEnrolmentTakesTheDefault for why that reversed.
	for _, row := range list {
		if row.Default != (row.BrowserID == b.BrowserID) {
			t.Fatalf("browser b enrolled last and should be the only default: %+v", list)
		}
	}
}

func TestSetDefaultBrowser(t *testing.T) {
	s, _ := newTestStore(t)
	ctx := context.Background()
	a := mustEnrol(t, s, "wizard", "a")
	b := mustEnrol(t, s, "wizard", "b")

	if err := s.SetDefaultBrowser(ctx, "wizard", b.BrowserID); err != nil {
		t.Fatalf("SetDefaultBrowser: %v", err)
	}
	got, err := s.DefaultBrowser(ctx, "wizard")
	if err != nil {
		t.Fatalf("DefaultBrowser: %v", err)
	}
	if got != b.BrowserID {
		t.Fatalf("default is %q, want %q", got, b.BrowserID)
	}
	if err := s.SetDefaultBrowser(ctx, "dave", a.BrowserID); ErrorCode(err) != wire.CodeNotOwner {
		t.Fatalf("cross-owner default gave %v", err)
	}
}

func TestTouchLivenessRefreshesTheEnrolment(t *testing.T) {
	s, mr := newTestStore(t)
	ctx := context.Background()
	e := mustEnrol(t, s, "wizard", "laptop")

	advance(t, s, mr, 20*24*time.Hour)

	if _, err := s.TouchLiveness(ctx, e.BrowserID, "wizard", "nonce-1", "0.2.0"); err != nil {
		t.Fatalf("TouchLiveness: %v", err)
	}
	if ttl := mr.TTL(BrowserKey(e.BrowserID)); ttl != time.Duration(wire.EnrolmentTTLMs)*time.Millisecond {
		t.Fatalf("enrolment TTL after reconnect is %v, want a full 30 days", ttl)
	}
	if ttl := mr.TTL(LiveKey(e.BrowserID)); ttl != time.Duration(wire.LivenessTTLMs)*time.Millisecond {
		t.Fatalf("liveness TTL is %v, want 90s", ttl)
	}
	rec, err := s.GetBrowser(ctx, e.BrowserID)
	if err != nil {
		t.Fatalf("GetBrowser: %v", err)
	}
	if rec.ExtVersion != "0.2.0" {
		t.Fatalf("extVersion %q", rec.ExtVersion)
	}
	if rec.LastSeenAt != testNow+20*86400000 {
		t.Fatalf("lastSeenAt %d", rec.LastSeenAt)
	}
}

func TestLivenessExpiresOnItsOwn(t *testing.T) {
	s, mr := newTestStore(t)
	ctx := context.Background()
	e := mustEnrol(t, s, "wizard", "laptop")
	if _, err := s.TouchLiveness(ctx, e.BrowserID, "wizard", "nonce-1", ""); err != nil {
		t.Fatalf("touch: %v", err)
	}
	if live, nonce, _ := s.Live(ctx, e.BrowserID); !live || nonce != "nonce-1" {
		t.Fatalf("live=%v nonce=%q", live, nonce)
	}
	mr.FastForward(91 * time.Second)
	if live, _, _ := s.Live(ctx, e.BrowserID); live {
		t.Fatal("liveness should have expired after 90s")
	}
}

// --- CLI tokens -------------------------------------------------------------

func TestMintAndLookupCLIToken(t *testing.T) {
	s, _ := newTestStore(t)
	ctx := context.Background()

	tok, err := s.MintCLIToken(ctx, "wizard", "wizard")
	if err != nil {
		t.Fatalf("MintCLIToken: %v", err)
	}
	rec, err := s.LookupToken(ctx, tok)
	if err != nil {
		t.Fatalf("LookupToken: %v", err)
	}
	if rec.Owner != "wizard" || rec.OSUser != "wizard" {
		t.Fatalf("record %+v", rec)
	}
	if _, err := s.LookupToken(ctx, "bbt_nope"); ErrorCode(err) != wire.CodeBadCredential {
		t.Fatalf("unknown token gave %v", err)
	}
}

func TestMintingASecondTokenRetiresTheFirst(t *testing.T) {
	s, _ := newTestStore(t)
	ctx := context.Background()
	first, err := s.MintCLIToken(ctx, "dave", "dave")
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	second, err := s.MintCLIToken(ctx, "dave", "dave")
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	if first == second {
		t.Fatal("the same token was minted twice")
	}
	if _, err := s.LookupToken(ctx, first); ErrorCode(err) != wire.CodeBadCredential {
		t.Fatalf("the first token still works: %v", err)
	}
	if _, err := s.LookupToken(ctx, second); err != nil {
		t.Fatalf("the second token does not work: %v", err)
	}
}

func TestRevokeCLIToken(t *testing.T) {
	s, _ := newTestStore(t)
	ctx := context.Background()
	tok, _ := s.MintCLIToken(ctx, "dave", "dave")
	if err := s.RevokeCLIToken(ctx, "dave"); err != nil {
		t.Fatalf("RevokeCLIToken: %v", err)
	}
	if _, err := s.LookupToken(ctx, tok); ErrorCode(err) != wire.CodeBadCredential {
		t.Fatalf("revoked token still resolves: %v", err)
	}
	if err := s.RevokeCLIToken(ctx, "nobody"); ErrorCode(err) != wire.CodeNoCredential {
		t.Fatalf("revoking a token that does not exist gave %v", err)
	}
}

// --- pair codes -------------------------------------------------------------

func TestPairCodeRedeemsOnceAndInheritsTheMintersOwner(t *testing.T) {
	s, _ := newTestStore(t)
	ctx := context.Background()

	pair, err := s.CreatePairCode(ctx, "wizard", "work laptop")
	if err != nil {
		t.Fatalf("CreatePairCode: %v", err)
	}
	if !wire.ValidPairCode(pair.Code) {
		t.Fatalf("code %q is not well formed", pair.Code)
	}
	if pair.AttemptsLeft != PairAttempts {
		t.Fatalf("attemptsLeft %d", pair.AttemptsLeft)
	}

	enrol, owner, err := s.RedeemPairCode(ctx, pair.Code, "work laptop")
	if err != nil {
		t.Fatalf("RedeemPairCode: %v", err)
	}
	if owner != "wizard" {
		t.Fatalf("the browser inherited owner %q, want wizard", owner)
	}
	if !enrol.Default {
		t.Fatal("the first browser should be default")
	}
	rec, err := s.GetBrowser(ctx, enrol.BrowserID)
	if err != nil {
		t.Fatalf("GetBrowser: %v", err)
	}
	if rec.Owner != "wizard" {
		t.Fatalf("stored owner %q", rec.Owner)
	}
	if _, _, err := s.RedeemPairCode(ctx, pair.Code, "again"); ErrorCode(err) != wire.CodeBadCode {
		t.Fatalf("a second redemption gave %v, want bad_code", err)
	}
}

func TestPairCodeExpires(t *testing.T) {
	s, mr := newTestStore(t)
	ctx := context.Background()
	pair, err := s.CreatePairCode(ctx, "wizard", "")
	if err != nil {
		t.Fatalf("CreatePairCode: %v", err)
	}
	mr.FastForward(PairCodeTTL + time.Second)
	if _, _, err := s.RedeemPairCode(ctx, pair.Code, ""); ErrorCode(err) != wire.CodeBadCode {
		t.Fatalf("an expired code gave %v", err)
	}
}

// --- sessions ---------------------------------------------------------------

func TestCreateSessionBindsToABrowserAndExpires(t *testing.T) {
	s, _ := newTestStore(t)
	ctx := context.Background()
	e := mustEnrol(t, s, "wizard", "laptop")

	sess, err := s.CreateSession(ctx, CreateSessionInput{
		Owner: "wizard", BrowserID: e.BrowserID, OSUser: "wizard", GroupColor: "cyan",
	})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	if !wire.ValidSessionID(sess.SessionID) {
		t.Fatalf("sessionId %q", sess.SessionID)
	}
	if sess.DeadlineAt != testNow+wire.SessionTTLMs {
		t.Fatalf("deadlineAt %d, want %d", sess.DeadlineAt, testNow+wire.SessionTTLMs)
	}
	got, err := s.GetSession(ctx, sess.SessionID)
	if err != nil {
		t.Fatalf("GetSession: %v", err)
	}
	if got.BrowserID != e.BrowserID || got.Owner != "wizard" {
		t.Fatalf("record %+v", got)
	}
}

func TestCreateSessionRefusesARevokedBrowser(t *testing.T) {
	s, _ := newTestStore(t)
	ctx := context.Background()
	e := mustEnrol(t, s, "wizard", "laptop")
	if err := s.RevokeBrowser(ctx, "wizard", e.BrowserID); err != nil {
		t.Fatalf("revoke: %v", err)
	}
	_, err := s.CreateSession(ctx, CreateSessionInput{Owner: "wizard", BrowserID: e.BrowserID, OSUser: "wizard"})
	if got := ErrorCode(err); got != wire.CodeRevoked {
		t.Fatalf("got %q (%v), want revoked", got, err)
	}
}

func TestCreateSessionRefusesAnotherUsersBrowser(t *testing.T) {
	s, _ := newTestStore(t)
	ctx := context.Background()
	e := mustEnrol(t, s, "wizard", "laptop")
	_, err := s.CreateSession(ctx, CreateSessionInput{Owner: "dave", BrowserID: e.BrowserID, OSUser: "dave"})
	if got := ErrorCode(err); got != wire.CodeNotOwner {
		t.Fatalf("got %q (%v), want not_owner", got, err)
	}
}

// --- actions ----------------------------------------------------------------

func seedSession(t *testing.T, s *Store, owner string) (*Enrolment, *SessionRecord) {
	t.Helper()
	e := mustEnrol(t, s, owner, "laptop")
	sess, err := s.CreateSession(context.Background(), CreateSessionInput{
		Owner: owner, BrowserID: e.BrowserID, OSUser: owner, GroupColor: "cyan",
	})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	return e, sess
}

func enqueue(t *testing.T, s *Store, e *Enrolment, sess *SessionRecord, tab string) *EnqueueResult {
	t.Helper()
	out, err := s.EnqueueAction(context.Background(), EnqueueInput{
		Session:    sess,
		BrowserID:  e.BrowserID,
		Owner:      sess.Owner,
		Type:       wire.ActionInputClick,
		ParamsJSON: []byte(`{"selector":"#submit"}`),
		Tab:        tab,
		Lane:       wire.LaneSerial,
		TimeoutMs:  wire.DefaultActionTimeoutMs,
	})
	if err != nil {
		t.Fatalf("EnqueueAction: %v", err)
	}
	sess.Version = out.SessionVersion
	return out
}

func TestEnqueueStoresTheActionAndIndexesIt(t *testing.T) {
	s, _ := newTestStore(t)
	ctx := context.Background()
	e, sess := seedSession(t, s, "wizard")

	out := enqueue(t, s, e, sess, "t_4k2p9xqa")
	if !wire.ValidActionID(out.ActionID) {
		t.Fatalf("actionId %q", out.ActionID)
	}
	if out.QueueDepth != 1 {
		t.Fatalf("queueDepth %d", out.QueueDepth)
	}
	if out.ExpiresAt != testNow+wire.DefaultActionTimeoutMs+wire.GraceMs {
		t.Fatalf("expiresAt %d", out.ExpiresAt)
	}
	act, err := s.GetAction(ctx, out.ActionID)
	if err != nil {
		t.Fatalf("GetAction: %v", err)
	}
	if act.State != wire.StateQueued || act.Tab != "t_4k2p9xqa" || act.Version != 1 {
		t.Fatalf("record %+v", act)
	}
	got, err := s.GetSession(ctx, sess.SessionID)
	if err != nil {
		t.Fatalf("GetSession: %v", err)
	}
	if got.CurrentTab != "t_4k2p9xqa" {
		t.Fatalf("currentTab %q, the enqueue should have set it", got.CurrentTab)
	}
}

func TestEnqueueRefusesAStaleSessionVersion(t *testing.T) {
	s, _ := newTestStore(t)
	e, sess := seedSession(t, s, "wizard")
	enqueue(t, s, e, sess, "t_4k2p9xqa")

	stale := *sess
	stale.Version = 1
	_, err := s.EnqueueAction(context.Background(), EnqueueInput{
		Session: &stale, BrowserID: e.BrowserID, Owner: "wizard",
		Type: wire.ActionInputClick, ParamsJSON: []byte(`{}`), Lane: wire.LaneSerial,
	})
	if !IsConflict(err) {
		t.Fatalf("got %v, want a conflict", err)
	}
}

func TestEnqueueEnforcesTheQueueCap(t *testing.T) {
	s, _ := newTestStore(t)
	e, sess := seedSession(t, s, "wizard")
	for i := 0; i < wire.MaxQueueDepth; i++ {
		enqueue(t, s, e, sess, "")
	}
	_, err := s.EnqueueAction(context.Background(), EnqueueInput{
		Session: sess, BrowserID: e.BrowserID, Owner: "wizard",
		Type: wire.ActionInputClick, ParamsJSON: []byte(`{}`), Lane: wire.LaneSerial,
	})
	if got := ErrorCode(err); got != wire.CodeQueueFull {
		t.Fatalf("got %q (%v), want queue_full", got, err)
	}
}

func TestClaimThenComplete(t *testing.T) {
	s, _ := newTestStore(t)
	ctx := context.Background()
	e, sess := seedSession(t, s, "wizard")
	out := enqueue(t, s, e, sess, "t_4k2p9xqa")

	ver, err := s.ClaimAction(ctx, out.ActionID, 1, testNow+10, testNow+11)
	if err != nil {
		t.Fatalf("ClaimAction: %v", err)
	}
	if ver != 2 {
		t.Fatalf("version %d after claim, want 2", ver)
	}
	if _, err := s.ClaimAction(ctx, out.ActionID, 1, testNow+10, testNow+11); !IsConflict(err) {
		t.Fatalf("re-claiming at the old version gave %v", err)
	}

	res := CompleteInput{
		ActionID: out.ActionID, BrowserID: e.BrowserID, ExpectedVer: ver,
		Ok: true, ResultJSON: []byte(`{"clicked":true}`), FinishedAt: testNow + 400,
	}
	outcome, err := s.CompleteAction(ctx, res)
	if err != nil {
		t.Fatalf("CompleteAction: %v", err)
	}
	if outcome != CompleteStored {
		t.Fatalf("outcome %v", outcome)
	}

	act, err := s.GetAction(ctx, out.ActionID)
	if err != nil {
		t.Fatalf("GetAction: %v", err)
	}
	if act.State != wire.StateDone {
		t.Fatalf("state %q", act.State)
	}
	stored, err := s.GetResult(ctx, out.ActionID)
	if err != nil {
		t.Fatalf("GetResult: %v", err)
	}
	if !stored.Ok || string(stored.ResultJSON) != `{"clicked":true}` {
		t.Fatalf("result %+v", stored)
	}
	depth, err := s.QueueDepth(ctx, e.BrowserID)
	if err != nil {
		t.Fatalf("QueueDepth: %v", err)
	}
	if depth != 0 {
		t.Fatalf("the completed action is still in the index, depth %d", depth)
	}
}

func TestCompleteIsIdempotentForTheSameResult(t *testing.T) {
	s, _ := newTestStore(t)
	ctx := context.Background()
	e, sess := seedSession(t, s, "wizard")
	out := enqueue(t, s, e, sess, "t_4k2p9xqa")
	ver, _ := s.ClaimAction(ctx, out.ActionID, 1, testNow, testNow)

	in := CompleteInput{
		ActionID: out.ActionID, BrowserID: e.BrowserID, ExpectedVer: ver,
		Ok: true, ResultJSON: []byte(`{"clicked":true}`), FinishedAt: testNow + 400,
	}
	if _, err := s.CompleteAction(ctx, in); err != nil {
		t.Fatalf("first: %v", err)
	}
	outcome, err := s.CompleteAction(ctx, in)
	if err != nil {
		t.Fatalf("retry: %v", err)
	}
	if outcome != CompleteDuplicate {
		t.Fatalf("outcome %v, want duplicate", outcome)
	}

	different := in
	different.ResultJSON = []byte(`{"clicked":false}`)
	if _, err := s.CompleteAction(ctx, different); ErrorCode(err) != wire.CodeAlreadyComplete {
		t.Fatalf("a different second result gave %v", err)
	}
}

func TestSweepExpiresAZombieAndLeavesALiveOneAlone(t *testing.T) {
	s, mr := newTestStore(t)
	ctx := context.Background()
	e, sess := seedSession(t, s, "wizard")
	old := enqueue(t, s, e, sess, "t_4k2p9xqa")

	advance(t, s, mr, time.Duration(wire.DefaultActionTimeoutMs+wire.GraceMs+1)*time.Millisecond)
	fresh := enqueue(t, s, e, sess, "t_4k2p9xqa")

	expired, err := s.SweepExpired(ctx, e.BrowserID)
	if err != nil {
		t.Fatalf("SweepExpired: %v", err)
	}
	if len(expired) != 1 || expired[0] != old.ActionID {
		t.Fatalf("expired %v, want just %v", expired, old.ActionID)
	}
	act, err := s.GetAction(ctx, old.ActionID)
	if err != nil {
		t.Fatalf("GetAction: %v", err)
	}
	if act.State != wire.StateExpired {
		t.Fatalf("state %q", act.State)
	}
	res, err := s.GetResult(ctx, old.ActionID)
	if err != nil {
		t.Fatalf("GetResult: %v", err)
	}
	if res.ErrCode != wire.CodeExpired {
		t.Fatalf("result errCode %q", res.ErrCode)
	}
	if still, err := s.GetAction(ctx, fresh.ActionID); err != nil || still.State != wire.StateQueued {
		t.Fatalf("the fresh action was swept: %+v %v", still, err)
	}
}

func TestSweepTreatsAnActionWithNoCreatedAtAsAlreadyExpired(t *testing.T) {
	s, mr := newTestStore(t)
	ctx := context.Background()
	e, sess := seedSession(t, s, "wizard")
	out := enqueue(t, s, e, sess, "t_4k2p9xqa")

	// A record written by an older server, or one that lost a field.
	mr.HDel(ActionKey(out.ActionID), "createdAt")
	mr.HDel(ActionKey(out.ActionID), "expiresAt")

	expired, err := s.SweepExpired(ctx, e.BrowserID)
	if err != nil {
		t.Fatalf("SweepExpired: %v", err)
	}
	if len(expired) != 1 {
		t.Fatalf("expired %v, want the action with no createdAt", expired)
	}
}

func TestPullStopCancelsEverythingQueuedAndBumpsTheEpoch(t *testing.T) {
	s, _ := newTestStore(t)
	ctx := context.Background()
	e, sess := seedSession(t, s, "wizard")
	a := enqueue(t, s, e, sess, "t_4k2p9xqa")
	b := enqueue(t, s, e, sess, "t_4k2p9xqa")

	epoch, cancelled, err := s.PullStop(ctx, e.BrowserID)
	if err != nil {
		t.Fatalf("PullStop: %v", err)
	}
	if epoch != 1 || cancelled != 2 {
		t.Fatalf("epoch %d cancelled %d", epoch, cancelled)
	}
	for _, id := range []string{a.ActionID, b.ActionID} {
		act, err := s.GetAction(ctx, id)
		if err != nil {
			t.Fatalf("GetAction: %v", err)
		}
		if act.State != wire.StateStopped {
			t.Fatalf("%s is %q", id, act.State)
		}
		res, err := s.GetResult(ctx, id)
		if err != nil {
			t.Fatalf("GetResult: %v", err)
		}
		if res.ErrCode != wire.CodeStopped {
			t.Fatalf("%s result errCode %q", id, res.ErrCode)
		}
	}
	depth, _ := s.QueueDepth(ctx, e.BrowserID)
	if depth != 0 {
		t.Fatalf("index not cleared, depth %d", depth)
	}
	epoch2, cancelled2, err := s.PullStop(ctx, e.BrowserID)
	if err != nil {
		t.Fatalf("second PullStop: %v", err)
	}
	if epoch2 != 2 || cancelled2 != 0 {
		t.Fatalf("second stop: epoch %d cancelled %d", epoch2, cancelled2)
	}
}

func TestAResultThatLandsAfterAStopIsRecordedNotRejected(t *testing.T) {
	s, _ := newTestStore(t)
	ctx := context.Background()
	e, sess := seedSession(t, s, "wizard")
	out := enqueue(t, s, e, sess, "t_4k2p9xqa")
	ver, _ := s.ClaimAction(ctx, out.ActionID, 1, testNow, testNow)
	if _, _, err := s.PullStop(ctx, e.BrowserID); err != nil {
		t.Fatalf("PullStop: %v", err)
	}

	outcome, err := s.CompleteAction(ctx, CompleteInput{
		ActionID: out.ActionID, BrowserID: e.BrowserID, ExpectedVer: ver,
		Ok: true, ResultJSON: []byte(`{"clicked":true}`), FinishedAt: testNow + 400,
	})
	if err != nil {
		t.Fatalf("CompleteAction after a stop: %v", err)
	}
	if outcome != CompleteStoppedFirst {
		t.Fatalf("outcome %v, want the stopped variant", outcome)
	}
	act, _ := s.GetAction(ctx, out.ActionID)
	if act.State != wire.StateStopped {
		t.Fatalf("the stop should still own the state, got %q", act.State)
	}
	res, err := s.GetResult(ctx, out.ActionID)
	if err != nil {
		t.Fatalf("GetResult: %v", err)
	}
	if !res.Ok || string(res.ResultJSON) != `{"clicked":true}` {
		t.Fatalf("the real result was not recorded: %+v", res)
	}
}

func TestIdempotencyKeyReturnsTheFirstActionID(t *testing.T) {
	s, _ := newTestStore(t)
	ctx := context.Background()
	_, sess := seedSession(t, s, "wizard")

	got, err := s.ClaimIdempotencyKey(ctx, sess.SessionID, "k1", "a_aaaaaaaaaaaaaaaaaaaaaa")
	if err != nil {
		t.Fatalf("first: %v", err)
	}
	if got != "" {
		t.Fatalf("first claim returned %q, want empty", got)
	}
	got, err = s.ClaimIdempotencyKey(ctx, sess.SessionID, "k1", "a_bbbbbbbbbbbbbbbbbbbbbb")
	if err != nil {
		t.Fatalf("second: %v", err)
	}
	if got != "a_aaaaaaaaaaaaaaaaaaaaaa" {
		t.Fatalf("second claim returned %q, want the first actionId", got)
	}
}

// --- queue state, activity, rate limiting -----------------------------------

func TestQueueStateClearsItself(t *testing.T) {
	s, mr := newTestStore(t)
	ctx := context.Background()
	e := mustEnrol(t, s, "wizard", "laptop")

	if err := s.PutQueueState(ctx, e.BrowserID, wire.QueueStateRequest{
		QueueDepth: 2, OffQueueCount: 1, CurrentAction: "a_x", AttachedTabs: 3,
	}); err != nil {
		t.Fatalf("PutQueueState: %v", err)
	}
	got, err := s.QueueState(ctx, e.BrowserID)
	if err != nil {
		t.Fatalf("QueueState: %v", err)
	}
	if got.QueueDepth != 2 || got.AttachedTabs != 3 || got.CurrentAction != "a_x" {
		t.Fatalf("record %+v", got)
	}
	mr.FastForward(time.Duration(wire.QueueStateTTLMs+1000) * time.Millisecond)
	got, err = s.QueueState(ctx, e.BrowserID)
	if err != nil {
		t.Fatalf("QueueState after expiry: %v", err)
	}
	if got != nil {
		t.Fatalf("queue state should have expired, got %+v", got)
	}
}

func TestActivityIsCappedAtFiftyNewestFirst(t *testing.T) {
	s, _ := newTestStore(t)
	ctx := context.Background()
	e := mustEnrol(t, s, "wizard", "laptop")

	for batch := 0; batch < 3; batch++ {
		entries := make([]wire.ActivityEntry, 0, 25)
		for i := 0; i < 25; i++ {
			entries = append(entries, wire.ActivityEntry{
				Seq: int64(batch*25 + i), At: testNow, Kind: wire.ActivityAction,
				Type: wire.ActionInputClick, Outcome: wire.OutcomeOK,
			})
		}
		n, err := s.PushActivity(ctx, e.BrowserID, entries)
		if err != nil {
			t.Fatalf("PushActivity: %v", err)
		}
		if n != 25 {
			t.Fatalf("accepted %d", n)
		}
	}
	got, err := s.Activity(ctx, e.BrowserID, 100)
	if err != nil {
		t.Fatalf("Activity: %v", err)
	}
	if len(got) != ActivityCap {
		t.Fatalf("kept %d entries, want %d", len(got), ActivityCap)
	}
	if got[0].Seq != 74 {
		t.Fatalf("newest entry has seq %d, want 74", got[0].Seq)
	}
	if !sort.SliceIsSorted(got, func(i, j int) bool { return got[i].Seq > got[j].Seq }) {
		t.Fatal("entries are not newest first")
	}
}

func TestRateLimitAllowsUpToTheCapThenRefuses(t *testing.T) {
	s, mr := newTestStore(t)
	ctx := context.Background()

	for i := 0; i < 3; i++ {
		got, err := s.RateLimit(ctx, "crx:1.2.3.4", 3, time.Minute)
		if err != nil {
			t.Fatalf("RateLimit: %v", err)
		}
		if !got.Allowed {
			t.Fatalf("request %d refused, cap is 3", i+1)
		}
	}
	got, err := s.RateLimit(ctx, "crx:1.2.3.4", 3, time.Minute)
	if err != nil {
		t.Fatalf("RateLimit: %v", err)
	}
	if got.Allowed {
		t.Fatal("the fourth request should have been refused")
	}
	if got.RetryAfter <= 0 {
		t.Fatalf("RetryAfter is %v, a refusal must name one", got.RetryAfter)
	}
	mr.FastForward(61 * time.Second)
	got, err = s.RateLimit(ctx, "crx:1.2.3.4", 3, time.Minute)
	if err != nil {
		t.Fatalf("RateLimit: %v", err)
	}
	if !got.Allowed {
		t.Fatal("the window should have rolled over")
	}
}

func TestPingReportsAnUnreachableStore(t *testing.T) {
	s, mr := newTestStore(t)
	if err := s.Ping(context.Background()); err != nil {
		t.Fatalf("Ping: %v", err)
	}
	mr.Close()
	if err := s.Ping(context.Background()); err == nil {
		t.Fatal("Ping should fail once the store is gone")
	} else if ErrorCode(err) != wire.CodeStoreUnavailable {
		t.Fatalf("code %q, want store_unavailable", ErrorCode(err))
	}
}

func TestMergeRetryBeatsAConcurrentWriter(t *testing.T) {
	s, _ := newTestStore(t)
	ctx := context.Background()
	e := mustEnrol(t, s, "wizard", "laptop")

	// Two writers touching different fields. Under the retry wrapper both
	// land, because the merge is field by field and a retry re-reads.
	const writers = 8
	var wg sync.WaitGroup
	errs := make(chan error, writers)
	for i := 0; i < writers; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			idle := 1000 * (i + 1)
			_, err := s.MergeBrowserSettingsRetry(ctx, e.BrowserID, SettingsPatch{
				Patch: wire.SettingsPatch{IdleDetachMs: &idle},
			})
			errs <- err
		}(i)
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatalf("a retried merge still failed: %v", err)
		}
	}
	rec, err := s.GetBrowser(ctx, e.BrowserID)
	if err != nil {
		t.Fatalf("GetBrowser: %v", err)
	}
	if rec.Version != 1+writers {
		t.Fatalf("version %d after %d merges, want %d", rec.Version, writers, 1+writers)
	}
}

func TestMergeRetryGivesUpAndSaysSo(t *testing.T) {
	s, _ := newTestStore(t)
	ctx := context.Background()
	e := mustEnrol(t, s, "wizard", "laptop")

	// A writer that bumps the version between every read and write can never
	// be beaten, and after five tries the caller is told so rather than
	// spinning.
	done := make(chan struct{})
	go func() {
		defer close(done)
		for i := 0; i < 400; i++ {
			rec, err := s.GetBrowser(ctx, e.BrowserID)
			if err != nil {
				return
			}
			colour := fmt.Sprintf("c%d", i)
			_, _ = s.MergeBrowserSettings(ctx, e.BrowserID, rec.Version, SettingsPatch{
				Patch: wire.SettingsPatch{GroupColor: &colour},
			})
		}
	}()
	defer func() { <-done }()

	// Not asserted as a guaranteed failure: the point is that whichever way it
	// goes, it terminates and reports honestly rather than looping.
	idle := 5000
	if _, err := s.MergeBrowserSettingsRetry(ctx, e.BrowserID, SettingsPatch{
		Patch: wire.SettingsPatch{IdleDetachMs: &idle},
	}); err != nil && !IsConflict(err) {
		t.Fatalf("got %v, want either success or a conflict", err)
	}
}

func TestDropLivenessLeavesASuccessorsKeyAlone(t *testing.T) {
	// A worker that was idle-killed and reconnected within a second, which
	// is the routine case the MV3 survival mechanisms exist for. The old
	// stream's teardown must not blank the new stream's liveness key: Live()
	// is the only thing that decides whether a browser is connected, so it
	// would refuse every action for 30 seconds against a Chrome that is open
	// and streaming.
	s, _ := newTestStore(t)
	ctx := context.Background()
	e, err := s.EnrolBrowser(ctx, EnrolInput{Owner: "wizard", Label: "laptop"})
	if err != nil {
		t.Fatalf("EnrolBrowser: %v", err)
	}
	if _, err := s.TouchLiveness(ctx, e.BrowserID, "wizard", "nonce-old", "0.1.0"); err != nil {
		t.Fatalf("TouchLiveness: %v", err)
	}
	// The successor claims the slot.
	if _, err := s.TouchLiveness(ctx, e.BrowserID, "wizard", "nonce-new", "0.1.0"); err != nil {
		t.Fatalf("TouchLiveness: %v", err)
	}
	// The old stream's teardown lands late.
	if err := s.DropLiveness(ctx, e.BrowserID, "nonce-old"); err != nil {
		t.Fatalf("DropLiveness: %v", err)
	}
	live, nonce, err := s.Live(ctx, e.BrowserID)
	if err != nil {
		t.Fatalf("Live: %v", err)
	}
	if !live || nonce != "nonce-new" {
		t.Fatalf("live=%v nonce=%q, the successor's key was blanked", live, nonce)
	}

	// Its own nonce still clears it.
	if err := s.DropLiveness(ctx, e.BrowserID, "nonce-new"); err != nil {
		t.Fatalf("DropLiveness: %v", err)
	}
	if live, _, err := s.Live(ctx, e.BrowserID); err != nil || live {
		t.Fatalf("live=%v err=%v after the holder dropped it", live, err)
	}
}

// A re-enrolment must take over as the default. Removing and re-adding the
// extension clears chrome.storage, so it enrols afresh under a new id while
// the old record lingers. When the default stayed on the old one, the CLI
// reported "not connected, open Chrome on that machine" about a browser that
// was open and live, with the working one sitting two rows down the list.
// Hit for real on 2026-09-21; the rule is last enrolled wins.
func TestReEnrolmentBecomesTheDefault(t *testing.T) {
	s, _ := newTestStore(t)
	ctx := context.Background()

	first, err := s.EnrolBrowser(ctx, EnrolInput{Owner: "erin", Label: "MacIntel Chrome"})
	if err != nil {
		t.Fatalf("first enrol: %v", err)
	}
	if !first.Default {
		t.Fatalf("the first enrolment must be the default")
	}

	second, err := s.EnrolBrowser(ctx, EnrolInput{Owner: "erin", Label: "MacIntel Chrome"})
	if err != nil {
		t.Fatalf("second enrol: %v", err)
	}
	if second.BrowserID == first.BrowserID {
		t.Fatalf("a fresh enrolment must mint a new id")
	}
	if !second.Default {
		t.Errorf("the second enrolment must become the default; this is the reinstall trap")
	}

	got, err := s.DefaultBrowser(ctx, "erin")
	if err != nil {
		t.Fatalf("read default: %v", err)
	}
	if got != second.BrowserID {
		t.Errorf("default = %q, want the newly enrolled %q", got, second.BrowserID)
	}
}
