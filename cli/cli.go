// Package cli is the browser-bridge command line: verb parsing, flags, output
// and help for every command in section 14 of docs/protocol.md, plus setup
// verbs. The standalone binary in cmd/browser-bridge runs it, and another CLI
// can embed it by calling Run with its own Options.
//
// The CLI drives the Chrome a human is sitting at, with that human's logins,
// through a server and an extension in their browser. Every open tab is
// reachable, not only tabs the agent created: `tabs` lists them, `attach`
// borrows one, and `--tab <handle>` on any command names any of them. Nothing
// here asks for approval, so the human's view of what happened is the
// extension popup's live feed, Chrome's own debugging banner, and `stop`.
package cli

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"

	bb "github.com/ViktorBarzin/browser-bridge/client"
)

// Options is what the embedding program supplies. Every field is optional.
type Options struct {
	// Stdout and Stderr default to the process's own.
	Stdout, Stderr io.Writer
	// Stdin is where login reads a piped token. Nil means no stdin. An
	// *os.File is read only when it is a pipe or a regular file, never a
	// terminal.
	Stdin io.Reader
	// Server is the server used when no flag, environment variable or saved
	// login names one. Empty means none: network commands then fail with
	// exit 2 and tell the user to run login.
	Server string
	// UserAgent is sent on every request. Default "browser-bridge-cli/<Version>".
	UserAgent string
	// AgentLabel names this agent in the popup feed and the tab overlay.
	AgentLabel string
	// User is who this CLI runs as, for messages.
	User string
	// ProgramName is how the user invokes this CLI, used in help and hints.
	// Default "browser-bridge".
	ProgramName string
	// Version is this CLI's version, shown by status. Default client.Version.
	Version string
	// OnError, when set, is called once for each command that fails, with
	// the verb ("" for the bare program) and the error, before Run returns.
	OnError func(verb string, err error)
}

func (o Options) withDefaults() Options {
	if o.Stdout == nil {
		o.Stdout = os.Stdout
	}
	if o.Stderr == nil {
		o.Stderr = os.Stderr
	}
	if o.ProgramName == "" {
		o.ProgramName = "browser-bridge"
	}
	if o.Version == "" {
		o.Version = bb.Version
	}
	if o.UserAgent == "" {
		o.UserAgent = "browser-bridge-cli/" + o.Version
	}
	return o
}

// CommandInfo describes one verb, so an embedding CLI can register it.
type CommandInfo struct {
	Name    string
	Summary string
	// Write is true when the verb changes something: the page, a tab, the
	// browser, the server's records, or this machine's saved login.
	Write bool
}

// commands is every verb, in help order.
var commands = []CommandInfo{
	// Navigation, 5.
	{"open", "open a url in your Chrome: open <url> [--new-tab] [--focus] [--tab T]", true},
	{"back", "go back one history entry: back [--tab T]", true},
	{"forward", "go forward one history entry: forward [--tab T]", true},
	{"reload", "reload the tab: reload [--hard] [--tab T]", true},
	{"url", "print where a tab is: url [--tab T]", false},

	// Reading, 7. eval is gone since browser-bridge 0.2.0: the Chrome Web
	// Store forbids running code that is not in the extension.
	{"read-text", "read a tab's text: read-text [selector] [--max N] [--tab T]", false},
	{"read-html", "read a tab's markup: read-html [selector] [--inner] [--tab T]", false},
	{"query", "match elements and report them: query <locator> [--text T] [--visible] [--attr NAME]… [--max N] [--attrs]", false},
	{"screenshot", "capture a tab to a file: screenshot [--output P] [--full-page] [--selector S]", false},
	{"state", "url, title, focus, viewport, scroll and iframes of a tab: state [--tab T]", false},
	{"storage", "list the page's localStorage: storage [--prefix P] [--max N] [--session-storage]", false},
	{"fetch", "fetch() inside the page, with its cookies: fetch <url> [--method M] [--header K:V]… [--body B]", true},

	// Input, 8.
	{"click", "click an element or a point: click <selector> | --at X,Y [--double]", true},
	{"type", "type into a field: type <selector> <text> [--clear] [--enter]", true},
	{"fill", "fill a field or a whole form in one action: fill <sel> <value> | --set S=V …", true},
	{"select", "pick an option: select <selector> <value> [--by value|label|index]", true},
	{"press", "send a key: press <key> [--mod ctrl|shift|alt|meta]", true},
	{"hover", "hover an element: hover <selector>", true},
	{"scroll", "scroll the page, a pane, or an element into view: scroll --to S | --by DX,DY [--in S]", true},
	{"dialog", "answer an open JS dialog: dialog accept|dismiss [--text T]", true},

	// Waiting, 1.
	{"wait-for", "wait for a load, a text, a selector, a url, or N ms: wait-for [text…] [--selector S] [--ms N]", true},

	// Diagnostics, 3.
	{"console", "read what the page logged: console [--tail N] [--level error] [--count]", false},
	{"network", "read captured requests: network [--type xhr] [--id N] [--body P]", false},
	{"emulate", "override device, network and media: emulate --viewport 390x844x3,mobile [--reset]", true},

	// Tab access, 5. The whole point of the tool: every tab, not only ours.
	{"tabs", "list EVERY open tab, the human's included: tabs [--window N] [--mine]", false},
	{"attach", "take control of a tab the human already had open: attach <tab>", true},
	{"detach", "hand a borrowed tab back: detach <tab> | --all", true},
	{"activate", "focus a tab and raise its window, to show a human what you see: activate <tab>", true},
	{"close-tab", "close a tab, the human's own included: close-tab <tab> [--force]", true},

	// Plumbing, 3.
	{"status", "can I drive a browser right now (answers with Chrome closed): status", false},
	{"ping", "round trip to the extension, answers while the queue is stuck: ping", false},
	{"stop", "kill switch: drop every action and detach every tab: stop [--browser B]", true},

	// Setup, enrolment and inventory.
	{"login", "save the server and your token, and check them: login --server <url> [--token T]", true},
	{"enrol", "explain how to pair a Chrome, and what pairing grants", false},
	{"pair", "print a one-time link that pairs a Chrome with your server", true},
	{"browsers", "list your enrolled browsers with last-seen and which is default", false},
	{"default", "make a browser the one used when no --browser is given: default <browserId>", true},
	{"revoke", "remove a browser; it has to be paired again to connect: revoke <browserId>", true},
	{"server-token", "print a fresh random token for a self-hosted server's BB_OWNER_TOKEN", false},
}

