package httpapi

import (
	"context"
	"net/http"
	"testing"
	"time"

	"github.com/ViktorBarzin/browser-bridge/internal/wire"
	"github.com/ViktorBarzin/browser-bridge/server/store"
)

// Reconnect, replay and zombie expiry. Section 7 of docs/protocol.md, and the
// third of the three failure modes the rewrite is meant to avoid: an
// extension that reloads mid-command must not re-execute a stale navigation
// hours later.

func (f *live) awaitLive(browserID string) {
	f.t.Helper()
	waitFor(f.t, 2*time.Second, func() bool {
		live, _, _ := f.store.Live(context.Background(), browserID)
		return live
	})
}

// enqueue posts one action over the CLI route and returns the 201 body.
func (f *live) enqueue(token, body string) wire.CreateActionResponse {
	f.t.Helper()
	got := f.cli(token, http.MethodPost, wire.RoutePrefix+"/actions", body)
	if got.status != http.StatusCreated {
		f.t.Fatalf("POST /v1/actions answered %d: %s", got.status, got.body)
	}
	var out wire.CreateActionResponse
	got.into(f.t, &out)
	return out
}

func TestAnActionPostedWhileTheStreamIsOpenArrivesAsAnActionFrame(t *testing.T) {
	f := newLive(t, fastTimings)
	e := f.enrol("wizard", "laptop")
	token := f.token("wizard")
	s := f.openStream(e, "")
	s.next()
	s.expect(wire.EventSettings)
	f.awaitLive(e.BrowserID)

	created := f.enqueue(token, `{"type":"input.click","params":{"selector":"#submit"},"tab":"t_4k2p9xqa"}`)
	if created.Lane != wire.LaneSerial {
		t.Fatalf("lane is %q, want serial", created.Lane)
	}
	if created.ExpiresAt != testNow+wire.DefaultActionTimeoutMs+wire.GraceMs {
		t.Fatalf("expiresAt is %d, want the zombie cutoff %d", created.ExpiresAt, testNow+wire.DefaultActionTimeoutMs+wire.GraceMs)
	}

	var frame wire.ActionFrame
	s.expect(wire.EventAction).into(t, &frame)
	if frame.ActionID != created.ActionID || frame.Type != wire.ActionInputClick {
		t.Fatalf("the action frame is %+v", frame)
	}
	if frame.Tab != "t_4k2p9xqa" || string(frame.Params) != `{"selector":"#submit"}` {
		t.Fatalf("the frame lost the target: tab %q params %s", frame.Tab, frame.Params)
	}
	if frame.Replay {
		t.Fatal("a first delivery is marked as a replay")
	}
	if frame.ExpiresAt != created.ExpiresAt || frame.TimeoutMs != wire.DefaultActionTimeoutMs {
		t.Fatalf("the frame and the 201 disagree about the cutoff: %d vs %d", frame.ExpiresAt, created.ExpiresAt)
	}
	if frame.SessionID != created.SessionID || frame.Lane != wire.LaneSerial {
		t.Fatalf("the frame is %+v, want session %s", frame, created.SessionID)
	}

	// Sending it marks it running, which is what a poll reports.
	rec, err := f.store.GetAction(context.Background(), created.ActionID)
	if err != nil {
		t.Fatalf("GetAction: %v", err)
	}
	if rec.State != wire.StateRunning || rec.SentAt == 0 {
		t.Fatalf("the action is %s with sentAt %d after going out", rec.State, rec.SentAt)
	}
}

func TestAnActionWithNoResultIsResentUntilOneArrives(t *testing.T) {
	f := newLive(t, fastTimings)
	e := f.enrol("wizard", "laptop")
	token := f.token("wizard")
	s := f.openStream(e, "")
	s.next()
	s.expect(wire.EventSettings)
	f.awaitLive(e.BrowserID)

	created := f.enqueue(token, `{"type":"nav.url"}`)
	var first wire.ActionFrame
	s.expect(wire.EventAction).into(t, &first)

	var again wire.ActionFrame
	s.expect(wire.EventAction).into(t, &again)
	if again.ActionID != created.ActionID {
		t.Fatalf("the resend carries %s, want %s", again.ActionID, created.ActionID)
	}
	if !again.Replay {
		t.Fatal("a resend is not marked as a replay, so a log cannot tell the two apart")
	}
	if again.Seq <= first.Seq {
		t.Fatalf("seq went backwards, %d then %d", first.Seq, again.Seq)
	}
}

