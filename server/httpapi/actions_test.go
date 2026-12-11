package httpapi

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/ViktorBarzin/browser-bridge/internal/wire"
	"github.com/ViktorBarzin/browser-bridge/server/store"
)

// Action intake, the poll, the cancel and the kill switch. Section 3.2 of
// docs/protocol.md.

// slowTimings keeps the stream loops out of the way of a test that is not
// about them.
var slowTimings = StreamTimings{
	Heartbeat: time.Hour, Resend: time.Hour, Sweep: time.Hour,
	Liveness: time.Hour, PollBackstop: 20 * time.Millisecond,
}

func TestPostingAnActionQueuesItAndAnswersWithTheLane(t *testing.T) {
	f := newLive(t, slowTimings)
	e := f.enrol("wizard", "laptop")
	token := f.token("wizard")
	f.markLive(e, "wizard")

	created := f.enqueue(token, `{"type":"nav.open","params":{"url":"https://example.com","newTab":true}}`)
	if created.BrowserID != e.BrowserID {
		t.Fatalf("the action went to %s, want the default browser %s", created.BrowserID, e.BrowserID)
	}
	if created.Lane != wire.LaneSplit {
		t.Fatalf("nav.open got lane %q, want split", created.Lane)
	}
	if created.QueueDepth != 1 || created.CreatedAt != testNow {
		t.Fatalf("the 201 is %+v", created)
	}
	if !wire.ValidActionID(created.ActionID) || !wire.ValidSessionID(created.SessionID) {
		t.Fatalf("the ids are not well formed: %+v", created)
	}

	// The session is minted lazily by the first action and reused by the next.
	next := f.enqueue(token, `{"type":"nav.url"}`)
	if next.SessionID != created.SessionID {
		t.Fatalf("a second action minted a new session, %s then %s", created.SessionID, next.SessionID)
	}
	if next.QueueDepth != 2 {
		t.Fatalf("queue depth is %d, want 2", next.QueueDepth)
	}
}

func TestAnActionNeedsABrowserThatIsActuallyThere(t *testing.T) {
	f := newLive(t, slowTimings)
	f.enrol("wizard", "laptop")
	token := f.token("wizard")

	got := f.cli(token, http.MethodPost, wire.RoutePrefix+"/actions", `{"type":"nav.url"}`)
	if got.status != http.StatusPreconditionFailed || got.code() != wire.CodeNoBrowserLive {
		t.Fatalf("answered %d %s, want 412 no_browser_live", got.status, got.code())
	}
	var env wire.ErrorEnvelope
	got.into(t, &env)
	if env.Error.Hint == "" || !env.Error.Retryable {
		t.Fatalf("the 412 carries no usable hint: %+v", env.Error)
	}
}

func TestWithNoEnrolledBrowserTheAnswerNamesEnrolment(t *testing.T) {
	f := newLive(t, slowTimings)
	token := f.token("wizard")

	got := f.cli(token, http.MethodPost, wire.RoutePrefix+"/actions", `{"type":"nav.url"}`)
	if got.status != http.StatusPreconditionFailed || got.code() != wire.CodeNoBrowserLive {
		t.Fatalf("answered %d %s, want 412 no_browser_live", got.status, got.code())
	}
}

func TestTwoBrowsersAndNoDefaultIsAnAnswerableError(t *testing.T) {
	f := newLive(t, slowTimings)
	first := f.enrol("wizard", "laptop")
	second := f.enrol("wizard", "desktop")
	token := f.token("wizard")
	f.markLive(first, "wizard")
	f.markLive(second, "wizard")

	// Enrolment marks the first browser default, so clear it to reach the case.
	if err := f.rdb().Del(context.Background(), store.UserDefaultKey("wizard")).Err(); err != nil {
		t.Fatalf("DEL: %v", err)
	}

	got := f.cli(token, http.MethodPost, wire.RoutePrefix+"/actions", `{"type":"nav.url"}`)
	if got.status != http.StatusConflict || got.code() != wire.CodeNoDefaultBrowser {
		t.Fatalf("answered %d %s, want 409 no_default_browser", got.status, got.code())
	}

	// Naming one works.
	f.enqueue(token, `{"type":"nav.url","browserId":"`+second.BrowserID+`"}`)
}

