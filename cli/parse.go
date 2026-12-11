package cli

import (
	"encoding/json"
	"fmt"
	"strconv"
	"strings"

	bb "github.com/ViktorBarzin/browser-bridge/client"
)

// Parsing: one command's argv into bridgeOpts, then into the action and the
// typed parameters the protocol defines for it.

// bridgeOpts is every flag the group accepts, parsed. One struct for 33
// commands, with a per-command allowlist, so `click --full-page` is an error
// rather than a flag dropped on the floor.
type bridgeOpts struct {
	prog       string
	cmd        string
	help       bool
	jsonOut    bool
	positional []string

	// Global.
	browser   string
	tab       string
	session   string
	server    string
	timeoutMs int

	// Navigation.
	newTab bool
	focus  bool
	group  string
	hard   bool

	// Reading.
	maxN     int
	inner    bool
	attrs    bool
	await    bool
	output   string
	fullPage bool
	selector string

	// Input.
	at        string
	double    bool
	button    string
	clear     bool
	enter     bool
	delayMs   int
	sets      []string
	by        string
	mods      []string
	to        string
	direction string
	amount    int

	// Reading, filters and the page-context commands.
	visible        bool
	attrNames      []string
	prefix         string
	sessionStorage bool
	method         string
	fetchHeaders   []string
	container      string

	// Waiting.
	waitURL string
	gone    bool
	ms      int

	// Diagnostics.
	text        string
	tail        int
	head        int
	level       string
	countOnly   bool
	requestID   int
	types       []string
	limit       int
	all         bool
	body        string
	colorScheme string
	cpu         float64
	netProfile  string
	geo         string
	userAgent   string
	viewport    string
	headers     string
	reset       bool

	// Tab access.
	window int
	mine   bool
	force  bool

	// Enrolment.
	label string
	token string
}

// bridgeBoolFlags take no value. Everything else consumes the next token, or
// the text after an '=' in the same token.
var bridgeBoolFlags = map[string]bool{
	"json": true, "help": true, "new-tab": true, "focus": true, "hard": true,
	"inner": true, "attrs": true, "await": true, "full-page": true,
	"double": true, "clear": true, "enter": true, "gone": true,
	"count": true, "all": true, "reset": true, "mine": true,
	"all-windows": true, "force": true, "visible": true, "session-storage": true,
}

// bridgeCommandFlags are the flags each command accepts beyond the globals.
var bridgeCommandFlags = map[string][]string{
	"open":       {"new-tab", "focus", "group"},
	"back":       {},
	"forward":    {},
	"reload":     {"hard"},
	"url":        {},
	"read-text":  {"max"},
	"read-html":  {"inner"},
	"query":      {"max", "attrs", "text", "visible", "attr"},
	"screenshot": {"output", "full-page", "selector"},
	"state":      {},
	"storage":    {"prefix", "max", "session-storage"},
	"fetch":      {"method", "header", "body", "max"},
	"click":      {"at", "double", "button"},
	"type":       {"clear", "enter", "delay"},
	"fill":       {"set"},
	"select":     {"by"},
	"press":      {"mod"},
	"hover":      {},
	"scroll":     {"to", "by", "direction", "amount", "in"},
	"dialog":     {"text"},
	"wait-for":   {"selector", "gone", "url", "ms"},
	"console":    {"tail", "head", "level", "count", "clear"},
	"network":    {"id", "type", "limit", "all", "body"},
	"emulate": {"color-scheme", "cpu", "network", "geo", "user-agent",
		"viewport", "headers", "reset"},
	"tabs":      {"window", "mine", "all-windows"},
	"attach":    {},
	"detach":    {"all"},
	"activate":  {},
	"close-tab": {"force"},
	"status":    {},
	"ping":      {},
	"stop":      {},
	"enrol":     {},
	"pair":      {"label"},
	"browsers":  {},
	"login":     {"token"},
	"default":   {},
	"revoke":    {},

	"server-token": {},
}

