package cli

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	bb "github.com/ViktorBarzin/browser-bridge/client"
)

const (
	testProg      = "browser-bridge"
	testToken     = "t0ken-for-tests"
	testBrowserID = "b_9Qw8ErTyUiOpAsDfGhJkLm"
)

// isolate points every config path at a fresh directory and clears every
// environment override, so a test sees only what it sets up itself.
func isolate(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", dir)
	for _, env := range []string{bridgeServerEnv, bb.EnvServer, bb.EnvToken, bb.EnvBrowser} {
		t.Setenv(env, "")
	}
	return dir
}

// run is one invocation of Run with captured output.
func run(t *testing.T, opts Options, args ...string) (int, string, string) {
	t.Helper()
	var stdout, stderr bytes.Buffer
	opts.Stdout, opts.Stderr = &stdout, &stderr
	code := Run(context.Background(), args, opts)
	return code, stdout.String(), stderr.String()
}

// fakeServer answers the routes the setup verbs use, for one valid token.
type fakeServer struct {
	*httptest.Server
	mu       sync.Mutex
	requests []string
}

func newFakeServer(t *testing.T) *fakeServer {
	t.Helper()
	f := &fakeServer{}
	f.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		f.requests = append(f.requests, r.Method+" "+r.URL.Path)
		f.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		if r.Header.Get("Authorization") != "Bearer "+testToken {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":{"code":"bad_credential","message":"the token did not match"}}`))
			return
		}
		switch r.Method + " " + r.URL.Path {
		case "GET /v1/status":
			_, _ = w.Write([]byte(`{"server":{"version":"9.9.9","protocol":1,"storeOk":true},"user":"alice"}`))
		case "POST /v1/pair":
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte(`{"code":"K7M2QX","expiresAt":1758380600000,"attemptsLeft":5}`))
		case "POST /v1/browsers/" + testBrowserID + "/default", "DELETE /v1/browsers/" + testBrowserID:
			_, _ = w.Write([]byte(`{"ok":true}`))
		default:
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error":{"code":"no_browser","message":"unknown browser"}}`))
		}
	}))
	t.Cleanup(f.Close)
	return f
}

func (f *fakeServer) seen() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.requests...)
}

func writeFile(t *testing.T, path, body string, mode os.FileMode) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), mode); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, mode); err != nil {
		t.Fatal(err)
	}
}

func readFile(t *testing.T, path string) string {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	return string(raw)
}

// The 32 protocol commands are checked against bb.Commands(), so a command
// added to the protocol and forgotten here fails rather than passing quietly.
func TestCommandsCoverEveryProtocolCommand(t *testing.T) {
	have := map[string]CommandInfo{}
	for _, c := range Commands() {
		if c.Summary == "" {
			t.Errorf("%q has no summary", c.Name)
		}
		if _, dup := have[c.Name]; dup {
			t.Errorf("%q is listed twice", c.Name)
		}
		have[c.Name] = c
		if _, ok := bridgeCommandFlags[c.Name]; !ok {
			t.Errorf("%q is listed but has no flag table, so Run refuses it", c.Name)
		}
	}
	for _, cmd := range bb.Commands() {
		if _, ok := have[string(cmd)]; !ok {
			t.Errorf("protocol command %q has no verb", cmd)
		}
	}
	if n := len(bb.Commands()); n != 32 {
		t.Errorf("the protocol says 32 commands, the client package lists %d", n)
	}
	for _, extra := range []string{"login", "enrol", "pair", "browsers", "default", "revoke", "server-token"} {
		if _, ok := have[extra]; !ok {
			t.Errorf("setup verb %q is missing", extra)
		}
	}
	if len(have) != len(bridgeCommandFlags) {
		t.Errorf("Commands lists %d verbs, the flag table %d", len(have), len(bridgeCommandFlags))
	}
}

func TestCommandsWriteFlag(t *testing.T) {
	readOnly := map[string]bool{
		"url": true, "read-text": true, "read-html": true, "query": true,
		"screenshot": true, "state": true, "storage": true,
		"console": true, "network": true, "tabs": true, "status": true,
		"ping": true, "browsers": true, "enrol": true, "server-token": true,
	}
	for _, c := range Commands() {
		if c.Write == readOnly[c.Name] {
			t.Errorf("%q has Write=%v", c.Name, c.Write)
		}
	}
}