func TestAReconnectReplaysTheActiveIndex(t *testing.T) {
	f := newLive(t, fastTimings)
	e := f.enrol("wizard", "laptop")
	token := f.token("wizard")

	first := f.openStream(e, "")
	first.next()
	first.expect(wire.EventSettings)
	f.awaitLive(e.BrowserID)
	created := f.enqueue(token, `{"type":"nav.url"}`)
	first.expect(wire.EventAction)
	first.close()

	second := f.openStream(e, "")
	var ready wire.ReadyFrame
	second.next().into(t, &ready)
	if ready.ReplayCount != 1 {
		t.Fatalf("ready says %d actions follow, want 1", ready.ReplayCount)
	}
	second.expect(wire.EventSettings)
	var frame wire.ActionFrame
	second.expect(wire.EventAction).into(t, &frame)
	if frame.ActionID != created.ActionID {
		t.Fatalf("the replay carries %s, want %s", frame.ActionID, created.ActionID)
	}
	if !frame.Replay {
		t.Fatal("a redelivery after a reconnect is not marked replay")
	}
}

func TestAReconnectDoesNotReplayAZombieAndDoesNotExtendItsStorage(t *testing.T) {
	f := newLive(t, fastTimings)
	e := f.enrol("wizard", "laptop")
	token := f.token("wizard")

	first := f.openStream(e, "")
	first.next()
	first.expect(wire.EventSettings)
	f.awaitLive(e.BrowserID)
	created := f.enqueue(token, `{"type":"nav.open","params":{"url":"https://example.com"},"timeoutMs":1000}`)
	first.expect(wire.EventAction)
	first.close()

	// Past createdAt + timeoutMs + 30s the action is a zombie. An extension
	// coming back must not be handed a navigation from before the gap.
	f.advance(time.Duration(1000+wire.GraceMs+1) * time.Millisecond)
	ttlBefore := f.mr.TTL(store.ActionKey(created.ActionID))
	if ttlBefore <= 0 {
		t.Fatalf("the action record is already gone, TTL %v, so the test proves nothing", ttlBefore)
	}

	second := f.openStream(e, "")
	var ready wire.ReadyFrame
	second.next().into(t, &ready)
	if ready.ReplayCount != 0 {
		t.Fatalf("ready says %d actions follow, want 0: a zombie was about to be replayed", ready.ReplayCount)
	}
	second.expect(wire.EventSettings)
	var cancel wire.CancelFrame
	second.expect(wire.EventCancel).into(t, &cancel)
	if cancel.ActionID != created.ActionID || cancel.Reason != wire.ReasonExpired {
		t.Fatalf("the cancel frame is %+v", cancel)
	}
	second.quiet(200 * time.Millisecond)

	rec, err := f.store.GetAction(context.Background(), created.ActionID)
	if err != nil {
		t.Fatalf("GetAction: %v", err)
	}
	if rec.State != wire.StateExpired {
		t.Fatalf("the action is %s, want expired", rec.State)
	}
	ttlAfter := f.mr.TTL(store.ActionKey(created.ActionID))
	if ttlAfter > ttlBefore {
		t.Fatalf("expiring the action pushed its TTL from %v out to %v: the 24 hour bound would be a fiction", ttlBefore, ttlAfter)
	}
	if ttlAfter <= 0 {
		t.Fatalf("expiring the action dropped its record, so a CLI polling it gets a 404 rather than an answer")
	}
}