// bridgeNoTab are the commands where naming a target tab means nothing: they
// address the browser, or they carry the handle in their own parameters.
var bridgeNoTab = map[string]bool{
	"tabs": true, "ping": true, "status": true, "stop": true,
	"enrol": true, "pair": true, "browsers": true,
	"login": true, "default": true, "revoke": true, "server-token": true,
}

// bridgeServerOnly are the commands the server answers without touching the
// browser, so they take no action timeout and no session.
var bridgeServerOnly = map[string]bool{
	"status": true, "stop": true, "enrol": true, "pair": true, "browsers": true,
	"login": true, "default": true, "revoke": true, "server-token": true,
}

func bridgeAllowedFlags(cmd string) map[string]bool {
	allowed := map[string]bool{"browser": true, "server": true, "json": true, "help": true}
	switch cmd {
	case "enrol":
		delete(allowed, "json")
		delete(allowed, "browser")
	case "login", "default", "revoke":
		// These name their browser as a positional, or none at all.
		delete(allowed, "browser")
	case "server-token":
		// No server is involved: it only prints a random value.
		allowed = map[string]bool{"help": true}
	}
	if !bridgeServerOnly[cmd] {
		allowed["session"] = true
		allowed["timeout"] = true
	}
	if !bridgeNoTab[cmd] {
		allowed["tab"] = true
	}
	// attach, detach, activate and close-tab take the handle as a positional,
	// and --tab is the same thing spelled the other way.
	switch cmd {
	case "attach", "detach", "activate", "close-tab":
		allowed["tab"] = true
	}
	for _, f := range bridgeCommandFlags[cmd] {
		allowed[f] = true
	}
	return allowed
}

