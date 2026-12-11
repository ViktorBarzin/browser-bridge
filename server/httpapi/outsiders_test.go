package httpapi

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/ViktorBarzin/browser-bridge/internal/wire"
	"github.com/ViktorBarzin/browser-bridge/server/auth"
	"github.com/ViktorBarzin/browser-bridge/server/store"
	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"
)

// People outside the homelab use browser-bridge two ways: a self-hosted
// server in token mode with no Authentik in front of it, and guests minted
// onto ours by the provisioner. Both drive it with a bearer and nothing else.

const (
	// The two ids main.go defaults to: the one the signing key derives, and
	// the one the Chrome Web Store gave its copy.
	signedExtensionID = "hleocpbgnegeofflmfijfanenkmcndai"
	webStoreID        = "ieemnanbkklejolafdipiagoldakinkb"
	ownerName         = "alice"
	ownerToken        = "owner-token-the-operator-chose-0123456789"
)

// newTokenFixture is a self-hosted server: token mode, the default ids, the
// owner token registered the way main.go does it at boot, and clientIPHeader
// as the operator set it.
func newTokenFixture(t *testing.T, clientIPHeader string) *fixture {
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
		Mode:           auth.ModeToken,
		AdminGroup:     adminGroup,
		ProvisionToken: provisionToken,
	})
	if err != nil {
		t.Fatalf("auth.New: %v", err)
	}
	srv, err := New(Config{
		Store:                 st,
		Auth:                  a,
		BaseURL:               "https://bb.example.org",
		Version:               "0.2.0",
		CRXDir:                t.TempDir(),
		ExtensionID:           signedExtensionID,
		StoreExtensionID:      webStoreID,
		TrustedClientIPHeader: clientIPHeader,
	})
	if err != nil {
		t.Fatalf("httpapi.New: %v", err)
	}
	if err := st.RegisterCLIToken(context.Background(), ownerName, ownerName, ownerToken); err != nil {
		t.Fatalf("RegisterCLIToken: %v", err)
	}
	return &fixture{srv: srv, store: st, mr: mr}
}

