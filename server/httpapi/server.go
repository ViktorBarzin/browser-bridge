// Package httpapi is browser-bridge's HTTP surface: enrolment and the browser
// registry, token provisioning, the extension artifacts, and the action
// lifecycle. The lifecycle is the SSE stream the extension holds open
// (stream.go), action intake and the long poll (actions.go), and results,
// blobs, queue state and the activity mirror (results.go).
//
// The live dashboard is not here yet; it mounts on the same router.
package httpapi

import (
	"context"
	"errors"
	"html/template"
	"net/http"
	"strings"
	"sync/atomic"
	"time"

	"github.com/ViktorBarzin/browser-bridge/internal/wire"
	"github.com/ViktorBarzin/browser-bridge/server/auth"
	"github.com/ViktorBarzin/browser-bridge/server/blobs"
	"github.com/ViktorBarzin/browser-bridge/server/httpx"
	"github.com/ViktorBarzin/browser-bridge/server/store"
)

// Static artifact names under CRXDir.
const (
	// CRXFileName is the packed, signed extension.
	CRXFileName = "browser_bridge.crx"
	// InstallScriptName is the one-liner's target.
	InstallScriptName = "install.sh"
	// WindowsInstallScriptName is the PowerShell one-liner's target.
	WindowsInstallScriptName = "install.ps1"
	// ZIPFileName is the same extension with the CRX header removed, for
	// "Load unpacked". macOS and Windows both refuse to force-install an
	// off-store extension unless the machine is MDM-enrolled or
	// domain-joined, so on those two this is the install path, not a
	// convenience.
	ZIPFileName = "browser_bridge.zip"
)

// Rate limits. The CRX routes take no credential, so theirs is the tightest
// thing standing between the internet and a static file; the others bound how
// fast a credential can be guessed or a record created.
const (
	// CRXRateLimit is per IP per minute across the whole /crx prefix.
	CRXRateLimit = 30
	// RedeemRateLimit is per IP per minute on pair-code redemption.
	RedeemRateLimit = 10
	// EnrolRateLimit is per signed-in user per hour. A human enrols a browser
	// once; this only catches a page stuck in a loop.
	EnrolRateLimit = 20
)

// DefaultClientIPHeader is the client address header authentik mode trusts
// when none is configured. Cloudflare sets it.
const DefaultClientIPHeader = "CF-Connecting-IP"

// MaxJSONBody is the largest request body any route in this package reads.
const MaxJSONBody int64 = 64 << 10

// Config is what the server needs to run.
type Config struct {
	Store *store.Store
	Auth  *auth.Authenticator
	// BaseURL is the public origin, used to build the CRX URL in the update
	// manifest and the enrolment page's copy.
	BaseURL string
	// Version is the one vX.Y.Z that drives the server image, the CRX
	// manifest version and the verb.
	Version string
	// CRXDir holds the packed extension and the installer script.
	CRXDir string
	// ExtensionID is the id the signing key derives, pinned in the managed
	// policy the installer writes.
	ExtensionID string
	// StoreExtensionID is the id the Chrome Web Store gave its copy of the
	// extension. The store signs that copy with its own key, so it cannot
	// share ExtensionID. Empty means there is no store copy.
	StoreExtensionID string
	// TrustedClientIPHeader names the header that carries the real client
	// address. Cloudflare sets CF-Connecting-IP, which is the default in
	// authentik mode. In token mode empty means the socket address and
	// nothing else, because no proxy is assumed and any header a client can
	// set would let it pick its own rate-limit bucket.
	TrustedClientIPHeader string
	// Timings sets the stream's four loops and the long-poll backstop. The
	// zero value is the protocol's own numbers.
	Timings StreamTimings
	// Clock is the server's clock, in milliseconds since the epoch. It
	// stamps frames and results; scheduling always uses real time, so a
	// stopped clock in a test cannot stop a ticker.
	Clock func() int64
}

// Server holds the routes this package owns.
type Server struct {
	cfg   Config
	store *store.Store
	auth  *auth.Authenticator
	mux   *http.ServeMux
	admin *http.ServeMux

	hub     *hub
	blobs   *blobs.Store
	timings StreamTimings
	clock   func() int64
	// streamBase and streamSerial together give every stream a distinct
	// epoch for its id line, scoped to this server start.
	streamBase   int64
	streamSerial atomic.Int64

	templates *template.Template
}