// parseBridgeArgs reads one command's argv. It accepts both `--flag value` and
// `--flag=value`, and either dash count, because the tools these verbs sit
// next to disagree; an unrecognised flag is always an error, never a token
// dropped on the floor. prog is the program name the hints name.
func parseBridgeArgs(prog, cmd string, args []string) (bridgeOpts, error) {
	o := bridgeOpts{prog: prog, cmd: cmd}
	if _, ok := bridgeCommandFlags[cmd]; !ok {
		return o, unknownCommand(prog, cmd)
	}
	allowed := bridgeAllowedFlags(cmd)

	atoi := func(s, flag string) (int, error) {
		n, err := strconv.Atoi(s)
		if err != nil {
			return 0, bridgeUsage("%s expects an integer, got %q", flag, s)
		}
		return n, nil
	}
	atof := func(s, flag string) (float64, error) {
		f, err := strconv.ParseFloat(s, 64)
		if err != nil {
			return 0, bridgeUsage("%s expects a number, got %q", flag, s)
		}
		return f, nil
	}

	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "--" {
			o.positional = append(o.positional, args[i+1:]...)
			break
		}
		if a == "" || a == "-" || !strings.HasPrefix(a, "-") {
			o.positional = append(o.positional, a)
			continue
		}

		name, inline, hasInline := flagToken(a)
		if name == "h" {
			name = "help"
		}
		if !allowed[name] {
			return o, bridgeUsage("unknown flag %q for `%s %s` (try: %s --help)", a, prog, cmd, prog)
		}

		value := inline
		if !bridgeBoolFlags[name] && !hasInline {
			if i+1 >= len(args) {
				return o, bridgeUsage("--%s needs a value", name)
			}
			value = args[i+1]
			i++
		}

		var err error
		switch name {
		case "help":
			o.help = true
		case "json":
			o.jsonOut = true
		case "browser":
			o.browser = value
		case "tab":
			o.tab = value
		case "session":
			o.session = value
		case "server":
			o.server = value
		case "timeout":
			if o.timeoutMs, err = atoi(value, "--timeout"); err != nil {
				return o, err
			}
			if o.timeoutMs < 1000 || o.timeoutMs > 600000 {
				return o, bridgeUsage("--timeout is in milliseconds, between 1000 and 600000, got %d", o.timeoutMs)
			}
		case "new-tab":
			o.newTab = true
		case "focus":
			o.focus = true
		case "group":
			o.group = value
		case "hard":
			o.hard = true
		case "max":
			if o.maxN, err = atoi(value, "--max"); err != nil {
				return o, err
			}
		case "inner":
			o.inner = true
		case "attrs":
			o.attrs = true
		case "await":
			o.await = true
		case "output":
			o.output = value
		case "full-page":
			o.fullPage = true
		case "selector":
			o.selector = value
		case "at":
			o.at = value
		case "double":
			o.double = true
		case "button":
			o.button = value
		case "clear":
			o.clear = true
		case "enter":
			o.enter = true
		case "delay":
			if o.delayMs, err = atoi(value, "--delay"); err != nil {
				return o, err
			}
		case "set":
			o.sets = append(o.sets, value)
		case "by":
			o.by = value
		case "mod":
			o.mods = append(o.mods, value)
		case "to":
			o.to = value
		case "direction":
			o.direction = value
		case "amount":
			if o.amount, err = atoi(value, "--amount"); err != nil {
				return o, err
			}
		case "url":
			o.waitURL = value
		case "gone":
			o.gone = true
		case "ms":
			if o.ms, err = atoi(value, "--ms"); err != nil {
				return o, err
			}
		case "visible":
			o.visible = true
		case "attr":
			o.attrNames = append(o.attrNames, value)
		case "prefix":
			o.prefix = value
		case "session-storage":
			o.sessionStorage = true
		case "method":
			o.method = value
		case "header":
			o.fetchHeaders = append(o.fetchHeaders, value)
		case "in":
			o.container = value
		case "text":
			o.text = value
		case "tail":
			if o.tail, err = atoi(value, "--tail"); err != nil {
				return o, err
			}
		case "head":
			if o.head, err = atoi(value, "--head"); err != nil {
				return o, err
			}
		case "level":
			o.level = value
		case "count":
			o.countOnly = true
		case "id":
			if o.requestID, err = atoi(value, "--id"); err != nil {
				return o, err
			}
		case "type":
			o.types = append(o.types, value)
		case "limit":
			if o.limit, err = atoi(value, "--limit"); err != nil {
				return o, err
			}
		case "all":
			o.all = true
		case "body":
			o.body = value
		case "color-scheme":
			o.colorScheme = value
		case "cpu":
			if o.cpu, err = atof(value, "--cpu"); err != nil {
				return o, err
			}
		case "network":
			o.netProfile = value
		case "geo":
			o.geo = value
		case "user-agent":
			o.userAgent = value
		case "viewport":
			o.viewport = value
		case "headers":
			o.headers = value
		case "reset":
			o.reset = true
		case "window":
			if o.window, err = atoi(value, "--window"); err != nil {
				return o, err
			}
		case "mine":
			o.mine = true
		case "all-windows":
			// The default. Accepted so the flag in the docs is not an error.
		case "force":
			o.force = true
		case "label":
			o.label = value
		case "token":
			o.token = value
		default:
			return o, bridgeUsage("flag %q is allowed for `%s %s` but not handled, which is a bug in this verb", a, prog, cmd)
		}
	}
	return o, nil
}

// flagToken splits one argv token into a dash-insensitive flag name and its
// inline value: "--field=x" and "-field=x" both give ("field", "x", true), and
// "--burn" gives ("burn", "", false). A flag that is not recognised must be an
// error, never a token dropped on the floor, because a parser that ignores an
// unmatched flag falls through to its default.
func flagToken(a string) (name, value string, hasValue bool) {
	return strings.Cut(strings.TrimLeft(a, "-"), "=")
}

// unknownCommand names what replaced a removed command, when one was.
func unknownCommand(prog, cmd string) error {
	return bridgeUsage("unknown command `%s %s`%s (try: %s --help)", prog, cmd, bridgeRemovedHint(cmd), prog)
}

// bridgeUsage is the caller's mistake, caught before anything is sent. It
// exits 2, like every other usage error in the protocol.
func bridgeUsage(format string, args ...any) error {
	return &bb.UsageError{Message: fmt.Sprintf(format, args...)}
}

// bridgeNoParams is the payload of the four actions that take none:
// nav.back, nav.forward, nav.url and ctl.ping. The client package does not
// re-export wire.EmptyParams, and this marshals to the same {}.
type bridgeNoParams struct{}

