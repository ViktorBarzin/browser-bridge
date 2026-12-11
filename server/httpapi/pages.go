package httpapi

import (
	"bytes"
	"context"
	"embed"
	"html/template"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/ViktorBarzin/browser-bridge/internal/wire"
	"github.com/ViktorBarzin/browser-bridge/server/auth"
	"github.com/ViktorBarzin/browser-bridge/server/httpx"
)

//go:embed templates/*.html
var templateFS embed.FS

// ContentSecurityPolicy is what every rendered page carries.
const ContentSecurityPolicy = "default-src 'none'; connect-src 'self'; " +
	"style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data:; " +
	"form-action 'none'; frame-ancestors 'none'; base-uri 'none'"

func (s *Server) loadTemplates() error {
	t, err := template.New("").Funcs(template.FuncMap{
		"seen":   lastSeen,
		"at":     humanAt,
		"ago":    humanAgo,
		"plural": plural,
		"colour": groupColour,
	}).ParseFS(templateFS, "templates/*.html")
	if err != nil {
		return err
	}
	s.templates = t
	return nil
}

// render writes one page. A template that fails halfway has already written
// bytes, so it renders to a buffer first and only then to the client.
func (s *Server) render(w http.ResponseWriter, r *http.Request, name string, data interface{}) {
	var buf bytes.Buffer
	if err := s.templates.ExecuteTemplate(&buf, name, data); err != nil {
		slog.Error("browser-bridge: template failed", "template", name, "err", err)
		httpx.WriteError(w, wire.CodeInternal, "the page did not render", "")
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	// The pages carry one inline script each and load nothing from anywhere
	// else. connect-src 'self' is load-bearing: without it default-src blocks
	// the page's own fetch to /v1/*, which no handler test can catch because
	// the block happens in the browser. It also covers the dashboard's
	// EventSource, which CSP counts as a connection.
	w.Header().Set("Content-Security-Policy", ContentSecurityPolicy)
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	_, _ = w.Write(buf.Bytes())
}

// pageChrome is what every page needs for its header and footer.
type pageChrome struct {
	User    string
	Version string
	Now     int64
}

// dashboardData is the home page. It carries a full snapshot so the first
// paint is complete without JavaScript, and the page then re-renders the
// same three regions from every frame on /v1/ui/stream.
type dashboardData struct {
	pageChrome
	Snapshot              *uiSnapshot
	InstallCommand        string
	WindowsInstallCommand string
	StoreURL              string
}

// handleIndex renders the dashboard: enrolled browsers, the agent sessions
// running against them, and the merged action feed.
func (s *Server) handleIndex(w http.ResponseWriter, r *http.Request) {
	id := auth.MustFrom(r.Context())
	snap, err := s.uiSnapshotFor(r.Context(), id.User)
	if err != nil {
		httpx.WriteErrorFrom(w, r, err)
		return
	}
	s.render(w, r, "index.html", dashboardData{
		pageChrome:            s.chromeFor(id.User),
		Snapshot:              snap,
		InstallCommand:        s.installCommand(),
		WindowsInstallCommand: s.windowsInstallCommand(),
		StoreURL:              s.storeURL(),
	})
}

// settingsPageData is the enrolled-browser list with its controls.
type settingsPageData struct {
	pageChrome
	Browsers              []uiBrowser
	InstallCommand        string
	WindowsInstallCommand string
	StoreURL              string
}

// handleSettingsPage lists the caller's enrolled browsers with last-seen, the
// default toggle and Revoke.
func (s *Server) handleSettingsPage(w http.ResponseWriter, r *http.Request) {
	id := auth.MustFrom(r.Context())
	rows, err := s.browserRows(r.Context(), id.User)
	if err != nil {
		httpx.WriteErrorFrom(w, r, err)
		return
	}
	s.render(w, r, "settings.html", settingsPageData{
		pageChrome:            s.chromeFor(id.User),
		Browsers:              rows,
		InstallCommand:        s.installCommand(),
		WindowsInstallCommand: s.windowsInstallCommand(),
		StoreURL:              s.storeURL(),
	})
}

// pairPageData is the fallback code-entry page.
type pairPageData struct {
	pageChrome
	ExtensionID string
}

// handlePairPage renders the pair-code fallback. The primary road is /enrol,
// which the extension opens by itself; this page is for a Chrome where that
// handshake did not finish, and it does the same last step, handing the
// credential to the extension over chrome.runtime.sendMessage.
func (s *Server) handlePairPage(w http.ResponseWriter, r *http.Request) {
	// No identity required, unlike every other page. The pair code exists
	// for a browser that cannot reach Authentik: no SSO session, someone
	// else's machine, or Authentik itself being what is broken. Gating the
	// fallback behind the thing it falls back from made it useless, which
	// is how the in-cluster Chrome ended up unenrollable.
	//
	// Safe because this page grants nothing. It renders a form. The code is
	// the credential, as the redeem route says, and redeem is rate limited
	// by IP. A signed-in visitor is still named, they just are not required.
	user := ""
	if id, ok := auth.From(r.Context()); ok {
		user = id.User
	}
	// The server knows the one id it publishes, and an ?ext= naming any
	// other is refused rather than trusted: this page hands the browser
	// credential to whatever id it renders.
	ext, err := s.acceptExtensionID(strings.TrimSpace(r.URL.Query().Get("ext")))
	if err != nil {
		writeErr(w, r, err)
		return
	}
	s.render(w, r, "pair.html", pairPageData{
		pageChrome:  s.chromeFor(user),
		ExtensionID: ext,
	})
}

func (s *Server) chromeFor(user string) pageChrome {
	return pageChrome{User: user, Version: s.cfg.Version, Now: s.now()}
}

// installCommand is the one-liner the pages tell people to paste.
func (s *Server) installCommand() string {
	return "curl -fsSL " + s.cfg.BaseURL + "/install | sh"
}

// windowsInstallCommand is the same for PowerShell. It names the script
// under /crx, the prefix the unauthenticated ingress exists for, rather than
// leaning on /install.ps1 happening to string-match the /install route.
func (s *Server) windowsInstallCommand() string {
	return "irm " + s.cfg.BaseURL + "/crx/" + WindowsInstallScriptName + " | iex"
}

// storeURL is the extension's Chrome Web Store listing, or "" when the server
// was not given the store's extension id. The listing is unlisted, so this
// link is the only way anyone finds it.
func (s *Server) storeURL() string {
	if s.cfg.StoreExtensionID == "" {
		return ""
	}
	return "https://chromewebstore.google.com/detail/" + s.cfg.StoreExtensionID
}

// browserRows reads the caller's enrolled browsers and the queue state the
// extension last reported for each.
func (s *Server) browserRows(ctx context.Context, user string) ([]uiBrowser, error) {
	views, err := s.store.ListBrowsers(ctx, user)
	if err != nil {
		return nil, err
	}
	rows := make([]uiBrowser, 0, len(views))
	for _, v := range views {
		row := uiBrowser{
			BrowserID:  v.BrowserID,
			Label:      v.Label,
			Default:    v.Default,
			Live:       v.Live,
			Stopped:    v.Stopped,
			LastSeenAt: v.LastSeenAt,
			EnrolledAt: v.EnrolledAt,
			ExpiresAt:  v.ExpiresAt,
			ExtVersion: v.ExtVersion,
			QueueDepth: v.QueueDepth,
			// Enrolment stamps lastSeenAt, so the stamp alone cannot tell
			// a browser that ran from one that was only ever registered.
			// A stream moves it forward, and a browser that is live right
			// now has one open by definition.
			EverConnected: v.Live || v.LastSeenAt > v.EnrolledAt,
		}
		if qs, err := s.store.QueueState(ctx, v.BrowserID); err == nil && qs != nil {
			row.ExtQueueDepth = qs.QueueDepth
			row.OffQueueCount = qs.OffQueueCount
			row.AttachedTabs = qs.AttachedTabs
			row.CurrentAction = qs.CurrentAction
		}
		rows = append(rows, row)
	}
	return rows, nil
}

// --- template helpers ---------------------------------------------------------

// lastSeen renders a browser's last-seen line. Anything under a minute is
// "just now", because a browser that checked in 12 seconds ago and one that
// checked in 40 are the same thing to a human deciding whether to trust the
// page.
func lastSeen(now int64, b uiBrowser) string {
	if !b.EverConnected {
		return "never connected"
	}
	return humanAgo(now, b.LastSeenAt)
}

// humanAgo is the same gap without the "never" case, for a timestamp that is
// always set.
func humanAgo(now, ms int64) string {
	d := time.Duration(now-ms) * time.Millisecond
	switch {
	case d < time.Minute:
		return "just now"
	case d < time.Hour:
		return plural(int(d.Minutes()), "minute") + " ago"
	case d < 48*time.Hour:
		return plural(int(d.Hours()), "hour") + " ago"
	default:
		return plural(int(d.Hours()/24), "day") + " ago"
	}
}

func humanAt(ms int64) string {
	if ms == 0 {
		return "unknown"
	}
	return time.UnixMilli(ms).UTC().Format("2006-01-02 15:04 UTC")
}

// groupColour maps a session's tab group colour to a CSS colour, so the
// marker beside a session on this page is the same colour as the tab group
// in Chrome. Chrome's names are a fixed set; anything else gets the neutral
// one rather than being interpolated into a stylesheet.
func groupColour(name string) template.CSS {
	switch name {
	case "blue":
		return "#4285f4"
	case "cyan":
		return "#12b5cb"
	case "green":
		return "#34a853"
	case "grey":
		return "#9aa0a6"
	case "orange":
		return "#fa903e"
	case "pink":
		return "#ff8bcb"
	case "purple":
		return "#a142f4"
	case "red":
		return "#ea4335"
	case "yellow":
		return "#fbbc04"
	default:
		return "#9aa0a6"
	}
}

func plural(n int, unit string) string {
	if n == 1 {
		return "1 " + unit
	}
	return itoa(n) + " " + unit + "s"
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	neg := n < 0
	if neg {
		n = -n
	}
	var buf [20]byte
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	if neg {
		i--
		buf[i] = '-'
	}
	return string(buf[i:])
}
