package httpapi

import (
	"context"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/ViktorBarzin/browser-bridge/internal/wire"
	"github.com/ViktorBarzin/browser-bridge/server/auth"
	"github.com/ViktorBarzin/browser-bridge/server/httpx"
	"github.com/ViktorBarzin/browser-bridge/server/sse"
	"github.com/ViktorBarzin/browser-bridge/server/store"
)

// GET /v1/stream, the one long-lived response in the system. Section 6 of
// docs/protocol.md is the frame grammar and section 7 is what a reconnect
// replays.
//
// Four timers run while a stream is open and each of them earns its place.
// The heartbeat is what an idle extension measures liveness by, and it is
// also what keeps the response inside Cloudflare's idle timeout. The liveness
// refresh is the only thing that makes a browser count as connected. The
// sweep is what stops a reconnecting extension being handed a stale
// navigation. The resend is what recovers an action whose result upload died.

// streamSweepMs is how often an open stream sweeps its browser's active
// index for zombies, on top of the sweep every reconnect runs.
const streamSweepMs = 10000

// defaultPollBackstop is how often a long poll re-reads an action it is
// waiting on. Every path that settles an action wakes its waiters directly,
// so this only covers a write this process did not make.
const defaultPollBackstop = 500 * time.Millisecond

// StreamTimings sets the four loops and the poll backstop. The zero value
// means the protocol's own numbers; tests turn them down.
type StreamTimings struct {
	Heartbeat    time.Duration
	Resend       time.Duration
	Sweep        time.Duration
	Liveness     time.Duration
	PollBackstop time.Duration
	// UIPoll and UIHeartbeat belong to the dashboard stream in uistream.go,
	// which reads the same struct so one Config field sets every cadence in
	// the server.
	UIPoll      time.Duration
	UIHeartbeat time.Duration
}

func (t StreamTimings) withDefaults() StreamTimings {
	if t.Heartbeat <= 0 {
		t.Heartbeat = wire.HeartbeatMs * time.Millisecond
	}
	if t.Resend <= 0 {
		t.Resend = wire.ResendMs * time.Millisecond
	}
	if t.Sweep <= 0 {
		t.Sweep = streamSweepMs * time.Millisecond
	}
	if t.Liveness <= 0 {
		t.Liveness = wire.LivenessRefreshMs * time.Millisecond
	}
	if t.PollBackstop <= 0 {
		t.PollBackstop = defaultPollBackstop
	}
	if t.UIPoll <= 0 {
		t.UIPoll = defaultUIPoll
	}
	if t.UIHeartbeat <= 0 {
		t.UIHeartbeat = defaultUIHeartbeat
	}
	return t
}

// streamConn is one open stream. The seq counter, the sent map and the label
// cache belong to the goroutine running the loop; the channels are how every
// other goroutine reaches it.
type streamConn struct {
	browserID string
	// epoch is this stream's half of the id line. It is allocated per stream
	// from a counter seeded at server start, which is what lets a returned
	// Last-Event-ID be matched to the exact stream that wrote it.
	epoch int64
	enc   *sse.Writer

	seq int
	// sentAt is real time, not the server's stamping clock: the resend
	// window is a schedule, and a schedule that reads a frozen clock never
	// fires.
	sentAt map[string]time.Time
	labels map[string]string

	ctrl     chan wire.ControlFrame
	cancels  chan wire.CancelFrame
	wakeCh   chan struct{}
	settings chan struct{}
	done     chan struct{}
	once     sync.Once
}

func newStreamConn(browserID string, epoch int64, enc *sse.Writer) *streamConn {
	return &streamConn{
		browserID: browserID,
		epoch:     epoch,
		enc:       enc,
		sentAt:    make(map[string]time.Time),
		labels:    make(map[string]string),
		ctrl:      make(chan wire.ControlFrame, 8),
		cancels:   make(chan wire.CancelFrame, 16),
		wakeCh:    make(chan struct{}, 1),
		settings:  make(chan struct{}, 1),
		done:      make(chan struct{}),
	}
}

