package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/ViktorBarzin/browser-bridge/internal/wire"
	"github.com/ViktorBarzin/browser-bridge/server/auth"
	"github.com/ViktorBarzin/browser-bridge/server/store"
	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"
)

const (
	ingressSecret = "s3cret-from-vault-long-enough"
	adminGroup    = "Home Server Admins"
	// The bearer the devvm provisioner mints CLI tokens with, at least 32
	// characters because it can mint one for any user on the roster.
	provisionToken = "provision-token-long-enough-to-be-accepted"
	testNow        = int64(1758380000000)
	extensionID    = "abcdefghijklmnopabcdefghijklmnop"
)

type fixture struct {
	srv   *Server
	store *store.Store
	mr    *miniredis.Miniredis
	crx   string
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	f := newFixtureWithID(t, extensionID)
	if err := os.WriteFile(filepath.Join(f.crx, InstallScriptName), []byte("#!/bin/sh\necho install\n"), 0o644); err != nil {
		t.Fatalf("write install.sh: %v", err)
	}
	return f
}

// newFixtureWithID builds a server with no published installer, so the
// generated one is what the route serves. An empty id is a server whose
// extension has not been signed yet.
func newFixtureWithID(t *testing.T, extID string) *fixture {
	t.Helper()
	return newFixtureWithStoreID(t, extID, "")
}

// newFixtureWithStoreID is newFixtureWithID plus the id the Chrome Web Store
// gave its copy of the extension.
func newFixtureWithStoreID(t *testing.T, extID, storeID string) *fixture {
	t.Helper()
	mr := miniredis.RunT(t)
	mr.SetTime(time.UnixMilli(testNow))
	rdb := redis.NewClient(&redis.Options{Addr: mr.Addr()})
	t.Cleanup(func() { _ = rdb.Close() })
	st, err := store.New(rdb, store.WithClock(func() int64 { return testNow }))
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	a, err := auth.New(st, auth.Config{
		IngressSecret:  ingressSecret,
		AdminGroup:     adminGroup,
		ProvisionToken: provisionToken,
	})
	if err != nil {
		t.Fatalf("auth.New: %v", err)
	}
	crxDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(crxDir, CRXFileName), []byte("Cr24-pretend-a-packed-extension"), 0o644); err != nil {
		t.Fatalf("write crx: %v", err)
	}
	srv, err := New(Config{
		Store:            st,
		Auth:             a,
		BaseURL:          "https://browser-bridge.viktorbarzin.me",
		Version:          "0.1.0",
		CRXDir:           crxDir,
		ExtensionID:      extID,
		StoreExtensionID: storeID,
	})
	if err != nil {
		t.Fatalf("httpapi.New: %v", err)
	}
	return &fixture{srv: srv, store: st, mr: mr, crx: crxDir}
}

func (f *fixture) do(r *http.Request) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	f.srv.Handler().ServeHTTP(rec, r)
	return rec
}

func (f *fixture) ui(method, path, body string) *http.Request {
	return f.uiAs(method, path, body, "wizard", adminGroup)
}

func (f *fixture) uiAs(method, path, body, user, groups string) *http.Request {
	var r *http.Request
	if body == "" {
		r = httptest.NewRequest(method, path, nil)
	} else {
		r = httptest.NewRequest(method, path, strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
	}
	r.Header.Set(wire.HeaderIngress, ingressSecret)
	r.Header.Set(wire.HeaderAuthentikUser, user)
	if groups != "" {
		r.Header.Set("X-authentik-groups", groups)
	}
	return r
}

func (f *fixture) cli(t *testing.T, method, path, body, osUser string) *http.Request {
	t.Helper()
	token := f.token(t, osUser)
	var r *http.Request
	if body == "" {
		r = httptest.NewRequest(method, path, nil)
	} else {
		r = httptest.NewRequest(method, path, strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
	}
	r.Header.Set("Authorization", "Bearer "+token)
	return r
}

func (f *fixture) token(t *testing.T, osUser string) string {
	t.Helper()
	tok, err := f.store.MintCLIToken(context.Background(), osUser, osUser)
	if err != nil {
		t.Fatalf("MintCLIToken: %v", err)
	}
	return tok
}

func decode(t *testing.T, rec *httptest.ResponseRecorder, v interface{}) {
	t.Helper()
	if err := json.Unmarshal(rec.Body.Bytes(), v); err != nil {
		t.Fatalf("decode %s: %v", rec.Body.String(), err)
	}
}

func errCode(rec *httptest.ResponseRecorder) wire.ErrorCode {
	var env wire.ErrorEnvelope
	if json.Unmarshal(rec.Body.Bytes(), &env) != nil || env.Error == nil {
		return ""
	}
	return env.Error.Code
}

// --- the unauthenticated routes ---------------------------------------------

func TestTheCRXRoutesNeedNoCredential(t *testing.T) {
	f := newFixture(t)

	cases := []struct {
		name        string
		path        string
		status      int
		contentType string
		contains    string
	}{
		{"updateManifest", "/crx/update.xml", 200, "application/xml", extensionID},
		{"packedExtension", "/crx/" + CRXFileName, 200, "application/x-chrome-extension", "Cr24"},
		{"installer", "/crx/" + InstallScriptName, 200, "text/x-shellscript", "echo install"},
		{"windowsInstaller", "/crx/" + WindowsInstallScriptName, 200, "text/plain", "Load unpacked"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			rec := f.do(httptest.NewRequest(http.MethodGet, c.path, nil))
			if rec.Code != c.status {
				t.Fatalf("status %d, want %d. body %s", rec.Code, c.status, rec.Body.String())
			}
			if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, c.contentType) {
				t.Fatalf("content-type %q, want %q", ct, c.contentType)
			}
			if !strings.Contains(rec.Body.String(), c.contains) {
				t.Fatalf("body does not mention %q: %s", c.contains, rec.Body.String())
			}
		})
	}
}