// Commands lists every verb Run accepts, in help order.
func Commands() []CommandInfo {
	out := make([]CommandInfo, len(commands))
	copy(out, commands)
	return out
}

// Run executes one command line. args start at the verb: {"tabs", "--json"}.
// No verb, or only flags, prints the help. The return value is the process
// exit code from section 14.1 of the protocol: 0 ok, 1 the action failed,
// 2 usage, 3 no browser connected, 4 tab not resolvable, 5 stopped, 6 server
// or store unreachable.
func Run(ctx context.Context, args []string, opts Options) int {
	opts = opts.withDefaults()
	if len(args) == 0 || args[0] == "" || strings.HasPrefix(args[0], "-") {
		return groupHelp(args, opts)
	}

	cmd := args[0]
	o, err := parseBridgeArgs(opts.ProgramName, cmd, args[1:])
	if err != nil {
		return fail(cmd, err, opts)
	}
	if o.help {
		fmt.Fprint(opts.Stdout, bridgeHelp(opts.ProgramName, opts.Server))
		return 0
	}
	if err := runBridgeCommand(ctx, o, opts); err != nil {
		return fail(cmd, err, opts)
	}
	return 0
}

// groupHelp answers the bare program. A command name after a leading flag
// reaches it too, and answering that with the help text and exit 0 would tell
// an agent its command ran.
func groupHelp(args []string, opts Options) int {
	if bad := bridgeUnknownSubcommand(args); bad != "" {
		return fail("", unknownCommand(opts.ProgramName, bad), opts)
	}
	fmt.Fprint(opts.Stdout, bridgeHelp(opts.ProgramName, opts.Server))
	return 0
}

// bridgeUnknownSubcommand returns the first token that is not a flag.
func bridgeUnknownSubcommand(args []string) string {
	for _, a := range args {
		if a != "" && !strings.HasPrefix(a, "-") {
			return a
		}
	}
	return ""
}

// bridgeErrorText renders an error the way section 14.1 asks, and gives the
// exit code an agent branches on.
func bridgeErrorText(err error, prog string) (string, int) {
	if err == nil {
		return "", 0
	}
	code := bb.ExitCode(err)
	// The unpaired message is part of the protocol, section 5.2, and an agent
	// reads it to decide what to do next. It is printed as written, naming
	// this program in its hint.
	if code == 3 {
		var noBrowser *bb.NoBrowserError
		if errors.As(err, &noBrowser) {
			noBrowser.Program = prog
		}
		return err.Error(), code
	}
	return prog + ": " + err.Error(), code
}

// fail prints the error and gives its exit code.
func fail(verb string, err error, opts Options) int {
	text, code := bridgeErrorText(err, opts.ProgramName)
	fmt.Fprintln(opts.Stderr, text)
	if opts.OnError != nil {
		opts.OnError(verb, err)
	}
	return code
}
