package httpapi

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ViktorBarzin/browser-bridge/internal/wire"
	"github.com/ViktorBarzin/browser-bridge/server/store"
)

// The pages are the whole safety story: approval is automatic and an agent
// can reach any open tab, so what a human can see and press is the only
// control left. These tests hold the two halves of that. Every page renders
// what it was given, and every page is behind a credential.

// markup is the page without its inline script. The dashboard's JavaScript
// renders the same words the template does, so a test looking for a phrase in
// the output has to say which of the two it means.
func markup(body string) string {
	if i := strings.Index(body, "<script>"); i >= 0 {
		return body[:i]
	}
	return body
}

// --- who may see a page ------------------------------------------------------

func TestEveryPageNeedsASignedInIdentity(t *testing.T) {
	f := newFixture(t)
	// /pair is deliberately absent, and is the only exemption. The pair
	// code is the credential there, and the whole point of it is a browser
	// that cannot reach Authentik, so requiring Authentik to reach the page
	// made the fallback unusable. See TestThePairPageIsReachableWithoutASession
	// and handlePairPage. Everything else on this list hands out or changes
	// something and must know who is asking.
	paths := []string{
		"/",
		"/settings",
		"/enrol?ext=" + extensionID + "&nonce=abc",
		"/v1/ui/stream",
	}
	for _, path := range paths {
		t.Run(path, func(t *testing.T) {
			// No ingress secret at all: the request did not come through
			// Traefik, so it could be any pod in the cluster.
			bare := f.do(httptest.NewRequest(http.MethodGet, path, nil))
			if bare.Code != http.StatusUnauthorized {
				t.Fatalf("with no credential the page answered %d, want 401", bare.Code)
			}

			// A forged identity header with no ingress secret. Scrub deletes
			// it, so this has to look exactly like the case above.
			forged := httptest.NewRequest(http.MethodGet, path, nil)
			forged.Header.Set(wire.HeaderAuthentikUser, "wizard")
			if got := f.do(forged); got.Code != http.StatusUnauthorized {
				t.Fatalf("a forged identity header got %d, want 401", got.Code)
			}

			// The ingress secret without a username. Authentik always sets
			// one, so this is a misconfigured middleware and it fails closed.
			noUser := httptest.NewRequest(http.MethodGet, path, nil)
			noUser.Header.Set(wire.HeaderIngress, ingressSecret)
			if got := f.do(noUser); got.Code != http.StatusUnauthorized {
				t.Fatalf("the ingress secret alone got %d, want 401", got.Code)
			}
		})
	}
}

func TestTheStaticRoutesAreTheOnlyOnesThatNeedNoCredential(t *testing.T) {
	f := newFixture(t)
	cases := []struct {
		path string
		want int
	}{
		{"/crx/update.xml", http.StatusOK},
		{"/crx/" + CRXFileName, http.StatusOK},
		{"/crx/" + InstallScriptName, http.StatusOK},
		{"/crx/" + WindowsInstallScriptName, http.StatusOK},
		{"/install", http.StatusFound},
	}
	for _, c := range cases {
		t.Run(c.path, func(t *testing.T) {
			rec := f.do(httptest.NewRequest(http.MethodGet, c.path, nil))
			if rec.Code != c.want {
				t.Fatalf("status %d, want %d", rec.Code, c.want)
			}
		})
	}
}

// --- the dashboard -----------------------------------------------------------

