package httpapi

import (
	"testing"
	"time"

	"github.com/ViktorBarzin/browser-bridge/internal/wire"
)

// The hub and the two rules the stream leans on it for: skipping a settings
// frame only when this exact stream already carried it, and waking a poll
// the moment an action settles.

func TestTheSettingsSkipNeedsTheSameStreamAndTheSameVersion(t *testing.T) {
	const browser = "b_MnBvCxZlKjHgFdSaPoIuXy"
	h := newHub()
	h.rememberSettings(browser, settingsMemo{epoch: 41, seq: 2, version: 7})

	cases := []struct {
		name    string
		last    wire.EventID
		version int
		want    bool
	}{
		{"the same stream, past the settings frame", wire.EventID{StreamEpoch: 41, Seq: 9}, 7, true},
		{"the same stream, exactly at it", wire.EventID{StreamEpoch: 41, Seq: 2}, 7, true},
		{"the same stream, before it", wire.EventID{StreamEpoch: 41, Seq: 1}, 7, false},
		{"another stream of this server", wire.EventID{StreamEpoch: 42, Seq: 9}, 7, false},
		{"the settings moved on", wire.EventID{StreamEpoch: 41, Seq: 9}, 8, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := h.settingsDelivered(browser, tc.last, tc.version); got != tc.want {
				t.Fatalf("settingsDelivered is %v, want %v", got, tc.want)
			}
		})
	}

	// A change forgets the memo outright, so the next stream sends settings
	// whatever it is told it has.
	h.settingsChanged(browser)
	if h.settingsDelivered(browser, wire.EventID{StreamEpoch: 41, Seq: 9}, 7) {
		t.Fatal("the memo survived a settings change")
	}
}

func TestAWaiterWakesOnceAndIsAlwaysReleased(t *testing.T) {
	h := newHub()
	const action = "a_MnBvCxZlKjHgFdSaPoIuXy"

	first, releaseFirst := h.wait(action)
	second, releaseSecond := h.wait(action)
	h.settled(action)

	for i, ch := range []<-chan struct{}{first, second} {
		select {
		case <-ch:
		case <-time.After(time.Second):
			t.Fatalf("waiter %d did not wake", i)
		}
	}
	// Releasing after the wake is what every caller does, and it must not
	// close an already closed channel.
	releaseFirst()
	releaseSecond()

	// A waiter that gives up leaves nothing behind for the next settle to
	// close twice.
	_, release := h.wait(action)
	release()
	h.settled(action)
}

func TestTheZeroTimingsAreTheProtocolsOwnNumbers(t *testing.T) {
	got := StreamTimings{}.withDefaults()
	want := StreamTimings{
		Heartbeat:    15 * time.Second,
		Resend:       5 * time.Second,
		Sweep:        10 * time.Second,
		Liveness:     30 * time.Second,
		PollBackstop: defaultPollBackstop,
		UIPoll:       defaultUIPoll,
		UIHeartbeat:  defaultUIHeartbeat,
	}
	if got != want {
		t.Fatalf("the defaults are %+v, want %+v", got, want)
	}
}

func TestOnlyQueuedAndRunningActionsGoOutOnTheStream(t *testing.T) {
	// The shape an approval gate would use: a state that is not in this set
	// is simply never written to the stream, so withholding is the
	// enforcement rather than the extension's good behaviour.
	deliverableStates := map[wire.ActionState]bool{
		wire.StateQueued: true, wire.StateRunning: true,
		wire.StateDone: false, wire.StateExpired: false,
		wire.StateCancelled: false, wire.StateStopped: false,
		wire.ActionState("pending"): false,
	}
	for state, want := range deliverableStates {
		if got := deliverable(state); got != want {
			t.Errorf("deliverable(%s) is %v, want %v", state, got, want)
		}
	}
}