// bridgeAction encodes one action's typed parameters for the wire.
func bridgeAction[P any](action bb.ActionType, params P) (bb.ActionType, json.RawMessage, error) {
	raw, err := json.Marshal(params)
	if err != nil {
		return action, nil, bridgeUsage("cannot encode the parameters for %s, %v", action, err)
	}
	return action, raw, nil
}

func (o bridgeOpts) arg(i int) string {
	if i < len(o.positional) {
		return o.positional[i]
	}
	return ""
}

// bridgeTabHandle is the handle a tab command acts on: the positional, or
// --tab spelled the other way.
func (o bridgeOpts) bridgeTabHandle() string {
	if h := o.arg(0); h != "" {
		return h
	}
	return o.tab
}

// bridgeParams turns parsed flags into the action and the typed parameter
// payload the protocol defines for it.
func bridgeParams(o bridgeOpts) (bb.ActionType, json.RawMessage, error) {
	switch o.cmd {
	case "open":
		url := o.arg(0)
		if url == "" {
			return "", nil, bridgeUsage("open needs a url: %s open <url>", o.prog)
		}
		return bridgeAction(bb.ActionNavOpen, bb.OpenParams{
			URL: url, NewTab: o.newTab, Focus: o.focus, Group: o.group})

	case "back":
		return bridgeAction(bb.ActionNavBack, bridgeNoParams{})
	case "forward":
		return bridgeAction(bb.ActionNavForward, bridgeNoParams{})
	case "reload":
		return bridgeAction(bb.ActionNavReload, bb.ReloadParams{IgnoreCache: o.hard})
	case "url":
		return bridgeAction(bb.ActionNavURL, bridgeNoParams{})

	case "read-text":
		return bridgeAction(bb.ActionReadText, bb.ReadTextParams{Selector: o.arg(0), MaxChars: o.maxN})
	case "read-html":
		return bridgeAction(bb.ActionReadHTML, bb.ReadHTMLParams{Selector: o.arg(0), Inner: o.inner})
	case "query":
		sel := o.arg(0)
		if sel == "" {
			return "", nil, bridgeUsage("query needs a selector: %s query <selector>", o.prog)
		}
		max := o.maxN
		if max == 0 {
			max = 10
		}
		return bridgeAction(bb.ActionReadQuery, bb.QueryParams{
			Selector: sel, Max: max, Attrs: o.attrs, Text: o.text, VisibleOnly: o.visible, AttrNames: o.attrNames})
	case "state":
		return bridgeAction(bb.ActionReadState, bridgeNoParams{})
	case "storage":
		return bridgeAction(bb.ActionReadStorage, bb.StorageParams{
			Session: o.sessionStorage, Prefix: o.prefix, Max: o.maxN})
	case "fetch":
		p, err := bridgeFetchParams(o)
		if err != nil {
			return "", nil, err
		}
		return bridgeAction(bb.ActionReadFetch, p)
	case "screenshot":
		return bridgeAction(bb.ActionReadScreenshot, bb.ScreenshotParams{
			FullPage: o.fullPage, Selector: o.selector})

	case "click":
		p := bb.ClickParams{Selector: o.arg(0), Double: o.double, Button: bb.MouseButton(o.button)}
		if o.at != "" {
			pt, err := bridgePoint(o.at)
			if err != nil {
				return "", nil, err
			}
			p.At = pt
		}
		if p.Selector == "" && p.At == nil {
			return "", nil, bridgeUsage("click needs a selector or --at <x>,<y>")
		}
		if !p.Button.Valid() {
			return "", nil, bridgeUsage("--button takes left, right or middle, got %q", o.button)
		}
		return bridgeAction(bb.ActionInputClick, p)
	case "type":
		if len(o.positional) < 2 {
			return "", nil, bridgeUsage("type needs a selector and the text: %s type <selector> <text>", o.prog)
		}
		return bridgeAction(bb.ActionInputType, bb.TypeParams{
			Selector: o.arg(0), Text: strings.Join(o.positional[1:], " "),
			Clear: o.clear, SubmitKey: o.enter, DelayMs: o.delayMs})
	case "fill":
		fields, err := bridgeFillFields(o)
		if err != nil {
			return "", nil, err
		}
		return bridgeAction(bb.ActionInputFill, bb.FillParams{Fields: fields})
	case "select":
		if len(o.positional) < 2 {
			return "", nil, bridgeUsage("select needs a selector and a value: %s select <selector> <value>", o.prog)
		}
		by := bb.SelectBy(o.by)
		if !by.Valid() {
			return "", nil, bridgeUsage("--by takes value, label or index, got %q", o.by)
		}
		return bridgeAction(bb.ActionInputSelect, bb.SelectParams{
			Selector: o.arg(0), Value: strings.Join(o.positional[1:], " "), By: by})
	case "press":
		key := o.arg(0)
		if key == "" {
			return "", nil, bridgeUsage("press needs a key: %s press <key>", o.prog)
		}
		var mods []bb.Modifier
		for _, m := range o.mods {
			mod := bb.Modifier(m)
			if !mod.Valid() {
				return "", nil, bridgeUsage("--mod takes ctrl, shift, alt or meta, got %q", m)
			}
			mods = append(mods, mod)
		}
		return bridgeAction(bb.ActionInputPress, bb.PressParams{Key: key, Modifiers: mods})
	case "hover":
		sel := o.arg(0)
		if sel == "" {
			return "", nil, bridgeUsage("hover needs a selector: %s hover <selector>", o.prog)
		}
		return bridgeAction(bb.ActionInputHover, bb.HoverParams{Selector: sel})
	case "scroll":
		p, err := bridgeScrollParams(o)
		if err != nil {
			return "", nil, err
		}
		return bridgeAction(bb.ActionInputScroll, p)
	case "dialog":
		switch o.arg(0) {
		case "accept":
			return bridgeAction(bb.ActionInputDialog, bb.DialogParams{Accept: true, PromptText: o.text})
		case "dismiss":
			return bridgeAction(bb.ActionInputDialog, bb.DialogParams{Accept: false, PromptText: o.text})
		default:
			return "", nil, bridgeUsage("dialog needs accept or dismiss: %s dialog accept|dismiss", o.prog)
		}

	case "wait-for":
		if o.ms > 0 && (len(o.positional) > 0 || o.selector != "" || o.waitURL != "") {
			return "", nil, bridgeUsage("--ms is a plain sleep and cannot be combined with text, --selector or --url")
		}
		return bridgeAction(bb.ActionWaitFor, bb.WaitForParams{
			Texts: o.positional, Selector: o.selector, Gone: o.gone, URLContains: o.waitURL, Ms: o.ms})

	case "console":
		p := bb.ConsoleParams{
			Tail: o.tail, Head: o.head, Level: bb.ConsoleLevel(o.level),
			CountOnly: o.countOnly, Clear: o.clear}
		if !p.Level.Valid() {
			return "", nil, bridgeUsage("--level takes log, info, warn, error or debug, got %q", o.level)
		}
		if p.Tail == 0 && p.Head == 0 && !p.CountOnly {
			p.Tail = 20
		}
		return bridgeAction(bb.ActionDiagConsole, p)
	case "network":
		return bridgeAction(bb.ActionDiagNetwork, bb.NetworkParams{
			RequestID: o.requestID, Types: o.types, Limit: o.limit,
			IncludePreNav: o.all, WantBody: o.body != ""})
	case "emulate":
		p, err := bridgeEmulateParams(o)
		if err != nil {
			return "", nil, err
		}
		return bridgeAction(bb.ActionDiagEmulate, p)

	case "tabs":
		return bridgeAction(bb.ActionTabList, bb.TabListParams{WindowID: o.window, OnlyAgent: o.mine})
	case "attach":
		h := o.bridgeTabHandle()
		if h == "" {
			return "", nil, bridgeUsage("attach needs a tab handle: %s attach <tab> (run tabs to list them)", o.prog)
		}
		return bridgeAction(bb.ActionTabAttach, bb.AttachParams{Tab: h})
	case "detach":
		h := o.bridgeTabHandle()
		if h == "" && !o.all {
			return "", nil, bridgeUsage("detach needs a tab handle or --all: %s detach <tab>", o.prog)
		}
		return bridgeAction(bb.ActionTabDetach, bb.DetachParams{Tab: h, All: o.all})
	case "activate":
		h := o.bridgeTabHandle()
		if h == "" {
			return "", nil, bridgeUsage("activate needs a tab handle: %s activate <tab>", o.prog)
		}
		return bridgeAction(bb.ActionTabActivate, bb.ActivateParams{Tab: h})
	case "close-tab":
		h := o.bridgeTabHandle()
		if h == "" {
			return "", nil, bridgeUsage("close-tab needs a tab handle: %s close-tab <tab>", o.prog)
		}
		return bridgeAction(bb.ActionTabClose, bb.CloseTabParams{Tab: h})

	case "ping":
		return bridgeAction(bb.ActionCtlPing, bridgeNoParams{})
	}
	return "", nil, bridgeUsage("`%s %s` is answered by the server, not by an action", o.prog, o.cmd)
}

