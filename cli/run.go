package cli

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	bb "github.com/ViktorBarzin/browser-bridge/client"
)

// bridgeDefaultScroll is how far `scroll --direction` moves when no --amount
// is given, in CSS pixels. About one screenful on a laptop.
const bridgeDefaultScroll = 500

// bridgeDefaultShot is where `screenshot` writes when no --output is given.
const bridgeDefaultShot = "screenshot.png"

// bridgeServerEnv is the env override read first. The client package's
// BROWSER_BRIDGE_URL stays as the fallback.
const bridgeServerEnv = "BROWSER_BRIDGE_SERVER"

// bridgeServerURL resolves the server: --server, then $BROWSER_BRIDGE_SERVER,
// then $BROWSER_BRIDGE_URL, then the URL login saved, then the embedding
// program's default. An empty string means none is configured.
func bridgeServerURL(o bridgeOpts, fallback string) string {
	if o.server != "" {
		return o.server
	}
	if v := strings.TrimSpace(os.Getenv(bridgeServerEnv)); v != "" {
		return v
	}
	if v := bb.BaseURLFromEnv(); v != "" {
		return v
	}
	if raw, err := os.ReadFile(bb.ServerPath()); err == nil {
		if v := strings.TrimSpace(string(raw)); v != "" {
			return v
		}
	}
	return fallback
}

// requireServer is bridgeServerURL for the commands that need a server.
func requireServer(o bridgeOpts, opts Options) (string, error) {
	if s := bridgeServerURL(o, opts.Server); s != "" {
		return s, nil
	}
	return "", &bb.UsageError{
		Message: "no browser-bridge server is configured",
		Hint:    fmt.Sprintf("Run `%s login --server <url>`, or set %s", o.prog, bridgeServerEnv),
	}
}

// bridgeToken reads the CLI token from $BROWSER_BRIDGE_TOKEN or the token
// file, which must not be readable by anyone else: on a shared machine that
// token drives a human's logged-in Chrome.
func bridgeToken(prog string) (string, error) {
	if strings.TrimSpace(os.Getenv(bb.EnvToken)) == "" {
		if _, err := os.Stat(bb.TokenPath()); errors.Is(err, fs.ErrNotExist) {
			return "", &bb.UsageError{
				Message: fmt.Sprintf("no browser-bridge token at %s", bb.TokenPath()),
				Hint:    fmt.Sprintf("Run `%s login --server <url> --token <token>`, or set %s", prog, bb.EnvToken),
			}
		}
	}
	return bb.TokenFromEnvOrFile()
}

// newBridgeClient builds the client for one command.
func newBridgeClient(o bridgeOpts, opts Options) (*bb.Client, error) {
	server, err := requireServer(o, opts)
	if err != nil {
		return nil, err
	}
	token, err := bridgeToken(o.prog)
	if err != nil {
		return nil, err
	}
	return newClientFor(server, token, o, opts)
}

func newClientFor(server, token string, o bridgeOpts, opts Options) (*bb.Client, error) {
	browser := o.browser
	if browser == "" {
		browser = bb.BrowserFromEnv()
	}
	return bb.New(server, token,
		bb.WithBrowser(browser),
		bb.WithSession(o.session),
		bb.WithUser(opts.User),
		bb.WithAgentLabel(opts.AgentLabel),
		bb.WithUserAgent(opts.UserAgent),
	)
}

func bridgeTarget(o bridgeOpts) bb.Target {
	t := bb.Target{Browser: o.browser, Session: o.session}
	if !bridgeNoTab[o.cmd] {
		switch o.cmd {
		case "attach", "detach", "activate", "close-tab":
			// The handle rides in the parameters for these.
		default:
			t.Tab = o.tab
		}
	}
	if o.timeoutMs > 0 {
		t.Timeout = time.Duration(o.timeoutMs) * time.Millisecond
	} else if o.cmd == "wait-for" && o.ms > 0 {
		// The sleep plus five seconds, inside the protocol's 600 s ceiling,
		// so a long --ms is not cut short by the default action timeout.
		t.Timeout = time.Duration(o.ms)*time.Millisecond + 5*time.Second
		if t.Timeout > 600*time.Second {
			t.Timeout = 600 * time.Second
		}
	}
	return t
}