// dashboardFixture enrols two browsers for the caller and one for someone
// else, marks one live, runs a session against it and fills the activity
// mirror with one entry of each interesting shape.
func dashboardFixture(t *testing.T) (*fixture, *store.Enrolment) {
	t.Helper()
	f := newFixture(t)
	ctx := context.Background()

	mine := enrolFor(t, f, "wizard", "wizard-mbp Chrome")
	enrolFor(t, f, "wizard", "the spare desktop")
	other := enrolFor(t, f, "dave", "daves-secret-machine")

	if _, err := f.store.TouchLiveness(ctx, mine.BrowserID, "wizard", "nonce", "0.1.0"); err != nil {
		t.Fatalf("TouchLiveness: %v", err)
	}
	sess, err := f.store.CreateSession(ctx, store.CreateSessionInput{
		Owner: "wizard", BrowserID: mine.BrowserID, OSUser: "wizard", GroupColor: "cyan",
	})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	if err := f.store.PutQueueState(ctx, mine.BrowserID, wire.QueueStateRequest{
		QueueDepth: 2, OffQueueCount: 1, AttachedTabs: 3, CurrentAction: "a_running",
	}); err != nil {
		t.Fatalf("PutQueueState: %v", err)
	}
	// Two actions the server still owes this browser, so the queued line on
	// the card has something real behind it.
	for _, kind := range []wire.ActionType{wire.ActionInputClick, wire.ActionReadText} {
		if _, err := f.store.EnqueueAction(ctx, store.EnqueueInput{
			Session: sess, BrowserID: mine.BrowserID, Owner: "wizard", Type: kind,
			ParamsJSON: []byte(`{}`),
		}); err != nil {
			t.Fatalf("EnqueueAction: %v", err)
		}
		// The enqueue bumps the session's version, so the next one needs the
		// record as it now is rather than the one this test opened with.
		if sess, err = f.store.GetSession(ctx, sess.SessionID); err != nil {
			t.Fatalf("GetSession: %v", err)
		}
	}

	entries := []wire.ActivityEntry{
		{Seq: 1, At: testNow - 4000, Kind: wire.ActivityEnumeration, Type: wire.ActionType("tab.list"),
			SessionID: sess.SessionID, AgentLabel: "wizard@devvm", Outcome: wire.OutcomeOK, DurationMs: 8},
		{Seq: 2, At: testNow - 3000, Kind: wire.ActivityAttach, SessionID: sess.SessionID,
			Tab: "t_4k2p9xqa", Title: "Sign in to Example", Origin: "https://example.com", Path: "/login",
			Owner: wire.OwnerUser, Outcome: wire.OutcomeOK},
		{Seq: 3, At: testNow - 2000, Kind: wire.ActivityAction, Type: wire.ActionType("input.click"),
			ActionID: "a_click", SessionID: sess.SessionID, Tab: "t_4k2p9xqa",
			Title: "Sign in to Example", Origin: "https://example.com", Path: "/login",
			Owner: wire.OwnerUser, Outcome: wire.OutcomeOK, DurationMs: 312},
		{Seq: 4, At: testNow - 1000, Kind: wire.ActivityAction, Type: wire.ActionType("read.text"),
			ActionID: "a_read", SessionID: sess.SessionID, Tab: "t_agentmade",
			Title: "A tab the agent opened", Origin: "https://docs.example.com", Path: "/page",
			Owner: wire.OwnerAgent, Outcome: wire.OutcomeError, DurationMs: 40},
	}
	if _, err := f.store.PushActivity(ctx, mine.BrowserID, entries); err != nil {
		t.Fatalf("PushActivity: %v", err)
	}
	// Someone else's browser gets a feed too, so a leak shows up as content
	// rather than as an empty page.
	if _, err := f.store.PushActivity(ctx, other.BrowserID, []wire.ActivityEntry{
		{Seq: 1, At: testNow, Kind: wire.ActivityAction, Type: wire.ActionType("nav.url"),
			Title: "emos-private-page", Origin: "https://private.example", Outcome: wire.OutcomeOK},
	}); err != nil {
		t.Fatalf("PushActivity: %v", err)
	}
	return f, mine
}

func TestTheDashboardShowsBrowsersSessionsAndTheFeed(t *testing.T) {
	f, mine := dashboardFixture(t)
	rec := f.do(f.ui(http.MethodGet, "/", ""))
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d, body %s", rec.Code, rec.Body.String())
	}
	body := rec.Body.String()

	cases := []struct {
		name string
		want string
	}{
		{"the signed-in user", "wizard"},
		{"the live browser", "wizard-mbp Chrome"},
		{"the second browser", "the spare desktop"},
		{"its id", mine.BrowserID},
		{"the connected pill", "connected"},
		{"the offline pill", "offline"},
		{"the queue depth", "2 actions queued"},
		{"the attached tabs", "3 tabs attached"},
		{"the extension version", "extension 0.1.0"},
		{"the running agent", "wizard-mbp Chrome"},
		{"a per-session action count", "4 recent actions"},
		{"an action type in the feed", "input.click"},
		{"an enumeration in the feed", "tab.list"},
		{"the tab title", "Sign in to Example"},
		{"the origin and path", "https://example.com/login"},
		{"a borrowed tab marked", "borrowed"},
		{"a failed action", "error"},
		{"the install one-liner", "curl -fsSL https://browser-bridge.viktorbarzin.me/install | sh"},
		{"the Windows one-liner", "irm https://browser-bridge.viktorbarzin.me/crx/install.ps1 | iex"},
		{"the stream it subscribes to", "/v1/ui/stream"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if !strings.Contains(body, c.want) {
				t.Fatalf("the dashboard never says %q", c.want)
			}
		})
	}

	for _, leak := range []string{"daves-secret-machine", "emos-private-page", "private.example"} {
		if strings.Contains(body, leak) {
			t.Fatalf("the dashboard leaked %q from another user", leak)
		}
	}
}