func TestAnActionWithNoCreatedAtIsAlreadyExpired(t *testing.T) {
	f := newLive(t, fastTimings)
	e := f.enrol("wizard", "laptop")
	token := f.token("wizard")

	first := f.openStream(e, "")
	first.next()
	first.expect(wire.EventSettings)
	f.awaitLive(e.BrowserID)
	created := f.enqueue(token, `{"type":"nav.open","params":{"url":"https://example.com"}}`)
	first.expect(wire.EventAction)
	first.close()

	// A record with no creation time is corrupt, and the safe reading of a
	// corrupt navigate instruction is "do not perform it".
	ctx := context.Background()
	if err := f.rdb().HDel(ctx, store.ActionKey(created.ActionID), "createdAt", "expiresAt").Err(); err != nil {
		t.Fatalf("HDEL: %v", err)
	}

	second := f.openStream(e, "")
	var ready wire.ReadyFrame
	second.next().into(t, &ready)
	if ready.ReplayCount != 0 {
		t.Fatalf("an action with no createdAt was counted for replay")
	}
	second.expect(wire.EventSettings)
	var cancel wire.CancelFrame
	second.expect(wire.EventCancel).into(t, &cancel)
	if cancel.Reason != wire.ReasonExpired {
		t.Fatalf("the cancel reason is %q", cancel.Reason)
	}
	second.quiet(200 * time.Millisecond)
}

func TestTheSettingsFrameIsSkippedWhenTheExtensionAlreadyHasIt(t *testing.T) {
	f := newLive(t, fastTimings)
	e := f.enrol("wizard", "laptop")

	first := f.openStream(e, "")
	first.next()
	settings := first.expect(wire.EventSettings)
	first.close()

	second := f.openStream(e, settings.id)
	var ready wire.ReadyFrame
	second.next().into(t, &ready)
	second.quiet(200 * time.Millisecond)
}

func TestTheSettingsFrameIsSentAgainWhenTheVersionMoved(t *testing.T) {
	f := newLive(t, fastTimings)
	e := f.enrol("wizard", "laptop")

	first := f.openStream(e, "")
	first.next()
	before := first.expect(wire.EventSettings)
	first.close()

	off := false
	if _, err := f.store.MergeBrowserSettingsRetry(context.Background(), e.BrowserID,
		store.SettingsPatch{Patch: wire.SettingsPatch{CursorOverlay: &off}}); err != nil {
		t.Fatalf("MergeBrowserSettingsRetry: %v", err)
	}

	second := f.openStream(e, before.id)
	second.next()
	var frame wire.SettingsFrame
	second.expect(wire.EventSettings).into(t, &frame)
	if frame.Settings.CursorOverlay {
		t.Fatal("the settings frame carries the old value")
	}
}

func TestASettingsChangeReachesAnOpenStream(t *testing.T) {
	f := newLive(t, fastTimings)
	e := f.enrol("wizard", "laptop")
	s := f.openStream(e, "")
	s.next()
	s.expect(wire.EventSettings)

	got := f.call(f.uiRequest(http.MethodPatch, wire.UIPrefix+"/browsers/"+e.BrowserID,
		`{"settings":{"groupColor":"orange"}}`, "wizard"))
	if got.status != http.StatusOK {
		t.Fatalf("PATCH answered %d: %s", got.status, got.body)
	}

	var frame wire.SettingsFrame
	s.expect(wire.EventSettings).into(t, &frame)
	if frame.Settings.GroupColor != "orange" {
		t.Fatalf("the settings frame is %+v", frame)
	}
}

func TestCancellingAQueuedActionTellsTheStream(t *testing.T) {
	f := newLive(t, StreamTimings{
		Heartbeat: 40 * time.Millisecond, Resend: time.Hour,
		Sweep: time.Hour, Liveness: 40 * time.Millisecond, PollBackstop: 20 * time.Millisecond,
	})
	e := f.enrol("wizard", "laptop")
	token := f.token("wizard")
	f.markLive(e, "wizard")

	// No stream is open, so the action stays queued and can be cancelled.
	created := f.enqueue(token, `{"type":"nav.url"}`)
	got := f.cli(token, http.MethodDelete, wire.RoutePrefix+"/actions/"+created.ActionID, "")
	if got.status != http.StatusOK {
		t.Fatalf("DELETE answered %d: %s", got.status, got.body)
	}
	var out wire.CancelActionResponse
	got.into(t, &out)
	if out.State != wire.StateCancelled {
		t.Fatalf("the action is %s after a cancel", out.State)
	}

	members, err := f.store.IndexMembers(context.Background(), e.BrowserID)
	if err != nil || len(members) != 0 {
		t.Fatalf("the index still holds %v (%v)", members, err)
	}
}