func TestAnActionAgainstSomebodyElsesBrowserIsRefused(t *testing.T) {
	f := newLive(t, slowTimings)
	mine := f.enrol("wizard", "laptop")
	theirs := f.enrol("dave", "their laptop")
	f.markLive(mine, "wizard")
	f.markLive(theirs, "dave")
	token := f.token("wizard")

	got := f.cli(token, http.MethodPost, wire.RoutePrefix+"/actions", `{"type":"nav.url","browserId":"`+theirs.BrowserID+`"}`)
	if got.status != http.StatusForbidden || got.code() != wire.CodeNotOwner {
		t.Fatalf("answered %d %s, want 403 not_owner", got.status, got.code())
	}
}

func TestAnOutstandingStopRefusesNewWork(t *testing.T) {
	f := newLive(t, slowTimings)
	e := f.enrol("wizard", "laptop")
	token := f.token("wizard")
	f.markLive(e, "wizard")

	if _, _, err := f.store.PullStop(context.Background(), e.BrowserID); err != nil {
		t.Fatalf("PullStop: %v", err)
	}
	got := f.cli(token, http.MethodPost, wire.RoutePrefix+"/actions", `{"type":"nav.url"}`)
	if got.status != http.StatusLocked || got.code() != wire.CodeStopped {
		t.Fatalf("answered %d %s, want 423 stopped", got.status, got.code())
	}

	// The extension coming back is what clears it.
	if _, err := f.store.MarkResumed(context.Background(), e.BrowserID); err != nil {
		t.Fatalf("MarkResumed: %v", err)
	}
	f.enqueue(token, `{"type":"nav.url"}`)
}

func TestIntakeValidatesTheBody(t *testing.T) {
	f := newLive(t, slowTimings)
	e := f.enrol("wizard", "laptop")
	token := f.token("wizard")
	f.markLive(e, "wizard")

	cases := []struct {
		name string
		body string
		code wire.ErrorCode
	}{
		{"an unknown action type", `{"type":"nav.teleport"}`, wire.CodeBadRequest},
		{"no type at all", `{"params":{}}`, wire.CodeBadRequest},
		{"an unknown field", `{"type":"nav.url","hurry":true}`, wire.CodeBadRequest},
		{"a timeout under the floor", `{"type":"nav.url","timeoutMs":999}`, wire.CodeBadRequest},
		{"a timeout over the ceiling", `{"type":"nav.url","timeoutMs":600001}`, wire.CodeBadRequest},
		{"a malformed tab handle", `{"type":"nav.url","tab":"t_TOOLOUD"}`, wire.CodeBadID},
		{"a malformed browser id", `{"type":"nav.url","browserId":"b_short"}`, wire.CodeBadID},
		{"params that are not an object", `{"type":"nav.url","params":[1,2]}`, wire.CodeBadRequest},
		{"not JSON at all", `{`, wire.CodeBadRequest},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := f.cli(token, http.MethodPost, wire.RoutePrefix+"/actions", tc.body)
			if got.code() != tc.code {
				t.Fatalf("answered %d %s, want %s: %s", got.status, got.code(), tc.code, got.body)
			}
		})
	}
}

func TestReadEvalIsRefusedWithWhatReplacedIt(t *testing.T) {
	// An older CLI still sends read.eval. It was removed in 0.2.0 because
	// the Chrome Web Store forbids running code that is not in the package,
	// and the refusal has to say what to use instead.
	f := newLive(t, slowTimings)
	e := f.enrol("wizard", "laptop")
	token := f.token("wizard")
	f.markLive(e, "wizard")

	got := f.cli(token, http.MethodPost, wire.RoutePrefix+"/actions", `{"type":"read.eval","params":{"expression":"1"}}`)
	if got.code() != wire.CodeBadRequest {
		t.Fatalf("answered %d %s, want %s: %s", got.status, got.code(), wire.CodeBadRequest, got.body)
	}
	for _, want := range []string{"removed", "state", "fetch", "homelab browser run"} {
		if !strings.Contains(string(got.body), want) {
			t.Fatalf("the refusal never mentions %q: %s", want, got.body)
		}
	}
}

func TestARetriedPostWithAnIdempotencyKeyReturnsTheOriginalAction(t *testing.T) {
	f := newLive(t, slowTimings)
	e := f.enrol("wizard", "laptop")
	token := f.token("wizard")
	f.markLive(e, "wizard")

	body := `{"type":"input.click","params":{"selector":"#pay"},"idempotencyKey":"pay-once"}`
	first := f.enqueue(token, body)

	got := f.cli(token, http.MethodPost, wire.RoutePrefix+"/actions", body)
	if got.status != http.StatusOK {
		t.Fatalf("the retry answered %d, want 200: %s", got.status, got.body)
	}
	var second wire.CreateActionResponse
	got.into(t, &second)
	if second.ActionID != first.ActionID {
		t.Fatalf("the retry created %s, want the original %s", second.ActionID, first.ActionID)
	}
	depth, err := f.store.QueueDepth(context.Background(), e.BrowserID)
	if err != nil || depth != 1 {
		t.Fatalf("queue depth is %d (%v), want 1: the retry created a second action", depth, err)
	}
}