func TestTheUpdateManifestNamesTheVersionAndTheCRXURL(t *testing.T) {
	f := newFixture(t)
	rec := f.do(httptest.NewRequest(http.MethodGet, "/crx/update.xml", nil))
	body := rec.Body.String()
	for _, want := range []string{
		`appid='` + extensionID + `'`,
		`version='0.1.0'`,
		"https://browser-bridge.viktorbarzin.me/crx/" + CRXFileName,
	} {
		if !strings.Contains(body, want) {
			t.Fatalf("the manifest does not carry %q:\n%s", want, body)
		}
	}
}

func TestInstallRedirectsIntoTheCRXPrefix(t *testing.T) {
	f := newFixture(t)
	rec := f.do(httptest.NewRequest(http.MethodGet, "/install", nil))
	if rec.Code != http.StatusFound {
		t.Fatalf("status %d, want 302", rec.Code)
	}
	if got := rec.Header().Get("Location"); got != "/crx/"+InstallScriptName {
		t.Fatalf("Location %q", got)
	}
}

func TestTheCRXRoutesIgnoreAnIdentityHeader(t *testing.T) {
	f := newFixture(t)
	r := httptest.NewRequest(http.MethodGet, "/crx/update.xml", nil)
	r.Header.Set("X-authentik-username", "wizard")
	rec := f.do(r)
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d", rec.Code)
	}
}

func TestTheCRXRoutesHaveTheirOwnRateLimit(t *testing.T) {
	f := newFixture(t)
	var lastCode int
	for i := 0; i < CRXRateLimit+5; i++ {
		r := httptest.NewRequest(http.MethodGet, "/crx/update.xml", nil)
		r.RemoteAddr = "203.0.113.9:4444"
		lastCode = f.do(r).Code
	}
	if lastCode != http.StatusTooManyRequests {
		t.Fatalf("status %d after %d requests, want 429", lastCode, CRXRateLimit+5)
	}
	// A different address is a different bucket.
	r := httptest.NewRequest(http.MethodGet, "/crx/update.xml", nil)
	r.RemoteAddr = "203.0.113.10:4444"
	if rec := f.do(r); rec.Code != http.StatusOK {
		t.Fatalf("a second address got %d", rec.Code)
	}
}

func TestEveryOtherRouteNeedsACredential(t *testing.T) {
	f := newFixture(t)
	cases := []struct {
		method, path string
	}{
		{http.MethodGet, "/"},
		{http.MethodGet, "/enrol"},
		{http.MethodGet, "/settings"},
		{http.MethodPost, "/v1/enrol"},
		{http.MethodGet, "/v1/browsers"},
		{http.MethodPost, "/v1/ui/browsers/b_aaaaaaaaaaaaaaaaaaaaaa/default"},
		{http.MethodPatch, "/v1/ui/browsers/b_aaaaaaaaaaaaaaaaaaaaaa"},
		{http.MethodDelete, "/v1/ui/browsers/b_aaaaaaaaaaaaaaaaaaaaaa"},
		{http.MethodPost, "/v1/pair"},
		{http.MethodPost, "/v1/admin/tokens"},
		{http.MethodDelete, "/v1/admin/tokens/dave"},
	}
	for _, c := range cases {
		t.Run(c.method+" "+c.path, func(t *testing.T) {
			rec := f.do(httptest.NewRequest(c.method, c.path, nil))
			if rec.Code != http.StatusUnauthorized {
				t.Fatalf("status %d, want 401. body %s", rec.Code, rec.Body.String())
			}
		})
	}
}

func TestHealthIsOnTheAdminListenerOnly(t *testing.T) {
	f := newFixture(t)
	for _, path := range []string{"/healthz", "/readyz", "/api/health"} {
		t.Run("public "+path, func(t *testing.T) {
			rec := f.do(httptest.NewRequest(http.MethodGet, path, nil))
			if rec.Code == http.StatusOK {
				t.Fatalf("%s answered 200 on the public listener", path)
			}
		})
		t.Run("admin "+path, func(t *testing.T) {
			rec := httptest.NewRecorder()
			f.srv.AdminHandler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
			if rec.Code != http.StatusOK {
				t.Fatalf("%s answered %d on the admin listener", path, rec.Code)
			}
		})
	}
}

func TestReadinessFailsWhenTheStoreIsGone(t *testing.T) {
	f := newFixture(t)
	f.mr.Close()
	rec := httptest.NewRecorder()
	f.srv.AdminHandler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/readyz", nil))
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("readyz answered %d with the store down, want 503", rec.Code)
	}
	// Liveness is about the process, not its dependency, so it stays up.
	rec = httptest.NewRecorder()
	f.srv.AdminHandler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/healthz", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("healthz answered %d, want 200", rec.Code)
	}
}

// --- enrolment ---------------------------------------------------------------

func TestTheEnrolPageSaysWhatIsBeingGranted(t *testing.T) {
	f := newFixture(t)
	rec := f.do(f.ui(http.MethodGet, "/enrol?ext="+extensionID+"&nonce=abc123", ""))
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d, body %s", rec.Code, rec.Body.String())
	}
	if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "text/html") {
		t.Fatalf("content-type %q", ct)
	}
	body := rec.Body.String()
	for _, want := range []string{
		"every open tab",
		"without per-action approval",
		"Stop",
		"Connect",
		extensionID,
		"abc123",
		"wizard",
	} {
		if !strings.Contains(body, want) {
			t.Fatalf("the enrolment page never says %q", want)
		}
	}
}

