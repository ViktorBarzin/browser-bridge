package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/ViktorBarzin/browser-bridge/internal/wire"
	"github.com/ViktorBarzin/browser-bridge/server/auth"
	"github.com/ViktorBarzin/browser-bridge/server/httpx"
	"github.com/ViktorBarzin/browser-bridge/server/store"
)

// The action lifecycle: intake, the long poll, the cancel, the kill switch
// and the one status call. Section 3.2 of docs/protocol.md.

// MaxIdempotencyKeyLen bounds a caller-supplied key, which becomes part of a
// Redis key.
const MaxIdempotencyKeyLen = 200

// groupColours are the tab group colours Chrome offers. A session takes the
// next one, so two agents driving one browser are visibly different.
var groupColours = []string{"cyan", "orange", "purple", "green", "pink", "blue", "yellow", "red"}

// protocolError is an error a handler raises itself, carrying the code and
// the hint the protocol names for that case. Store errors already carry a
// code; this is for the ones the store has no opinion about.
type protocolError struct {
	code wire.ErrorCode
	msg  string
	hint string
}

func (e *protocolError) Error() string        { return e.msg }
func (e *protocolError) Code() wire.ErrorCode { return e.code }
func fail(code wire.ErrorCode, msg, hint string) error {
	return &protocolError{code: code, msg: msg, hint: hint}
}

// writeErr answers with a handler's own error, or falls back to the store
// error mapping.
func writeErr(w http.ResponseWriter, r *http.Request, err error) {
	var pe *protocolError
	if errors.As(err, &pe) {
		httpx.WriteError(w, pe.code, pe.msg, pe.hint)
		return
	}
	httpx.WriteErrorFrom(w, r, err)
}

// --- intake ------------------------------------------------------------------

// handleCreateAction is the only route that creates work.
func (s *Server) handleCreateAction(w http.ResponseWriter, r *http.Request) {
	id := auth.MustFrom(r.Context())
	ctx := r.Context()

	var req wire.CreateActionRequest
	if !httpx.DecodeJSON(w, r, &req, MaxJSONBody) {
		return
	}
	params, err := validateCreate(&req)
	if err != nil {
		writeErr(w, r, err)
		return
	}

	br, err := s.targetBrowser(ctx, id.User, req.BrowserID)
	if err != nil {
		writeErr(w, r, err)
		return
	}
	// The stop check comes before the liveness check on purpose. After a stop
	// the extension tears its stream down, so both are true, and "you pulled
	// the kill switch" is the more useful of the two answers.
	if br.Stopped() {
		writeErr(w, r, fail(wire.CodeStopped,
			"the kill switch was pulled on "+br.Label+" and it has not resumed",
			"resume from the toolbar popup, then retry"))
		return
	}
	live, _, err := s.store.Live(ctx, br.BrowserID)
	if err != nil {
		writeErr(w, r, err)
		return
	}
	if !live {
		writeErr(w, r, s.noBrowserLive(br.Label))
		return
	}

	sess, err := s.resolveSession(ctx, id, br, r.Header.Get(wire.HeaderSession))
	if err != nil {
		writeErr(w, r, err)
		return
	}

	// An idempotency key is claimed before the action exists, so two racing
	// retries cannot both create one. A claim whose action never appeared is
	// reused rather than orphaned.
	actionID := ""
	if req.IdempotencyKey != "" {
		minted, err := store.NewActionID()
		if err != nil {
			writeErr(w, r, err)
			return
		}
		existing, err := s.store.ClaimIdempotencyKey(ctx, sess.SessionID, req.IdempotencyKey, minted)
		if err != nil {
			writeErr(w, r, err)
			return
		}
		actionID = minted
		if existing != "" {
			if rec, err := s.store.GetAction(ctx, existing); err == nil {
				out, err := s.replayCreate(ctx, rec)
				if err != nil {
					writeErr(w, r, err)
					return
				}
				httpx.WriteJSON(w, http.StatusOK, out)
				return
			}
			actionID = existing
		}
	}

	out, err := s.enqueue(ctx, sess, br, req, params, actionID)
	if err != nil {
		writeErr(w, r, err)
		return
	}
	// Wake the stream so the action goes out now rather than on the next
	// resend tick. A missed poke costs latency, never delivery.
	s.hub.poke(br.BrowserID)
	httpx.WriteJSON(w, http.StatusCreated, out)
}