func TestTheQueueCapIsEnforcedPerBrowser(t *testing.T) {
	f := newLive(t, slowTimings)
	e := f.enrol("wizard", "laptop")
	token := f.token("wizard")
	f.markLive(e, "wizard")

	for i := 0; i < wire.MaxQueueDepth; i++ {
		f.enqueue(token, `{"type":"nav.url"}`)
	}
	got := f.cli(token, http.MethodPost, wire.RoutePrefix+"/actions", `{"type":"nav.url"}`)
	if got.status != http.StatusConflict || got.code() != wire.CodeQueueFull {
		t.Fatalf("action %d answered %d %s, want 409 queue_full", wire.MaxQueueDepth+1, got.status, got.code())
	}
}

func TestAPollWithNoWaitAnswersImmediately(t *testing.T) {
	f := newLive(t, slowTimings)
	e := f.enrol("wizard", "laptop")
	token := f.token("wizard")
	f.markLive(e, "wizard")
	created := f.enqueue(token, `{"type":"nav.url"}`)

	started := time.Now()
	got := f.cli(token, http.MethodGet, wire.RoutePrefix+"/actions/"+created.ActionID+"?wait=0", "")
	if took := time.Since(started); took > time.Second {
		t.Fatalf("wait=0 took %v", took)
	}
	var status wire.ActionStatus
	got.into(t, &status)
	if status.State != wire.StateQueued {
		t.Fatalf("the action is %s, want queued", status.State)
	}
	if status.QueuePosition == nil || *status.QueuePosition != 0 {
		t.Fatalf("queuePosition is %v, want 0", status.QueuePosition)
	}
}