// bridgePoint reads an "<x>,<y>" pair.
func bridgePoint(s string) (*bb.Point, error) {
	x, y, ok := bridgePair(s)
	if !ok {
		return nil, bridgeUsage("--at takes <x>,<y> in viewport pixels, got %q", s)
	}
	return &bb.Point{X: x, Y: y}, nil
}

func bridgePair(s string) (float64, float64, bool) {
	a, b, found := strings.Cut(s, ",")
	if !found {
		return 0, 0, false
	}
	x, err := strconv.ParseFloat(strings.TrimSpace(a), 64)
	if err != nil {
		return 0, 0, false
	}
	y, err := strconv.ParseFloat(strings.TrimSpace(b), 64)
	if err != nil {
		return 0, 0, false
	}
	return x, y, true
}

func bridgeFillFields(o bridgeOpts) ([]bb.FillField, error) {
	if len(o.sets) > 0 {
		fields := make([]bb.FillField, 0, len(o.sets))
		for _, s := range o.sets {
			sel, value, found := strings.Cut(s, "=")
			if !found || sel == "" {
				return nil, bridgeUsage("--set takes <selector>=<value>, got %q", s)
			}
			fields = append(fields, bb.FillField{Selector: sel, Value: value})
		}
		return fields, nil
	}
	if len(o.positional) < 2 {
		return nil, bridgeUsage("fill needs a selector and a value, or repeated --set <selector>=<value>")
	}
	return []bb.FillField{{Selector: o.arg(0), Value: strings.Join(o.positional[1:], " ")}}, nil
}

