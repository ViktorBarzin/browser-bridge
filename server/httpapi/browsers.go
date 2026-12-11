package httpapi

import (
	"context"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/ViktorBarzin/browser-bridge/internal/wire"
	"github.com/ViktorBarzin/browser-bridge/server/auth"
	"github.com/ViktorBarzin/browser-bridge/server/httpx"
	"github.com/ViktorBarzin/browser-bridge/server/store"
)

// handleListBrowsers answers GET /v1/browsers for the caller's own browsers.
// Live reads the liveness key and nothing else; the presence of an enrolment
// record never means a browser is connected.
func (s *Server) handleListBrowsers(w http.ResponseWriter, r *http.Request) {
	id := auth.MustFrom(r.Context())
	views, err := s.store.ListBrowsers(r.Context(), id.User)
	if err != nil {
		httpx.WriteErrorFrom(w, r, err)
		return
	}
	out := wire.BrowsersResponse{Browsers: make([]wire.Browser, 0, len(views))}
	for _, v := range views {
		out.Browsers = append(out.Browsers, v.Wire())
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}

// handleSetDefault marks one of the caller's browsers as the one an agent gets
// when it names none.
func (s *Server) handleSetDefault(w http.ResponseWriter, r *http.Request) {
	id := auth.MustFrom(r.Context())
	browserID := r.PathValue("id")
	if err := s.store.SetDefaultBrowser(r.Context(), id.User, browserID); err != nil {
		httpx.WriteErrorFrom(w, r, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, wire.OkResponse{Ok: true})
}

// handlePatchBrowser renames a browser or merges its settings. The merge is
// field by field under the record's version check, and the handler is the
// caller that retries a conflict, per section 8.2. Two open settings tabs
// cannot revert each other.
func (s *Server) handlePatchBrowser(w http.ResponseWriter, r *http.Request) {
	id := auth.MustFrom(r.Context())
	browserID := r.PathValue("id")

	var req wire.PatchBrowserRequest
	if !httpx.DecodeJSON(w, r, &req, MaxJSONBody) {
		return
	}
	if len(req.Label) > MaxLabelLen {
		httpx.WriteError(w, wire.CodeBadRequest, "label is at most 120 characters", "")
		return
	}
	if req.Label == "" && req.Settings == nil {
		httpx.WriteError(w, wire.CodeBadRequest, "nothing to change", "send a label, a settings object, or both")
		return
	}
	if err := s.ownsBrowser(r, id.User, browserID); err != nil {
		httpx.WriteErrorFrom(w, r, err)
		return
	}

	patch := store.SettingsPatch{}
	if req.Settings != nil {
		patch.Patch = *req.Settings
	}
	if req.Label != "" {
		label := strings.TrimSpace(req.Label)
		patch.Label = &label
	}
	rec, err := s.store.MergeBrowserSettingsRetry(r.Context(), browserID, patch)
	if err != nil {
		httpx.WriteErrorFrom(w, r, err)
		return
	}
	// The extension reads settings off the stream, so a change has to go out
	// now rather than wait for the next reconnect.
	s.hub.settingsChanged(browserID)
	httpx.WriteJSON(w, http.StatusOK, browserPatchResponse{
		BrowserID: rec.BrowserID,
		Label:     rec.Label,
		Settings:  rec.Settings,
	})
}

// browserPatchResponse is what PATCH answers with. The protocol fixes the
// request shape and leaves the response open, so this echoes back exactly
// what is now stored.
type browserPatchResponse struct {
	BrowserID string        `json:"browserId"`
	Label     string        `json:"label"`
	Settings  wire.Settings `json:"settings"`
}

// handleRevokeBrowser invalidates an enrolment. It is idempotent: revoking a
// browser that is already revoked succeeds, because the human clicking twice
// wants the same end state.
func (s *Server) handleRevokeBrowser(w http.ResponseWriter, r *http.Request) {
	id := auth.MustFrom(r.Context())
	if err := s.revokeBrowser(r.Context(), id.User, r.PathValue("id")); err != nil {
		httpx.WriteErrorFrom(w, r, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, wire.OkResponse{Ok: true})
}

// revokeBrowser revokes one of owner's browsers and cuts the stream it holds.
func (s *Server) revokeBrowser(ctx context.Context, owner, browserID string) error {
	// Read the index before the revoke, because the revoke is what makes the
	// browser unreachable and the poll on each of these actions should be
	// woken by id rather than left to its backstop.
	members, _ := s.store.IndexMembers(ctx, browserID)

	if err := s.store.RevokeBrowser(ctx, owner, browserID); err != nil {
		return err
	}

	// Blanking the key hash is what a reconnect trips over. It does nothing
	// at all to the stream that is already open, and that is the one holding
	// the debugger on the human's tabs. Without the two lines below the
	// stream goes on resending queued actions every 5 seconds, the extension
	// runs them, and Chrome's "started debugging this browser" bar stays up
	// after the human pressed Revoke.
	if _, err := s.store.AbandonQueue(ctx, browserID); err != nil {
		slog.Warn("browser-bridge: could not clear the queue on revoke",
			"browser", browserID, "err", err)
	}
	s.hub.settled(members...)
	s.hub.terminate(browserID, wire.ControlFrame{
		Op:     wire.OpRevoked,
		Reason: "this enrolment was revoked",
	})
	return nil
}

// ownsBrowser checks the caller owns a browser before a write that the store
// script does not itself scope to an owner.
func (s *Server) ownsBrowser(r *http.Request, owner, browserID string) error {
	rec, err := s.store.GetBrowser(r.Context(), browserID)
	if err != nil {
		return err
	}
	if rec.Owner != owner {
		return &store.NotOwnerError{Kind: "browser", ID: browserID, Owner: owner}
	}
	if rec.Revoked() {
		return &store.RevokedError{BrowserID: browserID}
	}
	return nil
}

// --- token provisioning ------------------------------------------------------

// handleMintToken provisions a CLI token for one OS user. The token is
// returned once and never again; the provisioner writes it to
// ~/.config/browser-bridge/token at mode 0600. Who calls this and when is the
// infra batch's scope.
func (s *Server) handleMintToken(w http.ResponseWriter, r *http.Request) {
	var req wire.AdminTokenRequest
	if !httpx.DecodeJSON(w, r, &req, MaxJSONBody) {
		return
	}
	if !auth.ValidUsername(req.OSUser) {
		httpx.WriteError(w, wire.CodeBadRequest, "osUser is not a usable name",
			"letters, digits, and . - _ @ +")
		return
	}
	// Canonicalise exactly as the UI path does, or a token minted from
	// roster.yaml's short form can never see a browser enrolled through a
	// header carrying the full email address. That mismatch shipped in
	// v0.1.0 and presented as "no browser enrolled" against a live browser.
	req.AuthentikUser = auth.CanonicalUser(req.AuthentikUser)
	if !auth.ValidUsername(req.AuthentikUser) {
		httpx.WriteError(w, wire.CodeBadRequest, "authentikUser is not a usable name",
			"letters, digits, and . - _ @ +")
		return
	}
	token, err := s.store.MintCLIToken(r.Context(), req.AuthentikUser, req.OSUser)
	if err != nil {
		httpx.WriteErrorFrom(w, r, err)
		return
	}
	httpx.WriteJSON(w, http.StatusCreated, wire.AdminTokenResponse{Token: token, OSUser: req.OSUser})
}

// handleRevokeToken drops one OS user's token.
func (s *Server) handleRevokeToken(w http.ResponseWriter, r *http.Request) {
	osUser := r.PathValue("osUser")
	if !auth.ValidUsername(osUser) {
		httpx.WriteError(w, wire.CodeBadRequest, "osUser is not a usable name", "")
		return
	}
	if err := s.store.RevokeCLIToken(r.Context(), osUser); err != nil {
		httpx.WriteErrorFrom(w, r, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, wire.OkResponse{Ok: true})
}

// guestRemovalResponse is what DELETE /v1/provision/guests/{name} answers.
type guestRemovalResponse struct {
	Ok              bool `json:"ok"`
	BrowsersRevoked int  `json:"browsersRevoked"`
}

// handleRemoveGuest takes back a guest the provisioner minted as
// guest-<name>. Every browser the guest owns is revoked first, which cuts
// its stream, then the token goes, then any pair code the guest minted and
// has not redeemed, and a last sweep revokes a browser such a code enrolled
// meanwhile. Nothing is left that the guest could use and nobody could
// revoke. Removing a guest that is already gone answers the same end state.
func (s *Server) handleRemoveGuest(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	// The prefix check is what keeps a typo on this route from removing a
	// real user. The UI path refuses guest- names, so no Authentik account
	// owns anything under them.
	if !auth.IsGuest(name) || name == auth.GuestPrefix || !auth.ValidUsername(name) {
		httpx.WriteError(w, wire.CodeBadRequest,
			"only a guest can be removed here, and a guest's name is "+auth.GuestPrefix+"<name>",
			"letters, digits, and . - _ @ + after the prefix")
		return
	}
	// The mint route canonicalises the owner, so the browsers are under the
	// canonical form while the token is under the name as given.
	owner := auth.CanonicalUser(name)
	revoked, err := s.revokeAllBrowsers(r.Context(), owner)
	if err != nil {
		httpx.WriteErrorFrom(w, r, err)
		return
	}
	if err := s.store.RevokeCLIToken(r.Context(), name); err != nil && store.ErrorCode(err) != wire.CodeNoCredential {
		httpx.WriteErrorFrom(w, r, err)
		return
	}
	if _, err := s.store.DropPairCodes(r.Context(), owner); err != nil {
		httpx.WriteErrorFrom(w, r, err)
		return
	}
	late, err := s.revokeAllBrowsers(r.Context(), owner)
	if err != nil {
		httpx.WriteErrorFrom(w, r, err)
		return
	}
	revoked += late
	slog.Info("browser-bridge: guest removed", "guest", name, "browsersRevoked", revoked)
	httpx.WriteJSON(w, http.StatusOK, guestRemovalResponse{Ok: true, BrowsersRevoked: revoked})
}

// revokeAllBrowsers revokes every browser owner has and says how many.
func (s *Server) revokeAllBrowsers(ctx context.Context, owner string) (int, error) {
	views, err := s.store.ListBrowsers(ctx, owner)
	if err != nil {
		return 0, err
	}
	for i, v := range views {
		if err := s.revokeBrowser(ctx, owner, v.BrowserID); err != nil {
			return i, err
		}
	}
	return len(views), nil
}

// --- health ------------------------------------------------------------------

// handleLive is about the process, not its dependency. It stays up while
// Redis is down, because restarting the pod would not bring Redis back.
func (s *Server) handleLive(w http.ResponseWriter, r *http.Request) {
	httpx.WriteJSON(w, http.StatusOK, healthResponse{
		Ok: true, Version: s.cfg.Version, Protocol: wire.Version,
	})
}

// handleReady reports whether the server can actually do its job, which means
// Redis is reachable. It fails closed.
func (s *Server) handleReady(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := contextWithTimeout(r, 2*time.Second)
	defer cancel()
	if err := s.store.Ping(ctx); err != nil {
		httpx.WriteJSON(w, http.StatusServiceUnavailable, healthResponse{
			Ok: false, Version: s.cfg.Version, Protocol: wire.Version,
			Store: "unreachable",
		})
		return
	}
	httpx.WriteJSON(w, http.StatusOK, healthResponse{
		Ok: true, Version: s.cfg.Version, Protocol: wire.Version, Store: "ok",
	})
}

type healthResponse struct {
	Ok       bool   `json:"ok"`
	Version  string `json:"version"`
	Protocol int    `json:"protocol"`
	Store    string `json:"store,omitempty"`
}
