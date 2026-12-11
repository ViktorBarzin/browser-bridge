// Package auth resolves who a browser-bridge request is.
//
// Four credential kinds, two of which are independent front doors: the
// Authentik forward-auth header for a human in a browser, and a per-user
// bearer token for a CLI. The extension carries its own browser credential,
// and a pair code stands in for one exactly once.
//
// The rule the rest of the package exists to enforce is section 2.1 of
// docs/protocol.md. An identity header is only as good as the ingress in front
// of it, so:
//
//   - Scrub deletes every inbound X-Authentik-* header unless the request also
//     carries the shared secret Traefik injects. In token mode there is no
//     ingress and no secret, so it deletes them always. It runs on every route,
//     including the ones that read no identity at all, so a handler written
//     later cannot accidentally trust a client-supplied header.
//   - RequireUI fails closed. No default user, no fallback to the OS user, no
//     development branch that trusts a query parameter.
//
// The shared secret is what closes the hole the ingress cannot: any pod in the
// cluster can reach the Service directly, and on that path a forged header
// would otherwise be believed.
package auth

import (
	"context"
	"crypto/subtle"
	"errors"
	"fmt"
	"net/http"
	"strings"

	"github.com/ViktorBarzin/browser-bridge/internal/wire"
	"github.com/ViktorBarzin/browser-bridge/server/httpx"
	"github.com/ViktorBarzin/browser-bridge/server/store"
)

// Kind names which credential resolved a request.
type Kind string

const (
	// KindCLI is a bearer token from ~/.config/browser-bridge/token.
	KindCLI Kind = "cli"
	// KindBrowser is the extension's own id and key.
	KindBrowser Kind = "browser"
	// KindUI is a human signed in through Authentik.
	KindUI Kind = "ui"
)

// Identity is who a request is. Every object in the system belongs to exactly
// one Authentik username, which is what User holds whichever credential
// resolved it.
type Identity struct {
	Kind Kind
	// User is the Authentik username, and the owner of everything this
	// request may touch.
	User string
	// OSUser is set for a CLI credential, so a log line can name the shell
	// the request came from.
	OSUser string
	// Groups is set for a UI credential.
	Groups []string
	// Browser is set for a browser credential.
	Browser *store.BrowserRecord
}

// InGroup reports whether the identity carries a group, compared exactly.
func (i *Identity) InGroup(name string) bool {
	if i == nil {
		return false
	}
	for _, g := range i.Groups {
		if g == name {
			return true
		}
	}
	return false
}

type contextKey struct{}

// With puts an identity on a context.
func With(ctx context.Context, id *Identity) context.Context {
	return context.WithValue(ctx, contextKey{}, id)
}

// From reads the identity a middleware resolved.
func From(ctx context.Context) (*Identity, bool) {
	id, ok := ctx.Value(contextKey{}).(*Identity)
	return id, ok && id != nil
}

// MustFrom reads the identity, and panics when there is none. A handler behind
// one of the Require middlewares can use it; nothing else should.
func MustFrom(ctx context.Context) *Identity {
	id, ok := From(ctx)
	if !ok {
		panic("browser-bridge: no identity on the context, the route is missing its middleware")
	}
	return id
}

// Mode names where a human's identity comes from.
type Mode string

const (
	// ModeAuthentik trusts the Authentik forward-auth headers on a request
	// that also carries the ingress secret. It is the homelab deployment.
	ModeAuthentik Mode = "authentik"
	// ModeToken has no identity proxy and no web UI. Every caller holds a
	// bearer: the owner's comes from BB_OWNER_TOKEN, guests' from the
	// provisioner. No identity header is ever believed.
	ModeToken Mode = "token"
)

// ParseMode reads BB_AUTH_MODE. Empty is authentik, the behaviour before token mode existed.
func ParseMode(s string) (Mode, error) {
	switch Mode(strings.TrimSpace(s)) {
	case "", ModeAuthentik:
		return ModeAuthentik, nil
	case ModeToken:
		return ModeToken, nil
	}
	return "", fmt.Errorf("auth mode %q is neither %q nor %q", s, ModeAuthentik, ModeToken)
}

// GuestPrefix starts the name of every guest owner the provisioner mints. No
// Authentik account may resolve to a name under it, so a guest's browsers
// can never be shared with a human who signed up under a matching name.
const GuestPrefix = "guest-"

// IsGuest reports whether a canonical owner name is a guest's.
func IsGuest(user string) bool { return strings.HasPrefix(user, GuestPrefix) }

