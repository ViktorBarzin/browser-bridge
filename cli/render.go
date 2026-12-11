package cli

import (
	"encoding/json"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"

	bb "github.com/ViktorBarzin/browser-bridge/client"
)

// Human output for the CLI. Every renderer is a pure
// function from a decoded result to a string, so the shapes are testable
// without a server, and `--json` skips all of it and prints the raw result.

// Column widths for the tabs table. A tab list an agent cannot read at a
// glance is a tab list it will re-fetch as JSON and parse, which is slower
// for everyone.
const (
	bridgeTitleWidth = 38
	bridgeURLWidth   = 52
)

// bridgeDecode reads one typed result out of the raw JSON the browser sent.
func bridgeDecode[T any](raw json.RawMessage) (*T, error) {
	var out T
	if len(raw) == 0 {
		return &out, nil
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, fmt.Errorf("the browser's result is not the shape this client expects, %w", err)
	}
	return &out, nil
}

// renderBridgeResult turns one action's result into the line a human reads.
func renderBridgeResult(o bridgeOpts, raw json.RawMessage) (string, error) {
	switch o.cmd {
	case "open":
		r, err := bridgeDecode[bb.OpenResult](raw)
		if err != nil {
			return "", err
		}
		parts := []string{r.Tab}
		if r.StatusCode != 0 {
			parts = append(parts, strconv.Itoa(r.StatusCode))
		}
		parts = append(parts, fmt.Sprintf("%dms", r.LoadMs), r.URL, r.Title)
		return strings.Join(parts, "  "), nil

	case "back", "forward":
		r, err := bridgeDecode[bb.NavResult](raw)
		if err != nil {
			return "", err
		}
		return r.URL + "  " + r.Title, nil

	case "reload":
		r, err := bridgeDecode[bb.ReloadResult](raw)
		if err != nil {
			return "", err
		}
		return fmt.Sprintf("reloaded in %dms  %s  %s", r.LoadMs, r.URL, r.Title), nil

	case "url":
		r, err := bridgeDecode[bb.URLResult](raw)
		if err != nil {
			return "", err
		}
		return fmt.Sprintf("%s  %s  (origin %s, readyState %s)", r.URL, r.Title, r.Origin, r.ReadyState), nil

	case "read-text":
		r, err := bridgeDecode[bb.ReadTextResult](raw)
		if err != nil {
			return "", err
		}
		if r.Truncated {
			return r.Text + "\n\n(truncated: re-run with --max, or a narrower selector)", nil
		}
		return r.Text, nil

	case "read-html":
		r, err := bridgeDecode[bb.ReadHTMLResult](raw)
		if err != nil {
			return "", err
		}
		if r.Truncated {
			return r.HTML + "\n\n(truncated: re-run with a narrower selector)", nil
		}
		return r.HTML, nil

	case "query":
		r, err := bridgeDecode[bb.QueryResult](raw)
		if err != nil {
			return "", err
		}
		return renderQueryResult(r), nil

	case "state":
		r, err := bridgeDecode[bb.StateResult](raw)
		if err != nil {
			return "", err
		}
		return renderStateResult(r), nil

	case "storage":
		r, err := bridgeDecode[bb.StorageResult](raw)
		if err != nil {
			return "", err
		}
		return renderStorageResult(r), nil

	case "fetch":
		r, err := bridgeDecode[bb.FetchResult](raw)
		if err != nil {
			return "", err
		}
		return renderFetchResult(r), nil

	case "screenshot":
		r, err := bridgeDecode[bb.ScreenshotResult](raw)
		if err != nil {
			return "", err
		}
		path := o.output
		if path == "" {
			path = bridgeDefaultShot
		}
		return fmt.Sprintf("wrote %s  %dx%d  %d bytes", path, r.Width, r.Height, r.Bytes), nil

	case "click":
		r, err := bridgeDecode[bb.ClickResult](raw)
		if err != nil {
			return "", err
		}
		what := r.Selector
		if what == "" {
			what = o.at
		}
		if !r.Clicked {
			return "did not click " + what, nil
		}
		return "clicked " + what, nil

	case "type":
		r, err := bridgeDecode[bb.TypeResult](raw)
		if err != nil {
			return "", err
		}
		return fmt.Sprintf("typed %d characters into %s", r.Chars, o.arg(0)), nil

	case "fill":
		r, err := bridgeDecode[bb.FillResult](raw)
		if err != nil {
			return "", err
		}
		return renderFillResult(r), nil

	case "select":
		r, err := bridgeDecode[bb.SelectResult](raw)
		if err != nil {
			return "", err
		}
		out := fmt.Sprintf("selected %q", r.Selected)
		if r.Selected == "" && len(r.Options) > 0 {
			out = "selected nothing; the element offers: " + strings.Join(r.Options, ", ")
		}
		return out, nil

	case "press":
		r, err := bridgeDecode[bb.PressResult](raw)
		if err != nil {
			return "", err
		}
		if !r.Pressed {
			return "did not press " + o.arg(0), nil
		}
		return "pressed " + o.arg(0), nil

	case "hover":
		r, err := bridgeDecode[bb.HoverResult](raw)
		if err != nil {
			return "", err
		}
		if !r.Hovered {
			return "did not hover " + o.arg(0), nil
		}
		return "hovered " + o.arg(0), nil

	case "scroll":
		r, err := bridgeDecode[bb.ScrollResult](raw)
		if err != nil {
			return "", err
		}
		if c := r.Container; c != nil {
			out := fmt.Sprintf("scrolled %s to %.0f of %.0f (shows %.0f)", o.container, c.ScrollTop, c.ScrollHeight, c.ClientHeight)
			if c.AtBottom {
				out += " (at its bottom)"
			}
			return out, nil
		}
		out := fmt.Sprintf("scrolled to %.0f,%.0f", r.ScrollX, r.ScrollY)
		if r.AtBottom {
			out += " (at the bottom of the page)"
		}
		return out, nil

	case "dialog":
		r, err := bridgeDecode[bb.DialogResult](raw)
		if err != nil {
			return "", err
		}
		verb := "dismissed"
		if o.arg(0) == "accept" {
			verb = "accepted"
		}
		if !r.Handled {
			return "no dialog was open", nil
		}
		out := verb + " the " + r.DialogType + " dialog"
		if r.Message != "" {
			out += fmt.Sprintf(": %q", r.Message)
		}
		return out, nil

	case "wait-for":
		r, err := bridgeDecode[bb.WaitForResult](raw)
		if err != nil {
			return "", err
		}
		if !r.Matched {
			return fmt.Sprintf("no match after %dms (waiting for %s)", r.WaitedMs, r.What), nil
		}
		if r.What == "ms" {
			return fmt.Sprintf("slept %dms", r.WaitedMs), nil
		}
		return fmt.Sprintf("matched %s in %dms", r.What, r.WaitedMs), nil

	case "console":
		r, err := bridgeDecode[bb.ConsoleResult](raw)
		if err != nil {
			return "", err
		}
		return renderConsoleResult(r, o.countOnly), nil

	case "network":
		r, err := bridgeDecode[bb.NetworkResult](raw)
		if err != nil {
			return "", err
		}
		return renderNetworkResult(r, o.body), nil

	case "emulate":
		r, err := bridgeDecode[bb.EmulateResult](raw)
		if err != nil {
			return "", err
		}
		return renderEmulateResult(r), nil

	case "tabs":
		r, err := bridgeDecode[bb.TabListResult](raw)
		if err != nil {
			return "", err
		}
		return renderTabList(r), nil

	case "attach":
		r, err := bridgeDecode[bb.AttachResult](raw)
		if err != nil {
			return "", err
		}
		note := "a tab an agent opened"
		if r.Owner == bb.OwnerUser {
			note = "you opened this tab"
		}
		if r.BannerShown {
			note += "; Chrome is showing its debugging banner, which stays up until detach"
		}
		return fmt.Sprintf("attached %s  %s  %s  (%s)", r.Tab, r.Title, r.Origin, note), nil

	case "detach":
		r, err := bridgeDecode[bb.DetachResult](raw)
		if err != nil {
			return "", err
		}
		if !r.WasAttached {
			return "nothing to detach for " + r.Tab, nil
		}
		out := "detached " + r.Tab
		if len(r.ClearedOverrides) > 0 {
			out += ", cleared " + strings.Join(r.ClearedOverrides, ", ")
		}
		out += ". What the agent typed into the page stays where it is."
		return out, nil

	case "activate":
		r, err := bridgeDecode[bb.ActivateResult](raw)
		if err != nil {
			return "", err
		}
		out := fmt.Sprintf("activated %s in window %d", r.Tab, r.WindowID)
		if !r.Focused {
			out += " (the window did not take focus)"
		}
		return out, nil

	case "close-tab":
		r, err := bridgeDecode[bb.CloseTabResult](raw)
		if err != nil {
			return "", err
		}
		if !r.Closed {
			return "did not close " + r.Tab, nil
		}
		if r.Owner == bb.OwnerUser {
			return "closed " + r.Tab + " (you opened it, not an agent)", nil
		}
		return "closed " + r.Tab, nil

	case "ping":
		r, err := bridgeDecode[bb.PingResult](raw)
		if err != nil {
			return "", err
		}
		return fmt.Sprintf("round trip %dms  extension %s  queue %d  %s",
			r.RoundTripMs, r.ExtensionVersion, r.QueueDepth,
			bridgePlural(r.AttachedTabs, "attached tab")), nil
	}
	return string(raw), nil
}