func bridgeScrollParams(o bridgeOpts) (bb.ScrollParams, error) {
	p := bb.ScrollParams{Selector: o.to, Container: o.container}
	switch {
	case o.by != "":
		dx, dy, ok := bridgePair(o.by)
		if !ok {
			return p, bridgeUsage("--by takes <dx>,<dy> in pixels, got %q", o.by)
		}
		p.DX, p.DY = dx, dy
	case o.direction != "":
		amount := float64(o.amount)
		if amount == 0 {
			amount = bridgeDefaultScroll
		}
		switch o.direction {
		case "down":
			p.DY = amount
		case "up":
			p.DY = -amount
		case "right":
			p.DX = amount
		case "left":
			p.DX = -amount
		default:
			return p, bridgeUsage("--direction takes up, down, left or right, got %q", o.direction)
		}
	case p.Selector == "":
		return p, bridgeUsage("scroll needs --to <selector>, --by <dx>,<dy> or --direction <up|down|left|right>")
	}
	return p, nil
}

// bridgeFetchParams builds read.fetch from `fetch <url>` and its flags. The
// method is upper-cased here so the page sees what a server expects.
func bridgeFetchParams(o bridgeOpts) (bb.FetchParams, error) {
	p := bb.FetchParams{URL: o.arg(0), Method: strings.ToUpper(o.method), MaxChars: o.maxN}
	if p.URL == "" {
		return p, bridgeUsage("fetch needs a url: %s fetch <url>", o.prog)
	}
	for _, h := range o.fetchHeaders {
		name, value, ok := strings.Cut(h, ":")
		name = strings.TrimSpace(name)
		if !ok || name == "" {
			return p, bridgeUsage("--header takes <name>:<value>, got %q", h)
		}
		if p.Headers == nil {
			p.Headers = map[string]string{}
		}
		p.Headers[name] = strings.TrimSpace(value)
	}
	if o.body != "" {
		body := o.body
		p.Body = &body
	}
	return p, nil
}