// Config is what the authenticator needs from the environment.
type Config struct {
	// Mode is authentik when empty.
	Mode Mode
	// IngressSecret is injected by a Traefik customRequestHeaders middleware
	// and read from Vault. It proves the request came through the ingress
	// rather than straight at the Service from another pod. Token mode
	// ignores it.
	IngressSecret string
	// AdminGroup gates POST /v1/admin/tokens.
	AdminGroup string
	// ProvisionToken is the one bearer that may mint CLI tokens without a
	// human at a keyboard. It comes from Vault through the same
	// ExternalSecret as IngressSecret and is empty in a build that does not
	// want machine provisioning, which turns the route off rather than
	// opening it.
	//
	// It exists because the admin routes sit behind Authentik forward-auth,
	// and the outpost answers a request with no SSO cookie with a 302 to a
	// login page. A provisioner on the devvm has no cookie and cannot get
	// one, so before this the only way to mint the token every CLI command
	// needs was a human hand-crafting a curl out of their own browser
	// session.
	ProvisionToken string
}

// MinProvisionTokenLen is the shortest provisioning token accepted. It mints
// credentials for any OS user, so it is held to the same bar as a CLI token.
const MinProvisionTokenLen = 32

// MinIngressSecretLen is the shortest secret the authenticator will accept. A
// short one is guessable by a pod that can retry as fast as it likes.
const MinIngressSecretLen = 16

// MaxUsernameLen bounds the username, which becomes part of a Redis key.
const MaxUsernameLen = 128

// Authenticator resolves credentials against the store.
type Authenticator struct {
	store          *store.Store
	cfg            Config
	secret         []byte
	provisionToken []byte
}

// New builds an authenticator. An empty or short ingress secret is a boot
// failure rather than a default, because a server that starts without one
// would believe a forged header from inside the cluster.
func New(st *store.Store, cfg Config) (*Authenticator, error) {
	if st == nil {
		return nil, errors.New("auth needs a store")
	}
	if cfg.Mode == "" {
		cfg.Mode = ModeAuthentik
	}
	switch cfg.Mode {
	case ModeAuthentik:
		if len(cfg.IngressSecret) < MinIngressSecretLen {
			return nil, errors.New("auth needs an ingress secret of at least 16 characters, see docs/protocol.md section 2.1")
		}
	case ModeToken:
		// No ingress path exists, so no secret can stand for one.
		cfg.IngressSecret = ""
	default:
		return nil, fmt.Errorf("unknown auth mode %q", cfg.Mode)
	}
	if cfg.AdminGroup == "" {
		return nil, errors.New("auth needs the name of the admin group")
	}
	// Empty is allowed and turns machine provisioning off. Short is not: a
	// guessable one mints a CLI credential for any user on the roster.
	if cfg.ProvisionToken != "" && len(cfg.ProvisionToken) < MinProvisionTokenLen {
		return nil, errors.New("the provisioning token must be at least 32 characters, or empty to turn the route off")
	}
	return &Authenticator{
		store:          st,
		cfg:            cfg,
		secret:         []byte(cfg.IngressSecret),
		provisionToken: []byte(cfg.ProvisionToken),
	}, nil
}

// identityHeaders are the headers the forward-auth middleware owns. Traefik
// deletes any inbound copy on an authenticated route; Scrub does it here too,
// because a live measurement against three routes could not confirm the strip
// middleware on the unauthenticated ones, and the server should not depend on
// something it cannot see.
var identityHeaders = []string{
	"X-Authentik-Username",
	"X-Authentik-Uid",
	"X-Authentik-Email",
	"X-Authentik-Name",
	"X-Authentik-Groups",
	"X-Auth-Fallback",
}

// CanonicalUser turns whatever Authentik puts in the identity header into the
// one owner string everything else keys on.
//
// Every human account in this Authentik uses the full email address as its
// username, so the header arrives as "erin@example.com", while roster.yaml
// and the CLI token the provisioner mints from it carry "erin". Without
// this, a browser enrols under one identity and the CLI looks it up under the
// other, and the CLI reports no browser enrolled while the browser is sitting
// there live.
//
// terminal-lobby's authuser package settled the same question the same way,
// stripping the domain before its /etc/ttyd-user-map lookup, so the roster
// short form is canonical here too rather than this being a new convention.
//
// An address with no local part, or more than one "@", returns empty: an
// unusable identity must fail closed rather than collapse several callers
// onto one owner.
func CanonicalUser(raw string) string {
	u := strings.ToLower(strings.TrimSpace(raw))
	at := strings.Count(u, "@")
	if at > 1 {
		return ""
	}
	if at == 1 {
		u, _, _ = strings.Cut(u, "@")
	}
	return u
}

