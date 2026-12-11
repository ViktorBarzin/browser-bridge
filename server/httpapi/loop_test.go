package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"testing"

	"github.com/ViktorBarzin/browser-bridge/internal/wire"
)

// The whole loop in one test, against the real handler over a real socket:
// the extension holds a stream open, the CLI posts an action, the frame
// arrives, the extension uploads a screenshot and posts the result, and the
// CLI reads both back. Every other test in this package checks one hop of
// this; this one checks that the hops agree.
func TestTheWholeLoopFromCLIToExtensionAndBack(t *testing.T) {
	f := newLive(t, fastTimings)
	e := f.enrol("wizard", "wizard-mbp Chrome")
	token := f.token("wizard")

	// 1. The extension connects.
	s := f.openStream(e, "")
	var ready wire.ReadyFrame
	s.next().into(t, &ready)
	if ready.BrowserID != e.BrowserID {
		t.Fatalf("ready is for %s", ready.BrowserID)
	}
	s.expect(wire.EventSettings)
	f.awaitLive(e.BrowserID)

	// 2. The CLI asks for a screenshot of a tab the human already had open.
	created := f.enqueue(token, `{"type":"read.screenshot","params":{"fullPage":true},"tab":"t_4k2p9xqa"}`)

	// 3. It arrives on the stream.
	var frame wire.ActionFrame
	s.expect(wire.EventAction).into(t, &frame)
	if frame.ActionID != created.ActionID || frame.Type != wire.ActionReadScreenshot || frame.Tab != "t_4k2p9xqa" {
		t.Fatalf("the action frame is %+v", frame)
	}

	// 4. The extension uploads the bytes out of band, never through the stream.
	png := bytes.Repeat([]byte("\x89PNG"), 4096)
	var up wire.BlobUploadResponse
	f.upload(e, frame.ActionID, "image/png", png, true).into(t, &up)

	// 5. And posts the small result that points at them.
	result := fmt.Sprintf(
		`{"actionId":%q,"ok":true,"result":{"blobId":%q,"width":1280,"height":800,"bytes":%d},`+
			`"blobId":%q,"tab":{"handle":"t_4k2p9xqa","title":"Sign in to Example","origin":"https://example.com"},`+
			`"startedAt":%d,"finishedAt":%d}`,
		frame.ActionID, up.BlobID, len(png), up.BlobID, testNow+5, testNow+240)
	if got := f.browser(e, http.MethodPost, wire.RoutePrefix+"/results", result); got.status != http.StatusOK {
		t.Fatalf("POST /v1/results answered %d: %s", got.status, got.body)
	}

	// 6. The CLI's poll comes back with the result and the blob reference.
	var status wire.ActionStatus
	f.cli(token, http.MethodGet, wire.RoutePrefix+"/actions/"+created.ActionID+"?wait=2000", "").into(t, &status)
	if status.State != wire.StateDone || status.Ok == nil || !*status.Ok {
		t.Fatalf("the poll answered %+v", status)
	}
	var shot wire.ScreenshotResult
	if err := json.Unmarshal(status.Result, &shot); err != nil {
		t.Fatalf("decoding the result %s: %v", status.Result, err)
	}
	if shot.BlobID != up.BlobID || shot.Width != 1280 {
		t.Fatalf("the result is %+v", shot)
	}
	if status.Blob == nil || status.Blob.Bytes != int64(len(png)) {
		t.Fatalf("the blob reference is %+v", status.Blob)
	}
	if status.Tab == nil || status.Tab.Title != "Sign in to Example" {
		t.Fatalf("the tab is %+v", status.Tab)
	}
	// startedAt is the server's own: the moment the action went out on the
	// stream. The result hash in protocol section 8.1 has no field for the
	// extension's, so the one it sends is not stored.
	if status.StartedAt != testNow || status.FinishedAt != testNow+240 {
		t.Fatalf("the timings are %d and %d", status.StartedAt, status.FinishedAt)
	}

	// 7. And the bytes come back whole.
	fetched := f.cli(token, http.MethodGet, wire.RoutePrefix+"/blobs/"+up.BlobID, "")
	if fetched.status != http.StatusOK || !bytes.Equal(fetched.body, png) {
		t.Fatalf("the blob fetch answered %d with %d bytes, want %d", fetched.status, len(fetched.body), len(png))
	}

	// 8. Nothing is owed to the browser any more, and the stream stays open.
	members, err := f.store.IndexMembers(context.Background(), e.BrowserID)
	if err != nil || len(members) != 0 {
		t.Fatalf("the active index still holds %v (%v)", members, err)
	}
	s.expect(wire.EventHeartbeat)
}

// Two agent sessions against one browser share the queue and each keep their
// own current tab, which is what --session is for.
func TestTwoSessionsShareOneBrowser(t *testing.T) {
	f := newLive(t, slowTimings)
	e := f.enrol("wizard", "laptop")
	f.markLive(e, "wizard")
	token := f.token("wizard")

	first := f.enqueue(token, `{"type":"nav.url","tab":"t_4k2p9xqa"}`)

	// A second agent pins its own session by asking for one it does not have,
	// which is what the CLI does when two agents share a browser.
	req := f.cliReq(token, http.MethodPost, wire.RoutePrefix+"/actions", `{"type":"nav.url","tab":"t_7hj3m2pq"}`)
	req.Header.Set(wire.HeaderSession, first.SessionID)
	got := f.call(req)
	if got.status != http.StatusCreated {
		t.Fatalf("the pinned session answered %d: %s", got.status, got.body)
	}
	var second wire.CreateActionResponse
	got.into(t, &second)
	if second.SessionID != first.SessionID {
		t.Fatalf("the pinned session was ignored, %s then %s", first.SessionID, second.SessionID)
	}

	sess, err := f.store.GetSession(context.Background(), first.SessionID)
	if err != nil {
		t.Fatalf("GetSession: %v", err)
	}
	if sess.CurrentTab != "t_7hj3m2pq" {
		t.Fatalf("the current tab is %q, want the one the last action named", sess.CurrentTab)
	}
}

func TestAPinnedSessionOfAnotherUserIsRefused(t *testing.T) {
	f := newLive(t, slowTimings)
	mine := f.enrol("wizard", "laptop")
	f.markLive(mine, "wizard")
	theirs := f.enrol("dave", "their laptop")
	f.markLive(theirs, "dave")
	created := f.enqueue(f.token("dave"), `{"type":"nav.url"}`)

	req := f.cliReq(f.token("wizard"), http.MethodPost, wire.RoutePrefix+"/actions", `{"type":"nav.url"}`)
	req.Header.Set(wire.HeaderSession, created.SessionID)
	got := f.call(req)
	if got.status != http.StatusForbidden || got.code() != wire.CodeNotOwner {
		t.Fatalf("answered %d %s, want 403 not_owner", got.status, got.code())
	}
}