// validateCreate checks the body the protocol fixes, and hands back the
// params to store.
func validateCreate(req *wire.CreateActionRequest) (json.RawMessage, error) {
	if req.Type == "read.eval" {
		// Removed in 0.2.0: the Chrome Web Store forbids running code that is
		// not in the package. An older CLI still sends it, so say what
		// replaced it rather than only that it is unknown.
		return nil, fail(wire.CodeBadRequest,
			"read.eval was removed in browser-bridge 0.2.0, because the Chrome Web Store forbids running code that is not in the extension",
			"use state, storage, fetch, query --text/--visible/--attr or a text=/role= locator; for raw JavaScript use homelab browser run")
	}
	if !req.Type.Valid() {
		return nil, fail(wire.CodeBadRequest,
			"there is no action type "+string(req.Type)+" in protocol version "+strconv.Itoa(wire.Version),
			"see docs/protocol.md section 14 for the types this version defines")
	}
	if req.BrowserID != "" && !wire.ValidBrowserID(req.BrowserID) {
		return nil, fail(wire.CodeBadID, "browserId "+req.BrowserID+" is not well formed", "")
	}
	if req.Tab != "" && !wire.ValidTabHandle(req.Tab) {
		return nil, fail(wire.CodeBadID, "tab handle "+req.Tab+" is not well formed",
			"run tabs to list the handles this browser knows")
	}
	if req.TimeoutMs != 0 && (req.TimeoutMs < wire.MinActionTimeoutMs || req.TimeoutMs > wire.MaxActionTimeoutMs) {
		return nil, fail(wire.CodeBadRequest,
			"timeoutMs "+strconv.Itoa(req.TimeoutMs)+" is outside the range "+
				strconv.Itoa(wire.MinActionTimeoutMs)+" to "+strconv.Itoa(wire.MaxActionTimeoutMs), "")
	}
	if len(req.IdempotencyKey) > MaxIdempotencyKeyLen {
		return nil, fail(wire.CodeBadRequest, "idempotencyKey is at most 200 characters", "")
	}
	params := req.Params
	if len(params) == 0 {
		return json.RawMessage(`{}`), nil
	}
	var probe map[string]json.RawMessage
	if err := json.Unmarshal(params, &probe); err != nil {
		return nil, fail(wire.CodeBadRequest, "params must be a JSON object: "+err.Error(), "")
	}
	return params, nil
}

// enqueue writes the action, retrying the one conflict that is expected: two
// commands from the same session at once, each bumping the session's version.
func (s *Server) enqueue(ctx context.Context, sess *store.SessionRecord, br *store.BrowserRecord,
	req wire.CreateActionRequest, params json.RawMessage, actionID string) (*wire.CreateActionResponse, error) {

	var last error
	for attempt := 0; attempt < store.MergeRetries; attempt++ {
		out, err := s.store.EnqueueAction(ctx, store.EnqueueInput{
			Session: sess, BrowserID: br.BrowserID, Owner: br.Owner,
			Type: req.Type, ParamsJSON: params, Tab: req.Tab,
			TimeoutMs: req.TimeoutMs, ActionID: actionID,
		})
		if err == nil {
			return &wire.CreateActionResponse{
				ActionID: out.ActionID, SessionID: sess.SessionID, BrowserID: br.BrowserID,
				QueueDepth: out.QueueDepth, Lane: out.Lane,
				CreatedAt: out.CreatedAt, ExpiresAt: out.ExpiresAt,
			}, nil
		}
		if !store.IsConflict(err) {
			return nil, err
		}
		last = err
		fresh, ferr := s.store.GetSession(ctx, sess.SessionID)
		if ferr != nil {
			return nil, ferr
		}
		sess = fresh
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(store.MergeBackoff):
		}
	}
	return nil, last
}

// replayCreate rebuilds the 201 body for an action an idempotency key
// already produced.
func (s *Server) replayCreate(ctx context.Context, rec *store.ActionRecord) (*wire.CreateActionResponse, error) {
	depth, err := s.store.QueueDepth(ctx, rec.BrowserID)
	if err != nil {
		return nil, err
	}
	return &wire.CreateActionResponse{
		ActionID: rec.ActionID, SessionID: rec.SessionID, BrowserID: rec.BrowserID,
		QueueDepth: depth, Lane: rec.Lane, CreatedAt: rec.CreatedAt, ExpiresAt: rec.ExpiresAt,
	}, nil
}

