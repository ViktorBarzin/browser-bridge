package httpapi

import (
	"bytes"
	"context"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/ViktorBarzin/browser-bridge/internal/wire"
	"github.com/ViktorBarzin/browser-bridge/server/blobs"
	"github.com/ViktorBarzin/browser-bridge/server/store"
)

// Results, blobs, queue state and the activity mirror. Sections 3.2 and 3.3
// of docs/protocol.md.

func (f *live) queued(token string) (*store.Enrolment, wire.CreateActionResponse) {
	f.t.Helper()
	e := f.enrol("wizard", "laptop")
	f.markLive(e, "wizard")
	return e, f.enqueue(token, `{"type":"read.screenshot","params":{"fullPage":true}}`)
}

func TestAResultCompletesTheActionAndLeavesTheIndex(t *testing.T) {
	f := newLive(t, slowTimings)
	token := f.token("wizard")
	e, created := f.queued(token)

	body := fmt.Sprintf(`{"actionId":%q,"ok":true,"result":{"width":1280,"height":800},"startedAt":%d,"finishedAt":%d}`,
		created.ActionID, testNow+10, testNow+120)
	got := f.browser(e, http.MethodPost, wire.RoutePrefix+"/results", body)
	if got.status != http.StatusOK {
		t.Fatalf("answered %d: %s", got.status, got.body)
	}
	var out wire.ResultResponse
	got.into(t, &out)
	if !out.Ok || out.Duplicate {
		t.Fatalf("the answer is %+v", out)
	}

	members, _ := f.store.IndexMembers(context.Background(), e.BrowserID)
	if len(members) != 0 {
		t.Fatalf("the action is still in the active index: %v", members)
	}
	rec, _ := f.store.GetAction(context.Background(), created.ActionID)
	if rec.State != wire.StateDone {
		t.Fatalf("the action is %s", rec.State)
	}
}

func TestTheSameResultTwiceIsADuplicateRatherThanAnError(t *testing.T) {
	f := newLive(t, slowTimings)
	token := f.token("wizard")
	e, created := f.queued(token)

	body := fmt.Sprintf(`{"actionId":%q,"ok":true,"result":{"width":1280}}`, created.ActionID)
	f.browser(e, http.MethodPost, wire.RoutePrefix+"/results", body)
	got := f.browser(e, http.MethodPost, wire.RoutePrefix+"/results", body)
	if got.status != http.StatusOK {
		t.Fatalf("the retry answered %d: %s", got.status, got.body)
	}
	var out wire.ResultResponse
	got.into(t, &out)
	if !out.Duplicate {
		t.Fatal("a retry after a lost response was not reported as a duplicate")
	}
}

func TestADifferentSecondResultIsRefused(t *testing.T) {
	f := newLive(t, slowTimings)
	token := f.token("wizard")
	e, created := f.queued(token)

	f.browser(e, http.MethodPost, wire.RoutePrefix+"/results",
		fmt.Sprintf(`{"actionId":%q,"ok":true,"result":{"width":1280}}`, created.ActionID))
	got := f.browser(e, http.MethodPost, wire.RoutePrefix+"/results",
		fmt.Sprintf(`{"actionId":%q,"ok":true,"result":{"width":640}}`, created.ActionID))
	if got.status != http.StatusConflict || got.code() != wire.CodeAlreadyComplete {
		t.Fatalf("answered %d %s, want 409 already_complete", got.status, got.code())
	}
}

func TestAFailedResultCarriesItsActionCode(t *testing.T) {
	f := newLive(t, slowTimings)
	token := f.token("wizard")
	e, created := f.queued(token)

	f.browser(e, http.MethodPost, wire.RoutePrefix+"/results", fmt.Sprintf(
		`{"actionId":%q,"ok":false,"error":{"code":"tab_closed","message":"the tab went away","hint":"open it again"}}`,
		created.ActionID))

	var status wire.ActionStatus
	f.cli(token, http.MethodGet, wire.RoutePrefix+"/actions/"+created.ActionID+"?wait=0", "").into(t, &status)
	if status.State != wire.StateDone || status.Ok == nil || *status.Ok {
		t.Fatalf("the action is %+v", status)
	}
	if status.Error == nil || status.Error.Code != wire.CodeTabClosed || status.Error.Hint != "open it again" {
		t.Fatalf("the error is %+v", status.Error)
	}
}

