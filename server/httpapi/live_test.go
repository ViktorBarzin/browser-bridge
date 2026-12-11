package httpapi

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ViktorBarzin/browser-bridge/internal/wire"
	"github.com/ViktorBarzin/browser-bridge/server/auth"
	"github.com/ViktorBarzin/browser-bridge/server/store"
	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"
)

// The action lifecycle needs a real server rather than a ResponseRecorder: a
// recorder buffers everything until the handler returns, and the handler
// under test here never returns while the stream is open.

// fastTimings runs the stream's four loops at a speed a test can wait for.
// The protocol's own numbers are 15s, 5s, 10s and 30s.
var fastTimings = StreamTimings{
	Heartbeat:    40 * time.Millisecond,
	Resend:       40 * time.Millisecond,
	Sweep:        40 * time.Millisecond,
	Liveness:     40 * time.Millisecond,
	PollBackstop: 20 * time.Millisecond,
}

type live struct {
	t      *testing.T
	srv    *Server
	store  *store.Store
	mr     *miniredis.Miniredis
	http   *httptest.Server
	client *redis.Client
	now    atomic.Int64
}

// rdb is the Redis client behind the store, for the tests that corrupt a
// record on purpose.
func (f *live) rdb() *redis.Client { return f.client }

func newLive(t *testing.T, timings StreamTimings) *live {
	t.Helper()
	f := &live{t: t}
	f.now.Store(testNow)

	mr := miniredis.RunT(t)
	mr.SetTime(time.UnixMilli(testNow))
	rdb := redis.NewClient(&redis.Options{Addr: mr.Addr()})
	t.Cleanup(func() { _ = rdb.Close() })

	st, err := store.New(rdb, store.WithClock(func() int64 { return f.now.Load() }))
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	a, err := auth.New(st, auth.Config{IngressSecret: ingressSecret, AdminGroup: adminGroup, ProvisionToken: provisionToken})
	if err != nil {
		t.Fatalf("auth.New: %v", err)
	}
	crxDir := t.TempDir()
	_ = os.WriteFile(filepath.Join(crxDir, CRXFileName), []byte("Cr24"), 0o644)

	srv, err := New(Config{
		Store: st, Auth: a,
		BaseURL: "https://browser-bridge.viktorbarzin.me", Version: "0.1.0",
		CRXDir: crxDir, ExtensionID: extensionID,
		Timings: timings,
		Clock:   func() int64 { return f.now.Load() },
	})
	if err != nil {
		t.Fatalf("httpapi.New: %v", err)
	}
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)

	f.srv, f.store, f.mr, f.http, f.client = srv, st, mr, ts, rdb
	return f
}

// advance moves the server's clock and miniredis's together, then expires
// whatever that made stale.
func (f *live) advance(d time.Duration) {
	at := f.now.Load() + d.Milliseconds()
	f.now.Store(at)
	f.mr.SetTime(time.UnixMilli(at))
	f.mr.FastForward(d)
}

func (f *live) enrol(owner, label string) *store.Enrolment {
	f.t.Helper()
	e, err := f.store.EnrolBrowser(context.Background(), store.EnrolInput{Owner: owner, Label: label})
	if err != nil {
		f.t.Fatalf("EnrolBrowser: %v", err)
	}
	return e
}

func (f *live) token(osUser string) string {
	f.t.Helper()
	tok, err := f.store.MintCLIToken(context.Background(), osUser, osUser)
	if err != nil {
		f.t.Fatalf("MintCLIToken: %v", err)
	}
	return tok
}

// markLive writes the liveness key without opening a stream, for the tests
// that only need intake to believe a browser is there.
func (f *live) markLive(e *store.Enrolment, owner string) {
	f.t.Helper()
	if _, err := f.store.TouchLiveness(context.Background(), e.BrowserID, owner, "test-nonce", "0.1.0"); err != nil {
		f.t.Fatalf("TouchLiveness: %v", err)
	}
}