func renderStateResult(r *bb.StateResult) string {
	var b strings.Builder
	focus := "not focused"
	if r.HasFocus {
		focus = "focused"
	}
	fmt.Fprintf(&b, "%s  %s\n", r.URL, r.Title)
	fmt.Fprintf(&b, "readyState %s, %s, %s, viewport %gx%g@%g, scroll %g,%g\n",
		r.ReadyState, r.VisibilityState, focus,
		r.Viewport.Width, r.Viewport.Height, r.Viewport.DevicePixelRatio, r.Scroll.X, r.Scroll.Y)
	for i, f := range r.Frames {
		shown := "hidden"
		if f.Visible {
			shown = "visible"
		}
		fmt.Fprintf(&b, "  frame[%d] %s  %s %gx%g at %g,%g\n", i, f.Src, shown, f.Box.Width, f.Box.Height, f.Box.X, f.Box.Y)
	}
	return strings.TrimRight(b.String(), "\n")
}

func renderStorageResult(r *bb.StorageResult) string {
	var b strings.Builder
	fmt.Fprintf(&b, "%d keys", r.Count)
	if len(r.Items) < r.Count {
		fmt.Fprintf(&b, ", showing %d (raise --max)", len(r.Items))
	}
	for _, it := range r.Items {
		fmt.Fprintf(&b, "\n  %s=%s", it.Key, it.Value)
		if it.Truncated {
			b.WriteString("  (value cut at 2000 characters)")
		}
	}
	return b.String()
}