func TestCommandsReturnsACopy(t *testing.T) {
	Commands()[0].Name = "changed"
	if Commands()[0].Name != "open" {
		t.Fatal("a caller can edit the verb table through Commands")
	}
}

func TestNothingNamesTheHomelab(t *testing.T) {
	isolate(t)
	texts := map[string]string{
		"help":  bridgeHelp(testProg, ""),
		"enrol": bridgeEnrolText(testProg, "https://bridge.example.com"),
	}
	for _, c := range Commands() {
		texts["summary of "+c.Name] = c.Summary
	}
	_, _, unknown := run(t, Options{}, "eval")
	texts["eval error"] = unknown
	for name, text := range texts {
		for _, banned := range []string{"homelab", "viktorbarzin", "curl", "Authentik", "cluster"} {
			if strings.Contains(text, banned) {
				t.Errorf("%s names %q:\n%s", name, banned, text)
			}
		}
	}
}

func TestHelpTellsTheAgentWhenNotToUseIt(t *testing.T) {
	help := bridgeHelp(testProg, "")
	for _, want := range []string{
		"headless browser",
		"every open tab",
		"logged in",
		"browser-bridge tabs",
		"browser-bridge stop",
		"browser-bridge login --server <url>",
		"--tab",
	} {
		if !strings.Contains(help, want) {
			t.Errorf("help does not mention %q", want)
		}
	}
	// Help that does not fit on a screen does not get read.
	if n := strings.Count(help, "\n"); n > 90 {
		t.Errorf("help is %d lines", n)
	}
}

func TestHelpNamesTheEmbeddingProgram(t *testing.T) {
	help := bridgeHelp("homelab browser bridge", "https://bridge.example.com")
	for _, want := range []string{"homelab browser bridge tabs", "homelab browser bridge stop", "https://bridge.example.com"} {
		if !strings.Contains(help, want) {
			t.Errorf("help does not mention %q:\n%s", want, help)
		}
	}
	if strings.Contains(help, "  browser-bridge ") {
		t.Errorf("help names the standalone binary inside another program:\n%s", help)
	}
}

func TestEnrolExplainsPairing(t *testing.T) {
	got := bridgeEnrolText(testProg, "https://bridge.example.com")
	for _, want := range []string{"browser-bridge pair", "Pair with a code", "every open tab", "chromewebstore.google.com", "browser-bridge stop"} {
		if !strings.Contains(got, want) {
			t.Errorf("enrol does not mention %q:\n%s", want, got)
		}
	}
	// With no server configured, enrol still answers.
	isolate(t)
	code, out, _ := run(t, Options{}, "enrol")
	if code != 0 || !strings.Contains(out, "browser-bridge pair") {
		t.Fatalf("enrol with no server: exit %d\n%s", code, out)
	}
}

func TestRenderStatusWithNoBrowser(t *testing.T) {
	var s bb.StatusResponse
	if err := json.Unmarshal([]byte(`{"server":{"version":"0.1.0","protocol":1,"storeOk":true},"user":"dave"}`), &s); err != nil {
		t.Fatalf("fixture: %v", err)
	}
	got := renderStatusResponse(&s, testProg, bb.Version)
	for _, want := range []string{"no browser", "browser-bridge enrol"} {
		if !strings.Contains(got, want) {
			t.Errorf("status output does not contain %q:\n%s", want, got)
		}
	}
}

func TestRenderStatusNamesTheClientVersion(t *testing.T) {
	var s bb.StatusResponse
	if err := json.Unmarshal([]byte(`{"server":{"version":"0.1.0","protocol":1,"storeOk":true},"user":"wizard"}`), &s); err != nil {
		t.Fatalf("fixture: %v", err)
	}
	got := renderStatusResponse(&s, testProg, "1.2.3")
	if !strings.Contains(got, "client   1.2.3") {
		t.Errorf("status output never names the CLI version:\n%s", got)
	}
}