// targetBrowser answers which browser an action is for: the one named, then
// the caller's default, then the only one they have.
func (s *Server) targetBrowser(ctx context.Context, owner, named string) (*store.BrowserRecord, error) {
	if named != "" {
		rec, err := s.store.GetBrowser(ctx, named)
		if err != nil {
			return nil, err
		}
		if rec.Owner != owner {
			return nil, &store.NotOwnerError{Kind: "browser", ID: named, Owner: owner}
		}
		if rec.Revoked() {
			return nil, &store.RevokedError{BrowserID: named}
		}
		return rec, nil
	}
	if def, err := s.store.DefaultBrowser(ctx, owner); err != nil {
		return nil, err
	} else if def != "" {
		rec, err := s.store.GetBrowser(ctx, def)
		if err == nil && rec.Owner == owner && !rec.Revoked() {
			return rec, nil
		}
		// A default pointing at a revoked or expired record is stale. Fall
		// through and answer from what the user actually has.
	}
	views, err := s.store.ListBrowsers(ctx, owner)
	if err != nil {
		return nil, err
	}
	switch len(views) {
	case 0:
		return nil, s.noBrowserEnrolled(owner)
	case 1:
		rec := views[0].BrowserRecord
		return &rec, nil
	default:
		return nil, fail(wire.CodeNoDefaultBrowser,
			"you have "+strconv.Itoa(len(views))+" enrolled browsers and none is marked default",
			"pass --browser, or mark one default at "+s.cfg.BaseURL+"/settings")
	}
}

// noBrowserEnrolled and noBrowserLive are the two halves of the error an
// agent hits most. Both name the fix, and both point at the sibling tool for
// the case where the human's own session is not actually needed.
func (s *Server) noBrowserEnrolled(owner string) error {
	return fail(wire.CodeNoBrowserLive,
		"no browser is enrolled for "+owner,
		"run the installer on the machine that has Chrome: "+s.installCommand()+
			", or on Windows in PowerShell: "+s.windowsInstallCommand()+". If you do not need the human's logged-in session, use homelab browser run instead")
}

func (s *Server) noBrowserLive(label string) error {
	return fail(wire.CodeNoBrowserLive,
		"no extension stream is open for "+label,
		"open Chrome on the machine you enrolled, the extension reconnects on its own within about 30 seconds. "+
			"If you do not need the human's logged-in session, use homelab browser run instead")
}

// resolveSession gives the session an action runs under: the pinned one, the
// caller's existing one for this browser, or a fresh one. Sessions are minted
// lazily, and reusing one is what carries the current tab from one command to
// the next.
func (s *Server) resolveSession(ctx context.Context, id *auth.Identity, br *store.BrowserRecord, pinned string) (*store.SessionRecord, error) {
	if pinned != "" {
		if !wire.ValidSessionID(pinned) {
			return nil, fail(wire.CodeBadID, "sessionId "+pinned+" is not well formed", "")
		}
		sess, err := s.store.GetSession(ctx, pinned)
		if err != nil {
			return nil, err
		}
		if sess.Owner != id.User {
			return nil, &store.NotOwnerError{Kind: "session", ID: pinned, Owner: id.User}
		}
		if sess.BrowserID != br.BrowserID {
			ver, err := s.store.BindSession(ctx, sess, br.BrowserID)
			if err != nil {
				return nil, err
			}
			sess.BrowserID, sess.Version = br.BrowserID, ver
		}
		return sess, nil
	}
	sess, err := s.store.SessionForBrowser(ctx, id.User, br.BrowserID, id.OSUser)
	if err != nil {
		return nil, err
	}
	if sess != nil {
		return sess, nil
	}
	existing, err := s.store.ListSessions(ctx, id.User)
	if err != nil {
		return nil, err
	}
	return s.store.CreateSession(ctx, store.CreateSessionInput{
		Owner: id.User, BrowserID: br.BrowserID, OSUser: id.OSUser,
		GroupColor: groupColours[len(existing)%len(groupColours)],
	})
}

// --- the poll ----------------------------------------------------------------