func renderFetchResult(r *bb.FetchResult) string {
	var b strings.Builder
	fmt.Fprintf(&b, "%d %s  %s", r.Status, r.StatusText, r.URL)
	if r.Redirected {
		b.WriteString("  (redirected)")
	}
	names := make([]string, 0, len(r.Headers))
	for name := range r.Headers {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		fmt.Fprintf(&b, "\n%s: %s", name, r.Headers[name])
	}
	b.WriteString("\n\n")
	b.WriteString(r.Body)
	if r.Truncated {
		b.WriteString("\n\n(truncated: the rest of the body is in the action's blob; raise --max to see more)")
	}
	return b.String()
}

func renderQueryResult(r *bb.QueryResult) string {
	var b strings.Builder
	fmt.Fprintf(&b, "%s\n", bridgePlural(r.Count, "match"))
	for _, m := range r.Matches {
		visible := "hidden"
		if m.Visible {
			visible = "visible"
		}
		fmt.Fprintf(&b, "[%d] %s  %q  %s", m.Index, m.Tag, bridgeTrunc(m.Text, 60), visible)
		if len(m.Attrs) > 0 {
			keys := make([]string, 0, len(m.Attrs))
			for k := range m.Attrs {
				keys = append(keys, k)
			}
			sort.Strings(keys)
			pairs := make([]string, 0, len(keys))
			for _, k := range keys {
				pairs = append(pairs, k+"="+m.Attrs[k])
			}
			fmt.Fprintf(&b, "  %s", strings.Join(pairs, " "))
		}
		b.WriteString("\n")
	}
	return strings.TrimRight(b.String(), "\n")
}