func TestRenderStatusFlagsAVersionMismatch(t *testing.T) {
	var s bb.StatusResponse
	if err := json.Unmarshal([]byte(`{"server":{"version":"9.9.9","protocol":1,"storeOk":true},"user":"wizard"}`), &s); err != nil {
		t.Fatalf("fixture: %v", err)
	}
	got := renderStatusResponse(&s, testProg, "0.2.0")
	for _, want := range []string{"client   0.2.0", "server is 9.9.9", "upgrade"} {
		if !strings.Contains(got, want) {
			t.Errorf("a CLI 0.2.0 against a server 9.9.9 does not say %q:\n%s", want, got)
		}
	}
}

func TestRenderBrowsersEmpty(t *testing.T) {
	got := renderBrowsersList(nil, testProg)
	if !strings.Contains(got, "browser-bridge enrol") {
		t.Errorf("an empty list must name the fix:\n%s", got)
	}
}

// The unpaired message is part of the protocol, section 5.2: an agent reads it
// and decides what to do next, so the fix has to be in it, naming this CLI.
func TestUnpairedErrorNamesTheFix(t *testing.T) {
	for _, prog := range []string{"browser-bridge", "homelab browser bridge"} {
		err := &bb.NoBrowserError{
			APIError: &bb.APIError{Status: 412, Code: "no_browser_live"},
			User:     "wizard", BaseURL: "https://bridge.example.com",
		}
		text, code := bridgeErrorText(err, prog)
		if code != 3 {
			t.Errorf("exit code = %d, want 3", code)
		}
		for _, want := range []string{"No browser is connected for wizard.", "Open Chrome", "  " + prog + " pair\n"} {
			if !strings.Contains(text, want) {
				t.Errorf("the unpaired message does not contain %q:\n%s", want, text)
			}
		}
		if strings.HasPrefix(text, prog+": ") {
			t.Errorf("the protocol's message is printed as written, not prefixed:\n%s", text)
		}
	}
}

func TestHasNoEval(t *testing.T) {
	// browser-bridge 0.2.0 removed eval: the Chrome Web Store forbids running
	// code that is not in the extension. The CLI must not offer it.
	for _, c := range Commands() {
		if c.Name == "eval" {
			t.Fatal("eval is still listed")
		}
	}
	if _, err := parseBridgeArgs(testProg, "eval", []string{"1+1"}); err == nil {
		t.Fatal("parseBridgeArgs accepted eval")
	}
	isolate(t)
	code, _, stderr := run(t, Options{}, "eval", "1+1")
	if code != 2 || !strings.Contains(stderr, "removed in browser-bridge 0.2.0") {
		t.Fatalf("eval: exit %d, stderr %q", code, stderr)
	}
}

func TestRunHelpAndUnknownCommands(t *testing.T) {
	isolate(t)
	for _, args := range [][]string{nil, {"--help"}, {"-h"}, {"tabs", "--help"}} {
		code, out, _ := run(t, Options{}, args...)
		if code != 0 || !strings.Contains(out, "USAGE") {
			t.Errorf("%v: exit %d, want the help and 0", args, code)
		}
	}
	var reported []string
	opts := Options{OnError: func(verb string, err error) { reported = append(reported, verb) }}
	for _, args := range [][]string{{"frobnicate"}, {"--json", "tabss"}} {
		code, out, stderr := run(t, opts, args...)
		if code != 2 {
			t.Errorf("%v: exit %d, want 2", args, code)
		}
		if out != "" || !strings.Contains(stderr, "unknown command") || !strings.Contains(stderr, "browser-bridge --help") {
			t.Errorf("%v: stdout %q stderr %q", args, out, stderr)
		}
	}
	if strings.Join(reported, ",") != "frobnicate," {
		t.Errorf("OnError saw %q, want the verb, then the bare program", reported)
	}
}

func TestNetworkCommandsNeedAServer(t *testing.T) {
	isolate(t)
	for _, args := range [][]string{{"status"}, {"tabs"}, {"pair"}, {"default", testBrowserID}} {
		code, _, stderr := run(t, Options{}, args...)
		if code != 2 {
			t.Errorf("%v with no server: exit %d, want 2", args, code)
		}
		if !strings.Contains(stderr, "browser-bridge login --server <url>") {
			t.Errorf("%v with no server does not name login:\n%s", args, stderr)
		}
	}
}