func TestTheEnrolPageRefusesAMalformedExtensionID(t *testing.T) {
	f := newFixture(t)
	rec := f.do(f.ui(http.MethodGet, "/enrol?ext=nope&nonce=abc", ""))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status %d, want 400", rec.Code)
	}
}

func TestEnrolMintsACredentialForTheSignedInUser(t *testing.T) {
	f := newFixture(t)
	body := `{"extensionId":"` + extensionID + `","nonce":"abc123","label":"wizard-mbp Chrome"}`
	rec := f.do(f.ui(http.MethodPost, "/v1/enrol", body))
	if rec.Code != http.StatusCreated {
		t.Fatalf("status %d, body %s", rec.Code, rec.Body.String())
	}
	var out wire.EnrolResponse
	decode(t, rec, &out)
	if !wire.ValidBrowserID(out.BrowserID) || !wire.ValidBrowserKey(out.BrowserKey) {
		t.Fatalf("credential %+v", out)
	}
	if !out.Default {
		t.Fatal("the first browser should come back marked default")
	}
	if out.ExpiresAt != testNow+wire.EnrolmentTTLMs {
		t.Fatalf("expiresAt %d", out.ExpiresAt)
	}
	rec2, err := f.store.GetBrowser(context.Background(), out.BrowserID)
	if err != nil {
		t.Fatalf("GetBrowser: %v", err)
	}
	if rec2.Owner != "wizard" || rec2.Label != "wizard-mbp Chrome" {
		t.Fatalf("record %+v", rec2)
	}
}

func TestEnrolValidatesItsBody(t *testing.T) {
	f := newFixture(t)
	cases := []struct {
		name string
		body string
	}{
		{"noExtensionId", `{"nonce":"abc"}`},
		{"badExtensionId", `{"extensionId":"NOPE","nonce":"abc"}`},
		{"noNonce", `{"extensionId":"` + extensionID + `"}`},
		{"unknownField", `{"extensionId":"` + extensionID + `","nonce":"abc","colour":"red"}`},
		{"labelTooLong", `{"extensionId":"` + extensionID + `","nonce":"abc","label":"` + strings.Repeat("x", 200) + `"}`},
		{"notJSON", `nope`},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			rec := f.do(f.ui(http.MethodPost, "/v1/enrol", c.body))
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("status %d, want 400. body %s", rec.Code, rec.Body.String())
			}
		})
	}
}

func TestEnrolIsRateLimitedPerUser(t *testing.T) {
	f := newFixture(t)
	body := `{"extensionId":"` + extensionID + `","nonce":"abc"}`
	var last int
	for i := 0; i < EnrolRateLimit+2; i++ {
		last = f.do(f.ui(http.MethodPost, "/v1/enrol", body)).Code
	}
	if last != http.StatusTooManyRequests {
		t.Fatalf("status %d after %d enrolments, want 429", last, EnrolRateLimit+2)
	}
	// Another user has their own budget.
	if rec := f.do(f.uiAs(http.MethodPost, "/v1/enrol", body, "dave", "")); rec.Code != http.StatusCreated {
		t.Fatalf("a second user got %d", rec.Code)
	}
}

// --- the registry -------------------------------------------------------------

func enrolFor(t *testing.T, f *fixture, user, label string) *store.Enrolment {
	t.Helper()
	e, err := f.store.EnrolBrowser(context.Background(), store.EnrolInput{Owner: user, Label: label})
	if err != nil {
		t.Fatalf("EnrolBrowser: %v", err)
	}
	return e
}

func TestListBrowsersOverTheCLICredential(t *testing.T) {
	f := newFixture(t)
	mine := enrolFor(t, f, "wizard", "laptop")
	enrolFor(t, f, "dave", "not mine")

	rec := f.do(f.cli(t, http.MethodGet, "/v1/browsers", "", "wizard"))
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d, body %s", rec.Code, rec.Body.String())
	}
	var out wire.BrowsersResponse
	decode(t, rec, &out)
	if len(out.Browsers) != 1 || out.Browsers[0].BrowserID != mine.BrowserID {
		t.Fatalf("browsers %+v", out.Browsers)
	}
	if !out.Browsers[0].Default || out.Browsers[0].Live {
		t.Fatalf("the browser should be default and not live: %+v", out.Browsers[0])
	}
	if out.Browsers[0].Label != "laptop" {
		t.Fatalf("label %q", out.Browsers[0].Label)
	}
}

func TestSetDefaultBrowser(t *testing.T) {
	f := newFixture(t)
	a := enrolFor(t, f, "wizard", "a")
	b := enrolFor(t, f, "wizard", "b")

	rec := f.do(f.ui(http.MethodPost, "/v1/ui/browsers/"+b.BrowserID+"/default", ""))
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d, body %s", rec.Code, rec.Body.String())
	}
	got, err := f.store.DefaultBrowser(context.Background(), "wizard")
	if err != nil {
		t.Fatalf("DefaultBrowser: %v", err)
	}
	if got != b.BrowserID {
		t.Fatalf("default is %q, want %q", got, b.BrowserID)
	}

	rec = f.do(f.uiAs(http.MethodPost, "/v1/ui/browsers/"+a.BrowserID+"/default", "", "dave", ""))
	if rec.Code != http.StatusForbidden || errCode(rec) != wire.CodeNotOwner {
		t.Fatalf("cross-owner default got %d %q", rec.Code, errCode(rec))
	}
}