// New builds the server and registers every route it owns.
func New(cfg Config) (*Server, error) {
	cfg.StoreExtensionID = strings.TrimSpace(cfg.StoreExtensionID)
	if cfg.StoreExtensionID != "" && !ValidExtensionID(cfg.StoreExtensionID) {
		return nil, errors.New("the store extension id is not 32 characters over a-p")
	}
	if cfg.Store == nil || cfg.Auth == nil {
		return nil, errors.New("httpapi needs a store and an authenticator")
	}
	if cfg.BaseURL == "" {
		return nil, errors.New("httpapi needs the public base URL")
	}
	if cfg.Version == "" {
		cfg.Version = "0.0.0-dev"
	}
	cfg.TrustedClientIPHeader = strings.TrimSpace(cfg.TrustedClientIPHeader)
	if cfg.TrustedClientIPHeader == "" && cfg.Auth.Mode() == auth.ModeAuthentik {
		cfg.TrustedClientIPHeader = DefaultClientIPHeader
	}
	if cfg.Clock == nil {
		cfg.Clock = func() int64 { return time.Now().UnixMilli() }
	}
	cfg.BaseURL = strings.TrimSuffix(cfg.BaseURL, "/")
	s := &Server{
		cfg:     cfg,
		store:   cfg.Store,
		auth:    cfg.Auth,
		mux:     http.NewServeMux(),
		admin:   http.NewServeMux(),
		hub:     newHub(),
		timings: cfg.Timings.withDefaults(),
		clock:   cfg.Clock,
	}
	s.blobs = blobs.New(blobs.WithClock(cfg.Clock))
	// The epoch is multiplied up so a thousand streams in one millisecond
	// still get distinct ids, and kept under 2^53 so a client that parses it
	// as a JavaScript number does not lose the low digits.
	s.streamBase = cfg.Clock() * 1000
	if err := s.loadTemplates(); err != nil {
		return nil, err
	}
	s.routes()
	return s, nil
}

// Handler is the public listener's handler, with the scrub middleware
// outermost so no route can see a client-supplied identity header.
func (s *Server) Handler() http.Handler { return s.auth.Scrub(s.mux) }

// AdminHandler is the second listener, port 8081, which the Kubernetes probes
// hit. It is never exposed through the ingress, which is what keeps the public
// unauthenticated route count at four.
func (s *Server) AdminHandler() http.Handler { return s.admin }

// Mux gives the router, so a later batch can mount the action routes, the SSE
// stream and the dashboard on the same server. Middlewares are applied per
// route; Handler wraps the whole thing in Scrub.
func (s *Server) Mux() *http.ServeMux { return s.mux }

// Store and Auth let a later batch reuse what this one built rather than
// wiring a second client.
func (s *Server) Store() *store.Store       { return s.store }
func (s *Server) Auth() *auth.Authenticator { return s.auth }
func (s *Server) BaseURL() string           { return s.cfg.BaseURL }
func (s *Server) Version() string           { return s.cfg.Version }

// Blobs is the in-process payload store. It holds screenshots and truncated
// reads, which is what pins this deployment to one replica.
func (s *Server) Blobs() *blobs.Store { return s.blobs }

// now is the server's clock in milliseconds. Every timestamp on the wire
// comes from here; nothing schedules on it.
func (s *Server) now() int64 { return s.clock() }

// nextStreamEpoch allocates one stream's half of the id line.
func (s *Server) nextStreamEpoch() int64 { return s.streamBase + s.streamSerial.Add(1) }

func (s *Server) routes() {
	s.machineRoutes()
	// Token mode has no identity proxy, so it has no web UI, and nobody in
	// it installs the self-signed CRX: the owner and guests install the
	// Chrome Web Store copy. Those routes are not registered and fall to the
	// protocol 404.
	if s.auth.Mode() == auth.ModeAuthentik {
		s.webRoutes()
	}

	// Everything else on the public listener is a 404 in the protocol's own
	// error shape, so a client never has to parse two kinds of failure.
	s.mux.HandleFunc("/", s.handleNotFound)

	// The probes, on the listener the ingress does not reach.
	s.admin.HandleFunc("GET /healthz", s.handleLive)
	s.admin.HandleFunc("GET /readyz", s.handleReady)
	s.admin.HandleFunc("GET /api/health", s.handleReady)
}