func renderFillResult(r *bb.FillResult) string {
	var b strings.Builder
	fmt.Fprintf(&b, "filled %s", bridgePlural(r.Filled, "field"))
	if len(r.Failed) > 0 {
		fmt.Fprintf(&b, ", %d failed:", len(r.Failed))
		for _, f := range r.Failed {
			fmt.Fprintf(&b, "\n  %s  %s", f.Selector, f.Code)
			if f.Message != "" {
				fmt.Fprintf(&b, "  %s", f.Message)
			}
		}
	}
	return b.String()
}

func renderConsoleResult(r *bb.ConsoleResult, countOnly bool) string {
	if countOnly || len(r.Entries) == 0 {
		return bridgePlural(r.Count, "console entry")
	}
	var b strings.Builder
	for _, e := range r.Entries {
		fmt.Fprintf(&b, "[%s] %s  %s", e.Level, bridgeClock(e.At), e.Text)
		if e.Source != "" {
			fmt.Fprintf(&b, "  (%s:%d)", e.Source, e.Line)
		}
		b.WriteString("\n")
	}
	fmt.Fprintf(&b, "%s captured since the tab was attached", bridgePlural(r.Count, "console entry"))
	return b.String()
}

func renderNetworkResult(r *bb.NetworkResult, bodyPath string) string {
	if r.Request != nil {
		var b strings.Builder
		q := r.Request
		fmt.Fprintf(&b, "%d  %s  %d  %s  %s  %dms\n%s\n",
			q.ID, q.Method, q.Status, q.Type, bridgeBytes(q.Bytes), q.Ms, q.URL)
		if q.MimeType != "" {
			fmt.Fprintf(&b, "mime %s\n", q.MimeType)
		}
		b.WriteString(bridgeHeaderBlock("request headers", q.RequestHeaders))
		b.WriteString(bridgeHeaderBlock("response headers", q.ResponseHeaders))
		if q.PostData != "" {
			fmt.Fprintf(&b, "post data:\n  %s\n", bridgeTrunc(q.PostData, 2000))
		}
		if bodyPath != "" && r.ResponseBlobID != "" {
			fmt.Fprintf(&b, "body written to %s\n", bodyPath)
		}
		return strings.TrimRight(b.String(), "\n")
	}

	var b strings.Builder
	for _, q := range r.Requests {
		fmt.Fprintf(&b, "%-4d %-6s %-4d %-10s %8s %6dms  %s\n",
			q.ID, q.Method, q.Status, q.Type, bridgeBytes(q.Bytes), q.Ms, bridgeTrunc(q.URL, 80))
	}
	fmt.Fprintf(&b, "%s captured since the tab was attached", bridgePlural(r.Count, "request"))
	return b.String()
}

