package store

import (
	"context"
	"testing"
	"time"

	"github.com/ViktorBarzin/browser-bridge/internal/wire"
)

// The scripts the action stream added, against a real Redis. miniredis
// emulates EVAL well enough for the rest of the suite, but PEXPIREAT and PTTL
// deciding whether an expiry moved is exactly the thing not to take on trust
// from an emulator: the 24 hour storage bound depends on it.

func TestIntegrationTheStreamScriptsRunOnARealRedis(t *testing.T) {
	s := integrationStore(t)
	ctx := context.Background()
	owner := integrationOwner(t)

	e, err := s.EnrolBrowser(ctx, EnrolInput{Owner: owner, Label: "integration stream"})
	if err != nil {
		t.Fatalf("EnrolBrowser: %v", err)
	}
	t.Cleanup(func() { _ = s.RevokeBrowser(ctx, owner, e.BrowserID) })

	sess, err := s.CreateSession(ctx, CreateSessionInput{
		Owner: owner, BrowserID: e.BrowserID, OSUser: owner, GroupColor: "cyan",
	})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}

	// An action with a one second timeout, so its cutoff is already behind
	// us by the time the sweep runs.
	out, err := s.EnqueueAction(ctx, EnqueueInput{
		Session: sess, BrowserID: e.BrowserID, Owner: owner,
		Type: wire.ActionNavOpen, ParamsJSON: []byte(`{"url":"https://example.com"}`),
		TimeoutMs: wire.MinActionTimeoutMs,
	})
	if err != nil {
		t.Fatalf("EnqueueAction: %v", err)
	}

	recs, err := s.GetActions(ctx, []string{out.ActionID})
	if err != nil || len(recs) != 1 || recs[0].ActionID != out.ActionID {
		t.Fatalf("GetActions gave %v (%v)", recs, err)
	}
	if rank, ok, err := s.IndexRank(ctx, e.BrowserID, out.ActionID); err != nil || !ok || rank != 0 {
		t.Fatalf("IndexRank gave %d, %v, %v", rank, ok, err)
	}

	// mark_resumed reads the epoch and writes it back in one script.
	if _, _, err := s.PullStop(ctx, e.BrowserID); err != nil {
		t.Fatalf("PullStop: %v", err)
	}
	epoch, err := s.MarkResumed(ctx, e.BrowserID)
	if err != nil || epoch != 1 {
		t.Fatalf("MarkResumed gave %d, %v", epoch, err)
	}
	rec, err := s.GetBrowser(ctx, e.BrowserID)
	if err != nil || rec.Stopped() {
		t.Fatalf("the browser still reads as stopped: %+v %v", rec, err)
	}

	// merge_settings runs cjson and now also moves a settings-only version.
	before := rec.SettingsVersion
	colour := "magenta"
	merged, err := s.MergeBrowserSettings(ctx, e.BrowserID, rec.Version, SettingsPatch{
		Patch: wire.SettingsPatch{GroupColor: &colour},
	})
	if err != nil {
		t.Fatalf("MergeBrowserSettings: %v", err)
	}
	if merged.Settings.GroupColor != "magenta" || merged.SettingsVersion <= before {
		t.Fatalf("settings are %+v at version %d, was %d", merged.Settings, merged.SettingsVersion, before)
	}
	// The liveness heartbeat must not look like a settings change.
	if _, err := s.TouchLiveness(ctx, e.BrowserID, owner, "nonce", "0.1.0"); err != nil {
		t.Fatalf("TouchLiveness: %v", err)
	}
	after, _ := s.GetBrowser(ctx, e.BrowserID)
	if after.SettingsVersion != merged.SettingsVersion {
		t.Fatalf("a heartbeat moved the settings version from %d to %d",
			merged.SettingsVersion, after.SettingsVersion)
	}
}

func TestIntegrationExpiringAnActionKeepsTheRemainderOfItsTTL(t *testing.T) {
	s := integrationStore(t)
	ctx := context.Background()
	owner := integrationOwner(t)

	e, err := s.EnrolBrowser(ctx, EnrolInput{Owner: owner, Label: "integration ttl"})
	if err != nil {
		t.Fatalf("EnrolBrowser: %v", err)
	}
	t.Cleanup(func() { _ = s.RevokeBrowser(ctx, owner, e.BrowserID) })
	sess, err := s.CreateSession(ctx, CreateSessionInput{Owner: owner, BrowserID: e.BrowserID, OSUser: owner})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}

	// Backdate the clock so the action is born already past its cutoff. The
	// record's own deadline is absolute, so this is also the case where a
	// sweep could wrongly hand it a fresh 24 hours.
	realNow := time.Now().UnixMilli()
	s.clock = func() int64 { return realNow - int64(wire.MinActionTimeoutMs) - wire.GraceMs - 1000 }
	out, err := s.EnqueueAction(ctx, EnqueueInput{
		Session: sess, BrowserID: e.BrowserID, Owner: owner,
		Type: wire.ActionNavURL, ParamsJSON: []byte(`{}`), TimeoutMs: wire.MinActionTimeoutMs,
	})
	if err != nil {
		t.Fatalf("EnqueueAction: %v", err)
	}
	s.clock = func() int64 { return realNow }

	ttlBefore, err := s.rdb.PTTL(ctx, ActionKey(out.ActionID)).Result()
	if err != nil {
		t.Fatalf("PTTL: %v", err)
	}
	expired, err := s.SweepExpired(ctx, e.BrowserID)
	if err != nil {
		t.Fatalf("SweepExpired: %v", err)
	}
	if len(expired) != 1 || expired[0] != out.ActionID {
		t.Fatalf("the sweep expired %v, want %s", expired, out.ActionID)
	}
	ttlAfter, err := s.rdb.PTTL(ctx, ActionKey(out.ActionID)).Result()
	if err != nil {
		t.Fatalf("PTTL after: %v", err)
	}
	if ttlAfter > ttlBefore {
		t.Fatalf("the sweep pushed the TTL from %v out to %v", ttlBefore, ttlAfter)
	}
	if ttlAfter <= 0 {
		t.Fatalf("the sweep dropped the record outright, TTL %v", ttlAfter)
	}

	rec, err := s.GetAction(ctx, out.ActionID)
	if err != nil || rec.State != wire.StateExpired {
		t.Fatalf("the action is %+v (%v)", rec, err)
	}
	res, err := s.GetResult(ctx, out.ActionID)
	if err != nil || res == nil || res.ErrCode != wire.CodeExpired {
		t.Fatalf("the expiry result is %+v (%v)", res, err)
	}

	// And the result record inherited the same absolute deadline rather than
	// a fresh one of its own.
	resTTL, err := s.rdb.PTTL(ctx, ResultKey(out.ActionID)).Result()
	if err != nil {
		t.Fatalf("PTTL on the result: %v", err)
	}
	if resTTL > ttlBefore {
		t.Fatalf("the result TTL is %v, past the action's own %v", resTTL, ttlBefore)
	}
}