func TestAResultWithAnUnknownCodeIsRecordedRatherThanRefused(t *testing.T) {
	f := newLive(t, slowTimings)
	token := f.token("wizard")
	e, created := f.queued(token)

	// Refusing it would leave the action in the index, and the extension
	// would be handed the same work again on its next pass. Recording an
	// unusable code as internal is the lesser failure.
	got := f.browser(e, http.MethodPost, wire.RoutePrefix+"/results", fmt.Sprintf(
		`{"actionId":%q,"ok":false,"error":{"code":"the_vibes_were_off","message":"hmm"}}`, created.ActionID))
	if got.status != http.StatusOK {
		t.Fatalf("answered %d: %s", got.status, got.body)
	}
	var status wire.ActionStatus
	f.cli(token, http.MethodGet, wire.RoutePrefix+"/actions/"+created.ActionID+"?wait=0", "").into(t, &status)
	if status.Error == nil || status.Error.Code != wire.CodeInternal || !strings.Contains(status.Error.Message, "hmm") {
		t.Fatalf("the error is %+v", status.Error)
	}
}

func TestAResultForAnotherBrowsersActionIsRefused(t *testing.T) {
	f := newLive(t, slowTimings)
	token := f.token("wizard")
	_, created := f.queued(token)
	other := f.enrol("wizard", "desktop")

	got := f.browser(other, http.MethodPost, wire.RoutePrefix+"/results",
		fmt.Sprintf(`{"actionId":%q,"ok":true,"result":{}}`, created.ActionID))
	if got.status != http.StatusForbidden || got.code() != wire.CodeNotOwner {
		t.Fatalf("answered %d %s, want 403 not_owner", got.status, got.code())
	}
}

func TestAResultOverTheSizeCapIsRefused(t *testing.T) {
	f := newLive(t, slowTimings)
	token := f.token("wizard")
	e, created := f.queued(token)

	huge := fmt.Sprintf(`{"actionId":%q,"ok":true,"result":{"text":%q}}`,
		created.ActionID, strings.Repeat("x", int(MaxResultBody)))
	got := f.browser(e, http.MethodPost, wire.RoutePrefix+"/results", huge)
	if got.status != http.StatusRequestEntityTooLarge || got.code() != wire.CodeTooLarge {
		t.Fatalf("answered %d %s, want 413 too_large", got.status, got.code())
	}
}

func TestAResultCarriesTheSessionsCurrentTabForward(t *testing.T) {
	f := newLive(t, slowTimings)
	token := f.token("wizard")
	e := f.enrol("wizard", "laptop")
	f.markLive(e, "wizard")
	created := f.enqueue(token, `{"type":"nav.open","params":{"url":"https://example.com","newTab":true}}`)

	f.browser(e, http.MethodPost, wire.RoutePrefix+"/results", fmt.Sprintf(
		`{"actionId":%q,"ok":true,"result":{"tab":"t_4k2p9xqa","url":"https://example.com"},`+
			`"tab":{"handle":"t_4k2p9xqa","title":"Example","origin":"https://example.com"}}`, created.ActionID))

	sess, err := f.store.GetSession(context.Background(), created.SessionID)
	if err != nil {
		t.Fatalf("GetSession: %v", err)
	}
	if sess.CurrentTab != "t_4k2p9xqa" {
		t.Fatalf("the session's current tab is %q, so the next command with no --tab has nowhere to go", sess.CurrentTab)
	}
}

// --- blobs -------------------------------------------------------------------

func (f *live) upload(e *store.Enrolment, actionID, contentType string, body []byte, withLength bool) reply {
	f.t.Helper()
	url := f.http.URL + wire.RoutePrefix + "/blobs?actionId=" + actionID
	var req *http.Request
	var err error
	if withLength {
		req, err = http.NewRequest(http.MethodPost, url, bytes.NewReader(body))
	} else {
		// A reader of unknown length makes net/http use chunked encoding,
		// which is exactly the case the length requirement exists to catch.
		req, err = http.NewRequest(http.MethodPost, url, struct{ *bytes.Reader }{bytes.NewReader(body)})
	}
	if err != nil {
		f.t.Fatalf("building the upload: %v", err)
	}
	req.Header.Set(wire.HeaderBrowserID, e.BrowserID)
	req.Header.Set(wire.HeaderBrowserKey, e.BrowserKey)
	req.Header.Set("Content-Type", contentType)
	return f.call(req)
}