func bearer(method, path, token, body string) *http.Request {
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

// pairAndRedeem mints a pair code on token and redeems it as extID.
func pairAndRedeem(t *testing.T, f *fixture, token, extID, label string) wire.PairRedeemResponse {
	t.Helper()
	rec := f.do(bearer(http.MethodPost, "/v1/pair", token, `{"label":"`+label+`"}`))
	if rec.Code != http.StatusCreated {
		t.Fatalf("pair: status %d, body %s", rec.Code, rec.Body.String())
	}
	var pair wire.PairResponse
	decode(t, rec, &pair)
	rec = f.do(jsonReq(http.MethodPost, "/v1/pair/redeem",
		`{"code":"`+pair.Code+`","extensionId":"`+extID+`","label":"`+label+`"}`))
	if rec.Code != http.StatusCreated {
		t.Fatalf("redeem as %s: status %d, body %s", extID, rec.Code, rec.Body.String())
	}
	var out wire.PairRedeemResponse
	decode(t, rec, &out)
	return out
}

func listBrowsers(t *testing.T, f *fixture, token string) wire.BrowsersResponse {
	t.Helper()
	rec := f.do(bearer(http.MethodGet, "/v1/browsers", token, ""))
	if rec.Code != http.StatusOK {
		t.Fatalf("list: status %d, body %s", rec.Code, rec.Body.String())
	}
	var out wire.BrowsersResponse
	decode(t, rec, &out)
	return out
}

// --- token mode ----------------------------------------------------------------

func TestTokenModeOwnerPairsTheWebStoreCopy(t *testing.T) {
	f := newTokenFixture(t, "")
	got := pairAndRedeem(t, f, ownerToken, webStoreID, "home laptop")
	if got.Owner != ownerName {
		t.Fatalf("owner %q, want %q", got.Owner, ownerName)
	}
	list := listBrowsers(t, f, ownerToken)
	if len(list.Browsers) != 1 || list.Browsers[0].BrowserID != got.BrowserID {
		t.Fatalf("browsers %+v", list.Browsers)
	}
}

func TestTokenModeAlsoPairsTheSignedBuild(t *testing.T) {
	f := newTokenFixture(t, "")
	got := pairAndRedeem(t, f, ownerToken, signedExtensionID, "self built")
	if got.Owner != ownerName {
		t.Fatalf("owner %q", got.Owner)
	}
}

func TestAuthentikModePairsBothDefaultIDs(t *testing.T) {
	f := newFixtureWithStoreID(t, signedExtensionID, webStoreID)
	tok := f.token(t, "wizard")
	for _, ext := range []string{signedExtensionID, webStoreID} {
		if got := pairAndRedeem(t, f, tok, ext, "laptop"); got.Owner != "wizard" {
			t.Fatalf("%s: owner %q", ext, got.Owner)
		}
	}
	if n := len(listBrowsers(t, f, tok).Browsers); n != 2 {
		t.Fatalf("%d browsers, want 2", n)
	}
}

func TestTokenModeRegistersNoWebUIAndNoInstaller(t *testing.T) {
	f := newTokenFixture(t, "")
	const id = "b_aaaaaaaaaaaaaaaaaaaaaa"
	cases := []struct{ method, path string }{
		{http.MethodGet, "/"},
		{http.MethodGet, "/enrol"},
		{http.MethodGet, "/settings"},
		{http.MethodGet, "/pair"},
		{http.MethodPost, "/v1/enrol"},
		{http.MethodGet, "/v1/ui/stream"},
		{http.MethodPost, "/v1/ui/browsers/" + id + "/default"},
		{http.MethodPatch, "/v1/ui/browsers/" + id},
		{http.MethodDelete, "/v1/ui/browsers/" + id},
		{http.MethodPost, "/v1/ui/control/stop"},
		{http.MethodPost, "/v1/admin/tokens"},
		{http.MethodDelete, "/v1/admin/tokens/dave"},
		{http.MethodGet, "/crx/update.xml"},
		{http.MethodGet, "/crx/" + CRXFileName},
		{http.MethodGet, "/crx/" + ZIPFileName},
		{http.MethodGet, "/crx/" + InstallScriptName},
		{http.MethodGet, "/crx/" + WindowsInstallScriptName},
		{http.MethodGet, "/install"},
	}
	for _, c := range cases {
		t.Run(c.method+" "+c.path, func(t *testing.T) {
			// Carry everything an authentik deployment would believe, to
			// prove nothing here is listening for it.
			r := httptest.NewRequest(c.method, c.path, nil)
			r.Header.Set(wire.HeaderIngress, ingressSecret)
			r.Header.Set(wire.HeaderAuthentikUser, "wizard")
			r.Header.Set("X-authentik-groups", adminGroup)
			rec := f.do(r)
			if rec.Code != http.StatusNotFound || errCode(rec) != wire.CodeNoAction {
				t.Fatalf("status %d code %q, want the protocol 404. body %s", rec.Code, errCode(rec), rec.Body.String())
			}
		})
	}
}

func TestTokenModeKeepsTheMachineRoutes(t *testing.T) {
	f := newTokenFixture(t, "")
	if rec := f.do(bearer(http.MethodGet, "/v1/status", ownerToken, "")); rec.Code != http.StatusOK {
		t.Fatalf("status %d, body %s", rec.Code, rec.Body.String())
	}
	r := bearer(http.MethodPost, "/v1/provision/tokens", provisionToken, `{"osUser":"guest-bob","authentikUser":"guest-bob"}`)
	if rec := f.do(r); rec.Code != http.StatusCreated {
		t.Fatalf("provisioning: status %d, body %s", rec.Code, rec.Body.String())
	}
}

func TestTokenModeRateLimitsBySocketAddressByDefault(t *testing.T) {
	// No proxy is assumed in front of a self-hosted server, so a client
	// header naming a new address each time must not buy a new bucket.
	f := newTokenFixture(t, "")
	body := `{"code":"K7M2QX","extensionId":"` + webStoreID + `"}`
	var last int
	for i := 0; i < RedeemRateLimit+3; i++ {
		r := jsonReq(http.MethodPost, "/v1/pair/redeem", body)
		r.RemoteAddr = "198.51.100.7:4000"
		r.Header.Set("CF-Connecting-IP", "203.0.113."+strconv.Itoa(i))
		r.Header.Set("X-Forwarded-For", "192.0.2."+strconv.Itoa(i))
		last = f.do(r).Code
	}
	if last != http.StatusTooManyRequests {
		t.Fatalf("status %d, want 429: a spoofed header reset the limit", last)
	}
}

func TestTokenModeHonoursAHeaderTheOperatorNamed(t *testing.T) {
	f := newTokenFixture(t, "X-Real-IP")
	body := `{"code":"K7M2QX","extensionId":"` + webStoreID + `"}`
	for i := 0; i < RedeemRateLimit+3; i++ {
		r := jsonReq(http.MethodPost, "/v1/pair/redeem", body)
		r.RemoteAddr = "198.51.100.7:4000"
		r.Header.Set("X-Real-IP", "203.0.113."+strconv.Itoa(i))
		if code := f.do(r).Code; code == http.StatusTooManyRequests {
			t.Fatalf("request %d was limited: the configured header was not read", i)
		}
	}
}

func TestAuthentikModeStillReadsCFConnectingIPByDefault(t *testing.T) {
	f := newFixture(t)
	body := `{"code":"K7M2QX","extensionId":"` + extensionID + `"}`
	for i := 0; i < RedeemRateLimit+3; i++ {
		r := jsonReq(http.MethodPost, "/v1/pair/redeem", body)
		r.RemoteAddr = "10.0.0.5:4000"
		r.Header.Set("CF-Connecting-IP", "203.0.113."+strconv.Itoa(i))
		if code := f.do(r).Code; code == http.StatusTooManyRequests {
			t.Fatalf("request %d was limited: every caller behind Cloudflare would share one bucket", i)
		}
	}
}

// --- the bearer's copy of the settings page -----------------------------------

func TestTheCLISetsItsDefaultBrowser(t *testing.T) {
	f := newTokenFixture(t, "")
	pairAndRedeem(t, f, ownerToken, webStoreID, "one")
	second := pairAndRedeem(t, f, ownerToken, webStoreID, "two")

	rec := f.do(bearer(http.MethodPost, "/v1/browsers/"+second.BrowserID+"/default", ownerToken, ""))
	if rec.Code != http.StatusOK || strings.TrimSpace(rec.Body.String()) != `{"ok":true}` {
		t.Fatalf("status %d, body %s", rec.Code, rec.Body.String())
	}
	def, err := f.store.DefaultBrowser(context.Background(), ownerName)
	if err != nil || def != second.BrowserID {
		t.Fatalf("default %q, %v", def, err)
	}
}

func TestTheCLIRevokesItsOwnBrowser(t *testing.T) {
	f := newTokenFixture(t, "")
	b := pairAndRedeem(t, f, ownerToken, webStoreID, "laptop")

	rec := f.do(bearer(http.MethodDelete, "/v1/browsers/"+b.BrowserID, ownerToken, ""))
	if rec.Code != http.StatusOK || strings.TrimSpace(rec.Body.String()) != `{"ok":true}` {
		t.Fatalf("status %d, body %s", rec.Code, rec.Body.String())
	}
	if _, err := f.store.AuthenticateBrowser(context.Background(), b.BrowserID, b.BrowserKey); store.ErrorCode(err) != wire.CodeRevoked {
		t.Fatalf("the key still works after a revoke: %v", err)
	}
	if n := len(listBrowsers(t, f, ownerToken).Browsers); n != 0 {
		t.Fatalf("%d browsers still listed", n)
	}
}

func TestTheCLICannotTouchSomeoneElsesBrowser(t *testing.T) {
	f := newFixture(t)
	theirs := enrolFor(t, f, "dave", "dave's laptop")
	mine := f.token(t, "wizard")
	for _, r := range []*http.Request{
		bearer(http.MethodPost, "/v1/browsers/"+theirs.BrowserID+"/default", mine, ""),
		bearer(http.MethodDelete, "/v1/browsers/"+theirs.BrowserID, mine, ""),
	} {
		rec := f.do(r)
		if rec.Code != http.StatusForbidden || errCode(rec) != wire.CodeNotOwner {
			t.Fatalf("%s %s: status %d code %q", r.Method, r.URL.Path, rec.Code, errCode(rec))
		}
	}
	if _, err := f.store.AuthenticateBrowser(context.Background(), theirs.BrowserID, theirs.BrowserKey); err != nil {
		t.Fatalf("their browser was touched: %v", err)
	}
}

func TestTheCLIBrowserRoutesNeedTheBearer(t *testing.T) {
	f := newFixture(t)
	e := enrolFor(t, f, "wizard", "laptop")
	for _, r := range []*http.Request{
		f.ui(http.MethodPost, "/v1/browsers/"+e.BrowserID+"/default", ""),
		f.ui(http.MethodDelete, "/v1/browsers/"+e.BrowserID, ""),
	} {
		if rec := f.do(r); rec.Code != http.StatusUnauthorized {
			t.Fatalf("%s %s: status %d", r.Method, r.URL.Path, rec.Code)
		}
	}
}

func TestTheCLIBrowserRoutesStayOffTheForwardAuthRouter(t *testing.T) {
	for _, path := range []string{"/v1/browsers/b_aaaaaaaaaaaaaaaaaaaaaa", "/v1/browsers/b_aaaaaaaaaaaaaaaaaaaaaa/default", "/v1/provision/guests/guest-bob"} {
		if stampedByTraefik(path) {
			t.Fatalf("%s would be routed through forward-auth", path)
		}
	}
}

// --- guests ---------------------------------------------------------------------

type guestRemoval struct {
	Ok              bool `json:"ok"`
	BrowsersRevoked int  `json:"browsersRevoked"`
}

func mintGuest(t *testing.T, f *fixture, name string) string {
	t.Helper()
	rec := f.do(bearer(http.MethodPost, "/v1/provision/tokens", provisionToken,
		`{"osUser":"`+name+`","authentikUser":"`+name+`"}`))
	if rec.Code != http.StatusCreated {
		t.Fatalf("mint %s: status %d, body %s", name, rec.Code, rec.Body.String())
	}
	var out wire.AdminTokenResponse
	decode(t, rec, &out)
	return out.Token
}

func TestRemovingAGuestRevokesTheirBrowsersAndTheirToken(t *testing.T) {
	for _, mode := range []string{"authentik", "token"} {
		t.Run(mode, func(t *testing.T) {
			f := newFixtureWithStoreID(t, signedExtensionID, webStoreID)
			if mode == "token" {
				f = newTokenFixture(t, "")
			}
			guest := mintGuest(t, f, "guest-bob")
			one := pairAndRedeem(t, f, guest, webStoreID, "bob laptop")
			two := pairAndRedeem(t, f, guest, signedExtensionID, "bob desktop")
			// Somebody else's browser, which the removal must not touch.
			other := mintGuest(t, f, "guest-carol")
			kept := pairAndRedeem(t, f, other, webStoreID, "carol laptop")

			rec := f.do(bearer(http.MethodDelete, "/v1/provision/guests/guest-bob", provisionToken, ""))
			if rec.Code != http.StatusOK {
				t.Fatalf("status %d, body %s", rec.Code, rec.Body.String())
			}
			var out guestRemoval
			decode(t, rec, &out)
			if !out.Ok || out.BrowsersRevoked != 2 {
				t.Fatalf("response %s", rec.Body.String())
			}

			for _, b := range []wire.PairRedeemResponse{one, two} {
				r := httptest.NewRequest(http.MethodPost, "/v1/activity", strings.NewReader(`{}`))
				r.Header.Set("Content-Type", "application/json")
				r.Header.Set(wire.HeaderBrowserID, b.BrowserID)
				r.Header.Set(wire.HeaderBrowserKey, b.BrowserKey)
				if rec := f.do(r); rec.Code != http.StatusForbidden || errCode(rec) != wire.CodeRevoked {
					t.Fatalf("%s: status %d code %q, want 403 revoked", b.BrowserID, rec.Code, errCode(rec))
				}
			}
			if rec := f.do(bearer(http.MethodGet, "/v1/status", guest, "")); rec.Code != http.StatusUnauthorized {
				t.Fatalf("the guest's token answered %d after removal", rec.Code)
			}
			if _, err := f.store.AuthenticateBrowser(context.Background(), kept.BrowserID, kept.BrowserKey); err != nil {
				t.Fatalf("another guest's browser was revoked: %v", err)
			}
			if rec := f.do(bearer(http.MethodGet, "/v1/status", other, "")); rec.Code != http.StatusOK {
				t.Fatalf("another guest's token answered %d", rec.Code)
			}

			// Removing them again converges on the same end state.
			rec = f.do(bearer(http.MethodDelete, "/v1/provision/guests/guest-bob", provisionToken, ""))
			if rec.Code != http.StatusOK {
				t.Fatalf("second removal: status %d, body %s", rec.Code, rec.Body.String())
			}
			decode(t, rec, &out)
			if !out.Ok || out.BrowsersRevoked != 0 {
				t.Fatalf("second removal: %s", rec.Body.String())
			}
		})
	}
}

func TestRemovingAGuestThatNeverExistedSucceeds(t *testing.T) {
	f := newFixture(t)
	rec := f.do(bearer(http.MethodDelete, "/v1/provision/guests/guest-nobody", provisionToken, ""))
	if rec.Code != http.StatusOK || strings.TrimSpace(rec.Body.String()) != `{"ok":true,"browsersRevoked":0}` {
		t.Fatalf("status %d, body %s", rec.Code, rec.Body.String())
	}
}

func TestGuestRemovalRefusesANameOutsideTheGuestPrefix(t *testing.T) {
	// A typo on this route must never be able to remove a real user.
	f := newFixture(t)
	wizard := f.token(t, "wizard")
	e := enrolFor(t, f, "wizard", "laptop")
	for _, name := range []string{"wizard", "guest-", "guestbob", "xguest-bob", "guest-b%3Ab", "guest-" + strings.Repeat("a", auth.MaxUsernameLen)} {
		rec := f.do(bearer(http.MethodDelete, "/v1/provision/guests/"+name, provisionToken, ""))
		if rec.Code != http.StatusBadRequest || errCode(rec) != wire.CodeBadRequest {
			t.Fatalf("%q: status %d code %q", name, rec.Code, errCode(rec))
		}
	}
	if rec := f.do(bearer(http.MethodGet, "/v1/status", wizard, "")); rec.Code != http.StatusOK {
		t.Fatalf("wizard's token answered %d", rec.Code)
	}
	if _, err := f.store.AuthenticateBrowser(context.Background(), e.BrowserID, e.BrowserKey); err != nil {
		t.Fatalf("wizard's browser was touched: %v", err)
	}
}

func TestGuestRemovalNeedsTheProvisioningToken(t *testing.T) {
	f := newFixture(t)
	guest := mintGuest(t, f, "guest-bob")
	for _, r := range []*http.Request{
		httptest.NewRequest(http.MethodDelete, "/v1/provision/guests/guest-bob", nil),
		bearer(http.MethodDelete, "/v1/provision/guests/guest-bob", guest, ""),
		f.ui(http.MethodDelete, "/v1/provision/guests/guest-bob", ""),
	} {
		if rec := f.do(r); rec.Code < 400 {
			t.Fatalf("status %d, body %s", rec.Code, rec.Body.String())
		}
	}
	if rec := f.do(bearer(http.MethodGet, "/v1/status", guest, "")); rec.Code != http.StatusOK {
		t.Fatalf("the guest was removed without the provisioning token: %d", rec.Code)
	}
}

func TestRemovingAGuestClosesTheStreamTheirBrowserHolds(t *testing.T) {
	f := newLive(t, fastTimings)
	e := f.enrol("guest-bob", "bob laptop")
	s := f.openStream(e, "")
	s.expect(wire.EventReady)
	s.expect(wire.EventSettings)
	f.awaitLive(e.BrowserID)

	got := f.call(f.cliReq(provisionToken, http.MethodDelete, "/v1/provision/guests/guest-bob", ""))
	if got.status != http.StatusOK {
		t.Fatalf("removal answered %d: %s", got.status, got.body)
	}
	if closed, seen := s.closedWithin(2 * time.Second); !closed {
		t.Fatalf("the guest's stream was still open 2s after removal, frames since: %v", seen)
	}
}

func TestARemovedGuestsUnredeemedPairCodeNoLongerEnrols(t *testing.T) {
	f := newFixtureWithStoreID(t, signedExtensionID, webStoreID)
	guest := mintGuest(t, f, "guest-bob")
	rec := f.do(bearer(http.MethodPost, "/v1/pair", guest, `{"label":"later"}`))
	if rec.Code != http.StatusCreated {
		t.Fatalf("pair: status %d", rec.Code)
	}
	var pair wire.PairResponse
	decode(t, rec, &pair)

	if rec := f.do(bearer(http.MethodDelete, "/v1/provision/guests/guest-bob", provisionToken, "")); rec.Code != http.StatusOK {
		t.Fatalf("removal: status %d, body %s", rec.Code, rec.Body.String())
	}
	rec = f.do(jsonReq(http.MethodPost, "/v1/pair/redeem",
		`{"code":"`+pair.Code+`","extensionId":"`+webStoreID+`"}`))
	if rec.Code != http.StatusUnauthorized || errCode(rec) != wire.CodeBadCode {
		t.Fatalf("status %d code %q: a removed guest's code still enrolled a browser", rec.Code, errCode(rec))
	}
}