func TestTheDashboardHasAStopButtonForEveryBrowserAndEverySession(t *testing.T) {
	f, mine := dashboardFixture(t)
	body := f.do(f.ui(http.MethodGet, "/", "")).Body.String()

	// One per browser card plus one per session card, all naming a browser
	// id, because the kill switch is per browser.
	if got := strings.Count(body, `data-stop="`+mine.BrowserID+`"`); got != 2 {
		t.Fatalf("%d stop buttons for the live browser, want 2 (its card and its session)", got)
	}
	if !strings.Contains(body, `class="stop"`) {
		t.Fatal("no stop button on the dashboard")
	}
	if !strings.Contains(body, "/v1/ui/control/stop") {
		t.Fatal("the stop button posts nowhere")
	}
	if !strings.Contains(body, "per browser") {
		t.Fatal("the page does not say that stopping hits every agent on the browser")
	}
}

func TestTheDashboardEscapesEverythingThatCameFromABrowser(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	mine := enrolFor(t, f, "wizard", `<script>alert("label")</script>`)
	if _, err := f.store.PushActivity(ctx, mine.BrowserID, []wire.ActivityEntry{{
		Seq: 1, At: testNow, Kind: wire.ActivityAction, Type: wire.ActionType("input.click"),
		Title: `<img src=x onerror=alert("title")>`, Origin: `javascript:alert("origin")`,
		Outcome: wire.OutcomeOK,
	}}); err != nil {
		t.Fatalf("PushActivity: %v", err)
	}
	body := f.do(f.ui(http.MethodGet, "/", "")).Body.String()
	for _, raw := range []string{
		`<script>alert("label")</script>`,
		`<img src=x onerror=alert("title")>`,
	} {
		if strings.Contains(body, raw) {
			t.Fatalf("the dashboard rendered %q unescaped", raw)
		}
	}
}

func TestTheDashboardRendersWithNothingEnrolled(t *testing.T) {
	f := newFixture(t)
	rec := f.do(f.ui(http.MethodGet, "/", ""))
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d, body %s", rec.Code, rec.Body.String())
	}
	body := rec.Body.String()
	for _, want := range []string{"No browsers enrolled yet", "No agent is running right now", "Nothing yet"} {
		if !strings.Contains(body, want) {
			t.Fatalf("the empty dashboard never says %q", want)
		}
	}
}

// --- the pair page -----------------------------------------------------------

func TestThePairPageDefaultsToTheServersOwnExtensionID(t *testing.T) {
	f := newFixture(t)
	rec := f.do(f.ui(http.MethodGet, "/pair", ""))
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d, body %s", rec.Code, rec.Body.String())
	}
	body := rec.Body.String()
	for _, want := range []string{extensionID, "/v1/pair/redeem", "every open tab", "without per-action approval", "homelab browser bridge pair"} {
		if !strings.Contains(body, want) {
			t.Fatalf("the pair page never says %q", want)
		}
	}
}

func TestThePairPageRefusesAnExtensionIDThisServerDoesNotPublish(t *testing.T) {
	// The page hands the browser credential to whatever id it renders, so
	// an ?ext= naming another extension is a credential handover to that
	// extension. There is exactly one id this server publishes, and an
	// unpacked build shares it because the manifest pins the same key.
	f := newFixture(t)
	const other = "ponmlkjihgfedcbaponmlkjihgfedcba"
	rec := f.do(f.ui(http.MethodGet, "/pair?ext="+other, ""))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status %d, want 400. body %s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), other) {
		t.Fatalf("the refusal echoes the id back into the page: %s", rec.Body.String())
	}
}

func TestThePairPageRefusesAnExtensionIDItCannotMessage(t *testing.T) {
	f := newFixture(t)
	rec := f.do(f.ui(http.MethodGet, "/pair?ext=nope", ""))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status %d, want 400", rec.Code)
	}
}

// --- the installer route ------------------------------------------------------