func renderEmulateResult(r *bb.EmulateResult) string {
	var parts []string
	if len(r.Applied) > 0 {
		parts = append(parts, "applied "+strings.Join(r.Applied, ", "))
	}
	if len(r.Cleared) > 0 {
		parts = append(parts, "cleared "+strings.Join(r.Cleared, ", "))
	}
	if len(parts) == 0 {
		return "nothing to apply"
	}
	return strings.Join(parts, "; ") +
		"\nThese die with the debugger session: detach, stop or the idle detach clears them."
}

// renderTabList is the first thing an agent runs, so it has to answer "what
// is open and which of it is the human's" without a second command.
func renderTabList(r *bb.TabListResult) string {
	tabs := make([]bb.TabInfo, len(r.Tabs))
	copy(tabs, r.Tabs)
	sort.SliceStable(tabs, func(i, j int) bool {
		a, b := tabs[i], tabs[j]
		if (a.State == bb.TabClosed) != (b.State == bb.TabClosed) {
			return b.State == bb.TabClosed
		}
		if a.WindowID != b.WindowID {
			return a.WindowID < b.WindowID
		}
		return a.Index < b.Index
	})

	closed, attached := 0, 0
	for _, t := range tabs {
		if t.State == bb.TabClosed {
			closed++
		}
		if t.Attached {
			attached++
		}
	}

	var b strings.Builder
	// The count is the rows listed, closed handles included: they stay in the
	// result for an hour and a header that disagrees with the table is worse
	// than one extra clause.
	head := fmt.Sprintf("%s, %s in %s", r.BrowserID,
		bridgePlural(len(tabs), "tab"), bridgePlural(len(r.Windows), "window"))
	if attached > 0 {
		head += fmt.Sprintf(", %d attached", attached)
	}
	if closed > 0 {
		head += fmt.Sprintf(", %d recently closed", closed)
	}
	b.WriteString(head + "\n\n")

	b.WriteString(fmt.Sprintf("%-10s  %-5s  %-*s  %-*s  %s\n",
		"HANDLE", "OWNER", bridgeTitleWidth, "TITLE", bridgeURLWidth, "URL", "NOTES"))
	for _, t := range tabs {
		owner := "agent"
		if t.Owner == bb.OwnerUser {
			owner = "you"
		}
		b.WriteString(strings.TrimRight(fmt.Sprintf("%-10s  %-5s  %-*s  %-*s  %s",
			t.Tab, owner,
			bridgeTitleWidth, bridgePad(bridgeTrunc(t.Title, bridgeTitleWidth), bridgeTitleWidth),
			bridgeURLWidth, bridgePad(bridgeTrunc(t.URL, bridgeURLWidth), bridgeURLWidth),
			strings.Join(bridgeTabNotes(t), ", ")), " ") + "\n")
	}
	if r.Truncated {
		fmt.Fprintf(&b, "\nlisting capped at %d tabs, most recently active first\n", len(tabs))
	}
	b.WriteString("\nowner \"you\" is a tab the human opened. Drive any of them with --tab <handle>;\n")
	b.WriteString("an unattached tab attaches itself on first use, and Chrome says so in a banner.")
	return b.String()
}

func bridgeTabNotes(t bb.TabInfo) []string {
	var notes []string
	if t.State == bb.TabClosed {
		notes = append(notes, "closed")
	}
	if t.Active {
		notes = append(notes, "active")
	}
	switch {
	case t.Attached && t.AttachedBy != "":
		notes = append(notes, "attached by "+bridgeTrunc(t.AttachedBy, 12))
	case t.Attached:
		notes = append(notes, "attached")
	}
	if t.Rebound {
		notes = append(notes, "rebound")
	}
	if t.Discarded {
		notes = append(notes, "discarded")
	}
	if t.Audible {
		notes = append(notes, "audible")
	}
	if t.Group != nil && t.Group.Title != "" {
		notes = append(notes, "group "+t.Group.Title)
	}
	return notes
}

