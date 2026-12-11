package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"time"

	"github.com/ViktorBarzin/browser-bridge/internal/wire"
	"github.com/ViktorBarzin/browser-bridge/server/auth"
	"github.com/ViktorBarzin/browser-bridge/server/blobs"
	"github.com/ViktorBarzin/browser-bridge/server/httpx"
	"github.com/ViktorBarzin/browser-bridge/server/store"
)

// What the extension posts back: results, the payloads too big to put in
// one, its queue depth and the activity feed. Section 3.3 of
// docs/protocol.md.

// MaxResultBody bounds a result body. It is well above MaxJSONBody because
// read.text and read.html carry up to 200000 characters inline before they
// spill into a blob, and well below the blob cap because anything that large
// belongs in a blob.
const MaxResultBody int64 = 1 << 20

// MaxActivityTitle is where a tab title is cut, per section 12.
const MaxActivityTitle = 120

// handlePostResult records the result of one action.
func (s *Server) handlePostResult(w http.ResponseWriter, r *http.Request) {
	id := auth.MustFrom(r.Context())
	ctx := r.Context()

	var req wire.ResultRequest
	if !decodeCapped(w, r, &req, MaxResultBody) {
		return
	}
	if !wire.ValidActionID(req.ActionID) {
		httpx.WriteError(w, wire.CodeBadID, "actionId "+req.ActionID+" is not well formed", "")
		return
	}
	rec, err := s.store.GetAction(ctx, req.ActionID)
	if err != nil {
		writeErr(w, r, err)
		return
	}
	if rec.BrowserID != id.Browser.BrowserID {
		writeErr(w, r, &store.NotOwnerError{Kind: "action", ID: req.ActionID, Owner: id.User})
		return
	}

	in := store.CompleteInput{
		ActionID: req.ActionID, BrowserID: rec.BrowserID,
		Ok: req.Ok, ResultJSON: req.Result, BlobID: req.BlobID,
		FinishedAt: req.FinishedAt,
	}
	if in.FinishedAt == 0 {
		in.FinishedAt = s.now()
	}
	if !req.Ok {
		code, message, hint := resultError(req.Error)
		in.ErrCode, in.ErrMsg, in.ErrHint = code, message, hint
	}
	if req.Tab != nil && req.Tab.Handle != "" {
		if raw, err := json.Marshal(req.Tab); err == nil {
			in.TabJSON = raw
		}
	}

	outcome, err := s.completeAction(ctx, rec, in)
	if err != nil {
		writeErr(w, r, err)
		return
	}
	s.hub.settled(req.ActionID)

	// An action that named no tab has just learned which one it ran on, so
	// the next command with no --tab lands in the same place.
	if rec.Tab == "" && req.Tab != nil && wire.ValidTabHandle(req.Tab.Handle) && rec.SessionID != "" {
		if err := s.store.SetCurrentTab(ctx, rec.SessionID, req.Tab.Handle); err != nil && !store.IsMissing(err) {
			writeErr(w, r, err)
			return
		}
	}
	// The queue moved, so whatever is next can go out now.
	s.hub.poke(rec.BrowserID)

	httpx.WriteJSON(w, http.StatusOK, wire.ResultResponse{
		Ok: true, Duplicate: outcome == store.CompleteDuplicate,
	})
}

// resultError reads the failure half of a result. An unusable code is
// recorded as internal rather than refused: refusing would leave the action
// in the active index, and the extension would be handed the same work again
// on the next pass, which is a re-execution rather than an error message.
func resultError(in *wire.Error) (wire.ErrorCode, string, string) {
	if in == nil {
		return wire.CodeInternal, "the extension reported a failure with no error", ""
	}
	message := in.Message
	if in.Code.Action() {
		return in.Code, message, in.Hint
	}
	if in.Code != "" {
		message = "the extension reported an unknown code " + string(in.Code) + ": " + message
	}
	return wire.CodeInternal, message, in.Hint
}

// completeAction writes the result, re-reading the action on the one
// conflict that is expected: the stream claiming the action as it went out.
func (s *Server) completeAction(ctx context.Context, rec *store.ActionRecord, in store.CompleteInput) (store.CompleteOutcome, error) {
	var last error
	for attempt := 0; attempt < store.MergeRetries; attempt++ {
		in.ExpectedVer = rec.Version
		outcome, err := s.store.CompleteAction(ctx, in)
		if err == nil {
			return outcome, nil
		}
		if !store.IsConflict(err) {
			return outcome, err
		}
		last = err
		fresh, ferr := s.store.GetAction(ctx, in.ActionID)
		if ferr != nil {
			return store.CompleteStored, ferr
		}
		rec = fresh
		select {
		case <-ctx.Done():
			return store.CompleteStored, ctx.Err()
		case <-time.After(store.MergeBackoff):
		}
	}
	return store.CompleteStored, last
}