// handleGetAction reads an action's state and, once it exists, its result.
// It long polls: the server holds the request until the action reaches a
// terminal state or the caller's wait elapses, so the CLI never polls on a
// timer.
func (s *Server) handleGetAction(w http.ResponseWriter, r *http.Request) {
	id := auth.MustFrom(r.Context())
	ctx := r.Context()
	actionID := r.PathValue("actionId")
	if !wire.ValidActionID(actionID) {
		httpx.WriteError(w, wire.CodeBadID, "actionId "+actionID+" is not well formed", "")
		return
	}
	wait, err := parseWait(r.URL.Query().Get("wait"))
	if err != nil {
		writeErr(w, r, err)
		return
	}

	deadline := time.Now().Add(wait)
	// One timer for the caller's wait and one ticker for the backstop, both
	// outside the loop: a timer per iteration would leave fifty of them
	// pending behind a twenty five second poll.
	overall := time.NewTimer(time.Until(deadline))
	defer overall.Stop()
	backstop := time.NewTicker(s.timings.PollBackstop)
	defer backstop.Stop()

	swept := false
	for {
		rec, err := s.store.GetAction(ctx, actionID)
		if err != nil {
			writeErr(w, r, err)
			return
		}
		if rec.Owner != id.User {
			writeErr(w, r, &store.NotOwnerError{Kind: "action", ID: actionID, Owner: id.User})
			return
		}
		// Nothing sweeps a browser with no stream open, so a poll is what
		// notices that an action passed its cutoff while Chrome was shut.
		if !swept && !rec.State.Terminal() && rec.ExpiresAt > 0 && s.now() > rec.ExpiresAt {
			swept = true
			if gone, serr := s.store.SweepExpired(ctx, rec.BrowserID); serr == nil {
				s.hub.settled(gone...)
				continue
			}
		}
		if rec.State.Terminal() || !time.Now().Before(deadline) {
			status, err := s.actionStatus(ctx, rec)
			if err != nil {
				writeErr(w, r, err)
				return
			}
			httpx.WriteJSON(w, http.StatusOK, status)
			return
		}

		settled, release := s.hub.wait(actionID)
		select {
		case <-settled:
		case <-backstop.C:
		case <-overall.C:
		case <-ctx.Done():
			release()
			return
		}
		release()
	}
}

func parseWait(raw string) (time.Duration, error) {
	if raw == "" {
		return wire.DefaultPollWaitMs * time.Millisecond, nil
	}
	ms, err := strconv.Atoi(raw)
	if err != nil || ms < 0 || ms > wire.MaxPollWaitMs {
		return 0, fail(wire.CodeBadRequest,
			"wait must be a whole number of milliseconds between 0 and "+strconv.Itoa(wire.MaxPollWaitMs), "")
	}
	return time.Duration(ms) * time.Millisecond, nil
}

// actionStatus builds the answer for one action, and marks a finished one
// delivered on its first read.
func (s *Server) actionStatus(ctx context.Context, rec *store.ActionRecord) (*wire.ActionStatus, error) {
	out := &wire.ActionStatus{
		ActionID: rec.ActionID, State: rec.State,
		StartedAt: rec.StartedAt,
	}
	if rank, ok, err := s.store.IndexRank(ctx, rec.BrowserID, rec.ActionID); err == nil && ok {
		position := rank
		out.QueuePosition = &position
	}
	if !rec.State.Terminal() {
		return out, nil
	}

	res, err := s.store.GetResult(ctx, rec.ActionID)
	if err != nil {
		return nil, err
	}
	if res == nil {
		return out, nil
	}
	out.FinishedAt = res.FinishedAt
	if len(res.ResultJSON) > 0 {
		out.Result = res.ResultJSON
	}
	if rec.State == wire.StateDone {
		ok := res.Ok
		out.Ok = &ok
	}
	if res.ErrCode != "" {
		out.Error = &wire.Error{
			Code: res.ErrCode, Message: res.ErrMsg, Hint: res.ErrHint,
			Retryable: false,
		}
	}
	if len(res.TabJSON) > 0 {
		var tab wire.TabRef
		if json.Unmarshal(res.TabJSON, &tab) == nil && tab.Handle != "" {
			out.Tab = &tab
		}
	}
	if res.BlobID != "" {
		ref := &wire.BlobRef{BlobID: res.BlobID}
		if b, ok := s.blobs.Get(res.BlobID); ok {
			ref.Bytes, ref.ContentType = b.Bytes, b.ContentType
		}
		out.Blob = ref
	}
	if res.DeliveredAt == 0 {
		if err := s.store.MarkDelivered(ctx, rec.ActionID); err != nil {
			return nil, err
		}
	}
	return out, nil
}

// --- cancel and the kill switch ----------------------------------------------