// staleClientNote names a version mismatch between this CLI and the server
// it talks to, which is the first suspect when a command the docs promise is
// refused. An empty string when they agree keeps the common case quiet.
func staleClientNote(client, server string) string {
	if server == "" || server == client {
		return ""
	}
	return fmt.Sprintf(" (server is %s; upgrade whichever of the two is older)", server)
}

// renderStatusResponse names the CLI's own version, so a stale CLI is visible
// rather than mysterious.
func renderStatusResponse(s *bb.StatusResponse, prog, version string) string {
	var b strings.Builder
	store := "store ok"
	if !s.Server.StoreOk {
		store = "STORE UNAVAILABLE, every action is failing"
	}
	fmt.Fprintf(&b, "server   %s, protocol %d, %s\n", s.Server.Version, s.Server.Protocol, store)
	fmt.Fprintf(&b, "client   %s%s\n", version, staleClientNote(version, s.Server.Version))
	fmt.Fprintf(&b, "user     %s\n", s.User)

	if s.Browser == nil {
		b.WriteString("browser  no browser enrolled for you\n")
		fmt.Fprintf(&b, "         run: %s enrol\n", prog)
		return strings.TrimRight(b.String(), "\n")
	}

	state := "not connected, open Chrome on that machine"
	if s.Browser.Live {
		state = "live"
	}
	if s.Browser.Stopped {
		state += ", STOPPED by the kill switch (resume in the toolbar popup)"
	}
	doing := "idle"
	if s.Browser.CurrentAction != nil && *s.Browser.CurrentAction != "" {
		doing = "running " + *s.Browser.CurrentAction
	}
	fmt.Fprintf(&b, "browser  %s (%s), %s, %s, queue %d",
		s.Browser.Label, s.Browser.BrowserID, state, doing, s.Browser.QueueDepth)
	if s.Browser.ExtensionVersion != "" {
		fmt.Fprintf(&b, ", extension %s", s.Browser.ExtensionVersion)
	}
	b.WriteString("\n")

	if s.Session != nil {
		fmt.Fprintf(&b, "session  %s", s.Session.SessionID)
		if s.Session.CurrentTab != "" {
			fmt.Fprintf(&b, ", current tab %s", s.Session.CurrentTab)
		}
		if s.Session.ExpiresAt > 0 {
			fmt.Fprintf(&b, ", expires %s", bridgeStamp(s.Session.ExpiresAt))
		}
		b.WriteString("\n")
	}
	return strings.TrimRight(b.String(), "\n")
}

func renderBrowsersList(browsers []bb.Browser, prog string) string {
	if len(browsers) == 0 {
		return "no browsers enrolled.\nrun: " + prog + " enrol"
	}
	var b strings.Builder
	for _, br := range browsers {
		var notes []string
		if br.Default {
			notes = append(notes, "default")
		}
		if br.Live {
			notes = append(notes, "live")
		} else {
			notes = append(notes, "offline")
		}
		if br.Stopped {
			notes = append(notes, "stopped")
		}
		if br.QueueDepth > 0 {
			notes = append(notes, fmt.Sprintf("queue %d", br.QueueDepth))
		}
		if br.LastSeenAt > 0 {
			notes = append(notes, "last seen "+bridgeStamp(br.LastSeenAt))
		}
		fmt.Fprintf(&b, "%-24s  %-24s  %s\n", br.BrowserID, br.Label, strings.Join(notes, ", "))
	}
	b.WriteString("\nthe default is what an agent gets when it passes no --browser")
	return b.String()
}

func renderStopResponse(s *bb.StopResponse) string {
	out := fmt.Sprintf("stopped %s, epoch %d, cancelled %s",
		s.BrowserID, s.StopEpoch, bridgePlural(s.Cancelled, "queued action"))
	if !s.BrowserLive {
		return out + ". The browser is not connected, so the stop lands when it reconnects."
	}
	return out + ". Resume from the extension's toolbar popup."
}