// Scrub is the outermost middleware. Unless the request carries the ingress
// secret, every identity header is deleted before any handler runs. In token
// mode no request carries it, so the headers are always deleted.
func (a *Authenticator) Scrub(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !a.fromIngress(r) {
			for _, name := range identityHeaders {
				r.Header.Del(name)
			}
			// Anything else under the prefix, in case Authentik grows a
			// header between releases.
			for name := range r.Header {
				if strings.HasPrefix(name, "X-Authentik-") {
					delete(r.Header, name)
				}
			}
		}
		next.ServeHTTP(w, r)
	})
}

func (a *Authenticator) fromIngress(r *http.Request) bool {
	if a.cfg.Mode != ModeAuthentik || len(a.secret) == 0 {
		return false
	}
	got := r.Header.Get(wire.HeaderIngress)
	if got == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(got), a.secret) == 1
}

// RequireUI resolves a human signed in through Authentik. It answers 401
// no_credential when the header is absent, which after Scrub is also what a
// forged header looks like.
func (a *Authenticator) RequireUI(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id, ok := a.resolveUI(w, r, true)
		if !ok {
			return
		}
		next.ServeHTTP(w, r.WithContext(With(r.Context(), id)))
	})
}

// OptionalUI attaches the signed-in identity when there is one and carries
// on when there is not. For a page that must work without a session but
// should still greet whoever does have one.
//
// The only such page is /pair. The pair code is the credential there, and
// it exists for a browser that cannot reach Authentik, so requiring
// Authentik to reach the page defeated it entirely.
func (a *Authenticator) OptionalUI(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// write=false: a missing or unusable identity is not an error here,
		// so nothing is written to the response.
		if id, ok := a.resolveUI(w, r, false); ok {
			r = r.WithContext(With(r.Context(), id))
		}
		next.ServeHTTP(w, r)
	})
}

func (a *Authenticator) resolveUI(w http.ResponseWriter, r *http.Request, write bool) (*Identity, bool) {
	if !a.fromIngress(r) {
		if write {
			httpx.WriteError(w, wire.CodeNoCredential,
				"this route is reachable only through the ingress", "sign in at the web UI")
		}
		return nil, false
	}
	user := CanonicalUser(r.Header.Get(wire.HeaderAuthentikUser))
	if !ValidUsername(user) {
		if write {
			httpx.WriteError(w, wire.CodeNoCredential,
				"no signed-in user on this request", "sign in at the web UI")
		}
		return nil, false
	}
	if IsGuest(user) {
		if write {
			httpx.WriteError(w, wire.CodeNoCredential,
				"names starting with "+GuestPrefix+" belong to guests invited by token, not to web UI accounts",
				"sign in with an account whose name does not start with "+GuestPrefix)
		}
		return nil, false
	}
	return &Identity{Kind: KindUI, User: user, Groups: splitGroups(r.Header.Get("X-Authentik-Groups"))}, true
}

// RequireCLI resolves a bearer token.
func (a *Authenticator) RequireCLI(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id, ok := a.resolveCLI(w, r, true)
		if !ok {
			return
		}
		next.ServeHTTP(w, r.WithContext(With(r.Context(), id)))
	})
}

func (a *Authenticator) resolveCLI(w http.ResponseWriter, r *http.Request, write bool) (*Identity, bool) {
	token, ok := BearerToken(r)
	if !ok {
		if write {
			httpx.WriteError(w, wire.CodeNoCredential,
				"this route needs a bearer token", "the provisioner writes one to ~/.config/browser-bridge/token")
		}
		return nil, false
	}
	rec, err := a.store.LookupToken(r.Context(), token)
	if err != nil {
		if write {
			httpx.WriteErrorFrom(w, r, err)
		}
		return nil, false
	}
	if !ValidUsername(rec.Owner) {
		if write {
			httpx.WriteError(w, wire.CodeBadCredential, "the token maps to an unusable username", "")
		}
		return nil, false
	}
	return &Identity{Kind: KindCLI, User: rec.Owner, OSUser: rec.OSUser}, true
}

// RequireBrowser resolves the extension's own credential.
func (a *Authenticator) RequireBrowser(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id, ok := a.resolveBrowser(w, r, true)
		if !ok {
			return
		}
		next.ServeHTTP(w, r.WithContext(With(r.Context(), id)))
	})
}

func (a *Authenticator) resolveBrowser(w http.ResponseWriter, r *http.Request, write bool) (*Identity, bool) {
	browserID := strings.TrimSpace(r.Header.Get(wire.HeaderBrowserID))
	browserKey := strings.TrimSpace(r.Header.Get(wire.HeaderBrowserKey))
	if browserID == "" || browserKey == "" {
		if write {
			httpx.WriteError(w, wire.CodeNoCredential,
				"this route needs the browser id and key headers", "re-enrol at /enrol")
		}
		return nil, false
	}
	rec, err := a.store.AuthenticateBrowser(r.Context(), browserID, browserKey)
	if err != nil {
		if write {
			httpx.WriteErrorFrom(w, r, err)
		}
		return nil, false
	}
	return &Identity{Kind: KindBrowser, User: rec.Owner, Browser: rec}, true
}

