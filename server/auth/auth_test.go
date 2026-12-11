package auth

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/ViktorBarzin/browser-bridge/internal/wire"
	"github.com/ViktorBarzin/browser-bridge/server/store"
	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"
)

const (
	ingressSecret = "s3cret-from-vault"
	testNow       = int64(1758380000000)
)

func newFixture(t *testing.T) (*Authenticator, *store.Store) {
	t.Helper()
	mr := miniredis.RunT(t)
	mr.SetTime(time.UnixMilli(testNow))
	rdb := redis.NewClient(&redis.Options{Addr: mr.Addr()})
	t.Cleanup(func() { _ = rdb.Close() })
	st, err := store.New(rdb, store.WithClock(func() int64 { return testNow }))
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	a, err := New(st, Config{IngressSecret: ingressSecret, AdminGroup: "Home Server Admins"})
	if err != nil {
		t.Fatalf("auth.New: %v", err)
	}
	return a, st
}

// echoIdentity is the handler every middleware test wraps. It reports what the
// handler actually saw, both the resolved identity and the raw headers, so a
// test can prove a forged header never reached it.
type seen struct {
	Kind       string   `json:"kind"`
	User       string   `json:"user"`
	OSUser     string   `json:"osUser"`
	Groups     []string `json:"groups"`
	BrowserID  string   `json:"browserId"`
	RawHeaders []string `json:"rawHeaders"`
}

func echoIdentity(w http.ResponseWriter, r *http.Request) {
	out := seen{}
	if id, ok := From(r.Context()); ok {
		out.Kind = string(id.Kind)
		out.User = id.User
		out.OSUser = id.OSUser
		out.Groups = id.Groups
		if id.Browser != nil {
			out.BrowserID = id.Browser.BrowserID
		}
	}
	for name, values := range r.Header {
		if strings.HasPrefix(strings.ToLower(name), "x-authentik-") ||
			strings.EqualFold(name, "x-auth-fallback") {
			out.RawHeaders = append(out.RawHeaders, name+": "+strings.Join(values, ","))
		}
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(out)
}

func do(h http.Handler, r *http.Request) (*httptest.ResponseRecorder, seen) {
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, r)
	var got seen
	_ = json.Unmarshal(rec.Body.Bytes(), &got)
	return rec, got
}

func errCode(rec *httptest.ResponseRecorder) wire.ErrorCode {
	var env wire.ErrorEnvelope
	if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil || env.Error == nil {
		return ""
	}
	return env.Error.Code
}

// --- failure mode 3: identity via a proxy header ----------------------------

func TestAForgedIdentityHeaderIsRejectedAndNeverReachesTheHandler(t *testing.T) {
	a, _ := newFixture(t)
	h := a.Scrub(a.RequireUI(http.HandlerFunc(echoIdentity)))

	// Every spelling a client might try. Go canonicalises header names on the
	// way in, so these all land on the same key, which is the point.
	forgeries := []string{
		"X-authentik-username",
		"X-Authentik-Username",
		"x-authentik-username",
		"X-AUTHENTIK-USERNAME",
	}
	for _, name := range forgeries {
		t.Run(name, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodGet, "/settings", nil)
			r.Header.Set(name, "wizard")
			r.Header.Set("X-authentik-groups", "Home Server Admins")
			r.Header.Set("X-Auth-Fallback", "yes")
			rec, got := do(h, r)
			if rec.Code != http.StatusUnauthorized {
				t.Fatalf("status %d, want 401. body %s", rec.Code, rec.Body.String())
			}
			if code := errCode(rec); code != wire.CodeNoCredential {
				t.Fatalf("code %q, want no_credential", code)
			}
			if got.User != "" {
				t.Fatalf("the handler resolved user %q from a forged header", got.User)
			}
		})
	}
}