// --- HTTP helpers ------------------------------------------------------------

type reply struct {
	status int
	body   []byte
	header http.Header
}

func (r reply) code() wire.ErrorCode {
	var env wire.ErrorEnvelope
	if json.Unmarshal(r.body, &env) != nil || env.Error == nil {
		return ""
	}
	return env.Error.Code
}

func (r reply) into(t *testing.T, v interface{}) {
	t.Helper()
	if err := json.Unmarshal(r.body, v); err != nil {
		t.Fatalf("decoding %s: %v", r.body, err)
	}
}

func (f *live) call(req *http.Request) reply {
	f.t.Helper()
	resp, err := f.http.Client().Do(req)
	if err != nil {
		f.t.Fatalf("%s %s: %v", req.Method, req.URL.Path, err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	return reply{status: resp.StatusCode, body: body, header: resp.Header}
}

func (f *live) request(method, path, body string) *http.Request {
	f.t.Helper()
	var r *http.Request
	var err error
	if body == "" {
		r, err = http.NewRequest(method, f.http.URL+path, nil)
	} else {
		r, err = http.NewRequest(method, f.http.URL+path, strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
	}
	if err != nil {
		f.t.Fatalf("building %s %s: %v", method, path, err)
	}
	return r
}

func (f *live) cliReq(token, method, path, body string) *http.Request {
	r := f.request(method, path, body)
	r.Header.Set("Authorization", "Bearer "+token)
	return r
}

func (f *live) cli(token, method, path, body string) reply {
	return f.call(f.cliReq(token, method, path, body))
}

func (f *live) uiRequest(method, path, body, user string) *http.Request {
	r := f.request(method, path, body)
	r.Header.Set(wire.HeaderIngress, ingressSecret)
	r.Header.Set(wire.HeaderAuthentikUser, user)
	return r
}

func (f *live) browserReq(e *store.Enrolment, method, path, body string) *http.Request {
	r := f.request(method, path, body)
	r.Header.Set(wire.HeaderBrowserID, e.BrowserID)
	r.Header.Set(wire.HeaderBrowserKey, e.BrowserKey)
	return r
}

func (f *live) browser(e *store.Enrolment, method, path, body string) reply {
	return f.call(f.browserReq(e, method, path, body))
}

// --- the SSE reader ----------------------------------------------------------

type sseFrame struct {
	id    string
	event string
	data  []byte
}

func (fr sseFrame) into(t *testing.T, v interface{}) {
	t.Helper()
	if err := json.Unmarshal(fr.data, v); err != nil {
		t.Fatalf("decoding a %s frame %s: %v", fr.event, fr.data, err)
	}
}

type stream struct {
	t      *testing.T
	resp   *http.Response
	frames chan sseFrame
	errs   chan error
	cancel context.CancelFunc
}

// openStream holds a real SSE request open and parses frames off it in the
// background.
func (f *live) openStream(e *store.Enrolment, lastEventID string) *stream {
	f.t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, f.http.URL+wire.RoutePrefix+"/stream", nil)
	if err != nil {
		cancel()
		f.t.Fatalf("building the stream request: %v", err)
	}
	req.Header.Set(wire.HeaderBrowserID, e.BrowserID)
	req.Header.Set(wire.HeaderBrowserKey, e.BrowserKey)
	req.Header.Set("Accept", "text/event-stream")
	if lastEventID != "" {
		req.Header.Set("Last-Event-ID", lastEventID)
	}
	resp, err := f.http.Client().Do(req)
	if err != nil {
		cancel()
		f.t.Fatalf("opening the stream: %v", err)
	}
	s := &stream{t: f.t, resp: resp, frames: make(chan sseFrame, 64), errs: make(chan error, 1), cancel: cancel}
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		cancel()
		f.t.Fatalf("the stream answered %d: %s", resp.StatusCode, body)
	}
	go s.read()
	f.t.Cleanup(s.close)
	return s
}

func (s *stream) read() {
	defer close(s.frames)
	sc := bufio.NewScanner(s.resp.Body)
	sc.Buffer(make([]byte, 0, 64<<10), 4<<20)
	var cur sseFrame
	var data bytes.Buffer
	for sc.Scan() {
		line := sc.Text()
		switch {
		case line == "":
			if cur.event == "" && data.Len() > 0 {
				s.errs <- fmt.Errorf("a frame arrived with data and no event name: %q", data.String())
				return
			}
			if cur.event != "" {
				cur.data = append([]byte(nil), data.Bytes()...)
				s.frames <- cur
			}
			cur, data = sseFrame{}, bytes.Buffer{}
		case strings.HasPrefix(line, "id: "):
			cur.id = strings.TrimPrefix(line, "id: ")
		case strings.HasPrefix(line, "event: "):
			cur.event = strings.TrimPrefix(line, "event: ")
		case strings.HasPrefix(line, "data: "):
			data.WriteString(strings.TrimPrefix(line, "data: "))
		case strings.HasPrefix(line, ":"):
			// a comment
		default:
			s.errs <- fmt.Errorf("unparsable stream line %q", line)
			return
		}
	}
}

// next waits for one frame.
func (s *stream) next() sseFrame {
	s.t.Helper()
	select {
	case err := <-s.errs:
		s.t.Fatalf("reading the stream: %v", err)
	case fr, ok := <-s.frames:
		if !ok {
			s.t.Fatal("the stream closed while a frame was expected")
		}
		return fr
	case <-time.After(5 * time.Second):
		s.t.Fatal("no frame arrived within 5 seconds")
	}
	return sseFrame{}
}

// expect waits for the next frame of one event name, skipping heartbeats.
func (s *stream) expect(event wire.EventName) sseFrame {
	s.t.Helper()
	for i := 0; i < 200; i++ {
		fr := s.next()
		if fr.event == string(event) {
			return fr
		}
		if fr.event == string(wire.EventHeartbeat) {
			continue
		}
		s.t.Fatalf("expected a %s frame, got %s: %s", event, fr.event, fr.data)
	}
	s.t.Fatalf("no %s frame in 200 frames", event)
	return sseFrame{}
}

// quiet reports that no frame other than a heartbeat arrives within d.
func (s *stream) quiet(d time.Duration) {
	s.t.Helper()
	deadline := time.After(d)
	for {
		select {
		case fr, ok := <-s.frames:
			if !ok {
				return
			}
			if fr.event != string(wire.EventHeartbeat) {
				s.t.Fatalf("expected quiet, got a %s frame: %s", fr.event, fr.data)
			}
		case <-deadline:
			return
		}
	}
}

func (s *stream) close() {
	s.cancel()
	s.resp.Body.Close()
}

// --- the stream's own contract ----------------------------------------------

func TestTheStreamOpensWithReadyThenSettings(t *testing.T) {
	f := newLive(t, fastTimings)
	e := f.enrol("wizard", "wizard-mbp Chrome")
	s := f.openStream(e, "")

	fr := s.next()
	if fr.event != string(wire.EventReady) {
		t.Fatalf("the first frame is %s, want ready", fr.event)
	}
	var ready wire.ReadyFrame
	fr.into(t, &ready)
	if ready.V != wire.Version || ready.Seq != 1 {
		t.Fatalf("ready carries v=%d seq=%d", ready.V, ready.Seq)
	}
	if ready.BrowserID != e.BrowserID {
		t.Fatalf("ready names browser %s, want %s", ready.BrowserID, e.BrowserID)
	}
	if ready.HeartbeatMs != wire.HeartbeatMs {
		t.Fatalf("ready advertises a %d ms heartbeat, want %d", ready.HeartbeatMs, wire.HeartbeatMs)
	}
	if ready.ReplayCount != 0 || ready.StopEpoch != 0 {
		t.Fatalf("ready on a fresh browser says replay=%d stopEpoch=%d", ready.ReplayCount, ready.StopEpoch)
	}
	if ready.EnrolmentExpiresAt != testNow+wire.EnrolmentTTLMs {
		t.Fatalf("ready says the enrolment expires at %d, want %d", ready.EnrolmentExpiresAt, testNow+wire.EnrolmentTTLMs)
	}
	if fr.id != fmt.Sprintf("%s.1", strings.Split(fr.id, ".")[0]) {
		t.Fatalf("the id line is %q, want <epoch>.1", fr.id)
	}

	fr = s.expect(wire.EventSettings)
	var settings wire.SettingsFrame
	fr.into(t, &settings)
	if settings.Seq != 2 || !settings.Settings.CursorOverlay || settings.Label != "wizard-mbp Chrome" {
		t.Fatalf("the settings frame is %+v", settings)
	}
	if settings.Version < 1 {
		t.Fatalf("the settings frame carries version %d, which a replay check cannot use", settings.Version)
	}
}

func TestTheStreamHeadersStopIntermediaryBuffering(t *testing.T) {
	f := newLive(t, fastTimings)
	e := f.enrol("wizard", "laptop")
	s := f.openStream(e, "")
	s.next()

	want := map[string]string{
		"Content-Type":      "text/event-stream; charset=utf-8",
		"Cache-Control":     "no-cache, no-transform",
		"X-Accel-Buffering": "no",
	}
	for name, value := range want {
		if got := s.resp.Header.Get(name); got != value {
			t.Errorf("%s is %q, want %q", name, got, value)
		}
	}
}

func TestTheStreamHeartbeatsOnItsOwn(t *testing.T) {
	f := newLive(t, fastTimings)
	e := f.enrol("wizard", "laptop")
	s := f.openStream(e, "")
	s.next()
	s.expect(wire.EventSettings)

	last := 0
	for i := 0; i < 3; i++ {
		var hb wire.HeartbeatFrame
		s.expect(wire.EventHeartbeat).into(t, &hb)
		if hb.V != wire.Version || hb.Seq <= last {
			t.Fatalf("heartbeat %d is %+v, seq must climb", i, hb)
		}
		if hb.ServerTime != testNow {
			t.Fatalf("heartbeat carries serverTime %d, want the server clock %d", hb.ServerTime, testNow)
		}
		last = hb.Seq
	}
}

func TestAnOpenStreamKeepsTheLivenessKeyFresh(t *testing.T) {
	f := newLive(t, fastTimings)
	e := f.enrol("wizard", "laptop")
	s := f.openStream(e, "")
	s.next()

	waitFor(t, time.Second, func() bool {
		live, _, _ := f.store.Live(context.Background(), e.BrowserID)
		return live
	})
	if ttl := f.mr.TTL(store.LiveKey(e.BrowserID)); ttl != time.Duration(wire.LivenessTTLMs)*time.Millisecond {
		t.Fatalf("the liveness TTL is %v, want 90s", ttl)
	}

	s.close()
	waitFor(t, 2*time.Second, func() bool {
		live, _, _ := f.store.Live(context.Background(), e.BrowserID)
		return !live
	})
}

func TestASecondStreamSupersedesTheFirst(t *testing.T) {
	f := newLive(t, fastTimings)
	e := f.enrol("wizard", "laptop")
	first := f.openStream(e, "")
	first.next()
	first.expect(wire.EventSettings)

	second := f.openStream(e, "")
	second.next()

	var ctl wire.ControlFrame
	first.expect(wire.EventControl).into(t, &ctl)
	if ctl.Op != wire.OpSuperseded {
		t.Fatalf("the first stream was told %q, want superseded", ctl.Op)
	}
	if _, ok := <-first.frames; ok {
		t.Fatal("the superseded stream stayed open, so every action would go out twice")
	}

	// The winner still owns the liveness key.
	waitFor(t, time.Second, func() bool {
		live, _, _ := f.store.Live(context.Background(), e.BrowserID)
		return live
	})
}

func TestAStopReachesAnOpenStreamAsAControlFrame(t *testing.T) {
	f := newLive(t, fastTimings)
	e := f.enrol("wizard", "laptop")
	token := f.token("wizard")
	s := f.openStream(e, "")
	s.next()
	s.expect(wire.EventSettings)

	got := f.cli(token, http.MethodPost, wire.RoutePrefix+"/control/stop", `{"browserId":"`+e.BrowserID+`"}`)
	if got.status != http.StatusOK {
		t.Fatalf("stop answered %d: %s", got.status, got.body)
	}
	var out wire.StopResponse
	got.into(t, &out)
	if out.StopEpoch != 1 || !out.BrowserLive {
		t.Fatalf("stop reported %+v", out)
	}

	var ctl wire.ControlFrame
	s.expect(wire.EventControl).into(t, &ctl)
	if ctl.Op != wire.OpStop || ctl.StopEpoch != 1 {
		t.Fatalf("the control frame is %+v, want a stop at epoch 1", ctl)
	}
}

func waitFor(t *testing.T, d time.Duration, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(d)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("the condition did not hold within %v", d)
}

// --- revocation cuts the open stream ----------------------------------------

// closedWithin reports whether the stream's body ended within d, draining
// whatever frames arrive first and naming them if it did not.
func (s *stream) closedWithin(d time.Duration) (bool, map[string]int) {
	s.t.Helper()
	seen := map[string]int{}
	deadline := time.After(d)
	for {
		select {
		case fr, ok := <-s.frames:
			if !ok {
				return true, seen
			}
			seen[fr.event]++
		case <-deadline:
			return false, seen
		}
	}
}

func TestRevokingABrowserClosesTheStreamItIsDriving(t *testing.T) {
	// Before the fix this stream stayed open: the liveness tick logged the
	// revoked error, wrote an in-stream error frame and looped, so the
	// resend timer went on handing the extension the same queued action
	// every ResendMs and the debugger stayed attached to the human's tabs
	// after they pressed Revoke.
	f := newLive(t, fastTimings)
	e := f.enrol("wizard", "laptop")
	token := f.token("wizard")
	s := f.openStream(e, "")
	s.expect(wire.EventReady)
	s.expect(wire.EventSettings)

	f.awaitLive(e.BrowserID)
	create := f.enqueue(token, `{"type":"nav.url"}`)
	s.expect(wire.EventAction)

	got := f.call(f.uiRequest(http.MethodDelete, wire.UIPrefix+"/browsers/"+e.BrowserID, "", "wizard"))
	if got.status != http.StatusOK {
		t.Fatalf("revoke answered %d: %s", got.status, got.body)
	}

	closed, seen := s.closedWithin(2 * time.Second)
	if !closed {
		t.Fatalf("the stream was still open 2s after the revoke, frames since: %v", seen)
	}
	if seen[string(wire.EventAction)] > 0 {
		t.Fatalf("the revoked browser was sent %d more action frame(s)", seen[string(wire.EventAction)])
	}

	// And the action the agent was owed is answered rather than left to time
	// out, because the browser it was queued for can no longer run it.
	act, err := f.store.GetAction(context.Background(), create.ActionID)
	if err != nil {
		t.Fatalf("GetAction: %v", err)
	}
	if !act.State.Terminal() {
		t.Fatalf("the queued action is still %q after the revoke", act.State)
	}
}

func TestAnExpiredEnrolmentAlsoClosesItsStream(t *testing.T) {
	// The backstop on the liveness tick, for the case no handler saw: the
	// enrolment aged out of Redis under an open stream.
	f := newLive(t, fastTimings)
	e := f.enrol("wizard", "laptop")
	s := f.openStream(e, "")
	s.expect(wire.EventReady)
	s.expect(wire.EventSettings)

	f.mr.Del(store.BrowserKey(e.BrowserID))

	if closed, seen := s.closedWithin(2 * time.Second); !closed {
		t.Fatalf("the stream outlived its own enrolment record, frames since: %v", seen)
	}
}
