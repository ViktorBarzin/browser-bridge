package httpapi

import (
	"sync"

	"github.com/ViktorBarzin/browser-bridge/internal/wire"
)

// The hub is the in-process side of the action stream: which browser has a
// stream open right now, what the last settings frame told it, and who is
// waiting on an action to finish.
//
// All of it is process local and all of it is disposable. The authoritative
// answers live in Redis: the liveness key says whether a browser is
// connected, and the active index says what work is owed to it. The hub only
// makes the server react in milliseconds rather than on the next poll, so
// losing it on a restart costs latency and nothing else. That is also why the
// deployment is one replica.

type hub struct {
	mu       sync.Mutex
	streams  map[string]*streamConn
	waiters  map[string]map[chan struct{}]struct{}
	settings map[string]settingsMemo
}

// settingsMemo records the frame that last carried a browser's settings, so a
// reconnect can skip resending what the extension already has. The epoch is
// per stream, which is what makes the comparison against a returned
// Last-Event-ID exact rather than a guess about whose seq it was.
type settingsMemo struct {
	epoch   int64
	seq     int
	version int
}

func newHub() *hub {
	return &hub{
		streams:  make(map[string]*streamConn),
		waiters:  make(map[string]map[chan struct{}]struct{}),
		settings: make(map[string]settingsMemo),
	}
}

// register takes over a browser's stream slot and hands back whoever held it.
// Two live streams for one browserId would double-deliver every action, so
// the caller supersedes the one it gets back.
func (h *hub) register(c *streamConn) *streamConn {
	h.mu.Lock()
	defer h.mu.Unlock()
	prev := h.streams[c.browserID]
	h.streams[c.browserID] = c
	return prev
}

// unregister drops a stream, unless a newer one already replaced it.
func (h *hub) unregister(c *streamConn) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.streams[c.browserID] == c {
		delete(h.streams, c.browserID)
	}
}

func (h *hub) stream(browserID string) *streamConn {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.streams[browserID]
}

// poke asks a browser's stream to run a delivery pass now. It is a hint: the
// resend timer would find the same work within ResendMs, so a missed poke
// costs latency rather than correctness.
func (h *hub) poke(browserID string) {
	if c := h.stream(browserID); c != nil {
		c.wake()
	}
}

// control hands an out-of-band frame to a browser's stream and reports
// whether one was there to take it. A stop still counts when nobody is
// listening: the epoch is in Redis and the extension reads it off the next
// ready frame.
func (h *hub) control(browserID string, frame wire.ControlFrame) bool {
	c := h.stream(browserID)
	if c == nil {
		return false
	}
	return c.sendControl(frame)
}

// terminate tells a browser's stream to send one last frame and then close.
// Revocation is the caller: the liveness tick would eventually notice, but
// "eventually" is up to 30 seconds of an agent still driving tabs in a
// browser whose owner has just pressed Revoke.
func (h *hub) terminate(browserID string, frame wire.ControlFrame) {
	c := h.stream(browserID)
	if c == nil {
		return
	}
	// The frame is best effort and the close is not. A stream that cannot
	// take the frame is one that is not draining, and it still has to go.
	c.sendControl(frame)
	c.close()
}

// cancel tells a browser's stream to stop caring about an action. A cancel
// for an action the extension never saw is ignored on its side, which is
// normal after a worker restart.
func (h *hub) cancel(browserID, actionID string, reason wire.CancelReason) {
	if c := h.stream(browserID); c != nil {
		c.sendCancel(wire.CancelFrame{ActionID: actionID, Reason: reason})
	}
}

// settingsChanged asks a browser's stream to send the settings frame again.
func (h *hub) settingsChanged(browserID string) {
	h.mu.Lock()
	delete(h.settings, browserID)
	h.mu.Unlock()
	if c := h.stream(browserID); c != nil {
		c.wakeSettings()
	}
}

// rememberSettings records the frame that carried the current settings.
func (h *hub) rememberSettings(browserID string, memo settingsMemo) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.settings[browserID] = memo
}

// settingsDelivered reports whether the extension behind a returned
// Last-Event-ID has already been sent the settings version it is about to be
// sent again.
func (h *hub) settingsDelivered(browserID string, last wire.EventID, version int) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	memo, ok := h.settings[browserID]
	if !ok {
		return false
	}
	// The epoch identifies one stream, so "the client got to seq N on that
	// stream" is a fact rather than an inference across two id spaces.
	return memo.epoch == last.StreamEpoch && last.Seq >= memo.seq && memo.version == version
}

// wait gives a channel that closes when the action settles. The caller always
// calls the returned function, which removes the waiter whether or not it
// fired.
func (h *hub) wait(actionID string) (<-chan struct{}, func()) {
	ch := make(chan struct{})
	h.mu.Lock()
	set, ok := h.waiters[actionID]
	if !ok {
		set = make(map[chan struct{}]struct{})
		h.waiters[actionID] = set
	}
	set[ch] = struct{}{}
	h.mu.Unlock()

	return ch, func() {
		h.mu.Lock()
		defer h.mu.Unlock()
		if set, ok := h.waiters[actionID]; ok {
			if _, still := set[ch]; still {
				delete(set, ch)
				close(ch)
			}
			if len(set) == 0 {
				delete(h.waiters, actionID)
			}
		}
	}
}

// settled wakes everyone polling these actions. A long poll is the CLI's only
// way to learn a result, so every path that reaches a terminal state calls
// this: a posted result, a cancel, a stop and the expiry sweep.
func (h *hub) settled(actionIDs ...string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, id := range actionIDs {
		set, ok := h.waiters[id]
		if !ok {
			continue
		}
		for ch := range set {
			close(ch)
		}
		delete(h.waiters, id)
	}
}