// --- blobs -------------------------------------------------------------------

// handleUploadBlob takes a large payload out of band. Bytes never travel
// through the stream and never go into Redis.
func (s *Server) handleUploadBlob(w http.ResponseWriter, r *http.Request) {
	id := auth.MustFrom(r.Context())
	ctx := r.Context()

	actionID := r.URL.Query().Get("actionId")
	if !wire.ValidActionID(actionID) {
		httpx.WriteError(w, wire.CodeBadID, "the actionId query parameter is missing or not well formed",
			"a blob is bound to the action that produced it")
		return
	}
	// Content-Length is required, which is what stops a chunked upload from
	// sidestepping the size cap.
	if r.ContentLength < 0 {
		httpx.WriteError(w, wire.CodeLengthRequired, "this upload carries no Content-Length", "")
		return
	}
	if r.ContentLength == 0 {
		httpx.WriteError(w, wire.CodeBadRequest, "this upload carries no bytes", "")
		return
	}
	if r.ContentLength > wire.MaxBlobBytes {
		httpx.WriteError(w, wire.CodeTooLarge,
			strconv.FormatInt(r.ContentLength, 10)+" bytes is over the "+strconv.Itoa(wire.MaxBlobBytes)+" byte cap", "")
		return
	}

	rec, err := s.store.GetAction(ctx, actionID)
	if err != nil {
		writeErr(w, r, err)
		return
	}
	if rec.BrowserID != id.Browser.BrowserID {
		writeErr(w, r, &store.NotOwnerError{Kind: "action", ID: actionID, Owner: id.User})
		return
	}

	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, wire.MaxBlobBytes))
	if err != nil {
		var tooBig *http.MaxBytesError
		if errors.As(err, &tooBig) {
			httpx.WriteError(w, wire.CodeTooLarge, "this upload is over the per blob cap", "")
			return
		}
		httpx.WriteError(w, wire.CodeBadRequest, "the upload did not finish: "+err.Error(), "")
		return
	}

	blobID, err := store.NewBlobID()
	if err != nil {
		writeErr(w, r, err)
		return
	}
	contentType := r.Header.Get("Content-Type")
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	blob, err := s.blobs.Put(blobs.PutInput{
		BlobID: blobID, Owner: rec.Owner, ActionID: actionID,
		ContentType: contentType, Body: body,
	})
	if err != nil {
		writeErr(w, r, err)
		return
	}
	httpx.WriteJSON(w, http.StatusCreated, wire.BlobUploadResponse{
		BlobID: blob.BlobID, Bytes: blob.Bytes, ExpiresAt: blob.ExpiresAt,
	})
}

// handleFetchBlob streams one payload back to the CLI. A blob is dropped 60
// seconds after this succeeds, so a retry works and a poller cannot hold the
// bytes open.
func (s *Server) handleFetchBlob(w http.ResponseWriter, r *http.Request) {
	id := auth.MustFrom(r.Context())
	blobID := r.PathValue("blobId")
	if !wire.ValidBlobID(blobID) {
		httpx.WriteError(w, wire.CodeBadID, "blobId "+blobID+" is not well formed", "")
		return
	}
	blob, ok := s.blobs.Get(blobID)
	if !ok {
		httpx.WriteError(w, wire.CodeNoBlob, "no blob "+blobID,
			"a blob lives ten minutes, or one minute past its first fetch")
		return
	}
	if blob.Owner != id.User {
		writeErr(w, r, &store.NotOwnerError{Kind: "blob", ID: blobID, Owner: id.User})
		return
	}
	w.Header().Set("Content-Type", blob.ContentType)
	w.Header().Set("Content-Length", strconv.FormatInt(blob.Bytes, 10))
	w.Header().Set("Cache-Control", "no-store")
	if _, err := w.Write(blob.Body); err != nil {
		// The fetch did not land, so the blob stays for the retry.
		return
	}
	s.blobs.Fetched(blobID)
}

// --- queue state and activity ------------------------------------------------