// send writes one frame, stamping the next seq and the id line. The frame
// argument is a union of the seven types in internal/wire, which is why it is
// not a narrower type here; the caller builds the right one and fills v and
// seq from the number this hands it.
func (c *streamConn) send(event wire.EventName, build func(seq int) interface{}) error {
	c.seq++
	id := wire.EventID{StreamEpoch: c.epoch, Seq: c.seq}
	return c.enc.Send(id.String(), string(event), build(c.seq))
}

func (c *streamConn) wake() {
	select {
	case c.wakeCh <- struct{}{}:
	default:
	}
}

func (c *streamConn) wakeSettings() {
	select {
	case c.settings <- struct{}{}:
	default:
	}
}

func (c *streamConn) sendControl(frame wire.ControlFrame) bool {
	select {
	case c.ctrl <- frame:
		return true
	case <-c.done:
		return false
	default:
		return false
	}
}

// supersede tells an older stream that a new one took its browserId. If it
// cannot even take the frame it is dropped outright, because two live streams
// would double-deliver every action.
func (c *streamConn) sendCancel(frame wire.CancelFrame) {
	select {
	case c.cancels <- frame:
	case <-c.done:
	default:
		// The stream is not draining. The next sweep or reconnect sends the
		// cancel again, and the extension deduplicates by actionId anyway.
	}
}

func (c *streamConn) supersede() {
	if !c.sendControl(wire.ControlFrame{Op: wire.OpSuperseded, Reason: "another stream took over this browser"}) {
		c.close()
	}
}

func (c *streamConn) close() { c.once.Do(func() { close(c.done) }) }

// handleStream holds the extension's stream open. Errors before the stream
// opens come from the browser credential middleware: 401, 403 revoked, 404
// no_browser.
func (s *Server) handleStream(w http.ResponseWriter, r *http.Request) {
	id := auth.MustFrom(r.Context())
	br := id.Browser

	enc, err := sse.NewWriter(w)
	if err != nil {
		httpx.WriteError(w, wire.CodeInternal, "this server cannot stream", "")
		return
	}
	sse.SetHeaders(w.Header())
	w.WriteHeader(http.StatusOK)

	conn := newStreamConn(br.BrowserID, s.nextStreamEpoch(), enc)
	if prev := s.hub.register(conn); prev != nil {
		prev.supersede()
	}
	defer s.hub.unregister(conn)

	s.runStream(r.Context(), conn, br, r.Header.Get("Last-Event-ID"), r.Header.Get(wire.HeaderExtensionVersion))
}