func TestPatchBrowserMergesFieldByField(t *testing.T) {
	f := newFixture(t)
	e := enrolFor(t, f, "wizard", "laptop")

	rec := f.do(f.ui(http.MethodPatch, "/v1/ui/browsers/"+e.BrowserID, `{"settings":{"groupColor":"magenta"}}`))
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d, body %s", rec.Code, rec.Body.String())
	}
	rec = f.do(f.ui(http.MethodPatch, "/v1/ui/browsers/"+e.BrowserID, `{"label":"renamed","settings":{"idleDetachMs":120000}}`))
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d, body %s", rec.Code, rec.Body.String())
	}
	got, err := f.store.GetBrowser(context.Background(), e.BrowserID)
	if err != nil {
		t.Fatalf("GetBrowser: %v", err)
	}
	if got.Settings.GroupColor != "magenta" {
		t.Fatalf("the second patch reverted groupColor to %q", got.Settings.GroupColor)
	}
	if got.Settings.IdleDetachMs != 120000 || got.Label != "renamed" {
		t.Fatalf("record %+v", got)
	}
	if !got.Settings.CursorOverlay {
		t.Fatal("an untouched field was lost")
	}
}

func TestRevokeBrowserOverTheUICredential(t *testing.T) {
	f := newFixture(t)
	e := enrolFor(t, f, "wizard", "laptop")

	rec := f.do(f.ui(http.MethodDelete, "/v1/ui/browsers/"+e.BrowserID, ""))
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d, body %s", rec.Code, rec.Body.String())
	}
	if _, err := f.store.AuthenticateBrowser(context.Background(), e.BrowserID, e.BrowserKey); store.ErrorCode(err) != wire.CodeRevoked {
		t.Fatalf("the key still works after a revoke: %v", err)
	}
	rec = f.do(f.ui(http.MethodDelete, "/v1/ui/browsers/"+e.BrowserID, ""))
	if rec.Code != http.StatusOK {
		t.Fatalf("a second revoke answered %d, it should be idempotent", rec.Code)
	}
}

func TestTheSettingsPageListsOnlyTheCallersBrowsers(t *testing.T) {
	f := newFixture(t)
	mine := enrolFor(t, f, "wizard", "wizard-mbp Chrome")
	enrolFor(t, f, "dave", "daves-secret-machine")
	// A browser that has actually connected, so the last-seen line below is
	// a real one rather than the never-connected case.
	if _, err := f.store.TouchLiveness(context.Background(), mine.BrowserID, "wizard", "nonce", "0.1.0"); err != nil {
		t.Fatalf("TouchLiveness: %v", err)
	}

	rec := f.do(f.ui(http.MethodGet, "/settings", ""))
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d, body %s", rec.Code, rec.Body.String())
	}
	body := rec.Body.String()
	if !strings.Contains(body, "wizard-mbp Chrome") {
		t.Fatal("the page does not list the caller's own browser")
	}
	if strings.Contains(body, "daves-secret-machine") {
		t.Fatal("the page leaked another user's browser")
	}
	if !strings.Contains(body, "Revoke") {
		t.Fatal("the page has no Revoke control")
	}
	if !strings.Contains(body, "Last seen") {
		t.Fatal("the page does not show last-seen")
	}
}

func TestTheSettingsPageEscapesALabel(t *testing.T) {
	f := newFixture(t)
	enrolFor(t, f, "wizard", `<script>alert(1)</script>`)
	rec := f.do(f.ui(http.MethodGet, "/settings", ""))
	if strings.Contains(rec.Body.String(), "<script>alert(1)</script>") {
		t.Fatal("a browser label was rendered unescaped")
	}
}

// --- pair codes ----------------------------------------------------------------

func TestPairMintsACodeAndRedeemInheritsTheOwner(t *testing.T) {
	f := newFixture(t)
	rec := f.do(f.cli(t, http.MethodPost, "/v1/pair", `{"label":"work laptop"}`, "wizard"))
	if rec.Code != http.StatusCreated {
		t.Fatalf("status %d, body %s", rec.Code, rec.Body.String())
	}
	var pair wire.PairResponse
	decode(t, rec, &pair)
	if !wire.ValidPairCode(pair.Code) {
		t.Fatalf("code %q", pair.Code)
	}

	body := `{"code":"` + pair.Code + `","extensionId":"` + extensionID + `","label":"work laptop"}`
	rec = f.do(jsonReq(http.MethodPost, "/v1/pair/redeem", body))
	if rec.Code != http.StatusCreated {
		t.Fatalf("redeem status %d, body %s", rec.Code, rec.Body.String())
	}
	var out wire.PairRedeemResponse
	decode(t, rec, &out)
	if out.Owner != "wizard" {
		t.Fatalf("owner %q, want wizard", out.Owner)
	}
	if !wire.ValidBrowserID(out.BrowserID) || !wire.ValidBrowserKey(out.BrowserKey) {
		t.Fatalf("credential %+v", out)
	}
}

func TestPairNeedsTheCLICredential(t *testing.T) {
	f := newFixture(t)
	rec := f.do(httptest.NewRequest(http.MethodPost, "/v1/pair", nil))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("status %d, want 401: minting a browser credential is not anonymous", rec.Code)
	}
}

func TestRedeemRefusesAWrongCode(t *testing.T) {
	f := newFixture(t)
	body := `{"code":"K7M2QX","extensionId":"` + extensionID + `"}`
	rec := f.do(jsonReq(http.MethodPost, "/v1/pair/redeem", body))
	if rec.Code != http.StatusUnauthorized || errCode(rec) != wire.CodeBadCode {
		t.Fatalf("status %d code %q, want 401 bad_code", rec.Code, errCode(rec))
	}
}