// machineRoutes are the routes a bearer, a browser credential or a pair code
// reaches. Both auth modes carry them.
func (s *Server) machineRoutes() {
	// The code is the credential on redemption, so this route takes no other
	// one, and its limit is what bounds guessing.
	redeem := s.rateLimitByIP("redeem", RedeemRateLimit, time.Minute)
	s.mux.Handle("POST /v1/pair/redeem", redeem(http.HandlerFunc(s.handlePairRedeem)))

	// CLI credential.
	cli := func(h http.HandlerFunc) http.Handler { return s.auth.RequireCLI(h) }
	s.mux.Handle("GET /v1/browsers", cli(s.handleListBrowsers))
	s.mux.Handle("POST /v1/pair", cli(s.handlePairCreate))
	s.mux.Handle("POST /v1/actions", cli(s.handleCreateAction))
	s.mux.Handle("GET /v1/actions/{actionId}", cli(s.handleGetAction))
	s.mux.Handle("DELETE /v1/actions/{actionId}", cli(s.handleCancelAction))
	s.mux.Handle("GET /v1/status", cli(s.handleStatus))
	s.mux.Handle("GET /v1/activity", cli(s.handleReadActivity))
	s.mux.Handle("GET /v1/blobs/{blobId}", cli(s.handleFetchBlob))
	// The bearer's copy of the settings page's set-default and revoke, for a
	// caller with no web UI: a token-mode owner, or a guest on this server.
	// The handlers scope every write to the identity's own browsers.
	s.mux.Handle("POST /v1/browsers/{id}/default", cli(s.handleSetDefault))
	s.mux.Handle("DELETE /v1/browsers/{id}", cli(s.handleRevokeBrowser))

	// The kill switch on the machine-credential router. Two callers reach it
	// here: the CLI with its bearer, and the extension with its own browser
	// credential after the popup's Stop has torn the browser down locally.
	// The human's copy of this lever is POST /v1/ui/control/stop below,
	// because a browser tab carries an SSO cookie and neither of the other
	// two ever can.
	s.mux.Handle("POST /v1/control/stop", s.auth.RequireCLIOrBrowser(http.HandlerFunc(s.handleStop)))

	// Browser credential, which is the extension's own.
	browser := func(h http.HandlerFunc) http.Handler { return s.auth.RequireBrowser(h) }
	s.mux.Handle("GET /v1/stream", browser(s.handleStream))
	s.mux.Handle("POST /v1/results", browser(s.handlePostResult))
	s.mux.Handle("POST /v1/blobs", browser(s.handleUploadBlob))
	s.mux.Handle("POST /v1/activity", browser(s.handlePushActivity))
	s.mux.Handle("POST /v1/queue-state", browser(s.handleQueueState))

	// The machine half of token provisioning. It is on THIS router, not
	// under /v1/admin, because /v1/admin runs forward-auth and the Authentik
	// outpost answers a request with no SSO cookie with a 302 to a login
	// page. The devvm provisioner has no cookie and cannot get one, so
	// before this route existed nothing could mint the token that every one
	// of the 30 CLI commands needs: the only way was a human hand-crafting a
	// curl out of their own browser session. It is off unless the server was
	// given BB_PROVISION_TOKEN.
	s.mux.Handle("POST /v1/provision/tokens", s.auth.RequireProvisioner(http.HandlerFunc(s.handleMintToken)))
	// Guests are minted on the route above as guest-<name>. This one takes
	// one back: every browser they own, then their token.
	s.mux.Handle("DELETE /v1/provision/guests/{name}", s.auth.RequireProvisioner(http.HandlerFunc(s.handleRemoveGuest)))
}