func TestABlobIsUploadedByTheExtensionAndFetchedByTheCLI(t *testing.T) {
	f := newLive(t, slowTimings)
	token := f.token("wizard")
	e, created := f.queued(token)

	png := []byte("\x89PNG\r\n\x1a\n and some pixels")
	got := f.upload(e, created.ActionID, "image/png", png, true)
	if got.status != http.StatusCreated {
		t.Fatalf("the upload answered %d: %s", got.status, got.body)
	}
	var up wire.BlobUploadResponse
	got.into(t, &up)
	if !wire.ValidBlobID(up.BlobID) || up.Bytes != int64(len(png)) {
		t.Fatalf("the upload answered %+v", up)
	}
	if up.ExpiresAt != testNow+blobs.TTLMs {
		t.Fatalf("the blob expires at %d, want %d", up.ExpiresAt, testNow+blobs.TTLMs)
	}

	f.browser(e, http.MethodPost, wire.RoutePrefix+"/results", fmt.Sprintf(
		`{"actionId":%q,"ok":true,"result":{"blobId":%q,"width":1280,"height":800,"bytes":%d},"blobId":%q}`,
		created.ActionID, up.BlobID, len(png), up.BlobID))

	var status wire.ActionStatus
	f.cli(token, http.MethodGet, wire.RoutePrefix+"/actions/"+created.ActionID+"?wait=0", "").into(t, &status)
	if status.Blob == nil || status.Blob.BlobID != up.BlobID || status.Blob.ContentType != "image/png" {
		t.Fatalf("the status carries blob %+v", status.Blob)
	}

	fetched := f.cli(token, http.MethodGet, wire.RoutePrefix+"/blobs/"+up.BlobID, "")
	if fetched.status != http.StatusOK {
		t.Fatalf("fetching answered %d: %s", fetched.status, fetched.body)
	}
	if !bytes.Equal(fetched.body, png) {
		t.Fatalf("the bytes came back as %q", fetched.body)
	}
	if ct := fetched.header.Get("Content-Type"); ct != "image/png" {
		t.Fatalf("the content type is %q", ct)
	}

	// Dropped 60 seconds after the first fetch.
	f.advance(time.Duration(blobs.FetchGraceMs+1) * time.Millisecond)
	gone := f.cli(token, http.MethodGet, wire.RoutePrefix+"/blobs/"+up.BlobID, "")
	if gone.status != http.StatusNotFound || gone.code() != wire.CodeNoBlob {
		t.Fatalf("after the grace the fetch answered %d %s, want 404 no_blob", gone.status, gone.code())
	}
}

func TestABlobUploadWithoutContentLengthIsRefused(t *testing.T) {
	f := newLive(t, slowTimings)
	token := f.token("wizard")
	e, created := f.queued(token)

	got := f.upload(e, created.ActionID, "image/png", []byte("some bytes"), false)
	if got.status != http.StatusLengthRequired || got.code() != wire.CodeLengthRequired {
		t.Fatalf("a chunked upload answered %d %s, want 411 length_required", got.status, got.code())
	}
}

func TestABlobOverThePerBlobCapIsRefused(t *testing.T) {
	f := newLive(t, slowTimings)
	token := f.token("wizard")
	e, created := f.queued(token)
	f.srv.Blobs().Delete("none")

	got := f.upload(e, created.ActionID, "application/octet-stream", make([]byte, wire.MaxBlobBytes+1), true)
	if got.status != http.StatusRequestEntityTooLarge || got.code() != wire.CodeTooLarge {
		t.Fatalf("answered %d %s, want 413 too_large", got.status, got.code())
	}
}

func TestABlobBelongsToTheOwnerOfItsAction(t *testing.T) {
	f := newLive(t, slowTimings)
	token := f.token("wizard")
	e, created := f.queued(token)

	var up wire.BlobUploadResponse
	f.upload(e, created.ActionID, "text/plain", []byte("mine"), true).into(t, &up)

	got := f.cli(f.token("dave"), http.MethodGet, wire.RoutePrefix+"/blobs/"+up.BlobID, "")
	if got.status != http.StatusForbidden || got.code() != wire.CodeNotOwner {
		t.Fatalf("another user fetching answered %d %s, want 403 not_owner", got.status, got.code())
	}
}

func TestABlobUploadNeedsAnActionOfThisBrowser(t *testing.T) {
	f := newLive(t, slowTimings)
	token := f.token("wizard")
	_, created := f.queued(token)
	other := f.enrol("wizard", "desktop")

	got := f.upload(other, created.ActionID, "text/plain", []byte("x"), true)
	if got.status != http.StatusForbidden || got.code() != wire.CodeNotOwner {
		t.Fatalf("answered %d %s, want 403 not_owner", got.status, got.code())
	}
	missing := f.upload(other, "a_MnBvCxZlKjHgFdSaPoIuXy", "text/plain", []byte("x"), true)
	if missing.status != http.StatusNotFound || missing.code() != wire.CodeNoAction {
		t.Fatalf("an upload for an unknown action answered %d %s", missing.status, missing.code())
	}
}

// --- queue state and activity ------------------------------------------------