func TestRedeemIsRateLimited(t *testing.T) {
	f := newFixture(t)
	body := `{"code":"K7M2QX","extensionId":"` + extensionID + `"}`
	var last int
	for i := 0; i < RedeemRateLimit+3; i++ {
		r := jsonReq(http.MethodPost, "/v1/pair/redeem", body)
		r.RemoteAddr = "203.0.113.11:5555"
		last = f.do(r).Code
	}
	if last != http.StatusTooManyRequests {
		t.Fatalf("status %d, want 429", last)
	}
}

// --- token provisioning ---------------------------------------------------------

func TestAdminMintsAndRevokesACLIToken(t *testing.T) {
	f := newFixture(t)
	rec := f.do(f.ui(http.MethodPost, "/v1/admin/tokens", `{"osUser":"dave","authentikUser":"dave"}`))
	if rec.Code != http.StatusCreated {
		t.Fatalf("status %d, body %s", rec.Code, rec.Body.String())
	}
	var out wire.AdminTokenResponse
	decode(t, rec, &out)
	if out.OSUser != "dave" || out.Token == "" {
		t.Fatalf("response %+v", out)
	}
	got, err := f.store.LookupToken(context.Background(), out.Token)
	if err != nil {
		t.Fatalf("LookupToken: %v", err)
	}
	if got.Owner != "dave" || got.OSUser != "dave" {
		t.Fatalf("record %+v", got)
	}

	rec = f.do(f.ui(http.MethodDelete, "/v1/admin/tokens/dave", ""))
	if rec.Code != http.StatusOK {
		t.Fatalf("revoke status %d, body %s", rec.Code, rec.Body.String())
	}
	if _, err := f.store.LookupToken(context.Background(), out.Token); err == nil {
		t.Fatal("the token still resolves after a revoke")
	}
}

func TestTokenProvisioningNeedsTheAdminGroup(t *testing.T) {
	f := newFixture(t)
	rec := f.do(f.uiAs(http.MethodPost, "/v1/admin/tokens", `{"osUser":"dave","authentikUser":"dave"}`, "dave", "Everyone"))
	if rec.Code != http.StatusForbidden || errCode(rec) != wire.CodeAdminRequired {
		t.Fatalf("status %d code %q, want 403 admin_required", rec.Code, errCode(rec))
	}
}

func TestTokenProvisioningRefusesAnUnusableName(t *testing.T) {
	f := newFixture(t)
	cases := []string{
		`{"osUser":"d:ave","authentikUser":"dave"}`,
		`{"osUser":"dave","authentikUser":"d ave"}`,
		`{"osUser":"","authentikUser":"dave"}`,
	}
	for _, body := range cases {
		rec := f.do(f.ui(http.MethodPost, "/v1/admin/tokens", body))
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("body %s got %d, want 400", body, rec.Code)
		}
	}
}

func TestTheMintedTokenIsReturnedOnceAndNeverStored(t *testing.T) {
	f := newFixture(t)
	rec := f.do(f.ui(http.MethodPost, "/v1/admin/tokens", `{"osUser":"dave","authentikUser":"dave"}`))
	var out wire.AdminTokenResponse
	decode(t, rec, &out)

	for _, key := range f.mr.Keys() {
		if !strings.HasPrefix(key, "bb:token:") {
			continue
		}
		hash := strings.TrimPrefix(key, "bb:token:")
		if strings.Contains(hash, out.Token) {
			t.Fatal("the token itself is in the key")
		}
		if hash != store.HashToken(out.Token) {
			t.Fatalf("the key is not sha256(token)")
		}
		for _, field := range []string{"owner", "osUser", "createdAt"} {
			if f.mr.HGet(key, field) == "" {
				t.Fatalf("field %q missing", field)
			}
		}
		if got := f.mr.HGet(key, "token"); got != "" {
			t.Fatalf("the record stores the token itself: %q", got)
		}
	}
}

// --- the dashboard placeholder ----------------------------------------------------

func TestTheIndexPageNamesTheSignedInUser(t *testing.T) {
	f := newFixture(t)
	rec := f.do(f.ui(http.MethodGet, "/", ""))
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d, body %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "wizard") {
		t.Fatal("the page does not name the signed-in user")
	}
}

func TestAnUnknownPathIs404(t *testing.T) {
	f := newFixture(t)
	rec := f.do(f.ui(http.MethodGet, "/nope", ""))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("status %d, want 404", rec.Code)
	}
}

func TestBodySizeIsCapped(t *testing.T) {
	f := newFixture(t)
	huge := `{"extensionId":"` + extensionID + `","nonce":"` + strings.Repeat("n", int(MaxJSONBody)+1024) + `"}`
	rec := f.do(f.ui(http.MethodPost, "/v1/enrol", huge))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status %d, want 400", rec.Code)
	}
}

// jsonReq builds a request with no credential, for the routes where the body
// itself is the credential.
func jsonReq(method, path, body string) *http.Request {
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	return r
}