// handleQueueState records what the extension is busy with. The record has a
// 25 second TTL, so an extension that stops reporting stops looking busy
// rather than looking busy forever.
func (s *Server) handleQueueState(w http.ResponseWriter, r *http.Request) {
	id := auth.MustFrom(r.Context())
	var req wire.QueueStateRequest
	if !httpx.DecodeJSON(w, r, &req, MaxJSONBody) {
		return
	}
	if req.QueueDepth < 0 || req.OffQueueCount < 0 || req.AttachedTabs < 0 {
		httpx.WriteError(w, wire.CodeBadRequest, "a queue report carries no negative counts", "")
		return
	}
	if req.CurrentAction != "" && !wire.ValidActionID(req.CurrentAction) {
		httpx.WriteError(w, wire.CodeBadID, "currentAction "+req.CurrentAction+" is not well formed", "")
		return
	}
	if err := s.store.PutQueueState(r.Context(), id.Browser.BrowserID, req); err != nil {
		writeErr(w, r, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, wire.OkResponse{Ok: true})
}

// handlePushActivity mirrors the extension's feed so the web UI and the CLI
// can show what the popup shows. The extension's own ring buffer stays
// authoritative, and a browser with activityMirror off keeps the feed on the
// machine.
func (s *Server) handlePushActivity(w http.ResponseWriter, r *http.Request) {
	id := auth.MustFrom(r.Context())
	ctx := r.Context()

	var req wire.ActivityPushRequest
	if !decodeCapped(w, r, &req, MaxResultBody) {
		return
	}
	if len(req.Entries) > wire.MaxActivityBatch {
		httpx.WriteError(w, wire.CodeBadRequest,
			"an activity batch carries at most "+strconv.Itoa(wire.MaxActivityBatch)+" entries", "")
		return
	}
	for i := range req.Entries {
		if k := req.Entries[i].Kind; k != "" && !k.Valid() {
			httpx.WriteError(w, wire.CodeBadRequest, "there is no activity kind "+string(k), "")
			return
		}
		if len(req.Entries[i].Title) > MaxActivityTitle {
			req.Entries[i].Title = req.Entries[i].Title[:MaxActivityTitle]
		}
	}
	if !id.Browser.Settings.ActivityMirror {
		httpx.WriteJSON(w, http.StatusOK, wire.ActivityPushResponse{Accepted: 0})
		return
	}
	accepted, err := s.store.PushActivity(ctx, id.Browser.BrowserID, req.Entries)
	if err != nil {
		writeErr(w, r, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, wire.ActivityPushResponse{Accepted: accepted})
}

// handleReadActivity answers the live feed for one browser, newest first.
func (s *Server) handleReadActivity(w http.ResponseWriter, r *http.Request) {
	id := auth.MustFrom(r.Context())
	ctx := r.Context()

	br, err := s.targetBrowser(ctx, id.User, r.URL.Query().Get("browserId"))
	if err != nil {
		writeErr(w, r, err)
		return
	}
	limit := wire.DefaultActivityLimit
	if raw := r.URL.Query().Get("limit"); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n < 1 || n > wire.MaxActivityLimit {
			httpx.WriteError(w, wire.CodeBadRequest,
				"limit is between 1 and "+strconv.Itoa(wire.MaxActivityLimit), "")
			return
		}
		limit = n
	}
	entries, err := s.store.Activity(ctx, br.BrowserID, limit)
	if err != nil {
		writeErr(w, r, err)
		return
	}
	if entries == nil {
		entries = []wire.ActivityEntry{}
	}
	httpx.WriteJSON(w, http.StatusOK, wire.ActivityResponse{Entries: entries})
}

// decodeCapped reads a JSON body with its own size cap, answering too_large
// rather than bad_request when it is over. It refuses unknown fields for the
// same reason every other route does: a silently ignored field is worse than
// a failed request.
func decodeCapped(w http.ResponseWriter, r *http.Request, v interface{}, cap int64) bool {
	if r.ContentLength > cap {
		httpx.WriteError(w, wire.CodeTooLarge,
			strconv.FormatInt(r.ContentLength, 10)+" bytes is over the "+strconv.FormatInt(cap, 10)+" byte cap",
			"a payload this big belongs in a blob")
		return false
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, cap))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		var tooBig *http.MaxBytesError
		if errors.As(err, &tooBig) {
			httpx.WriteError(w, wire.CodeTooLarge, "this body is over the "+strconv.FormatInt(cap, 10)+" byte cap",
				"a payload this big belongs in a blob")
			return false
		}
		httpx.WriteError(w, wire.CodeBadRequest, "the request body did not parse: "+err.Error(), "")
		return false
	}
	return true
}
