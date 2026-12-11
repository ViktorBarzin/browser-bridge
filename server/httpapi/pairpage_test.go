package httpapi

import (
	"github.com/ViktorBarzin/browser-bridge/internal/wire"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// The pair code exists for a browser that cannot reach Authentik: a Chrome
// with no SSO session, someone else's laptop, or Authentik itself being the
// thing that is down. The server treats the code as the credential, and
// says so at the redeem route: "The code is the credential on redemption,
// so this route takes no other one."
//
// The page that enters the code was behind Authentik anyway, so the
// fallback was gated behind the exact thing it falls back from. Found on
// 2026-09-21 trying to enrol the in-cluster Chrome, which has no session
// and no human to give it one.
//
// The page grants nothing on its own. It renders a form; the code is what
// is worth anything, and redeem is rate limited by IP.
func TestThePairPageIsReachableWithoutASession(t *testing.T) {
	f := newFixture(t)
	req := httptest.NewRequest(http.MethodGet, "/pair?ext="+extensionID, nil)
	rec := httptest.NewRecorder()
	f.srv.Handler().ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 with no identity at all", rec.Code)
	}
	body := rec.Body.String()
	if !strings.Contains(body, extensionID) {
		t.Errorf("the page must carry the extension id it hands credentials to")
	}
}

// Whoever is signed in still sees who they are; the identity is just no
// longer required to render the page.
func TestThePairPageStillNamesASignedInUser(t *testing.T) {
	f := newFixture(t)
	req := httptest.NewRequest(http.MethodGet, "/pair?ext="+extensionID, nil)
	req.Header.Set(wire.HeaderIngress, ingressSecret)
	req.Header.Set("X-authentik-username", "erin")
	rec := httptest.NewRecorder()
	f.srv.Handler().ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	if !strings.Contains(rec.Body.String(), "erin") {
		t.Errorf("a signed-in user should still be named on the page")
	}
}

// The ?ext= guard must survive losing the auth middleware: this page hands
// a browser credential to whatever id it renders.
func TestThePairPageStillRefusesAForeignExtensionID(t *testing.T) {
	f := newFixture(t)
	req := httptest.NewRequest(http.MethodGet, "/pair?ext=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", nil)
	rec := httptest.NewRecorder()
	f.srv.Handler().ServeHTTP(rec, req)
	if rec.Code == http.StatusOK {
		t.Fatalf("a foreign extension id must not be served, got 200")
	}
}