func TestThePagesCSPPermitsTheirOwnFetch(t *testing.T) {
	// The settings page calls /v1/ui/browsers/{id}/default and DELETE
	// /v1/ui/browsers/{id} with fetch, and the enrolment page calls /v1/enrol.
	// default-src 'none' with no connect-src blocks all three in the browser
	// and in no handler test, which is how it shipped broken the first time.
	f := newFixture(t)
	for _, path := range []string{"/", "/settings", "/enrol?ext=" + extensionID + "&nonce=n"} {
		t.Run(path, func(t *testing.T) {
			rec := f.do(f.ui(http.MethodGet, path, ""))
			if rec.Code != http.StatusOK {
				t.Fatalf("status %d", rec.Code)
			}
			csp := rec.Header().Get("Content-Security-Policy")
			if csp == "" {
				t.Fatal("no Content-Security-Policy on the page")
			}
			if !strings.Contains(csp, "connect-src 'self'") {
				t.Fatalf("the policy blocks the page's own fetch: %s", csp)
			}
			if !strings.Contains(csp, "frame-ancestors 'none'") {
				t.Fatalf("the page can be framed: %s", csp)
			}
		})
	}
}

func TestThePagesSetTheOtherSafetyHeaders(t *testing.T) {
	f := newFixture(t)
	rec := f.do(f.ui(http.MethodGet, "/settings", ""))
	want := map[string]string{
		"X-Content-Type-Options": "nosniff",
		"Referrer-Policy":        "no-referrer",
		"Cache-Control":          "no-store",
	}
	for header, value := range want {
		if got := rec.Header().Get(header); got != value {
			t.Fatalf("%s is %q, want %q", header, got, value)
		}
	}
}

// --- the ingress split -------------------------------------------------------

// ingressPrefixes are the path prefixes the forward-auth router carries in
// stacks/browser-bridge/main.tf. It is the ONLY router that stamps
// X-BB-Ingress, which is the header RequireUI checks.
var ingressPrefixes = []string{"/", "/v1/enrol", "/v1/ui", "/v1/admin"}

// machinePrefixes are the prefixes on the router that carries no forward-auth
// and stamps nothing, for the CLI's bearer and the extension's browser key.
var machinePrefixes = []string{"/v1"}

// stampedByTraefik reports whether a request for path would reach the server
// with the ingress header on it. Traefik picks the longest matching
// PathPrefix across every router on the host, so a UI path that is not itself
// under an ingress prefix loses to "/v1" and arrives unstamped.
func stampedByTraefik(path string) bool {
	best, stamped := 0, false
	for _, prefix := range append(append([]string{}, ingressPrefixes...), machinePrefixes...) {
		if !strings.HasPrefix(path, prefix) {
			continue
		}
		if len(prefix) < best {
			continue
		}
		best = len(prefix)
		stamped = false
		for _, p := range ingressPrefixes {
			if p == prefix {
				stamped = true
			}
		}
	}
	return stamped
}

// throughIngress builds the request a signed-in human's page actually makes:
// the identity headers are attached only when Traefik would have routed the
// path through the forward-auth router. Without this the handler tests pass
// on paths that answer 401 in the cluster, which is how revoke, set-default,
// rename and the web Stop all shipped unreachable.
func (f *fixture) throughIngress(method, path, body string) *http.Request {
	var r *http.Request
	if body == "" {
		r = httptest.NewRequest(method, path, nil)
	} else {
		r = httptest.NewRequest(method, path, strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
	}
	if stampedByTraefik(path) {
		r.Header.Set(wire.HeaderIngress, ingressSecret)
		r.Header.Set(wire.HeaderAuthentikUser, "wizard")
		r.Header.Set("X-authentik-groups", adminGroup)
	}
	return r
}

func TestEveryPageMutationSurvivesTheRealIngressRouting(t *testing.T) {
	f := newFixture(t)
	e := enrolFor(t, f, "wizard", "laptop")
	other := enrolFor(t, f, "wizard", "desktop")

	// Every write a page in server/httpapi/templates makes. Revoke goes last
	// because it invalidates the record the others need.
	cases := []struct {
		name, method, path, body string
	}{
		{"set default", http.MethodPost, "/v1/ui/browsers/" + other.BrowserID + "/default", ""},
		{"rename", http.MethodPatch, "/v1/ui/browsers/" + e.BrowserID, `{"label":"renamed"}`},
		{"web stop", http.MethodPost, "/v1/ui/control/stop", `{"browserId":"` + e.BrowserID + `"}`},
		{"revoke", http.MethodDelete, "/v1/ui/browsers/" + e.BrowserID, ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			rec := f.do(f.throughIngress(c.method, c.path, c.body))
			if rec.Code != http.StatusOK {
				t.Fatalf("%s %s answered %d %q, body %s.\nIt is not under one of %v, so Traefik routes it to the machine router and the ingress secret is never stamped.",
					c.method, c.path, rec.Code, errCode(rec), rec.Body.String(), ingressPrefixes)
			}
		})
	}
}

func TestTheMachineRoutesStayOffTheForwardAuthRouter(t *testing.T) {
	// The mirror image: a CLI path that drifted under an ingress prefix
	// would be answered by Authentik with a 302 to a login page, which a
	// bearer-carrying agent cannot follow.
	for _, path := range []string{
		"/v1/browsers", "/v1/actions", "/v1/status", "/v1/activity",
		"/v1/stream", "/v1/results", "/v1/blobs", "/v1/control/stop", "/v1/pair/redeem",
	} {
		if stampedByTraefik(path) {
			t.Fatalf("%s would be routed through forward-auth, and the credential it carries cannot survive a 302", path)
		}
	}
}