// bridgeRemovedHint names what replaced a command that no longer exists, so
// an agent repeating an old habit learns the new one from the error.
func bridgeRemovedHint(cmd string) string {
	if cmd == "eval" {
		return "; eval was removed in browser-bridge 0.2.0 because the Chrome Web Store forbids running" +
			" code that is not in the extension. Use state, storage, fetch, query --text/--visible/--attr," +
			" scroll --in, wait-for --ms, or a text= or role= locator"
	}
	return ""
}

func bridgeEmulateParams(o bridgeOpts) (bb.EmulateParams, error) {
	p := bb.EmulateParams{
		ColorScheme: bb.ColorScheme(o.colorScheme),
		CPUThrottle: o.cpu,
		Network:     bb.NetworkProfile(o.netProfile),
		UserAgent:   o.userAgent,
		Reset:       o.reset,
	}
	if !p.ColorScheme.Valid() {
		return p, bridgeUsage("--color-scheme takes dark, light or auto, got %q", o.colorScheme)
	}
	if !p.Network.Valid() {
		return p, bridgeUsage("--network takes offline, slow-3g, fast-3g, slow-4g, fast-4g or none, got %q", o.netProfile)
	}
	if o.geo != "" {
		lat, lon, ok := bridgePair(o.geo)
		if !ok {
			return p, bridgeUsage("--geo takes <lat>,<lon>, got %q", o.geo)
		}
		p.Geolocation = &bb.GeoPoint{Lat: lat, Lon: lon}
	}
	if o.viewport != "" {
		v, err := bridgeViewport(o.viewport)
		if err != nil {
			return p, err
		}
		p.Viewport = v
	}
	if o.headers != "" {
		headers := map[string]string{}
		if err := json.Unmarshal([]byte(o.headers), &headers); err != nil {
			return p, bridgeUsage("--headers takes a JSON object of header names to values, got %q", o.headers)
		}
		p.ExtraHeaders = headers
	}
	if bridgeEmulateIsEmpty(p) {
		return p, bridgeUsage("emulate needs at least one override, or --reset to clear them")
	}
	return p, nil
}

// bridgeEmulateIsEmpty reports whether the command set no override at all.
// EmulateParams carries a map, so it cannot be compared to its zero value.
func bridgeEmulateIsEmpty(p bb.EmulateParams) bool {
	return p.ColorScheme == "" && p.CPUThrottle == 0 && p.Network == "" &&
		p.Geolocation == nil && p.UserAgent == "" && p.Viewport == nil &&
		len(p.ExtraHeaders) == 0 && !p.Reset
}

// bridgeViewport reads "<width>x<height>[xDPR][,mobile][,touch]".
func bridgeViewport(s string) (*bb.Viewport, error) {
	bad := bridgeUsage("--viewport takes <width>x<height>[xDPR][,mobile][,touch], got %q", s)
	parts := strings.Split(s, ",")
	dims := strings.Split(parts[0], "x")
	if len(dims) < 2 || len(dims) > 3 {
		return nil, bad
	}
	width, err := strconv.Atoi(strings.TrimSpace(dims[0]))
	if err != nil {
		return nil, bad
	}
	height, err := strconv.Atoi(strings.TrimSpace(dims[1]))
	if err != nil {
		return nil, bad
	}
	v := &bb.Viewport{Width: width, Height: height}
	if len(dims) == 3 {
		dpr, err := strconv.ParseFloat(strings.TrimSpace(dims[2]), 64)
		if err != nil {
			return nil, bad
		}
		v.DPR = dpr
	}
	for _, opt := range parts[1:] {
		switch strings.TrimSpace(opt) {
		case "mobile":
			v.Mobile = true
		case "touch":
			v.Touch = true
		default:
			return nil, bad
		}
	}
	return v, nil
}