// runBridgeCommand executes one parsed command and writes its output.
func runBridgeCommand(ctx context.Context, o bridgeOpts, opts Options) error {
	out := opts.Stdout
	switch o.cmd {
	case "enrol":
		fmt.Fprint(out, bridgeEnrolText(o.prog, bridgeServerURL(o, opts.Server)))
		return nil
	case "server-token":
		return runServerToken(o, opts)
	case "login":
		return runLogin(ctx, o, opts)
	}

	c, err := newBridgeClient(o, opts)
	if err != nil {
		return err
	}

	switch o.cmd {
	case "status":
		return runBridgeStatus(ctx, c, o, opts)
	case "browsers":
		return runBridgeBrowsers(ctx, c, o, out)
	case "stop":
		return runBridgeStop(ctx, c, o, out)
	case "pair":
		return runBridgePair(ctx, c, o, out)
	case "default", "revoke":
		return runBrowserChange(ctx, c, o, out)
	case "screenshot":
		return runBridgeScreenshot(ctx, c, o, out)
	}

	action, params, err := bridgeParams(o)
	if err != nil {
		return err
	}
	status, err := c.Run(ctx, bridgeTarget(o), action, params)
	if err != nil {
		return err
	}
	if o.jsonOut {
		return bridgeWriteJSON(out, status.Result)
	}
	text, err := renderBridgeResult(o, status.Result)
	if err != nil {
		return err
	}
	bridgeWarnClosedUsersTab(o, status.Result, opts.Stderr)
	fmt.Fprintln(out, strings.TrimRight(text, "\n"))
	return nil
}

func runBridgeStatus(ctx context.Context, c *bb.Client, o bridgeOpts, opts Options) error {
	status, err := c.Status(ctx)
	if err != nil {
		return err
	}
	if o.jsonOut {
		return bridgeMarshalTo(opts.Stdout, status)
	}
	fmt.Fprintln(opts.Stdout, strings.TrimRight(renderStatusResponse(status, o.prog, opts.Version), "\n"))
	return nil
}

func runBridgeBrowsers(ctx context.Context, c *bb.Client, o bridgeOpts, out io.Writer) error {
	browsers, err := c.Browsers(ctx)
	if err != nil {
		return err
	}
	if o.jsonOut {
		return bridgeMarshalTo(out, browsers)
	}
	fmt.Fprintln(out, strings.TrimRight(renderBrowsersList(browsers, o.prog), "\n"))
	return nil
}

func runBridgeStop(ctx context.Context, c *bb.Client, o bridgeOpts, out io.Writer) error {
	stopped, err := c.Stop(ctx, o.browser)
	if err != nil {
		return err
	}
	if o.jsonOut {
		return bridgeMarshalTo(out, stopped)
	}
	fmt.Fprintln(out, renderStopResponse(stopped))
	return nil
}

func runBridgePair(ctx context.Context, c *bb.Client, o bridgeOpts, out io.Writer) error {
	pair, err := c.Pair(ctx, o.label)
	if err != nil {
		return err
	}
	if o.jsonOut {
		return bridgeMarshalTo(out, pair)
	}
	fmt.Fprint(out, renderPairResponse(pair, c.BaseURL()))
	return nil
}

// runBrowserChange is `default <browserId>` and `revoke <browserId>`.
func runBrowserChange(ctx context.Context, c *bb.Client, o bridgeOpts, out io.Writer) error {
	id := o.arg(0)
	if id == "" || len(o.positional) > 1 {
		return bridgeUsage("%s needs one browser id: %s %s <browserId> (run browsers to list them)", o.cmd, o.prog, o.cmd)
	}
	var err error
	var line string
	if o.cmd == "default" {
		err = c.SetDefault(ctx, id)
		line = id + " is now your default browser"
	} else {
		err = c.Revoke(ctx, id)
		line = "revoked " + id + "; that Chrome has to be paired again to connect"
	}
	if err != nil {
		return err
	}
	if o.jsonOut {
		fmt.Fprintln(out, `{"ok":true}`)
		return nil
	}
	fmt.Fprintln(out, line)
	return nil
}

// runLogin checks a server and token with GET /v1/status, then saves them,
// so a mistyped token never replaces one that works. With no token given and
// none saved, it saves the server alone and says a token is still missing.
func runLogin(ctx context.Context, o bridgeOpts, opts Options) error {
	server, err := requireServer(o, opts)
	if err != nil {
		return err
	}
	if u, perr := url.Parse(server); perr != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return bridgeUsage("--server takes the server's base URL, such as https://bridge.example.com, got %q", server)
	}
	server = strings.TrimRight(server, "/")

	given := strings.TrimSpace(o.token)
	if given == "" {
		if given, err = pipedToken(opts.Stdin); err != nil {
			return err
		}
	}
	token := given
	if token == "" {
		existing, terr := bridgeToken(o.prog)
		if terr != nil {
			if err := writePrivate(bb.ServerPath(), server); err != nil {
				return err
			}
			fmt.Fprintf(opts.Stdout, "saved %s to %s\n", server, bb.ServerPath())
			return &bb.UsageError{
				Message: "no token yet",
				Hint: fmt.Sprintf("Run `%s login --server %s --token <token>`, or pipe the token to it on stdin",
					o.prog, server),
			}
		}
		token = existing
	}

	c, err := newClientFor(server, token, o, opts)
	if err != nil {
		return err
	}
	status, err := c.Status(ctx)
	if err != nil {
		return err
	}

	if err := writePrivate(bb.ServerPath(), server); err != nil {
		return err
	}
	if given != "" {
		if err := writePrivate(bb.TokenPath(), given); err != nil {
			return err
		}
	}

	if o.jsonOut {
		return bridgeMarshalTo(opts.Stdout, status)
	}
	out := opts.Stdout
	fmt.Fprintf(out, "logged in to %s as %s, server %s%s\n",
		server, status.User, status.Server.Version, staleClientNote(opts.Version, status.Server.Version))
	fmt.Fprintf(out, "saved the server to %s\n", bb.ServerPath())
	if given != "" {
		fmt.Fprintf(out, "saved the token to %s, mode 0600\n", bb.TokenPath())
	}
	if status.Browser == nil {
		fmt.Fprintf(out, "no browser is paired yet: run %s pair\n", o.prog)
	}
	return nil
}