func TestThePopupsStopReachesTheServerOnTheBrowserCredential(t *testing.T) {
	// The popup holds the browser credential and nothing else: no bearer, no
	// SSO cookie, no ingress secret. Before this route took that credential
	// the post was answered 401, the server-side queue kept the action the
	// human had just stopped, and Resume replayed it.
	f := newFixture(t)
	e := enrolFor(t, f, "wizard", "laptop")

	r := httptest.NewRequest(http.MethodPost, "/v1/control/stop",
		strings.NewReader(`{"browserId":"`+e.BrowserID+`"}`))
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set(wire.HeaderBrowserID, e.BrowserID)
	r.Header.Set(wire.HeaderBrowserKey, e.BrowserKey)

	rec := f.do(r)
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d %q, body %s", rec.Code, errCode(rec), rec.Body.String())
	}
	var out wire.StopResponse
	decode(t, rec, &out)
	if out.StopEpoch == 0 {
		t.Fatalf("the stop epoch did not move: %+v", out)
	}
	got, err := f.store.GetBrowser(context.Background(), e.BrowserID)
	if err != nil {
		t.Fatalf("GetBrowser: %v", err)
	}
	if !got.Stopped() {
		t.Fatal("the browser is not marked stopped, so the next action would be accepted")
	}
}

func TestABrowserCredentialCanOnlyStopItsOwnBrowser(t *testing.T) {
	f := newFixture(t)
	mine := enrolFor(t, f, "wizard", "laptop")
	other := enrolFor(t, f, "wizard", "desktop")

	r := httptest.NewRequest(http.MethodPost, "/v1/control/stop",
		strings.NewReader(`{"browserId":"`+other.BrowserID+`"}`))
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set(wire.HeaderBrowserID, mine.BrowserID)
	r.Header.Set(wire.HeaderBrowserKey, mine.BrowserKey)
	if rec := f.do(r); rec.Code != http.StatusOK {
		t.Fatalf("status %d, body %s", rec.Code, rec.Body.String())
	}

	stopped, err := f.store.GetBrowser(context.Background(), mine.BrowserID)
	if err != nil {
		t.Fatalf("GetBrowser: %v", err)
	}
	untouched, err := f.store.GetBrowser(context.Background(), other.BrowserID)
	if err != nil {
		t.Fatalf("GetBrowser: %v", err)
	}
	if !stopped.Stopped() {
		t.Fatal("the credential's own browser was not stopped")
	}
	if untouched.Stopped() {
		t.Fatal("a browser credential stopped a browser it does not name")
	}
}

// --- enrolment goes to one extension ----------------------------------------

func TestEnrolmentRefusesAnExtensionIDThisServerDoesNotPublish(t *testing.T) {
	// ?ext= is the chrome.runtime.sendMessage target the enrolment page
	// sends the freshly minted browserId and browserKey to. Checking only
	// its shape means a link to /enrol?ext=<an attacker's extension id>
	// renders under the victim's own name, and one click on Connect hands
	// that extension a live credential for their account.
	f := newFixture(t)
	const other = "ponmlkjihgfedcbaponmlkjihgfedcba"
	if other == extensionID {
		t.Fatal("the test id must differ from the configured one")
	}

	t.Run("page", func(t *testing.T) {
		rec := f.do(f.ui(http.MethodGet, "/enrol?ext="+other+"&nonce=n1", ""))
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("status %d, want 400. body %s", rec.Code, rec.Body.String())
		}
		if strings.Contains(rec.Body.String(), other) {
			t.Fatalf("the refusal put the id back in the page: %s", rec.Body.String())
		}
	})

	t.Run("post", func(t *testing.T) {
		rec := f.do(f.ui(http.MethodPost, "/v1/enrol",
			`{"extensionId":"`+other+`","nonce":"n1","label":"laptop"}`))
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("status %d, want 400. body %s", rec.Code, rec.Body.String())
		}
		list, err := f.store.ListBrowsers(context.Background(), "wizard")
		if err != nil {
			t.Fatalf("ListBrowsers: %v", err)
		}
		if len(list) != 0 {
			t.Fatalf("a credential was minted anyway: %+v", list)
		}
	})

	t.Run("theRightIDStillWorks", func(t *testing.T) {
		rec := f.do(f.ui(http.MethodPost, "/v1/enrol",
			`{"extensionId":"`+extensionID+`","nonce":"n1","label":"laptop"}`))
		if rec.Code != http.StatusCreated {
			t.Fatalf("status %d, body %s", rec.Code, rec.Body.String())
		}
	})
}

func TestEnrolmentAlsoAcceptsTheWebStoreCopy(t *testing.T) {
	// The Chrome Web Store assigns its own id to the copy it serves, so a
	// store install cannot carry the self-signed key. Both copies must be
	// able to connect, and nothing else may.
	const store = "aaaabbbbccccddddeeeeffffgggghhhh"
	f := newFixtureWithStoreID(t, extensionID, store)

	t.Run("page", func(t *testing.T) {
		rec := f.do(f.ui(http.MethodGet, "/enrol?ext="+store+"&nonce=n1", ""))
		if rec.Code != http.StatusOK {
			t.Fatalf("status %d, want 200. body %s", rec.Code, rec.Body.String())
		}
	})
	t.Run("post", func(t *testing.T) {
		rec := f.do(f.ui(http.MethodPost, "/v1/enrol",
			`{"extensionId":"`+store+`","nonce":"n1","label":"store"}`))
		if rec.Code != http.StatusCreated {
			t.Fatalf("status %d, body %s", rec.Code, rec.Body.String())
		}
	})
	t.Run("selfHostedStillWorks", func(t *testing.T) {
		rec := f.do(f.ui(http.MethodPost, "/v1/enrol",
			`{"extensionId":"`+extensionID+`","nonce":"n2","label":"self"}`))
		if rec.Code != http.StatusCreated {
			t.Fatalf("status %d, body %s", rec.Code, rec.Body.String())
		}
	})
	t.Run("anyOtherIDIsStillRefused", func(t *testing.T) {
		rec := f.do(f.ui(http.MethodPost, "/v1/enrol",
			`{"extensionId":"ponmlkjihgfedcbaponmlkjihgfedcba","nonce":"n3"}`))
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("status %d, want 400. body %s", rec.Code, rec.Body.String())
		}
	})
}