func (s *Server) runStream(ctx context.Context, c *streamConn, br *store.BrowserRecord, lastEventID, extVersion string) {
	nonce, err := store.NewSessionID()
	if err != nil {
		slog.Error("browser-bridge: cannot mint a stream nonce", "err", err)
		return
	}
	if _, err := s.store.TouchLiveness(ctx, c.browserID, br.Owner, nonce, extVersion); err != nil {
		// A revoked or deleted enrolment between the credential check and
		// here. Say so and stop, rather than holding a stream nothing owns.
		slog.Warn("browser-bridge: stream could not claim liveness", "browser", c.browserID, "err", err)
		_ = c.send(wire.EventError, func(seq int) interface{} {
			return wire.ErrorFrame{V: wire.Version, Seq: seq, Code: store.ErrorCode(err), Message: err.Error()}
		})
		return
	}
	defer func() {
		// The request context is already cancelled by the time a disconnect
		// gets here, so the release needs one of its own. DropLiveness only
		// clears the key while it still holds this stream's nonce, so a
		// superseded stream cannot blank its successor's.
		releaseCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		if err := s.store.DropLiveness(releaseCtx, c.browserID, nonce); err != nil {
			slog.Warn("browser-bridge: could not release liveness", "browser", c.browserID, "err", err)
		}
	}()

	// An extension that connects has come back from any local stop, so the
	// browser stops counting as stopped. The read and the write are one
	// script, so a stop landing right now is not swallowed.
	stopEpoch, err := s.store.MarkResumed(ctx, c.browserID)
	if err != nil {
		slog.Warn("browser-bridge: could not record the reconnect", "browser", c.browserID, "err", err)
		stopEpoch = br.StopEpoch
	}

	// The sweep runs before ready so the replay count is the post-sweep
	// number. Section 7.2 lists it after, but ready has to say how many
	// action frames actually follow.
	expired, err := s.store.SweepExpired(ctx, c.browserID)
	if err != nil {
		slog.Warn("browser-bridge: reconnect sweep failed", "browser", c.browserID, "err", err)
	}
	pending, err := s.store.IndexMembers(ctx, c.browserID)
	if err != nil {
		slog.Warn("browser-bridge: could not read the active index", "browser", c.browserID, "err", err)
	}
	enrolExpiry, err := s.store.EnrolmentExpiry(ctx, c.browserID)
	if err != nil {
		slog.Warn("browser-bridge: could not read the enrolment expiry", "browser", c.browserID, "err", err)
	}

	if err := c.send(wire.EventReady, func(seq int) interface{} {
		return wire.ReadyFrame{
			V: wire.Version, Seq: seq,
			BrowserID: c.browserID, ServerTime: s.now(), ServerVersion: s.cfg.Version,
			HeartbeatMs: wire.HeartbeatMs, StopEpoch: stopEpoch,
			ReplayCount: len(pending), EnrolmentExpiresAt: enrolExpiry,
		}
	}); err != nil {
		return
	}
	slog.Info("browser-bridge: stream open",
		"browser", c.browserID, "owner", br.Owner, "epoch", c.epoch,
		"replay", len(pending), "stopEpoch", stopEpoch, "lastEventId", lastEventID)

	// Log the close too, with how long it lasted and why the context ended.
	// Without this, a browser that goes quiet leaves no trace at all: a
	// seventeen minute outage on 2026-09-21 could only be seen as a gap
	// between two "stream open" lines, which says nothing about whether the
	// client hung up, the laptop slept, or the server dropped it.
	openedAt := time.Now()
	defer func() {
		slog.Info("browser-bridge: stream closed",
			"browser", c.browserID, "owner", br.Owner, "epoch", c.epoch,
			"heldMs", time.Since(openedAt).Milliseconds(), "cause", context.Cause(ctx))
	}()

	if err := s.sendSettings(ctx, c, lastEventID); err != nil {
		return
	}
	// The replayed actions, oldest first, then a cancel for each one the
	// sweep just took out.
	if err := s.deliverPass(ctx, c); err != nil {
		return
	}
	if err := s.sendCancels(c, expired, wire.ReasonExpired); err != nil {
		return
	}

	timings := s.timings
	heartbeat := time.NewTicker(timings.Heartbeat)
	defer heartbeat.Stop()
	resend := time.NewTicker(timings.Resend)
	defer resend.Stop()
	sweep := time.NewTicker(timings.Sweep)
	defer sweep.Stop()
	liveness := time.NewTicker(timings.Liveness)
	defer liveness.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-c.done:
			return

		case frame := <-c.ctrl:
			if err := c.send(wire.EventControl, func(seq int) interface{} {
				frame.V, frame.Seq = wire.Version, seq
				return frame
			}); err != nil {
				return
			}
			if frame.Op == wire.OpSuperseded {
				return
			}

		case frame := <-c.cancels:
			delete(c.sentAt, frame.ActionID)
			if err := c.send(wire.EventCancel, func(seq int) interface{} {
				frame.V, frame.Seq = wire.Version, seq
				return frame
			}); err != nil {
				return
			}

		case <-c.wakeCh:
			if err := s.deliverPass(ctx, c); err != nil {
				return
			}

		case <-resend.C:
			if err := s.deliverPass(ctx, c); err != nil {
				return
			}

		case <-c.settings:
			if err := s.sendSettings(ctx, c, ""); err != nil {
				return
			}

		case <-sweep.C:
			gone, err := s.store.SweepExpired(ctx, c.browserID)
			if err != nil {
				if err := s.sendStoreError(c, err); err != nil {
					return
				}
				continue
			}
			s.hub.settled(gone...)
			if err := s.sendCancels(c, gone, wire.ReasonExpired); err != nil {
				return
			}

		case <-heartbeat.C:
			depth, err := s.store.QueueDepth(ctx, c.browserID)
			if err != nil {
				depth = 0
			}
			if err := c.send(wire.EventHeartbeat, func(seq int) interface{} {
				return wire.HeartbeatFrame{V: wire.Version, Seq: seq, ServerTime: s.now(), QueueDepth: depth}
			}); err != nil {
				return
			}

		case <-liveness.C:
			if _, err := s.store.TouchLiveness(ctx, c.browserID, br.Owner, nonce, extVersion); err != nil {
				slog.Warn("browser-bridge: liveness refresh failed", "browser", c.browserID, "err", err)
				_ = s.sendStoreError(c, err)
				if store.IsGone(err) {
					// The enrolment was revoked or has expired. A Redis blip
					// is worth riding out on an open stream; this is not.
					// Looping here leaves the extension attached to the
					// human's tabs and running everything the resend timer
					// hands it, which is exactly what Revoke was pressed to
					// stop. handleRevokeBrowser closes the stream directly,
					// so this is the backstop for an expiry and for a revoke
					// that landed on another replica.
					slog.Info("browser-bridge: closing the stream, the enrolment is gone",
						"browser", c.browserID)
					return
				}
				continue
			}
		}
	}
}