func TestAForgedIdentityHeaderIsStrippedBeforeAnyHandlerRuns(t *testing.T) {
	a, _ := newFixture(t)
	// No RequireUI here: the bare Scrub has to have removed the headers, so
	// that a handler which reads them directly, now or later, sees nothing.
	h := a.Scrub(http.HandlerFunc(echoIdentity))

	r := httptest.NewRequest(http.MethodGet, "/crx/update.xml", nil)
	r.Header.Set("X-authentik-username", "wizard")
	r.Header.Set("X-authentik-email", "wizard@example.com")
	r.Header.Set("X-authentik-groups", "Home Server Admins")
	r.Header.Set("X-Auth-Fallback", "yes")
	_, got := do(h, r)
	if len(got.RawHeaders) != 0 {
		t.Fatalf("the handler still saw %v", got.RawHeaders)
	}
}

func TestTheWrongIngressSecretIsTheSameAsNone(t *testing.T) {
	a, _ := newFixture(t)
	h := a.Scrub(a.RequireUI(http.HandlerFunc(echoIdentity)))

	cases := []struct {
		name   string
		secret string
	}{
		{"absent", ""},
		{"wrong", "not-the-secret"},
		{"prefix", ingressSecret[:4]},
		{"longer", ingressSecret + "x"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodGet, "/settings", nil)
			r.Header.Set("X-authentik-username", "wizard")
			if c.secret != "" {
				r.Header.Set(wire.HeaderIngress, c.secret)
			}
			rec, got := do(h, r)
			if rec.Code != http.StatusUnauthorized {
				t.Fatalf("status %d, want 401", rec.Code)
			}
			if len(got.RawHeaders) != 0 {
				t.Fatalf("the handler saw %v", got.RawHeaders)
			}
		})
	}
}

func TestNoIdentityHeaderAtAllIsRejected(t *testing.T) {
	a, _ := newFixture(t)
	h := a.Scrub(a.RequireUI(http.HandlerFunc(echoIdentity)))

	r := httptest.NewRequest(http.MethodGet, "/settings", nil)
	r.Header.Set(wire.HeaderIngress, ingressSecret)
	rec, _ := do(h, r)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("status %d, want 401", rec.Code)
	}
	if code := errCode(rec); code != wire.CodeNoCredential {
		t.Fatalf("code %q, want no_credential", code)
	}
}

func TestTheSignedInUserIsAcceptedWithTheIngressSecret(t *testing.T) {
	a, _ := newFixture(t)
	h := a.Scrub(a.RequireUI(http.HandlerFunc(echoIdentity)))

	r := httptest.NewRequest(http.MethodGet, "/settings", nil)
	r.Header.Set(wire.HeaderIngress, ingressSecret)
	r.Header.Set(wire.HeaderAuthentikUser, "wizard")
	r.Header.Set("X-authentik-groups", "Home Server Admins|Everyone")
	rec, got := do(h, r)
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d, body %s", rec.Code, rec.Body.String())
	}
	if got.Kind != string(KindUI) || got.User != "wizard" {
		t.Fatalf("identity %+v", got)
	}
	if len(got.Groups) != 2 || got.Groups[0] != "Home Server Admins" {
		t.Fatalf("groups %v", got.Groups)
	}
}