// RequireCLIOrBrowser is for POST /v1/control/stop on the machine-credential
// router. Two callers pull that lever and neither of them can hold a human's
// session: the CLI with its bearer, and the extension itself, which posts a
// stop after the popup button has already torn the browser down locally.
//
// The extension is the reason this is not RequireUI. It has a browser id and
// key and nothing else, so a route that took only a bearer or an
// ingress-stamped human would answer the popup's Stop with 401 and leave the
// server-side queue holding the very action the human just stopped.
//
// The bearer is tried first. A CLI never carries browser headers and the
// extension never carries a bearer, so the two cannot be confused.
func (a *Authenticator) RequireCLIOrBrowser(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if _, present := BearerToken(r); present {
			id, ok := a.resolveCLI(w, r, true)
			if !ok {
				return
			}
			next.ServeHTTP(w, r.WithContext(With(r.Context(), id)))
			return
		}
		id, ok := a.resolveBrowser(w, r, true)
		if !ok {
			return
		}
		next.ServeHTTP(w, r.WithContext(With(r.Context(), id)))
	})
}

// RequireProvisioner gates the machine half of token provisioning: one
// bearer, held by the devvm provisioner, compared in constant time. It never
// looks at an identity header, so it is safe on the router that carries no
// forward-auth, which is the only router a bearer survives.
func (a *Authenticator) RequireProvisioner(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if len(a.provisionToken) == 0 {
			httpx.WriteError(w, wire.CodeAdminRequired,
				"this server was started with no provisioning token, so this route is off",
				"set BB_PROVISION_TOKEN, or mint the token from the web UI")
			return
		}
		token, ok := BearerToken(r)
		if !ok || subtle.ConstantTimeCompare([]byte(token), a.provisionToken) != 1 {
			httpx.WriteError(w, wire.CodeBadCredential,
				"that is not the provisioning token", "read it from vault kv get secret/browser-bridge")
			return
		}
		id := &Identity{Kind: KindCLI, User: "provisioner", OSUser: "provisioner"}
		next.ServeHTTP(w, r.WithContext(With(r.Context(), id)))
	})
}

// RequireAdmin gates the token provisioning routes. It goes inside RequireUI,
// because a group only arrives on the UI credential.
func (a *Authenticator) RequireAdmin(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id, ok := From(r.Context())
		if !ok || id.Kind != KindUI || !id.InGroup(a.cfg.AdminGroup) {
			httpx.WriteError(w, wire.CodeAdminRequired,
				"this route needs the "+a.cfg.AdminGroup+" group", "")
			return
		}
		next.ServeHTTP(w, r)
	})
}

// Mode says where a human's identity comes from.
func (a *Authenticator) Mode() Mode { return a.cfg.Mode }

// AdminGroup names the group RequireAdmin checks.
func (a *Authenticator) AdminGroup() string { return a.cfg.AdminGroup }

// BearerToken pulls a bearer out of the Authorization header. The second
// return says whether a bearer was presented at all, which is what lets the
// two-credential route tell "no token" from "a token that did not work".
func BearerToken(r *http.Request) (string, bool) {
	raw := r.Header.Get("Authorization")
	if raw == "" {
		return "", false
	}
	const scheme = "bearer "
	if len(raw) <= len(scheme) || !strings.EqualFold(raw[:len(scheme)], scheme) {
		return "", false
	}
	token := strings.TrimSpace(raw[len(scheme):])
	if token == "" {
		return "", false
	}
	return token, true
}

// ValidUsername reports whether a username is one the server will use as an
// owner. The owner is part of a Redis key, so a name carrying a colon would
// reach into another user's namespace, and one carrying a control character
// would corrupt a log line.
func ValidUsername(s string) bool {
	if s == "" || len(s) > MaxUsernameLen {
		return false
	}
	for _, r := range s {
		switch {
		case r >= 'a' && r <= 'z',
			r >= 'A' && r <= 'Z',
			r >= '0' && r <= '9':
			continue
		case r == '.' || r == '-' || r == '_' || r == '@' || r == '+':
			continue
		default:
			return false
		}
	}
	return true
}

// splitGroups parses the group header. Authentik joins groups with a pipe.
func splitGroups(raw string) []string {
	if raw == "" {
		return nil
	}
	parts := strings.Split(raw, "|")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		p = strings.TrimSpace(p)
		if p != "" {
			out = append(out, p)
		}
	}
	return out
}