func TestTheServerRefusesAMalformedWebStoreID(t *testing.T) {
	if _, err := New(Config{ExtensionID: extensionID, StoreExtensionID: "not-an-id"}); err == nil {
		t.Fatal("New accepted a store extension id that is not 32 characters over a-p")
	}
}

func TestEnrolmentFailsClosedWhenTheServerHasNoExtensionID(t *testing.T) {
	f := newFixtureWithID(t, "")
	rec := f.do(f.ui(http.MethodPost, "/v1/enrol",
		`{"extensionId":"`+extensionID+`","nonce":"n1"}`))
	if rec.Code < 400 {
		t.Fatalf("status %d: a server with no id of its own minted a credential anyway", rec.Code)
	}
}

// --- machine provisioning ----------------------------------------------------

func TestTheProvisionerCanMintACLITokenWithNoHumanPresent(t *testing.T) {
	// The route exists because /v1/admin sits behind forward-auth and the
	// Authentik outpost answers a request with no SSO cookie with a 302 to a
	// login page. The devvm provisioner has no cookie and cannot get one, so
	// without this nothing could mint the token every CLI command needs and
	// all 30 of them failed before reaching the network.
	f := newFixture(t)

	r := httptest.NewRequest(http.MethodPost, "/v1/provision/tokens",
		strings.NewReader(`{"osUser":"dave","authentikUser":"dave.example"}`))
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Authorization", "Bearer "+provisionToken)

	rec := f.do(r)
	if rec.Code != http.StatusCreated {
		t.Fatalf("status %d %q, body %s", rec.Code, errCode(rec), rec.Body.String())
	}
	var out wire.AdminTokenResponse
	decode(t, rec, &out)
	if out.Token == "" || out.OSUser != "dave" {
		t.Fatalf("response %+v", out)
	}

	// And the token it handed back actually works.
	got := f.do(f.doWithBearer(http.MethodGet, "/v1/status", out.Token))
	if got.Code != http.StatusOK {
		t.Fatalf("the minted token answered %d on /v1/status: %s", got.Code, got.Body.String())
	}
}

func (f *fixture) doWithBearer(method, path, token string) *http.Request {
	r := httptest.NewRequest(method, path, nil)
	r.Header.Set("Authorization", "Bearer "+token)
	return r
}

func TestTheProvisioningRouteRefusesEverythingElse(t *testing.T) {
	f := newFixture(t)
	cases := []struct {
		name  string
		build func() *http.Request
	}{
		{"no credential", func() *http.Request {
			return httptest.NewRequest(http.MethodPost, "/v1/provision/tokens", strings.NewReader(`{}`))
		}},
		{"the wrong bearer", func() *http.Request {
			r := httptest.NewRequest(http.MethodPost, "/v1/provision/tokens", strings.NewReader(`{}`))
			r.Header.Set("Authorization", "Bearer not-the-provisioning-token-at-all")
			return r
		}},
		{"a signed-in admin", func() *http.Request {
			// A human uses /v1/admin/tokens. This route takes one bearer and
			// nothing else, so an identity header buys nothing here.
			return f.ui(http.MethodPost, "/v1/provision/tokens", `{}`)
		}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			r := c.build()
			r.Header.Set("Content-Type", "application/json")
			if rec := f.do(r); rec.Code < 400 {
				t.Fatalf("status %d, body %s", rec.Code, rec.Body.String())
			}
		})
	}
}

func TestTheProvisioningRouteIsOffWithNoToken(t *testing.T) {
	// A server started without BB_PROVISION_TOKEN answers the route rather
	// than accepting an empty bearer.
	mr := miniredis.RunT(t)
	rdb := redis.NewClient(&redis.Options{Addr: mr.Addr()})
	t.Cleanup(func() { _ = rdb.Close() })
	st, err := store.New(rdb)
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	a, err := auth.New(st, auth.Config{IngressSecret: ingressSecret, AdminGroup: adminGroup})
	if err != nil {
		t.Fatalf("auth.New: %v", err)
	}
	srv, err := New(Config{
		Store: st, Auth: a,
		BaseURL: "https://browser-bridge.viktorbarzin.me", Version: "0.1.0",
		CRXDir: t.TempDir(), ExtensionID: extensionID,
	})
	if err != nil {
		t.Fatalf("httpapi.New: %v", err)
	}
	r := httptest.NewRequest(http.MethodPost, "/v1/provision/tokens", strings.NewReader(`{}`))
	r.Header.Set("Authorization", "Bearer ")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, r)
	if rec.Code < 400 {
		t.Fatalf("status %d on a server with no provisioning token", rec.Code)
	}
}

func TestAShortProvisioningTokenIsABootFailure(t *testing.T) {
	mr := miniredis.RunT(t)
	rdb := redis.NewClient(&redis.Options{Addr: mr.Addr()})
	t.Cleanup(func() { _ = rdb.Close() })
	st, err := store.New(rdb)
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	if _, err := auth.New(st, auth.Config{
		IngressSecret: ingressSecret, AdminGroup: adminGroup, ProvisionToken: "short",
	}); err == nil {
		t.Fatal("a five character provisioning token was accepted")
	}
}