// renderPairResponse prints the pairing link: the server's base URL with the
// code as its fragment. A fragment never reaches a server, so the code stays
// out of every access log between the human and the extension.
func renderPairResponse(p *bb.PairResponse, baseURL string) string {
	return baseURL + "#" + p.Code + "\n" +
		"Paste this link into the browser-bridge extension's connect page (toolbar icon, then Pair with a code)\n" +
		"in the Chrome you want to pair. It works once, for 10 minutes, and pairs that Chrome to you.\n"
}

// chromeWebStoreURL is the extension's store listing.
const chromeWebStoreURL = "https://chromewebstore.google.com/detail/ieemnanbkklejolafdipiagoldakinkb"

// bridgeEnrolText is what `enrol` prints. It takes no server round trip, so
// it answers before anything at all is set up. server is empty when none is
// configured.
func bridgeEnrolText(prog, server string) string {
	stopAt := "Stop is in the toolbar popup, and at"
	if server != "" {
		stopAt = "Stop is in the toolbar popup, on " + server + ", and at"
	}
	return `Pair a Chrome with your browser-bridge server:

  1. In that Chrome, install the browser-bridge extension:
       ` + chromeWebStoreURL + `
  2. Here, run:
       ` + prog + ` pair
     It prints a link that works once, for 10 minutes.
  3. In Chrome, click the extension's toolbar icon, choose Pair with a code,
     and paste the link. The browser is paired to you.

What pairing grants, in plain words:
  every open tab can be read and driven, the human's own tabs included
  actions run with no per-action approval and no denylist
  the agent sees tab titles and urls, and can close a tab
  ` + stopAt + `
    ` + prog + ` stop

Then check it landed:
  ` + prog + ` status
`
}

// helpRows lines up a two-column block under a heading, wide enough for the
// longest command, so the block stays aligned whatever the program is called.
func helpRows(rows [][2]string) string {
	width := 0
	for _, r := range rows {
		if n := len(r[0]); n > width {
			width = n
		}
	}
	var b strings.Builder
	for _, r := range rows {
		fmt.Fprintf(&b, "  %-*s  %s\n", width, r[0], r[1])
	}
	return b.String()
}

// bridgeHelp is the discoverability payload: when this beats a headless
// browser, when it does not, and the three things a human can do about an
// agent driving their Chrome. defaultServer is the server used when nothing
// else names one, empty when there is none.
func bridgeHelp(prog, defaultServer string) string {
	servers := "--server, $BROWSER_BRIDGE_SERVER, $BROWSER_BRIDGE_URL, ~/.config/browser-bridge/server"
	if defaultServer != "" {
		servers += ", " + defaultServer
	}
	return prog + `: drive YOUR OWN Chrome, with your logins

The agent's command goes to a browser-bridge server, which pushes it to an
extension in the Chrome a human is sitting at. Every open tab is reachable,
not only tabs the agent opened.

USAGE
  ` + prog + ` <command> [args] [--tab <handle>] [--browser <id>] [--json]

WHEN TO USE THIS, AND WHEN NOT TO
  Use it when the human's own session is the point: a site they are logged in
  to, a half-filled form, a page reached by a POST, an ephemeral session, a
  tab already open on their screen. None of those can be recreated by opening
  a URL in a fresh browser.
  Do NOT use it for anti-bot walls or for anything a clean browser can do.
  A headless browser such as Playwright needs no human at all.

START HERE
` + helpRows([][2]string{
		{prog + " status", "can I drive anything right now"},
		{prog + " tabs", "every open tab, the human's included"},
		{prog + " open <url>", "drive the session's current tab"},
	}) + `
TABS BELONG TO THE HUMAN
  tabs lists them with owner "you" (they opened it) or "agent" (we did).
  --tab <handle> on any command targets any of them. An unattached tab
  attaches itself on first use, Chrome raises its own debugging banner, the
  tab gets a cursor overlay, and the popup's feed names every action and the
  tab it hit. detach hands a tab back; what was typed into the page stays.

COMMANDS
  navigation   open back forward reload url
  reading      read-text read-html query screenshot state storage fetch
  input        click type fill select press hover scroll dialog
  waiting      wait-for
  diagnostics  console network emulate
  tab access   tabs attach detach activate close-tab
  plumbing     status ping stop
  enrolment    login enrol pair browsers default revoke
  self-hosting server-token

GLOBAL FLAGS
  --tab <handle>   any tab in that browser, not only one the agent created
  --browser <id>   which enrolled browser; the default is the one marked
                   default (see default), or $BROWSER_BRIDGE_BROWSER
  --timeout <ms>   1000 to 600000
  --session <id>   pin an agent session, for two agents sharing one browser
  --server <url>   override the server, or $BROWSER_BRIDGE_SERVER
  --json           print the raw result object instead of a human line

EXIT CODES
  0 ok   1 the action failed   2 usage   3 no browser connected
  4 the tab could not be resolved   5 stopped   6 server unreachable

THE KILL SWITCH
  ` + prog + ` stop
    drops every queued action and detaches every tab. The toolbar popup has
    the same button, and it works with no server round trip.

SETUP
` + helpRows([][2]string{
		{prog + " login --server <url> [--token <t>]", "save the server and your token"},
		{prog + " enrol", "how to pair a Chrome, and what it grants"},
		{prog + " pair", "print a one-time link that pairs a Chrome"},
		{prog + " server-token", "a fresh BB_OWNER_TOKEN, for your own server"},
	}) + `  Server: the first of ` + servers + `.
  Token: $BROWSER_BRIDGE_TOKEN or ~/.config/browser-bridge/token, mode 0600.
`
}