func TestAnUnusableUsernameIsRejected(t *testing.T) {
	// The username is the owner, and the owner is part of a Redis key. A name
	// carrying a colon or a control character would reach into another user's
	// namespace.
	a, _ := newFixture(t)
	h := a.Scrub(a.RequireUI(http.HandlerFunc(echoIdentity)))

	cases := []struct {
		name string
		user string
		// want is the owner the header canonicalises to. It differs from
		// user for an email, because every human account in this Authentik
		// uses the full address as its username while roster.yaml carries
		// the short form. See CanonicalUser.
		want string
		ok   bool
	}{
		{"plain", "wizard", "wizard", true},
		{"dotted", "viktor.barzin", "viktor.barzin", true},
		{"email", "wizard@example.com", "wizard", true},
		{"emailMixedCase", "Wizard@Example.com", "wizard", true},
		{"hyphen", "svc-agent", "svc-agent", true},
		{"colon", "wizard:dave", "", false},
		{"space", "wiz ard", "", false},
		{"newline", "wizard\nemo", "", false},
		{"star", "*", "", false},
		{"empty", "", "", false},
		{"noLocalPart", "@example.com", "", false},
		{"twoAts", "a@b@c", "", false},
		{"tooLong", strings.Repeat("a", 129), "", false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodGet, "/settings", nil)
			r.Header.Set(wire.HeaderIngress, ingressSecret)
			if c.user != "" {
				r.Header[http.CanonicalHeaderKey(wire.HeaderAuthentikUser)] = []string{c.user}
			}
			rec, got := do(h, r)
			if c.ok {
				if rec.Code != http.StatusOK || got.User != c.want {
					t.Fatalf("status %d user %q, want 200 and %q", rec.Code, got.User, c.want)
				}
				return
			}
			if rec.Code != http.StatusUnauthorized {
				t.Fatalf("status %d for %q, want 401", rec.Code, c.user)
			}
		})
	}
}

// --- the CLI credential -----------------------------------------------------

func TestCLIBearer(t *testing.T) {
	a, st := newFixture(t)
	ctx := context.Background()
	token, err := st.MintCLIToken(ctx, "wizard", "wizard")
	if err != nil {
		t.Fatalf("MintCLIToken: %v", err)
	}
	h := a.Scrub(a.RequireCLI(http.HandlerFunc(echoIdentity)))

	cases := []struct {
		name    string
		header  string
		want    int
		code    wire.ErrorCode
		wantUsr string
	}{
		{"good", "Bearer " + token, http.StatusOK, "", "wizard"},
		{"lowercaseScheme", "bearer " + token, http.StatusOK, "", "wizard"},
		{"absent", "", http.StatusUnauthorized, wire.CodeNoCredential, ""},
		{"noScheme", token, http.StatusUnauthorized, wire.CodeNoCredential, ""},
		{"wrongScheme", "Basic " + token, http.StatusUnauthorized, wire.CodeNoCredential, ""},
		{"unknownToken", "Bearer bbt_nope", http.StatusUnauthorized, wire.CodeBadCredential, ""},
		{"emptyToken", "Bearer ", http.StatusUnauthorized, wire.CodeNoCredential, ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodPost, "/v1/actions", nil)
			if c.header != "" {
				r.Header.Set("Authorization", c.header)
			}
			rec, got := do(h, r)
			if rec.Code != c.want {
				t.Fatalf("status %d, want %d. body %s", rec.Code, c.want, rec.Body.String())
			}
			if c.code != "" && errCode(rec) != c.code {
				t.Fatalf("code %q, want %q", errCode(rec), c.code)
			}
			if c.wantUsr != "" && (got.User != c.wantUsr || got.Kind != string(KindCLI)) {
				t.Fatalf("identity %+v", got)
			}
		})
	}
}

func TestAForgedIdentityHeaderCannotOverrideABearer(t *testing.T) {
	a, st := newFixture(t)
	token, err := st.MintCLIToken(context.Background(), "dave", "dave")
	if err != nil {
		t.Fatalf("MintCLIToken: %v", err)
	}
	h := a.Scrub(a.RequireCLI(http.HandlerFunc(echoIdentity)))

	r := httptest.NewRequest(http.MethodPost, "/v1/actions", nil)
	r.Header.Set("Authorization", "Bearer "+token)
	r.Header.Set("X-authentik-username", "wizard")
	rec, got := do(h, r)
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d", rec.Code)
	}
	if got.User != "dave" {
		t.Fatalf("the forged header changed the owner to %q", got.User)
	}
	if len(got.RawHeaders) != 0 {
		t.Fatalf("the handler saw %v", got.RawHeaders)
	}
}

// --- the browser credential -------------------------------------------------