func TestMissingTokenNamesLogin(t *testing.T) {
	isolate(t)
	code, _, stderr := run(t, Options{Server: "https://bridge.example.com"}, "status")
	if code != 2 || !strings.Contains(stderr, "browser-bridge login --server <url> --token <token>") {
		t.Fatalf("exit %d, stderr:\n%s", code, stderr)
	}
}

func TestServerResolutionOrder(t *testing.T) {
	dir := isolate(t)
	o := bridgeOpts{}
	if got := bridgeServerURL(o, ""); got != "" {
		t.Fatalf("with nothing configured the server is %q", got)
	}
	if got := bridgeServerURL(o, "https://default.example"); got != "https://default.example" {
		t.Fatalf("Options.Server is not the last resort: %q", got)
	}
	writeFile(t, filepath.Join(dir, "browser-bridge", "server"), "https://saved.example\n", 0o600)
	if got := bridgeServerURL(o, "https://default.example"); got != "https://saved.example" {
		t.Fatalf("the saved login does not beat Options.Server: %q", got)
	}
	t.Setenv(bb.EnvServer, "https://url-env.example")
	if got := bridgeServerURL(o, "https://default.example"); got != "https://url-env.example" {
		t.Fatalf("$BROWSER_BRIDGE_URL does not beat the saved login: %q", got)
	}
	t.Setenv(bridgeServerEnv, "https://server-env.example")
	if got := bridgeServerURL(o, "https://default.example"); got != "https://server-env.example" {
		t.Fatalf("$BROWSER_BRIDGE_SERVER does not beat $BROWSER_BRIDGE_URL: %q", got)
	}
	o.server = "https://flag.example"
	if got := bridgeServerURL(o, "https://default.example"); got != "https://flag.example" {
		t.Fatalf("--server does not win: %q", got)
	}
}

// The token is a credential for driving a human's logged-in browser, and
// this may be a shared machine.
func TestTokenRefusesAWorldReadableFile(t *testing.T) {
	dir := isolate(t)
	t.Setenv(bridgeServerEnv, "https://bridge.example.com")
	path := filepath.Join(dir, "browser-bridge", "token")
	writeFile(t, path, "t0ken\n", 0o644)

	o, _ := parseBridgeArgs(testProg, "status", nil)
	_, err := newBridgeClient(o, Options{}.withDefaults())
	if err == nil {
		t.Fatal("a 0644 token was accepted")
	}
	text, code := bridgeErrorText(err, testProg)
	if code != 2 {
		t.Errorf("exit code = %d, want 2", code)
	}
	if !strings.Contains(text, "chmod 600") {
		t.Errorf("the error does not name the fix:\n%s", text)
	}
	if err := os.Chmod(path, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := newBridgeClient(o, Options{}.withDefaults()); err != nil {
		t.Fatalf("a 0600 token was refused: %v", err)
	}
}

func TestLoginSavesTheServerAndToken(t *testing.T) {
	dir := isolate(t)
	srv := newFakeServer(t)

	code, out, stderr := run(t, Options{}, "login", "--server", srv.URL+"/", "--token", testToken)
	if code != 0 {
		t.Fatalf("login: exit %d\n%s", code, stderr)
	}
	for _, want := range []string{"as alice", "server 9.9.9", "upgrade", "no browser is paired yet: run browser-bridge pair"} {
		if !strings.Contains(out, want) {
			t.Errorf("login output does not contain %q:\n%s", want, out)
		}
	}
	serverPath := filepath.Join(dir, "browser-bridge", "server")
	tokenPath := filepath.Join(dir, "browser-bridge", "token")
	if got := readFile(t, serverPath); got != srv.URL+"\n" {
		t.Errorf("saved server = %q, want %q", got, srv.URL+"\n")
	}
	if got := readFile(t, tokenPath); got != testToken+"\n" {
		t.Errorf("saved token = %q", got)
	}
	for path, want := range map[string]os.FileMode{tokenPath: 0o600, serverPath: 0o600, filepath.Dir(tokenPath): 0o700} {
		info, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		if got := info.Mode().Perm(); got != want {
			t.Errorf("%s is mode %04o, want %04o", path, got, want)
		}
	}
	if seen := srv.seen(); len(seen) != 1 || seen[0] != "GET /v1/status" {
		t.Errorf("login sent %v, want one status call", seen)
	}

	// The saved login is what the next command uses.
	code, out, stderr = run(t, Options{}, "status")
	if code != 0 || !strings.Contains(out, "alice") {
		t.Fatalf("status after login: exit %d\n%s%s", code, out, stderr)
	}
}

func TestLoginTightensAnExistingTokenFile(t *testing.T) {
	dir := isolate(t)
	srv := newFakeServer(t)
	tokenPath := filepath.Join(dir, "browser-bridge", "token")
	writeFile(t, tokenPath, "old\n", 0o644)

	if code, _, stderr := run(t, Options{}, "login", "--server", srv.URL, "--token", testToken); code != 0 {
		t.Fatalf("login: exit %d\n%s", code, stderr)
	}
	info, err := os.Stat(tokenPath)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("the rewritten token is mode %04o", info.Mode().Perm())
	}
}