// bridgeTrunc shortens to n runes, with an ellipsis when it had to cut.
func bridgeTrunc(s string, n int) string {
	s = strings.ReplaceAll(strings.ReplaceAll(s, "\n", " "), "\t", " ")
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	if n <= 1 {
		return string(r[:n])
	}
	return string(r[:n-1]) + "…"
}

// bridgePad right-pads to n runes. fmt's %-*s counts bytes, which misaligns
// every column after a non-ASCII title.
func bridgePad(s string, n int) string {
	if pad := n - len([]rune(s)); pad > 0 {
		return s + strings.Repeat(" ", pad)
	}
	return s
}

func bridgePlural(n int, noun string) string {
	if n == 1 {
		return "1 " + noun
	}
	switch {
	case strings.HasSuffix(noun, "ch"), strings.HasSuffix(noun, "s"):
		return fmt.Sprintf("%d %ses", n, noun)
	case strings.HasSuffix(noun, "y"):
		return fmt.Sprintf("%d %sies", n, strings.TrimSuffix(noun, "y"))
	default:
		return fmt.Sprintf("%d %ss", n, noun)
	}
}

func bridgeBytes(n int64) string {
	switch {
	case n >= 1<<20:
		return fmt.Sprintf("%.1fMB", float64(n)/(1<<20))
	case n >= 1<<10:
		return fmt.Sprintf("%.1fkB", float64(n)/(1<<10))
	default:
		return fmt.Sprintf("%dB", n)
	}
}

// bridgeClock and bridgeStamp read the protocol's epoch milliseconds.
func bridgeClock(ms int64) string {
	if ms <= 0 {
		return "--:--:--"
	}
	return time.UnixMilli(ms).Format("15:04:05")
}

func bridgeStamp(ms int64) string {
	if ms <= 0 {
		return "unknown"
	}
	return time.UnixMilli(ms).Format("2006-01-02 15:04")
}

func bridgeHeaderBlock(title string, headers map[string]string) string {
	if len(headers) == 0 {
		return ""
	}
	keys := make([]string, 0, len(headers))
	for k := range headers {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var b strings.Builder
	fmt.Fprintf(&b, "%s:\n", title)
	for _, k := range keys {
		fmt.Fprintf(&b, "  %s: %s\n", k, bridgeTrunc(headers[k], 200))
	}
	return b.String()
}
