package httpapi

import (
	"context"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/ViktorBarzin/browser-bridge/internal/wire"
	"github.com/ViktorBarzin/browser-bridge/server/store"
)

// fastUITimings runs the dashboard stream at a speed a test can wait for.
// The real numbers are a 2 second poll and a 15 second heartbeat.
var fastUITimings = StreamTimings{
	Heartbeat:    time.Hour,
	Resend:       time.Hour,
	Sweep:        time.Hour,
	Liveness:     time.Hour,
	PollBackstop: 20 * time.Millisecond,
	UIPoll:       25 * time.Millisecond,
	UIHeartbeat:  time.Hour,
}

// openUIStream holds a real dashboard stream open and parses frames off it.
func (f *live) openUIStream(user string) *stream {
	f.t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, f.http.URL+"/v1/ui/stream", nil)
	if err != nil {
		cancel()
		f.t.Fatalf("building the dashboard stream request: %v", err)
	}
	req.Header.Set(wire.HeaderIngress, ingressSecret)
	req.Header.Set(wire.HeaderAuthentikUser, user)
	req.Header.Set("Accept", "text/event-stream")

	resp, err := f.http.Client().Do(req)
	if err != nil {
		cancel()
		f.t.Fatalf("opening the dashboard stream: %v", err)
	}
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		cancel()
		f.t.Fatalf("the dashboard stream answered %d: %s", resp.StatusCode, body)
	}
	s := &stream{t: f.t, resp: resp, frames: make(chan sseFrame, 64), errs: make(chan error, 1), cancel: cancel}
	go s.read()
	f.t.Cleanup(s.close)
	return s
}

// snapshot waits for the next snapshot frame and decodes it.
func (s *stream) snapshot() uiSnapshot {
	s.t.Helper()
	fr := s.expect(uiEventSnapshot)
	var snap uiSnapshot
	fr.into(s.t, &snap)
	return snap
}

func TestTheDashboardStreamOpensWithTheWholeState(t *testing.T) {
	f := newLive(t, fastUITimings)
	mine := f.enrol("wizard", "wizard-mbp Chrome")
	f.markLive(mine, "wizard")

	snap := f.openUIStream("wizard").snapshot()
	if snap.V != uiSnapshotVersion {
		t.Fatalf("snapshot version %d, want %d", snap.V, uiSnapshotVersion)
	}
	if snap.User != "wizard" {
		t.Fatalf("the snapshot is for %q", snap.User)
	}
	if len(snap.Browsers) != 1 {
		t.Fatalf("%d browsers in the first frame, want 1", len(snap.Browsers))
	}
	b := snap.Browsers[0]
	if b.BrowserID != mine.BrowserID || b.Label != "wizard-mbp Chrome" || !b.Live || !b.Default {
		t.Fatalf("the browser came through as %+v", b)
	}
}

func TestTheDashboardStreamCarriesOnlyTheCallersBrowsers(t *testing.T) {
	f := newLive(t, fastUITimings)
	f.enrol("wizard", "wizard-mbp Chrome")
	f.enrol("dave", "daves-secret-machine")

	snap := f.openUIStream("wizard").snapshot()
	for _, b := range snap.Browsers {
		if b.Label == "daves-secret-machine" {
			t.Fatal("the dashboard stream carried another user's browser")
		}
	}
	if len(snap.Browsers) != 1 {
		t.Fatalf("%d browsers, want 1", len(snap.Browsers))
	}
}

func TestTheDashboardStreamRepeatsNothingWhileNothingChanges(t *testing.T) {
	// The poll runs every 25ms here. Without the comparison the page would
	// get 40 identical frames a second and every re-render would fight the
	// reader's scroll position.
	f := newLive(t, fastUITimings)
	f.enrol("wizard", "wizard-mbp Chrome")

	s := f.openUIStream("wizard")
	s.snapshot()
	s.quiet(300 * time.Millisecond)
}

func TestTheDashboardStreamSendsTheFeedAsItArrives(t *testing.T) {
	f := newLive(t, fastUITimings)
	mine := f.enrol("wizard", "wizard-mbp Chrome")
	f.markLive(mine, "wizard")

	s := f.openUIStream("wizard")
	first := s.snapshot()
	if len(first.Feed) != 0 {
		t.Fatalf("%d feed entries before anything happened", len(first.Feed))
	}

	if _, err := f.store.PushActivity(context.Background(), mine.BrowserID, []wire.ActivityEntry{{
		Seq: 1, At: testNow, Kind: wire.ActivityAction, Type: wire.ActionInputClick,
		Tab: "t_4k2p9xqa", Title: "Sign in to Example", Origin: "https://example.com",
		Path: "/login", Owner: wire.OwnerUser, Outcome: wire.OutcomeOK, DurationMs: 312,
	}}); err != nil {
		t.Fatalf("PushActivity: %v", err)
	}

	next := s.snapshot()
	if len(next.Feed) != 1 {
		t.Fatalf("%d feed entries after one push, want 1", len(next.Feed))
	}
	entry := next.Feed[0]
	if entry.BrowserID != mine.BrowserID || entry.BrowserLabel != "wizard-mbp Chrome" {
		t.Fatalf("the entry does not name its browser: %+v", entry)
	}
	if entry.Title != "Sign in to Example" || entry.Origin != "https://example.com" {
		t.Fatalf("the entry does not name the tab it hit: %+v", entry)
	}
	if !entry.Borrowed() {
		t.Fatal("an entry on a tab the human opened is not marked as borrowed")
	}
}