func TestTheInstallRouteGeneratesTheScriptWhenNoFileIsPublished(t *testing.T) {
	f := newFixture(t)
	if err := os.Remove(filepath.Join(f.crx, InstallScriptName)); err != nil {
		t.Fatalf("removing the published installer: %v", err)
	}
	rec := f.do(httptest.NewRequest(http.MethodGet, "/crx/"+InstallScriptName, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d, body %s", rec.Code, rec.Body.String())
	}
	if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "text/x-shellscript") {
		t.Fatalf("content-type %q", ct)
	}
	body := rec.Body.String()
	if !strings.Contains(body, extensionID) {
		t.Fatal("the generated installer does not pin this server's extension id")
	}
	if !strings.Contains(body, "https://browser-bridge.viktorbarzin.me/crx/update.xml") {
		t.Fatal("the generated installer does not name this server's update URL")
	}
}

func TestAPublishedInstallerWinsOverTheGeneratedOne(t *testing.T) {
	f := newFixture(t)
	rec := f.do(httptest.NewRequest(http.MethodGet, "/crx/"+InstallScriptName, nil))
	if got := rec.Body.String(); got != "#!/bin/sh\necho install\n" {
		t.Fatalf("the published installer was not served, got %q", got)
	}
}

func TestAServerWithNoExtensionIDSaysSoInsteadOfServingABrokenInstaller(t *testing.T) {
	f := newFixtureWithID(t, "")
	rec := f.do(httptest.NewRequest(http.MethodGet, "/crx/"+InstallScriptName, nil))
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("status %d, want 503", rec.Code)
	}
	if !strings.HasPrefix(rec.Body.String(), "#") {
		t.Fatalf("a shell about to run this got prose: %q", rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "exit 1") {
		t.Fatal("the refusal does not stop the shell")
	}
}

func TestABrowserThatHasNeverRunSaysSoRatherThanJustNow(t *testing.T) {
	// Enrolment stamps lastSeenAt, so the naive reading of that field makes
	// a browser nobody has ever opened Chrome for look like it checked in
	// seconds ago, which is the opposite of the truth.
	f := newFixture(t)
	enrolFor(t, f, "wizard", "a browser that never ran")

	for _, path := range []string{"/", "/settings"} {
		t.Run(path, func(t *testing.T) {
			body := markup(f.do(f.ui(http.MethodGet, path, "")).Body.String())
			if !strings.Contains(body, "never connected") {
				t.Fatal("the page does not say the browser has never connected")
			}
			if strings.Contains(body, "Last seen ") {
				t.Fatal("a browser that has never run still shows a last-seen time")
			}
		})
	}
}

func TestALiveBrowserReadsAsLastSeen(t *testing.T) {
	f := newFixture(t)
	mine := enrolFor(t, f, "wizard", "wizard-mbp Chrome")
	if _, err := f.store.TouchLiveness(context.Background(), mine.BrowserID, "wizard", "nonce", "0.1.0"); err != nil {
		t.Fatalf("TouchLiveness: %v", err)
	}
	body := markup(f.do(f.ui(http.MethodGet, "/", "")).Body.String())
	// The fixture's store clock is frozen a long way behind the server's, so
	// the gap itself is not worth asserting. What matters is that the line
	// is the last-seen one and not the never-connected one.
	if !strings.Contains(body, "Last seen ") {
		t.Fatal("a connected browser does not show a last-seen time")
	}
	if strings.Contains(body, "never connected") {
		t.Fatal("a connected browser reads as never connected")
	}
}

// --- the Chrome Web Store link ------------------------------------------------

func TestTheInstallCardsLinkTheStoreListingWhenTheServerKnowsTheStoreID(t *testing.T) {
	const storeID = "ieemnanbkklejolafdipiagoldakinkb"
	f := newFixtureWithStoreID(t, extensionID, storeID)
	want := "https://chromewebstore.google.com/detail/" + storeID
	for _, path := range []string{"/", "/settings"} {
		rec := f.do(f.ui(http.MethodGet, path, ""))
		if rec.Code != http.StatusOK {
			t.Fatalf("%s: status %d, body %s", path, rec.Code, rec.Body.String())
		}
		if !strings.Contains(rec.Body.String(), `href="`+want+`"`) {
			t.Fatalf("%s never links %s", path, want)
		}
	}
}

func TestTheInstallCardsLinkNoStoreListingWithoutAStoreID(t *testing.T) {
	f := newFixture(t)
	for _, path := range []string{"/", "/settings"} {
		rec := f.do(f.ui(http.MethodGet, path, ""))
		if strings.Contains(rec.Body.String(), "chromewebstore.google.com") {
			t.Fatalf("%s links a store listing this server was never given", path)
		}
	}
}