func TestLoginReadsAPipedToken(t *testing.T) {
	dir := isolate(t)
	srv := newFakeServer(t)
	code, _, stderr := run(t, Options{Stdin: strings.NewReader(testToken + "\n")}, "login", "--server", srv.URL)
	if code != 0 {
		t.Fatalf("login: exit %d\n%s", code, stderr)
	}
	if got := readFile(t, filepath.Join(dir, "browser-bridge", "token")); got != testToken+"\n" {
		t.Fatalf("saved token = %q", got)
	}
}

func TestLoginNeverReadsATerminal(t *testing.T) {
	isolate(t)
	tty, err := os.Open(os.DevNull)
	if err != nil {
		t.Skip("no null device")
	}
	defer tty.Close()
	// The null device is a character device, like a terminal: reading it
	// would be harmless here, but a real terminal would block.
	if got, err := pipedToken(tty); got != "" || err != nil {
		t.Fatalf("pipedToken(devnull) = %q, %v", got, err)
	}
}

func TestLoginWithABadTokenSavesNothing(t *testing.T) {
	dir := isolate(t)
	srv := newFakeServer(t)
	writeFile(t, filepath.Join(dir, "browser-bridge", "token"), testToken+"\n", 0o600)

	code, _, stderr := run(t, Options{}, "login", "--server", srv.URL, "--token", "wrong")
	if code != 2 || !strings.Contains(stderr, "bad_credential") {
		t.Fatalf("exit %d, stderr:\n%s", code, stderr)
	}
	if got := readFile(t, filepath.Join(dir, "browser-bridge", "token")); got != testToken+"\n" {
		t.Fatalf("a refused token replaced a working one: %q", got)
	}
	if _, err := os.Stat(filepath.Join(dir, "browser-bridge", "server")); err == nil {
		t.Fatal("a refused login saved the server")
	}
}

func TestLoginWithNoTokenSavesTheServerAndSaysSo(t *testing.T) {
	dir := isolate(t)
	code, out, stderr := run(t, Options{}, "login", "--server", "https://bridge.example.com")
	if code != 2 {
		t.Fatalf("exit %d, want 2", code)
	}
	if !strings.Contains(out, "saved https://bridge.example.com") || !strings.Contains(stderr, "--token <token>") {
		t.Fatalf("stdout %q stderr %q", out, stderr)
	}
	if got := readFile(t, filepath.Join(dir, "browser-bridge", "server")); got != "https://bridge.example.com\n" {
		t.Fatalf("saved server = %q", got)
	}
}

func TestLoginUsesAnExistingToken(t *testing.T) {
	isolate(t)
	srv := newFakeServer(t)
	t.Setenv(bb.EnvToken, testToken)
	code, out, stderr := run(t, Options{}, "login", "--server", srv.URL)
	if code != 0 || strings.Contains(out, "saved the token") {
		t.Fatalf("exit %d\n%s%s", code, out, stderr)
	}
}

func TestLoginRefusesANonURL(t *testing.T) {
	isolate(t)
	for _, bad := range []string{"bridge.example.com", "ftp://bridge.example.com", "https://"} {
		code, _, stderr := run(t, Options{}, "login", "--server", bad, "--token", testToken)
		if code != 2 || !strings.Contains(stderr, "base URL") {
			t.Errorf("login --server %q: exit %d\n%s", bad, code, stderr)
		}
	}
}