func TestTheDashboardStreamMergesSeveralBrowsersNewestFirst(t *testing.T) {
	f := newLive(t, fastUITimings)
	one := f.enrol("wizard", "laptop")
	two := f.enrol("wizard", "desktop")
	ctx := context.Background()

	if _, err := f.store.PushActivity(ctx, one.BrowserID, []wire.ActivityEntry{
		{Seq: 1, At: testNow - 3000, Kind: wire.ActivityAction, Type: wire.ActionNavURL, Title: "oldest"},
		{Seq: 2, At: testNow - 1000, Kind: wire.ActivityAction, Type: wire.ActionNavURL, Title: "newest"},
	}); err != nil {
		t.Fatalf("PushActivity: %v", err)
	}
	if _, err := f.store.PushActivity(ctx, two.BrowserID, []wire.ActivityEntry{
		{Seq: 1, At: testNow - 2000, Kind: wire.ActivityAction, Type: wire.ActionNavURL, Title: "middle"},
	}); err != nil {
		t.Fatalf("PushActivity: %v", err)
	}

	snap := f.openUIStream("wizard").snapshot()
	var order []string
	for _, e := range snap.Feed {
		order = append(order, e.Title)
	}
	if strings.Join(order, ",") != "newest,middle,oldest" {
		t.Fatalf("the merged feed is %v, want newest first across both browsers", order)
	}
}

func TestTheDashboardStreamShowsARunningSessionAndItsActionCount(t *testing.T) {
	f := newLive(t, fastUITimings)
	mine := f.enrol("wizard", "wizard-mbp Chrome")
	f.markLive(mine, "wizard")
	ctx := context.Background()

	sess, err := f.store.CreateSession(ctx, store.CreateSessionInput{
		Owner: "wizard", BrowserID: mine.BrowserID, OSUser: "wizard", GroupColor: "cyan",
	})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	if _, err := f.store.PushActivity(ctx, mine.BrowserID, []wire.ActivityEntry{
		{Seq: 1, At: testNow, Kind: wire.ActivityAction, Type: wire.ActionInputClick, SessionID: sess.SessionID},
		{Seq: 2, At: testNow, Kind: wire.ActivityEnumeration, Type: wire.ActionTabList, SessionID: sess.SessionID},
		{Seq: 3, At: testNow, Kind: wire.ActivityAction, Type: wire.ActionReadText, SessionID: "s_someoneelse"},
	}); err != nil {
		t.Fatalf("PushActivity: %v", err)
	}

	snap := f.openUIStream("wizard").snapshot()
	if len(snap.Sessions) != 1 {
		t.Fatalf("%d sessions, want 1", len(snap.Sessions))
	}
	got := snap.Sessions[0]
	if got.SessionID != sess.SessionID || got.BrowserLabel != "wizard-mbp Chrome" || !got.BrowserLive {
		t.Fatalf("the session came through as %+v", got)
	}
	if got.Actions != 2 {
		t.Fatalf("the session counted %d actions, want the 2 that carry its id", got.Actions)
	}
	if got.OSUser != "wizard" || got.GroupColor != "cyan" {
		t.Fatalf("the session lost its identifying detail: %+v", got)
	}
}

func TestTheDashboardStreamHeartbeatsWhileIdle(t *testing.T) {
	// Without this the response sits silent for as long as nothing happens,
	// and Cloudflare closes an idle stream long before that.
	timings := fastUITimings
	timings.UIPoll = time.Hour
	timings.UIHeartbeat = 30 * time.Millisecond
	f := newLive(t, timings)
	f.enrol("wizard", "wizard-mbp Chrome")

	s := f.openUIStream("wizard")
	s.snapshot()
	for i := 0; i < 3; i++ {
		if fr := s.next(); fr.event != uiEventHeartbeat {
			t.Fatalf("frame %d is %s, want a heartbeat", i, fr.event)
		}
	}
}

func TestTheDashboardStreamSetsTheHeadersThatStopBuffering(t *testing.T) {
	f := newLive(t, fastUITimings)
	f.enrol("wizard", "wizard-mbp Chrome")
	s := f.openUIStream("wizard")
	want := map[string]string{
		"Content-Type":      "text/event-stream; charset=utf-8",
		"Cache-Control":     "no-cache, no-transform",
		"X-Accel-Buffering": "no",
	}
	for header, value := range want {
		if got := s.resp.Header.Get(header); got != value {
			t.Fatalf("%s is %q, want %q", header, got, value)
		}
	}
}