// webRoutes are the static extension artifacts and every route a human in a
// browser reaches through Authentik. Only authentik mode carries them.
func (s *Server) webRoutes() {
	// No credential. Six routes, all static, all behind their own rate
	// limit, because Chrome's extension updater carries no cookie and cannot
	// do OIDC.
	crx := s.rateLimitByIP("crx", CRXRateLimit, time.Minute)
	s.mux.Handle("GET /crx/update.xml", crx(http.HandlerFunc(s.handleUpdateManifest)))
	s.mux.Handle("GET /crx/"+CRXFileName, crx(http.HandlerFunc(s.handleCRX)))
	s.mux.Handle("GET /crx/"+ZIPFileName, crx(http.HandlerFunc(s.handleZIP)))
	s.mux.Handle("GET /crx/"+InstallScriptName, crx(http.HandlerFunc(s.handleInstallScript)))
	s.mux.Handle("GET /crx/"+WindowsInstallScriptName, crx(http.HandlerFunc(s.handleWindowsInstallScript)))
	s.mux.Handle("GET /install", crx(http.HandlerFunc(s.handleInstallRedirect)))

	// The page that enters a pair code takes no credential, for the same
	// reason the redeem route does not: see handlePairPage. Rate limited on
	// the redeem bucket so it cannot be used to probe.
	redeem := s.rateLimitByIP("redeem", RedeemRateLimit, time.Minute)
	s.mux.Handle("GET /pair", redeem(s.auth.OptionalUI(http.HandlerFunc(s.handlePairPage))))

	// UI credential.
	ui := s.auth.RequireUI
	s.mux.Handle("GET /{$}", ui(http.HandlerFunc(s.handleIndex)))
	s.mux.Handle("GET /enrol", ui(http.HandlerFunc(s.handleEnrolPage)))
	s.mux.Handle("GET /settings", ui(http.HandlerFunc(s.handleSettingsPage)))
	s.mux.Handle("GET /v1/ui/stream", ui(http.HandlerFunc(s.handleUIStream)))
	s.mux.Handle("POST /v1/enrol", ui(http.HandlerFunc(s.handleEnrol)))

	// EVERY route a page mutates state through lives under /v1/ui, and that
	// is a routing fact rather than a naming preference. Traefik picks the
	// longest matching prefix, and only the forward-auth router stamps the
	// ingress secret RequireUI checks. A mutation parked at /v1/browsers/{id}
	// matches the machine router's /v1 instead, arrives with no stamp, and is
	// answered 401 however correct the handler is. Revocation is the only
	// revocation path in v1, so that 401 would mean an enrolled browser could
	// never be de-authorised. Keeping the human's routes under one prefix the
	// ingress lists makes the credential boundary and the path boundary the
	// same line.
	s.mux.Handle("POST /v1/ui/browsers/{id}/default", ui(http.HandlerFunc(s.handleSetDefault)))
	s.mux.Handle("PATCH /v1/ui/browsers/{id}", ui(http.HandlerFunc(s.handlePatchBrowser)))
	s.mux.Handle("DELETE /v1/ui/browsers/{id}", ui(http.HandlerFunc(s.handleRevokeBrowser)))
	s.mux.Handle("POST /v1/ui/control/stop", ui(http.HandlerFunc(s.handleStop)))

	// UI credential plus the admin group.
	admin := func(h http.HandlerFunc) http.Handler { return ui(s.auth.RequireAdmin(h)) }
	s.mux.Handle("POST /v1/admin/tokens", admin(s.handleMintToken))
	s.mux.Handle("DELETE /v1/admin/tokens/{osUser}", admin(s.handleRevokeToken))
}

// handleNotFound answers an unknown path in the protocol's own error shape, so
// a client never has to parse two kinds of failure. The code is no_action
// because that is the protocol's 404 and the message says exactly what was not
// found; the error table has no code for an unknown route and inventing one
// would change the wire contract the CLI and the extension already agreed.
// contextWithTimeout bounds a health probe so a hung Redis cannot hold the
// probe open past its own deadline.
func contextWithTimeout(r *http.Request, d time.Duration) (context.Context, context.CancelFunc) {
	return context.WithTimeout(r.Context(), d)
}

func (s *Server) handleNotFound(w http.ResponseWriter, r *http.Request) {
	httpx.WriteError(w, wire.CodeNoAction,
		"no route for "+r.Method+" "+r.URL.Path,
		"check the path against docs/protocol.md section 3")
}