// sendSettings writes the settings frame, unless a returned Last-Event-ID
// proves this extension already has this version.
func (s *Server) sendSettings(ctx context.Context, c *streamConn, lastEventID string) error {
	rec, err := s.store.GetBrowser(ctx, c.browserID)
	if err != nil {
		return s.sendStoreError(c, err)
	}
	if lastEventID != "" {
		if last, perr := wire.ParseEventID(lastEventID); perr == nil &&
			s.hub.settingsDelivered(c.browserID, last, rec.SettingsVersion) {
			return nil
		}
	}
	if err := c.send(wire.EventSettings, func(seq int) interface{} {
		return wire.SettingsFrame{
			V: wire.Version, Seq: seq,
			Settings: rec.Settings, Label: rec.Label, Version: rec.SettingsVersion,
		}
	}); err != nil {
		return err
	}
	s.hub.rememberSettings(c.browserID, settingsMemo{epoch: c.epoch, seq: c.seq, version: rec.SettingsVersion})
	return nil
}

// deliverPass sends every action the browser still owes work on: the ones
// that have never gone out, and the ones sent more than ResendMs ago with no
// result yet. One pass covers the reconnect replay and the periodic resend,
// so the two cannot drift apart.
func (s *Server) deliverPass(ctx context.Context, c *streamConn) error {
	ids, err := s.store.IndexMembers(ctx, c.browserID)
	if err != nil {
		return s.sendStoreError(c, err)
	}
	if len(ids) == 0 {
		c.sentAt = make(map[string]time.Time)
		return nil
	}
	records, err := s.store.GetActions(ctx, ids)
	if err != nil {
		return s.sendStoreError(c, err)
	}

	live := make(map[string]struct{}, len(records))
	now := s.now()
	for _, rec := range records {
		live[rec.ActionID] = struct{}{}
		if !deliverable(rec.State) {
			continue
		}
		replay := rec.State != wire.StateQueued
		if replay {
			// Already out. Resend only once the window has passed, so a
			// pass triggered by a poke does not repeat everything.
			if sent, ok := c.sentAt[rec.ActionID]; ok && time.Since(sent) < s.timings.Resend {
				continue
			}
		} else {
			// Marking it running as it goes out is what the protocol's
			// claim step is for, and it is what a poll reports.
			if _, err := s.store.ClaimAction(ctx, rec.ActionID, rec.Version, now, now); err != nil {
				if store.IsConflict(err) {
					// Something else moved the record under us. The next
					// pass reads it again.
					continue
				}
				if err := s.sendStoreError(c, err); err != nil {
					return err
				}
				continue
			}
		}
		frame := wire.ActionFrame{
			V: wire.Version, ActionID: rec.ActionID, SessionID: rec.SessionID,
			Type: rec.Type, Params: rec.ParamsJSON, Tab: rec.Tab,
			CreatedAt: rec.CreatedAt, TimeoutMs: rec.TimeoutMs, ExpiresAt: rec.ExpiresAt,
			Lane: rec.Lane, Replay: replay, AgentLabel: s.agentLabel(ctx, c, rec),
		}
		if err := c.send(wire.EventAction, func(seq int) interface{} {
			frame.Seq = seq
			return frame
		}); err != nil {
			return err
		}
		c.sentAt[rec.ActionID] = time.Now()
	}
	// Forget what has left the index, so the map cannot grow with the
	// lifetime of the stream.
	for id := range c.sentAt {
		if _, ok := live[id]; !ok {
			delete(c.sentAt, id)
		}
	}
	return nil
}

