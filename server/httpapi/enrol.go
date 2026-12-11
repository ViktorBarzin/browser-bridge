package httpapi

import (
	"net/http"
	"strings"
	"time"

	"github.com/ViktorBarzin/browser-bridge/internal/wire"
	"github.com/ViktorBarzin/browser-bridge/server/auth"
	"github.com/ViktorBarzin/browser-bridge/server/httpx"
	"github.com/ViktorBarzin/browser-bridge/server/store"
)

// MaxLabelLen bounds a browser label. It is rendered on the settings page and
// in the popup, so an unbounded one is a layout problem as much as a storage
// one.
const MaxLabelLen = 120

// MaxNonceLen bounds the enrolment nonce. The server never interprets it; the
// extension checks it against the one it generated, which is what stops
// another page injecting a credential the extension did not ask for.
const MaxNonceLen = 128

// ValidExtensionID reports whether s looks like a Chrome extension id: 32
// characters over a-p, which is how Chrome renders the first 128 bits of the
// signing key's SHA-256.
func ValidExtensionID(s string) bool {
	if len(s) != 32 {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < 'a' || s[i] > 'p' {
			return false
		}
	}
	return true
}

// acceptExtensionID resolves the extension id a page may hand a credential
// to. Two are allowed: the id the signing key derives, which the installer
// pins and BB_EXTENSION_ID carries into this process (an unpacked build
// shares it, because the manifest pins the same public key), and the id the
// Chrome Web Store gave its own copy, from BB_STORE_EXTENSION_ID. A name the
// page did not give means the self-hosted one.
//
// Checking the shape alone is not enough, and the gap is not theoretical. The
// id in ?ext= is where the page sends the browserId and browserKey over
// chrome.runtime.sendMessage. A signed-in user who opens
// /enrol?ext=<someone else's extension id> is shown their own name, one
// click mints a real credential owned by them, and it goes to that extension,
// which then holds a live stream into their browser. The same slip with no
// attacker mints a phantom browser, marks it default, and every later agent
// command resolves to a browser that will never connect.
func (s *Server) acceptExtensionID(named string) (string, error) {
	configured := strings.TrimSpace(s.cfg.ExtensionID)
	if !ValidExtensionID(configured) {
		return "", fail(wire.CodeInternal,
			"this server has no extension id, so it cannot hand a credential to anything",
			"set BB_EXTENSION_ID to the id the signing key derives")
	}
	switch named {
	case "", configured:
		return configured, nil
	case s.cfg.StoreExtensionID:
		// Reached only with a non-empty name, so an unset store id matches
		// nothing.
		return named, nil
	}
	return "", fail(wire.CodeBadRequest,
		"this server only hands credentials to the extension it publishes",
		"open the page from the extension itself, which fills in the right id")
}

// handleEnrolPage renders the page the extension opens on install. Authentik
// gates it, so by the time it renders the human is signed in and the server
// knows who they are.
func (s *Server) handleEnrolPage(w http.ResponseWriter, r *http.Request) {
	id := auth.MustFrom(r.Context())
	ext := strings.TrimSpace(r.URL.Query().Get("ext"))
	nonce := strings.TrimSpace(r.URL.Query().Get("nonce"))
	if !ValidExtensionID(ext) {
		httpx.WriteError(w, wire.CodeBadRequest,
			"that is not a Chrome extension id",
			"the extension opens this page itself, with ext and nonce already filled in")
		return
	}
	ext, err := s.acceptExtensionID(ext)
	if err != nil {
		writeErr(w, r, err)
		return
	}
	if nonce == "" || len(nonce) > MaxNonceLen {
		httpx.WriteError(w, wire.CodeBadRequest,
			"this page needs the nonce the extension generated",
			"reinstall the extension, or open the page from the extension's toolbar icon")
		return
	}
	count := 0
	if list, err := s.store.ListBrowsers(r.Context(), id.User); err == nil {
		count = len(list)
	}
	s.render(w, r, "enrol.html", enrolPageData{
		User:         id.User,
		ExtensionID:  ext,
		Nonce:        nonce,
		BaseURL:      s.cfg.BaseURL,
		Version:      s.cfg.Version,
		AlreadyCount: count,
	})
}

type enrolPageData struct {
	User         string
	ExtensionID  string
	Nonce        string
	BaseURL      string
	Version      string
	AlreadyCount int
}