// pipedToken reads a token from stdin when stdin is a pipe or a file. A
// terminal is never read, so login does not wait on a prompt nobody sees.
func pipedToken(r io.Reader) (string, error) {
	if r == nil {
		return "", nil
	}
	if f, ok := r.(*os.File); ok {
		info, err := f.Stat()
		if err != nil {
			return "", nil
		}
		if info.Mode()&os.ModeNamedPipe == 0 && !info.Mode().IsRegular() {
			return "", nil
		}
	}
	raw, err := io.ReadAll(io.LimitReader(r, 64<<10))
	if err != nil {
		return "", bridgeUsage("cannot read the token from stdin, %v", err)
	}
	return strings.TrimSpace(string(raw)), nil
}

// writePrivate writes one line to a file only this OS user can read, in a
// directory only this OS user can list. Chmod runs after the write because
// WriteFile keeps the mode of a file that already exists.
func writePrivate(path, value string) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return bridgeUsage("cannot create %s, %v", filepath.Dir(path), err)
	}
	if err := os.WriteFile(path, []byte(value+"\n"), 0o600); err != nil {
		return bridgeUsage("cannot write %s, %v", path, err)
	}
	if err := os.Chmod(path, 0o600); err != nil {
		return bridgeUsage("cannot make %s private, %v", path, err)
	}
	return nil
}

// serverTokenBytes is the size of a token server-token prints.
const serverTokenBytes = 32

// runServerToken prints a fresh random token for a self-hosted server's
// BB_OWNER_TOKEN. The token alone goes to stdout, so it can be captured.
func runServerToken(o bridgeOpts, opts Options) error {
	if len(o.positional) > 0 {
		return bridgeUsage("server-token takes no arguments")
	}
	buf := make([]byte, serverTokenBytes)
	if _, err := rand.Read(buf); err != nil {
		return fmt.Errorf("cannot read random bytes, %w", err)
	}
	token := base64.RawURLEncoding.EncodeToString(buf)
	fmt.Fprintln(opts.Stdout, token)
	fmt.Fprintf(opts.Stderr, "Set it as BB_OWNER_TOKEN on your server, then here run:\n  %s login --server <url> --token <that token>\n", o.prog)
	return nil
}

func runBridgeScreenshot(ctx context.Context, c *bb.Client, o bridgeOpts, out io.Writer) error {
	path := o.output
	if path == "" {
		path = bridgeDefaultShot
	}
	f, err := os.Create(path)
	if err != nil {
		return bridgeUsage("cannot write %s, %v", path, err)
	}
	shot, err := c.ScreenshotTo(ctx, bridgeTarget(o),
		bb.ScreenshotParams{FullPage: o.fullPage, Selector: o.selector}, f)
	if closeErr := f.Close(); err == nil && closeErr != nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	if o.jsonOut {
		return bridgeMarshalTo(out, shot)
	}
	// Report what landed on disk, not what the result claimed: those differ
	// exactly when the fetch was cut short, which is the case worth seeing.
	written := shot.Bytes
	if info, err := os.Stat(path); err == nil {
		written = info.Size()
	}
	fmt.Fprintf(out, "wrote %s  %dx%d  %d bytes\n", path, shot.Width, shot.Height, written)
	return nil
}

// bridgeWarnClosedUsersTab says so when the agent closed a tab the human
// opened. --force silences the line, never the record in the activity feed.
func bridgeWarnClosedUsersTab(o bridgeOpts, raw json.RawMessage, stderr io.Writer) {
	if o.cmd != "close-tab" || o.force || len(raw) == 0 {
		return
	}
	var r bb.CloseTabResult
	if err := json.Unmarshal(raw, &r); err != nil || r.Owner != bb.OwnerUser {
		return
	}
	fmt.Fprintf(stderr, "warning: %s was a tab the human opened, not one an agent created\n", r.Tab)
}

func bridgeWriteJSON(out io.Writer, raw json.RawMessage) error {
	if len(raw) == 0 {
		fmt.Fprintln(out, "{}")
		return nil
	}
	fmt.Fprintln(out, string(raw))
	return nil
}

func bridgeMarshalTo[T any](out io.Writer, v T) error {
	raw, err := json.Marshal(v)
	if err != nil {
		return err
	}
	fmt.Fprintln(out, string(raw))
	return nil
}