func TestQueueStateIsRecordedAndClearsItself(t *testing.T) {
	f := newLive(t, slowTimings)
	e := f.enrol("wizard", "laptop")

	got := f.browser(e, http.MethodPost, wire.RoutePrefix+"/queue-state",
		`{"queueDepth":2,"offQueueCount":1,"currentAction":"a_MnBvCxZlKjHgFdSaPoIuXy","attachedTabs":3}`)
	if got.status != http.StatusOK {
		t.Fatalf("answered %d: %s", got.status, got.body)
	}
	state, err := f.store.QueueState(context.Background(), e.BrowserID)
	if err != nil || state == nil {
		t.Fatalf("QueueState: %+v %v", state, err)
	}
	if state.QueueDepth != 2 || state.OffQueueCount != 1 || state.AttachedTabs != 3 {
		t.Fatalf("the record is %+v", state)
	}

	f.advance(time.Duration(wire.QueueStateTTLMs+1000) * time.Millisecond)
	state, err = f.store.QueueState(context.Background(), e.BrowserID)
	if err != nil || state != nil {
		t.Fatalf("a dead extension still looks busy: %+v %v", state, err)
	}
}

func TestActivityIsMirroredForTheUIAndReadBack(t *testing.T) {
	f := newLive(t, slowTimings)
	token := f.token("wizard")
	e := f.enrol("wizard", "laptop")

	batch := `{"entries":[
      {"seq":411,"at":1758380000100,"kind":"enumeration","type":"tab.list","outcome":"ok"},
      {"seq":412,"at":1758380000456,"kind":"action","type":"input.click","tab":"t_4k2p9xqa",
       "title":"Sign in to Example","origin":"https://example.com","path":"/login","owner":"user","outcome":"ok"}]}`
	got := f.browser(e, http.MethodPost, wire.RoutePrefix+"/activity", batch)
	if got.status != http.StatusOK {
		t.Fatalf("answered %d: %s", got.status, got.body)
	}
	var push wire.ActivityPushResponse
	got.into(t, &push)
	if push.Accepted != 2 {
		t.Fatalf("accepted %d entries, want 2", push.Accepted)
	}

	read := f.cli(token, http.MethodGet, wire.RoutePrefix+"/activity?browserId="+e.BrowserID, "")
	var feed wire.ActivityResponse
	read.into(t, &feed)
	if len(feed.Entries) != 2 || feed.Entries[0].Seq != 412 {
		t.Fatalf("the feed is %+v, want newest first", feed.Entries)
	}
	if feed.Entries[0].Owner != wire.OwnerUser || feed.Entries[0].Origin != "https://example.com" {
		t.Fatalf("the newest entry is %+v", feed.Entries[0])
	}
}

func TestActivityMirrorOffKeepsTheFeedOnTheMachine(t *testing.T) {
	f := newLive(t, slowTimings)
	e := f.enrol("wizard", "laptop")
	off := false
	if _, err := f.store.MergeBrowserSettingsRetry(context.Background(), e.BrowserID,
		store.SettingsPatch{Patch: wire.SettingsPatch{ActivityMirror: &off}}); err != nil {
		t.Fatalf("MergeBrowserSettingsRetry: %v", err)
	}

	got := f.browser(e, http.MethodPost, wire.RoutePrefix+"/activity",
		`{"entries":[{"seq":1,"at":1758380000100,"kind":"action","type":"nav.url","outcome":"ok"}]}`)
	if got.status != http.StatusOK {
		t.Fatalf("answered %d: %s", got.status, got.body)
	}
	var push wire.ActivityPushResponse
	got.into(t, &push)
	if push.Accepted != 0 {
		t.Fatalf("accepted %d entries with the mirror off", push.Accepted)
	}
	entries, err := f.store.Activity(context.Background(), e.BrowserID, 10)
	if err != nil || len(entries) != 0 {
		t.Fatalf("the mirror holds %v (%v)", entries, err)
	}
}

func TestAnActivityBatchIsCapped(t *testing.T) {
	f := newLive(t, slowTimings)
	e := f.enrol("wizard", "laptop")

	entries := make([]string, 0, wire.MaxActivityBatch+1)
	for i := 0; i <= wire.MaxActivityBatch; i++ {
		entries = append(entries, fmt.Sprintf(`{"seq":%d,"at":%d,"kind":"action","type":"nav.url","outcome":"ok"}`, i, testNow))
	}
	got := f.browser(e, http.MethodPost, wire.RoutePrefix+"/activity",
		`{"entries":[`+strings.Join(entries, ",")+`]}`)
	if got.status != http.StatusBadRequest {
		t.Fatalf("answered %d, want 400: %s", got.status, got.body)
	}
}

func TestTheBrowserRoutesRefuseAWrongKey(t *testing.T) {
	f := newLive(t, slowTimings)
	e := f.enrol("wizard", "laptop")
	bad := &store.Enrolment{BrowserID: e.BrowserID, BrowserKey: strings.Repeat("a", 43)}

	for _, path := range []string{"/results", "/blobs", "/activity", "/queue-state"} {
		got := f.browser(bad, http.MethodPost, wire.RoutePrefix+path, `{}`)
		if got.status != http.StatusUnauthorized {
			t.Fatalf("%s answered %d with a wrong key, want 401", path, got.status)
		}
	}
}