func TestAPollWakesWhenTheResultLands(t *testing.T) {
	f := newLive(t, slowTimings)
	e := f.enrol("wizard", "laptop")
	token := f.token("wizard")
	f.markLive(e, "wizard")
	created := f.enqueue(token, `{"type":"read.text","params":{}}`)

	done := make(chan reply, 1)
	go func() {
		done <- f.cli(token, http.MethodGet, wire.RoutePrefix+"/actions/"+created.ActionID+"?wait=5000", "")
	}()

	time.Sleep(50 * time.Millisecond)
	result := fmt.Sprintf(`{"actionId":%q,"ok":true,"result":{"text":"Sign in","truncated":false},`+
		`"tab":{"handle":"t_4k2p9xqa","title":"Sign in","origin":"https://example.com"},"finishedAt":%d}`,
		created.ActionID, testNow+120)
	if got := f.browser(e, http.MethodPost, wire.RoutePrefix+"/results", result); got.status != http.StatusOK {
		t.Fatalf("POST /v1/results answered %d: %s", got.status, got.body)
	}

	select {
	case got := <-done:
		var status wire.ActionStatus
		got.into(t, &status)
		if status.State != wire.StateDone || status.Ok == nil || !*status.Ok {
			t.Fatalf("the poll answered %+v", status)
		}
		var text wire.ReadTextResult
		if err := json.Unmarshal(status.Result, &text); err != nil || text.Text != "Sign in" {
			t.Fatalf("the result is %s (%v)", status.Result, err)
		}
		if status.Tab == nil || status.Tab.Origin != "https://example.com" {
			t.Fatalf("the tab is %+v", status.Tab)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("the poll did not wake when the result landed")
	}
}

func TestTheFirstReadOfAFinishedActionMarksItDelivered(t *testing.T) {
	f := newLive(t, slowTimings)
	e := f.enrol("wizard", "laptop")
	token := f.token("wizard")
	f.markLive(e, "wizard")
	created := f.enqueue(token, `{"type":"nav.url"}`)
	f.browser(e, http.MethodPost, wire.RoutePrefix+"/results",
		fmt.Sprintf(`{"actionId":%q,"ok":true,"result":{"url":"https://example.com"}}`, created.ActionID))

	f.cli(token, http.MethodGet, wire.RoutePrefix+"/actions/"+created.ActionID+"?wait=0", "")
	res, err := f.store.GetResult(context.Background(), created.ActionID)
	if err != nil || res == nil {
		t.Fatalf("GetResult: %v", err)
	}
	if res.DeliveredAt == 0 {
		t.Fatal("the first read did not mark the result delivered")
	}

	// A later read still answers the same body.
	got := f.cli(token, http.MethodGet, wire.RoutePrefix+"/actions/"+created.ActionID+"?wait=0", "")
	var status wire.ActionStatus
	got.into(t, &status)
	if status.State != wire.StateDone {
		t.Fatalf("the second read says %s", status.State)
	}
}

func TestPollingPastTheCutoffReportsExpiredEvenWithNoStream(t *testing.T) {
	f := newLive(t, slowTimings)
	e := f.enrol("wizard", "laptop")
	token := f.token("wizard")
	f.markLive(e, "wizard")
	created := f.enqueue(token, `{"type":"nav.url","timeoutMs":1000}`)

	f.advance(time.Duration(1000+wire.GraceMs+1) * time.Millisecond)

	got := f.cli(token, http.MethodGet, wire.RoutePrefix+"/actions/"+created.ActionID+"?wait=0", "")
	var status wire.ActionStatus
	got.into(t, &status)
	if status.State != wire.StateExpired {
		t.Fatalf("the action reads as %s past its cutoff, want expired", status.State)
	}
	if status.Error == nil || status.Error.Code != wire.CodeExpired {
		t.Fatalf("the expired action carries error %+v", status.Error)
	}
}

func TestAnActionOfAnotherUserIsNotReadable(t *testing.T) {
	f := newLive(t, slowTimings)
	e := f.enrol("wizard", "laptop")
	f.markLive(e, "wizard")
	created := f.enqueue(f.token("wizard"), `{"type":"nav.url"}`)

	got := f.cli(f.token("dave"), http.MethodGet, wire.RoutePrefix+"/actions/"+created.ActionID+"?wait=0", "")
	if got.status != http.StatusForbidden || got.code() != wire.CodeNotOwner {
		t.Fatalf("answered %d %s, want 403 not_owner", got.status, got.code())
	}
}

func TestAnUnknownActionIs404(t *testing.T) {
	f := newLive(t, slowTimings)
	got := f.cli(f.token("wizard"), http.MethodGet, wire.RoutePrefix+"/actions/a_MnBvCxZlKjHgFdSaPoIuXy?wait=0", "")
	if got.status != http.StatusNotFound || got.code() != wire.CodeNoAction {
		t.Fatalf("answered %d %s, want 404 no_action", got.status, got.code())
	}
}

func TestCancellingARunningActionIsRefused(t *testing.T) {
	f := newLive(t, fastTimings)
	e := f.enrol("wizard", "laptop")
	token := f.token("wizard")
	s := f.openStream(e, "")
	s.next()
	s.expect(wire.EventSettings)
	f.awaitLive(e.BrowserID)

	created := f.enqueue(token, `{"type":"nav.url"}`)
	s.expect(wire.EventAction)

	got := f.cli(token, http.MethodDelete, wire.RoutePrefix+"/actions/"+created.ActionID, "")
	if got.status != http.StatusConflict || got.code() != wire.CodeAlreadyRunning {
		t.Fatalf("answered %d %s, want 409 already_running", got.status, got.code())
	}
}

func TestStopCancelsEverythingQueuedAndBumpsTheEpoch(t *testing.T) {
	f := newLive(t, slowTimings)
	e := f.enrol("wizard", "laptop")
	token := f.token("wizard")
	f.markLive(e, "wizard")
	first := f.enqueue(token, `{"type":"nav.url"}`)
	f.enqueue(token, `{"type":"nav.url"}`)

	got := f.cli(token, http.MethodPost, wire.RoutePrefix+"/control/stop", `{}`)
	if got.status != http.StatusOK {
		t.Fatalf("stop answered %d: %s", got.status, got.body)
	}
	var out wire.StopResponse
	got.into(t, &out)
	if out.Cancelled != 2 || out.StopEpoch != 1 || out.BrowserID != e.BrowserID {
		t.Fatalf("stop reported %+v", out)
	}

	status := f.cli(token, http.MethodGet, wire.RoutePrefix+"/actions/"+first.ActionID+"?wait=0", "")
	var body wire.ActionStatus
	status.into(t, &body)
	if body.State != wire.StateStopped {
		t.Fatalf("the action is %s after a stop, want stopped", body.State)
	}
	if body.Error == nil || body.Error.Code != wire.CodeStopped {
		t.Fatalf("the stopped action carries %+v", body.Error)
	}
}

func TestStopTakesTheUICredentialToo(t *testing.T) {
	f := newLive(t, slowTimings)
	e := f.enrol("wizard", "laptop")
	got := f.call(f.uiRequest(http.MethodPost, wire.UIPrefix+"/control/stop",
		`{"browserId":"`+e.BrowserID+`"}`, "wizard"))
	if got.status != http.StatusOK {
		t.Fatalf("the UI stop answered %d: %s", got.status, got.body)
	}
}

func TestStatusAnswersWithoutABrowser(t *testing.T) {
	f := newLive(t, slowTimings)
	token := f.token("wizard")

	got := f.cli(token, http.MethodGet, wire.RoutePrefix+"/status", "")
	if got.status != http.StatusOK {
		t.Fatalf("status answered %d: %s", got.status, got.body)
	}
	var out wire.StatusResponse
	got.into(t, &out)
	if out.User != "wizard" || out.Server.Protocol != wire.Version || !out.Server.StoreOk {
		t.Fatalf("status is %+v", out)
	}
	if out.Browser != nil {
		t.Fatalf("status names a browser when none is enrolled: %+v", out.Browser)
	}
}

func TestStatusReportsTheDefaultBrowserAndItsQueue(t *testing.T) {
	f := newLive(t, slowTimings)
	e := f.enrol("wizard", "laptop")
	token := f.token("wizard")
	f.markLive(e, "wizard")
	f.enqueue(token, `{"type":"nav.url","tab":"t_4k2p9xqa"}`)

	var out wire.StatusResponse
	f.cli(token, http.MethodGet, wire.RoutePrefix+"/status", "").into(t, &out)
	if out.Browser == nil || out.Browser.BrowserID != e.BrowserID {
		t.Fatalf("status names %+v", out.Browser)
	}
	if !out.Browser.Live || out.Browser.QueueDepth != 1 || out.Browser.Stopped {
		t.Fatalf("the browser half is %+v", out.Browser)
	}
	if out.Session == nil || out.Session.CurrentTab != "t_4k2p9xqa" {
		t.Fatalf("the session half is %+v", out.Session)
	}
}

func TestAStopWhileTheLaptopIsShutStillLandsWhenItWakes(t *testing.T) {
	f := newLive(t, fastTimings)
	e := f.enrol("wizard", "laptop")
	token := f.token("wizard")

	// Nothing is connected, so the stop has nobody to tell.
	got := f.cli(token, http.MethodPost, wire.RoutePrefix+"/control/stop", `{"browserId":"`+e.BrowserID+`"}`)
	var out wire.StopResponse
	got.into(t, &out)
	if out.StopEpoch != 1 || out.BrowserLive {
		t.Fatalf("stop reported %+v, want epoch 1 and a browser that is not live", out)
	}

	// The extension learns about it from the ready frame on its next
	// connection, before it executes anything.
	s := f.openStream(e, "")
	var ready wire.ReadyFrame
	s.next().into(t, &ready)
	if ready.StopEpoch != 1 {
		t.Fatalf("ready carries stopEpoch %d, want 1", ready.StopEpoch)
	}
}

func TestAResultThatArrivesAfterAStopIsStillRecorded(t *testing.T) {
	f := newLive(t, slowTimings)
	e := f.enrol("wizard", "laptop")
	token := f.token("wizard")
	f.markLive(e, "wizard")
	created := f.enqueue(token, `{"type":"input.click","params":{"selector":"#pay"}}`)

	if _, _, err := f.store.PullStop(context.Background(), e.BrowserID); err != nil {
		t.Fatalf("PullStop: %v", err)
	}
	got := f.browser(e, http.MethodPost, wire.RoutePrefix+"/results",
		fmt.Sprintf(`{"actionId":%q,"ok":true,"result":{"clicked":true}}`, created.ActionID))
	if got.status != http.StatusOK {
		t.Fatalf("answered %d: %s", got.status, got.body)
	}

	// The human needs to see what ran before the stop landed, and the state
	// stays owned by the stop.
	var status wire.ActionStatus
	f.cli(token, http.MethodGet, wire.RoutePrefix+"/actions/"+created.ActionID+"?wait=0", "").into(t, &status)
	if status.State != wire.StateStopped {
		t.Fatalf("the action is %s, want stopped", status.State)
	}
	if len(status.Result) == 0 || !strings.Contains(string(status.Result), "clicked") {
		t.Fatalf("the result that ran before the stop was lost: %s", status.Result)
	}
}