func TestBrowserCredential(t *testing.T) {
	a, st := newFixture(t)
	ctx := context.Background()
	e, err := st.EnrolBrowser(ctx, store.EnrolInput{Owner: "wizard", Label: "laptop"})
	if err != nil {
		t.Fatalf("EnrolBrowser: %v", err)
	}
	h := a.Scrub(a.RequireBrowser(http.HandlerFunc(echoIdentity)))

	t.Run("good", func(t *testing.T) {
		r := httptest.NewRequest(http.MethodGet, "/v1/stream", nil)
		r.Header.Set(wire.HeaderBrowserID, e.BrowserID)
		r.Header.Set(wire.HeaderBrowserKey, e.BrowserKey)
		rec, got := do(h, r)
		if rec.Code != http.StatusOK {
			t.Fatalf("status %d, body %s", rec.Code, rec.Body.String())
		}
		if got.Kind != string(KindBrowser) || got.User != "wizard" || got.BrowserID != e.BrowserID {
			t.Fatalf("identity %+v", got)
		}
	})

	cases := []struct {
		name    string
		id, key string
		status  int
		code    wire.ErrorCode
	}{
		{"noHeaders", "", "", http.StatusUnauthorized, wire.CodeNoCredential},
		{"idOnly", e.BrowserID, "", http.StatusUnauthorized, wire.CodeNoCredential},
		{"badKey", e.BrowserID, strings.Repeat("A", 43), http.StatusUnauthorized, wire.CodeBadCredential},
		{"malformedId", "nope", e.BrowserKey, http.StatusBadRequest, wire.CodeBadID},
		{"unknownId", "b_aaaaaaaaaaaaaaaaaaaaaa", e.BrowserKey, http.StatusNotFound, wire.CodeNoBrowser},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodGet, "/v1/stream", nil)
			if c.id != "" {
				r.Header.Set(wire.HeaderBrowserID, c.id)
			}
			if c.key != "" {
				r.Header.Set(wire.HeaderBrowserKey, c.key)
			}
			rec, _ := do(h, r)
			if rec.Code != c.status {
				t.Fatalf("status %d, want %d. body %s", rec.Code, c.status, rec.Body.String())
			}
			if errCode(rec) != c.code {
				t.Fatalf("code %q, want %q", errCode(rec), c.code)
			}
		})
	}

	t.Run("revoked", func(t *testing.T) {
		if err := st.RevokeBrowser(ctx, "wizard", e.BrowserID); err != nil {
			t.Fatalf("RevokeBrowser: %v", err)
		}
		r := httptest.NewRequest(http.MethodGet, "/v1/stream", nil)
		r.Header.Set(wire.HeaderBrowserID, e.BrowserID)
		r.Header.Set(wire.HeaderBrowserKey, e.BrowserKey)
		rec, _ := do(h, r)
		if rec.Code != http.StatusForbidden || errCode(rec) != wire.CodeRevoked {
			t.Fatalf("status %d code %q, want 403 revoked", rec.Code, errCode(rec))
		}
	})
}

// --- admin and the two-credential route -------------------------------------

func TestRequireAdmin(t *testing.T) {
	a, _ := newFixture(t)
	h := a.Scrub(a.RequireUI(a.RequireAdmin(http.HandlerFunc(echoIdentity))))

	cases := []struct {
		name   string
		groups string
		status int
	}{
		{"inTheGroup", "Home Server Admins", http.StatusOK},
		{"inSeveral", "Everyone|Home Server Admins", http.StatusOK},
		{"notInIt", "Everyone", http.StatusForbidden},
		{"none", "", http.StatusForbidden},
		{"nearMiss", "home server admins", http.StatusForbidden},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodPost, "/v1/admin/tokens", nil)
			r.Header.Set(wire.HeaderIngress, ingressSecret)
			r.Header.Set(wire.HeaderAuthentikUser, "wizard")
			if c.groups != "" {
				r.Header.Set("X-authentik-groups", c.groups)
			}
			rec, _ := do(h, r)
			if rec.Code != c.status {
				t.Fatalf("status %d, want %d", rec.Code, c.status)
			}
			if c.status == http.StatusForbidden && errCode(rec) != wire.CodeAdminRequired {
				t.Fatalf("code %q, want admin_required", errCode(rec))
			}
		})
	}
}