// handleCancelAction drops a queued action. One already running cannot be
// recalled, and the kill switch is the lever then.
func (s *Server) handleCancelAction(w http.ResponseWriter, r *http.Request) {
	id := auth.MustFrom(r.Context())
	ctx := r.Context()
	actionID := r.PathValue("actionId")
	if !wire.ValidActionID(actionID) {
		httpx.WriteError(w, wire.CodeBadID, "actionId "+actionID+" is not well formed", "")
		return
	}
	rec, err := s.store.GetAction(ctx, actionID)
	if err != nil {
		writeErr(w, r, err)
		return
	}
	if rec.Owner != id.User {
		writeErr(w, r, &store.NotOwnerError{Kind: "action", ID: actionID, Owner: id.User})
		return
	}
	state, err := s.store.CancelAction(ctx, actionID)
	if err != nil {
		writeErr(w, r, err)
		return
	}
	s.hub.settled(actionID)
	s.hub.cancel(rec.BrowserID, actionID, wire.ReasonCancelled)
	httpx.WriteJSON(w, http.StatusOK, wire.CancelActionResponse{State: state})
}

// handleStop is the kill switch. Three callers reach it: the CLI with a
// bearer, a signed-in human through /v1/ui/control/stop, and the extension
// itself.
//
// The extension's call is the one that keeps the two halves of the popup's
// Stop in step. That button tears the browser down locally first and with no
// round trip, because the case where a human most wants to stop an agent
// includes the case where the network is the problem. The post that follows
// is what cancels the queue on this side. Without it a local stop only
// postpones the action: the queue keeps it, Resume replays it, and the click
// the human stopped happens twenty seconds later.
func (s *Server) handleStop(w http.ResponseWriter, r *http.Request) {
	id := auth.MustFrom(r.Context())
	ctx := r.Context()

	var req wire.StopRequest
	if r.ContentLength != 0 {
		if !httpx.DecodeJSON(w, r, &req, MaxJSONBody) {
			return
		}
	}
	// A browser credential names exactly one browser and may stop only that
	// one, whatever the body says.
	if id.Kind == auth.KindBrowser && id.Browser != nil {
		req.BrowserID = id.Browser.BrowserID
	}
	br, err := s.targetBrowser(ctx, id.User, req.BrowserID)
	if err != nil {
		writeErr(w, r, err)
		return
	}

	// Read the index first, so the poll on each cancelled action can be woken
	// by id rather than left to its backstop.
	members, _ := s.store.IndexMembers(ctx, br.BrowserID)
	epoch, cancelled, err := s.store.PullStop(ctx, br.BrowserID)
	if err != nil {
		writeErr(w, r, err)
		return
	}
	s.hub.settled(members...)
	s.hub.control(br.BrowserID, wire.ControlFrame{Op: wire.OpStop, StopEpoch: epoch})

	live, _, err := s.store.Live(ctx, br.BrowserID)
	if err != nil {
		writeErr(w, r, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, wire.StopResponse{
		BrowserID: br.BrowserID, StopEpoch: epoch, Cancelled: cancelled, BrowserLive: live,
	})
}

// --- status ------------------------------------------------------------------

// handleStatus answers "can I drive a browser right now". It needs no browser
// and answers while Chrome is shut, which is what makes it the first thing to
// run.
func (s *Server) handleStatus(w http.ResponseWriter, r *http.Request) {
	id := auth.MustFrom(r.Context())
	ctx := r.Context()

	out := wire.StatusResponse{
		Server: wire.ServerInfo{
			Version: s.cfg.Version, Protocol: wire.Version,
			StoreOk: s.store.Ping(ctx) == nil,
		},
		User: id.User,
	}
	br, err := s.targetBrowser(ctx, id.User, "")
	if err != nil {
		// No browser, or no default. Neither is a failure of this call: the
		// point of it is to say so.
		httpx.WriteJSON(w, http.StatusOK, out)
		return
	}
	live, _, err := s.store.Live(ctx, br.BrowserID)
	if err != nil {
		writeErr(w, r, err)
		return
	}
	depth, err := s.store.QueueDepth(ctx, br.BrowserID)
	if err != nil {
		writeErr(w, r, err)
		return
	}
	status := &wire.BrowserStatus{
		BrowserID: br.BrowserID, Label: br.Label, Live: live, Stopped: br.Stopped(),
		QueueDepth: depth, ExtensionVersion: br.ExtVersion,
	}
	if qs, err := s.store.QueueState(ctx, br.BrowserID); err == nil && qs != nil && qs.CurrentAction != "" {
		current := qs.CurrentAction
		status.CurrentAction = &current
	}
	out.Browser = status

	if sess, err := s.store.SessionForBrowser(ctx, id.User, br.BrowserID, id.OSUser); err == nil && sess != nil {
		out.Session = &wire.SessionInfo{
			SessionID: sess.SessionID, ExpiresAt: sess.DeadlineAt, CurrentTab: sess.CurrentTab,
		}
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}