func TestLoginFallsBackToTheEmbeddingDefault(t *testing.T) {
	dir := isolate(t)
	srv := newFakeServer(t)
	code, _, stderr := run(t, Options{Server: srv.URL}, "login", "--token", testToken)
	if code != 0 {
		t.Fatalf("exit %d\n%s", code, stderr)
	}
	if got := readFile(t, filepath.Join(dir, "browser-bridge", "server")); got != srv.URL+"\n" {
		t.Fatalf("saved server = %q", got)
	}
}

func TestPairPrintsOneLink(t *testing.T) {
	isolate(t)
	srv := newFakeServer(t)
	t.Setenv(bb.EnvToken, testToken)
	code, out, stderr := run(t, Options{}, "pair", "--server", srv.URL+"/")
	if code != 0 {
		t.Fatalf("exit %d\n%s", code, stderr)
	}
	lines := strings.Split(strings.TrimRight(out, "\n"), "\n")
	if lines[0] != srv.URL+"#K7M2QX" {
		t.Fatalf("first line = %q, want the link %s#K7M2QX", lines[0], srv.URL)
	}
	for _, want := range []string{"Pair with a code", "toolbar icon", "10 minutes"} {
		if !strings.Contains(out, want) {
			t.Errorf("pair output does not contain %q:\n%s", want, out)
		}
	}
	if strings.Count(out, "K7M2QX") != 1 {
		t.Errorf("the code appears outside the link:\n%s", out)
	}
	code, out, _ = run(t, Options{}, "pair", "--server", srv.URL, "--json")
	if code != 0 || !strings.Contains(out, `"code":"K7M2QX"`) {
		t.Fatalf("pair --json: exit %d\n%s", code, out)
	}
}

func TestDefaultAndRevoke(t *testing.T) {
	isolate(t)
	srv := newFakeServer(t)
	t.Setenv(bb.EnvToken, testToken)
	t.Setenv(bridgeServerEnv, srv.URL)

	code, out, stderr := run(t, Options{}, "default", testBrowserID)
	if code != 0 || !strings.Contains(out, testBrowserID+" is now your default browser") {
		t.Fatalf("default: exit %d\n%s%s", code, out, stderr)
	}
	code, out, stderr = run(t, Options{}, "revoke", testBrowserID, "--json")
	if code != 0 || strings.TrimSpace(out) != `{"ok":true}` {
		t.Fatalf("revoke --json: exit %d\n%s%s", code, out, stderr)
	}
	want := []string{"POST /v1/browsers/" + testBrowserID + "/default", "DELETE /v1/browsers/" + testBrowserID}
	if got := srv.seen(); strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("requests = %v, want %v", got, want)
	}

	for _, args := range [][]string{{"default"}, {"revoke", "nope"}, {"default", testBrowserID, "extra"}, {"default", "--browser", testBrowserID}} {
		if code, _, _ := run(t, Options{}, args...); code != 2 {
			t.Errorf("%v: exit %d, want 2", args, code)
		}
	}
	if code, _, _ := run(t, Options{}, "revoke", "b_AAAAAAAAAAAAAAAAAAAAAA"); code != 3 {
		t.Errorf("revoke of an unknown browser: exit %d, want 3", code)
	}
}

func TestServerTokenIsRandomAndOffline(t *testing.T) {
	isolate(t)
	// No server is configured: server-token must not need one.
	code, first, stderr := run(t, Options{}, "server-token")
	if code != 0 {
		t.Fatalf("exit %d\n%s", code, stderr)
	}
	token := strings.TrimSpace(first)
	raw, err := base64.RawURLEncoding.DecodeString(token)
	if err != nil || len(raw) != 32 {
		t.Fatalf("token %q is not 32 bytes of base64url: %v", token, err)
	}
	if first != token+"\n" {
		t.Fatalf("stdout carries more than the token: %q", first)
	}
	if !strings.Contains(stderr, "BB_OWNER_TOKEN") || !strings.Contains(stderr, "browser-bridge login") {
		t.Errorf("stderr does not say what to do with it:\n%s", stderr)
	}
	_, second, _ := run(t, Options{}, "server-token")
	if second == first {
		t.Fatal("two runs printed the same token")
	}
	if code, _, _ := run(t, Options{}, "server-token", "--server", "https://x.example"); code != 2 {
		t.Errorf("server-token --server: exit %d, want 2", code)
	}
}