// handleEnrol mints a browser credential for the signed-in user. It is
// returned once and never again.
func (s *Server) handleEnrol(w http.ResponseWriter, r *http.Request) {
	id := auth.MustFrom(r.Context())
	var req wire.EnrolRequest
	if !httpx.DecodeJSON(w, r, &req, MaxJSONBody) {
		return
	}
	if !ValidExtensionID(req.ExtensionID) {
		httpx.WriteError(w, wire.CodeBadRequest, "extensionId is not a Chrome extension id", "")
		return
	}
	if _, err := s.acceptExtensionID(req.ExtensionID); err != nil {
		writeErr(w, r, err)
		return
	}
	if req.Nonce == "" || len(req.Nonce) > MaxNonceLen {
		httpx.WriteError(w, wire.CodeBadRequest, "nonce is required and at most 128 characters", "")
		return
	}
	if len(req.Label) > MaxLabelLen {
		httpx.WriteError(w, wire.CodeBadRequest, "label is at most 120 characters", "")
		return
	}
	if !s.rateLimitByUser(id.User, "enrol", EnrolRateLimit, time.Hour, w, r) {
		return
	}

	label := strings.TrimSpace(req.Label)
	if label == "" {
		label = "Chrome"
	}
	enrolment, err := s.store.EnrolBrowser(r.Context(), store.EnrolInput{Owner: id.User, Label: label})
	if err != nil {
		httpx.WriteErrorFrom(w, r, err)
		return
	}
	httpx.WriteJSON(w, http.StatusCreated, wire.EnrolResponse{
		BrowserID:  enrolment.BrowserID,
		BrowserKey: enrolment.BrowserKey,
		ExpiresAt:  enrolment.ExpiresAt,
		Default:    enrolment.Default,
	})
}

// handlePairCreate mints a pair code. It takes the CLI credential, so nobody
// can mint a browser credential from the browser side.
func (s *Server) handlePairCreate(w http.ResponseWriter, r *http.Request) {
	id := auth.MustFrom(r.Context())
	req := wire.PairRequest{}
	if r.ContentLength > 0 {
		if !httpx.DecodeJSON(w, r, &req, MaxJSONBody) {
			return
		}
	}
	if len(req.Label) > MaxLabelLen {
		httpx.WriteError(w, wire.CodeBadRequest, "label is at most 120 characters", "")
		return
	}
	out, err := s.store.CreatePairCode(r.Context(), id.User, strings.TrimSpace(req.Label))
	if err != nil {
		httpx.WriteErrorFrom(w, r, err)
		return
	}
	httpx.WriteJSON(w, http.StatusCreated, out)
}

// handlePairRedeem turns a code into an enrolment. The code is the credential
// on this route, because the browser has no id and no key yet, and the
// enrolment inherits the owner of the CLI token that minted the code. Identity
// flows from the authenticated side; the browser never says who it belongs to.
func (s *Server) handlePairRedeem(w http.ResponseWriter, r *http.Request) {
	var req wire.PairRedeemRequest
	if !httpx.DecodeJSON(w, r, &req, MaxJSONBody) {
		return
	}
	if !wire.ValidPairCode(req.Code) {
		httpx.WriteError(w, wire.CodeBadCode, "that is not a pair code",
			"run homelab browser bridge pair to get one")
		return
	}
	if !ValidExtensionID(req.ExtensionID) {
		httpx.WriteError(w, wire.CodeBadRequest, "extensionId is not a Chrome extension id", "")
		return
	}
	if _, err := s.acceptExtensionID(req.ExtensionID); err != nil {
		writeErr(w, r, err)
		return
	}
	if len(req.Label) > MaxLabelLen {
		httpx.WriteError(w, wire.CodeBadRequest, "label is at most 120 characters", "")
		return
	}
	enrolment, owner, err := s.store.RedeemPairCode(r.Context(), req.Code, strings.TrimSpace(req.Label))
	if err != nil {
		httpx.WriteErrorFrom(w, r, err)
		return
	}
	httpx.WriteJSON(w, http.StatusCreated, wire.PairRedeemResponse{
		BrowserID:  enrolment.BrowserID,
		BrowserKey: enrolment.BrowserKey,
		Owner:      owner,
		ExpiresAt:  enrolment.ExpiresAt,
	})
}
