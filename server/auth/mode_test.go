package auth

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/ViktorBarzin/browser-bridge/internal/wire"
	"github.com/ViktorBarzin/browser-bridge/server/store"
	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"
)

func newTokenModeFixture(t *testing.T) *Authenticator {
	t.Helper()
	mr := miniredis.RunT(t)
	rdb := redis.NewClient(&redis.Options{Addr: mr.Addr()})
	t.Cleanup(func() { _ = rdb.Close() })
	st, err := store.New(rdb)
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	a, err := New(st, Config{Mode: ModeToken, AdminGroup: "Home Server Admins"})
	if err != nil {
		t.Fatalf("auth.New in token mode with no ingress secret: %v", err)
	}
	return a
}

func TestParseMode(t *testing.T) {
	for in, want := range map[string]Mode{"": ModeAuthentik, "authentik": ModeAuthentik, "token": ModeToken} {
		got, err := ParseMode(in)
		if err != nil || got != want {
			t.Fatalf("ParseMode(%q) = %q, %v", in, got, err)
		}
	}
	if _, err := ParseMode("oidc"); err == nil {
		t.Fatal("an unknown mode was accepted")
	}
}

func TestTheDefaultModeIsAuthentik(t *testing.T) {
	a, _ := newFixture(t)
	if a.Mode() != ModeAuthentik {
		t.Fatalf("mode %q", a.Mode())
	}
}

func TestTokenModeStripsIdentityHeadersEvenWithAMatchingSecret(t *testing.T) {
	// Token mode has no ingress path at all, so no value of X-BB-Ingress may
	// let an identity header through, including the one an authentik
	// deployment would use and an empty one.
	a := newTokenModeFixture(t)
	h := a.Scrub(http.HandlerFunc(echoIdentity))
	for _, secret := range []string{"", ingressSecret, "anything-at-all-long-enough"} {
		r := httptest.NewRequest(http.MethodGet, "/v1/browsers", nil)
		r.Header.Set(wire.HeaderIngress, secret)
		r.Header.Set("X-authentik-username", "wizard")
		r.Header.Set("X-authentik-groups", "Home Server Admins")
		r.Header.Set("X-Authentik-Something-New", "x")
		r.Header.Set("X-Auth-Fallback", "yes")
		_, got := do(h, r)
		if len(got.RawHeaders) != 0 {
			t.Fatalf("secret %q: the handler still saw %v", secret, got.RawHeaders)
		}
	}
}

func TestTokenModeNeverResolvesAUIIdentity(t *testing.T) {
	a := newTokenModeFixture(t)
	h := a.Scrub(a.RequireUI(http.HandlerFunc(echoIdentity)))
	r := httptest.NewRequest(http.MethodGet, "/settings", nil)
	r.Header.Set(wire.HeaderIngress, ingressSecret)
	r.Header.Set(wire.HeaderAuthentikUser, "wizard")
	rec, got := do(h, r)
	if rec.Code != http.StatusUnauthorized || errCode(rec) != wire.CodeNoCredential {
		t.Fatalf("status %d code %q", rec.Code, errCode(rec))
	}
	if got.User != "" {
		t.Fatalf("resolved %q", got.User)
	}
}

func TestTokenModeStillRequiresALongProvisioningToken(t *testing.T) {
	mr := miniredis.RunT(t)
	rdb := redis.NewClient(&redis.Options{Addr: mr.Addr()})
	t.Cleanup(func() { _ = rdb.Close() })
	st, err := store.New(rdb)
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	if _, err := New(st, Config{Mode: ModeToken, AdminGroup: "x", ProvisionToken: "short"}); err == nil {
		t.Fatal("a short provisioning token was accepted in token mode")
	}
}

func TestAUIIdentityNamedLikeAGuestIsRefused(t *testing.T) {
	// Guests are owners minted by the provisioner, named guest-<name>. An
	// Authentik account with that canonical name would share their browsers.
	a, _ := newFixture(t)
	h := a.Scrub(a.RequireUI(http.HandlerFunc(echoIdentity)))
	for _, user := range []string{"guest-bob", "Guest-Bob@example.com", "guest-"} {
		r := httptest.NewRequest(http.MethodGet, "/settings", nil)
		r.Header.Set(wire.HeaderIngress, ingressSecret)
		r.Header.Set(wire.HeaderAuthentikUser, user)
		rec, got := do(h, r)
		if rec.Code != http.StatusUnauthorized || errCode(rec) != wire.CodeNoCredential {
			t.Fatalf("%q: status %d code %q", user, rec.Code, errCode(rec))
		}
		if got.User != "" {
			t.Fatalf("%q resolved to %q", user, got.User)
		}
	}

	// A name that merely contains the word is an ordinary user.
	r := httptest.NewRequest(http.MethodGet, "/settings", nil)
	r.Header.Set(wire.HeaderIngress, ingressSecret)
	r.Header.Set(wire.HeaderAuthentikUser, "myguest-bob")
	if rec, got := do(h, r); rec.Code != http.StatusOK || got.User != "myguest-bob" {
		t.Fatalf("status %d user %q", rec.Code, got.User)
	}
}

func TestOptionalUIIgnoresAGuestNamedIdentity(t *testing.T) {
	a, _ := newFixture(t)
	h := a.Scrub(a.OptionalUI(http.HandlerFunc(echoIdentity)))
	r := httptest.NewRequest(http.MethodGet, "/pair", nil)
	r.Header.Set(wire.HeaderIngress, ingressSecret)
	r.Header.Set(wire.HeaderAuthentikUser, "guest-bob")
	rec, got := do(h, r)
	if rec.Code != http.StatusOK || got.User != "" {
		t.Fatalf("status %d user %q", rec.Code, got.User)
	}
}