// deliverable says whether an action may go out on the stream.
//
// Approval is automatic, so an action is created queued and this is true the
// moment it exists. If an approval gate is ever added, it becomes a state
// transition rather than a new code path: the action would be created in a
// pending state, this function would answer false for it, and the frame would
// simply never be written until the state moved. Withholding the frame is the
// enforcement. Sending a pending frame and trusting the extension not to act
// on it would leave the only backstop running after the side effect had
// already happened.
func deliverable(state wire.ActionState) bool {
	return state == wire.StateQueued || state == wire.StateRunning
}

func (s *Server) sendCancels(c *streamConn, ids []string, reason wire.CancelReason) error {
	for _, id := range ids {
		delete(c.sentAt, id)
		if err := c.send(wire.EventCancel, func(seq int) interface{} {
			return wire.CancelFrame{V: wire.Version, Seq: seq, ActionID: id, Reason: reason}
		}); err != nil {
			return err
		}
	}
	return nil
}

// sendStoreError puts a store failure on the stream and keeps the connection.
// Reconnecting will not fix Redis being down, and dropping the stream would
// make every browser look disconnected the moment the store hiccups.
func (s *Server) sendStoreError(c *streamConn, cause error) error {
	code := store.ErrorCode(cause)
	return c.send(wire.EventError, func(seq int) interface{} {
		return wire.ErrorFrame{V: wire.Version, Seq: seq, Code: code, Message: cause.Error()}
	})
}

// agentLabel names the session behind an action, for the popup feed and the
// tab overlay. Two agents sharing one browser have to be tellable apart, so
// the label carries the tail of the session id as well as the OS user.
func (s *Server) agentLabel(ctx context.Context, c *streamConn, rec *store.ActionRecord) string {
	if rec.SessionID == "" {
		return rec.Owner
	}
	if label, ok := c.labels[rec.SessionID]; ok {
		return label
	}
	who := rec.Owner
	if sess, err := s.store.GetSession(ctx, rec.SessionID); err == nil && sess.OSUser != "" {
		who = sess.OSUser
	}
	label := who + " " + shortID(rec.SessionID)
	c.labels[rec.SessionID] = label
	return label
}

// shortID is the tail of an id, which is enough to tell two sessions apart in
// a one line feed.
func shortID(id string) string {
	if i := strings.IndexByte(id, '_'); i >= 0 {
		id = id[i+1:]
	}
	if len(id) > 4 {
		id = id[len(id)-4:]
	}
	return id
}