func TestStopRouteTakesEitherCredential(t *testing.T) {
	a, st := newFixture(t)
	token, err := st.MintCLIToken(context.Background(), "wizard", "wizard")
	if err != nil {
		t.Fatalf("MintCLIToken: %v", err)
	}
	e, err := st.EnrolBrowser(context.Background(), store.EnrolInput{Owner: "wizard", Label: "laptop"})
	if err != nil {
		t.Fatalf("EnrolBrowser: %v", err)
	}
	h := a.Scrub(a.RequireCLIOrBrowser(http.HandlerFunc(echoIdentity)))

	t.Run("cli", func(t *testing.T) {
		r := httptest.NewRequest(http.MethodPost, "/v1/control/stop", nil)
		r.Header.Set("Authorization", "Bearer "+token)
		rec, got := do(h, r)
		if rec.Code != http.StatusOK || got.Kind != string(KindCLI) {
			t.Fatalf("status %d identity %+v", rec.Code, got)
		}
	})
	t.Run("browser", func(t *testing.T) {
		// The popup's Stop. It holds the browser credential and nothing
		// else, so a route that took only a bearer or an ingress-stamped
		// human would answer it 401 and leave the queue holding the action
		// the human just stopped.
		r := httptest.NewRequest(http.MethodPost, "/v1/control/stop", nil)
		r.Header.Set(wire.HeaderBrowserID, e.BrowserID)
		r.Header.Set(wire.HeaderBrowserKey, e.BrowserKey)
		rec, got := do(h, r)
		if rec.Code != http.StatusOK || got.Kind != string(KindBrowser) {
			t.Fatalf("status %d identity %+v", rec.Code, got)
		}
	})
	t.Run("neither", func(t *testing.T) {
		r := httptest.NewRequest(http.MethodPost, "/v1/control/stop", nil)
		rec, _ := do(h, r)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("status %d", rec.Code)
		}
	})
	t.Run("uiHeadersAlone", func(t *testing.T) {
		// A signed-in human uses /v1/ui/control/stop, which is RequireUI.
		// This route is the machine one and does not take a cookie.
		r := httptest.NewRequest(http.MethodPost, "/v1/control/stop", nil)
		r.Header.Set(wire.HeaderIngress, ingressSecret)
		r.Header.Set(wire.HeaderAuthentikUser, "wizard")
		rec, _ := do(h, r)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("status %d", rec.Code)
		}
	})
	t.Run("forgedHeaderOnly", func(t *testing.T) {
		r := httptest.NewRequest(http.MethodPost, "/v1/control/stop", nil)
		r.Header.Set(wire.HeaderAuthentikUser, "wizard")
		rec, _ := do(h, r)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("a forged header alone got in with status %d", rec.Code)
		}
	})
}

// --- construction -----------------------------------------------------------

func TestAnAuthenticatorWithNoIngressSecretRefusesToExist(t *testing.T) {
	mr := miniredis.RunT(t)
	rdb := redis.NewClient(&redis.Options{Addr: mr.Addr()})
	t.Cleanup(func() { _ = rdb.Close() })
	st, err := store.New(rdb)
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	if _, err := New(st, Config{IngressSecret: "", AdminGroup: "x"}); err == nil {
		t.Fatal("an empty ingress secret has to be a boot failure, not a default")
	}
	if _, err := New(st, Config{IngressSecret: "short", AdminGroup: "x"}); err == nil {
		t.Fatal("a guessable ingress secret has to be a boot failure")
	}
}
