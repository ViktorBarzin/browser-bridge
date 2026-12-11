package httpapi

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"html"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/ViktorBarzin/browser-bridge/server/httpx"
)

// The four routes that take no credential. They serve static, public content
// and carry no user data. Chrome's extension updater carries no cookie and
// cannot run an OIDC flow, which is the whole reason they exist.
//
// Nothing here reads an identity. The scrub middleware has already removed
// any X-Authentik-* header a client sent, and these handlers would ignore one
// anyway.

func (s *Server) handleUpdateManifest(w http.ResponseWriter, r *http.Request) {
	// A manifest on disk wins, for a release that needs to say something this
	// server does not model. Otherwise it is generated, so one vX.Y.Z drives
	// the image, the CRX and this file together.
	if body, err := os.ReadFile(filepath.Join(s.cfg.CRXDir, "update.xml")); err == nil {
		w.Header().Set("Content-Type", "application/xml; charset=utf-8")
		w.Header().Set("Cache-Control", "public, max-age=300")
		_, _ = w.Write(body)
		return
	}
	body := `<?xml version='1.0' encoding='UTF-8'?>
<gupdate xmlns='http://www.google.com/update2/response' protocol='2.0'>
  <app appid='` + html.EscapeString(s.cfg.ExtensionID) + `'>
    <updatecheck codebase='` + html.EscapeString(s.cfg.BaseURL+"/crx/"+CRXFileName) + `' version='` + html.EscapeString(s.cfg.Version) + `' />
  </app>
</gupdate>
`
	w.Header().Set("Content-Type", "application/xml; charset=utf-8")
	w.Header().Set("Cache-Control", "public, max-age=300")
	_, _ = w.Write([]byte(body))
}

func (s *Server) handleCRX(w http.ResponseWriter, r *http.Request) {
	path := filepath.Join(s.cfg.CRXDir, CRXFileName)
	body, err := os.ReadFile(path)
	if err != nil {
		http.Error(w, "the extension has not been published yet", http.StatusNotFound)
		return
	}
	sum := sha256.Sum256(body)
	w.Header().Set("Content-Type", "application/x-chrome-extension")
	w.Header().Set("ETag", `"`+hex.EncodeToString(sum[:16])+`"`)
	w.Header().Set("Cache-Control", "public, max-age=300")
	info, err := os.Stat(path)
	modTime := time.Time{}
	if err == nil {
		modTime = info.ModTime()
	}
	http.ServeContent(w, r, CRXFileName, modTime, strings.NewReader(string(body)))
}

// handleZIP serves the extension as a plain zip, derived from the signed CRX
// at request time rather than packed separately, so the two can never
// describe different code.
//
// A CRX3 is "Cr24", a uint32 format version, a uint32 header length, that
// header, and then an ordinary zip. Stripping the first two is the whole
// conversion. This exists because Chrome blocks off-store force-install on
// macOS unless the Mac is MDM-enrolled and on Windows unless the machine is
// AD or Azure AD joined or in Chrome Enterprise Core, which leaves "Load
// unpacked" as the install path on both, and that wants a directory.
func (s *Server) handleZIP(w http.ResponseWriter, r *http.Request) {
	raw, err := os.ReadFile(filepath.Join(s.cfg.CRXDir, CRXFileName))
	if err != nil {
		http.Error(w, "the extension has not been published yet", http.StatusNotFound)
		return
	}
	body, err := zipFromCRX(raw)
	if err != nil {
		http.Error(w, "the published extension could not be unpacked", http.StatusInternalServerError)
		return
	}
	sum := sha256.Sum256(body)
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("ETag", `"`+hex.EncodeToString(sum[:16])+`"`)
	w.Header().Set("Cache-Control", "public, max-age=300")
	w.Header().Set("Content-Disposition", `attachment; filename="`+ZIPFileName+`"`)
	http.ServeContent(w, r, ZIPFileName, time.Time{}, bytes.NewReader(body))
}

// zipFromCRX returns the zip payload of a CRX3, or an error when the bytes
// are not one. Every length is checked against the actual size, so a
// truncated or hand-edited file is a 500 rather than a panic.
func zipFromCRX(raw []byte) ([]byte, error) {
	const prefix = 12 // "Cr24" + version + header length
	if len(raw) < prefix || string(raw[:4]) != "Cr24" {
		return nil, errNotACRX
	}
	hdrLen := binary.LittleEndian.Uint32(raw[8:12])
	start := uint64(prefix) + uint64(hdrLen)
	if start > uint64(len(raw)) {
		return nil, errNotACRX
	}
	return raw[start:], nil
}

var errNotACRX = errors.New("not a CRX3 file")

// handleInstallScript serves the installer. A file on disk wins, for a
// release that needs to say something this server does not model. Otherwise
// it is generated from this server's own extension id and base URL, so the
// pin in the policy file it writes is never stale.
func (s *Server) handleInstallScript(w http.ResponseWriter, r *http.Request) {
	s.serveInstaller(w, InstallScriptName, "text/x-shellscript; charset=utf-8", "exit 1\n", RenderInstallScript)
}

// handleWindowsInstallScript serves the PowerShell installer on the same
// terms. text/plain, because irm hands a text body to iex as a string.
func (s *Server) handleWindowsInstallScript(w http.ResponseWriter, r *http.Request) {
	s.serveInstaller(w, WindowsInstallScriptName, "text/plain; charset=utf-8", "throw 'browser-bridge has no installer to serve'\n", RenderWindowsInstallScript)
}

func (s *Server) serveInstaller(w http.ResponseWriter, name, contentType, refusal string, render func(InstallScriptData) ([]byte, error)) {
	body, err := os.ReadFile(filepath.Join(s.cfg.CRXDir, name))
	if err != nil {
		body, err = render(InstallScriptData{
			ExtensionID: s.cfg.ExtensionID,
			BaseURL:     s.cfg.BaseURL,
			Version:     s.cfg.Version,
		})
		if err != nil {
			// The reader here is a shell about to run whatever comes back,
			// so the body is a comment rather than prose, and the status
			// stops curl -f and irm from piping it anywhere.
			w.Header().Set("Content-Type", contentType)
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte("# browser-bridge: " + err.Error() + "\n" + refusal))
			return
		}
	}
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Cache-Control", "no-cache")
	_, _ = w.Write(body)
}

// handleInstallRedirect keeps the documented one-liner short. curl -fsSL
// follows it, because -L is in the -fsSL the docs tell people to paste.
func (s *Server) handleInstallRedirect(w http.ResponseWriter, r *http.Request) {
	http.Redirect(w, r, "/crx/"+InstallScriptName, http.StatusFound)
}

// --- rate limiting -----------------------------------------------------------

// rateLimitByIP builds a middleware over the store's fixed window counter. A
// store failure allows the request and logs nothing to the client: these
// routes are static public content, and a Redis blip that stopped Chrome
// updating the extension would be a worse outcome than a minute of
// unthrottled static file serving.
func (s *Server) rateLimitByIP(name string, limit int, window time.Duration) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			allowance, err := s.store.RateLimit(r.Context(), name+":"+s.clientIP(r), limit, window)
			if err == nil && !allowance.Allowed {
				httpx.WriteRateLimited(w, allowance.RetryAfter)
				return
			}
			next.ServeHTTP(w, r)
		})
	}
}

// rateLimitByUser is the same counter keyed on the signed-in user, for a route
// behind a credential where the address means less than the account.
func (s *Server) rateLimitByUser(ctxUser string, name string, limit int, window time.Duration, w http.ResponseWriter, r *http.Request) bool {
	allowance, err := s.store.RateLimit(r.Context(), name+":"+ctxUser, limit, window)
	if err != nil {
		// A credentialed route fails closed, unlike the static ones.
		httpx.WriteErrorFrom(w, r, err)
		return false
	}
	if !allowance.Allowed {
		httpx.WriteRateLimited(w, allowance.RetryAfter)
		return false
	}
	return true
}

// clientIP reads the real client address. Cloudflare sets CF-Connecting-IP and
// Traefik passes it through; X-Forwarded-For is the fallback, and the socket
// address is what is left. With no trusted header configured, which is token
// mode's default, the socket address is the only thing read: no header is
// believed when nothing is known to set it.
func (s *Server) clientIP(r *http.Request) string {
	if s.cfg.TrustedClientIPHeader == "" {
		return socketHost(r)
	}
	if v := strings.TrimSpace(r.Header.Get(s.cfg.TrustedClientIPHeader)); v != "" {
		return v
	}
	if v := r.Header.Get("X-Forwarded-For"); v != "" {
		if i := strings.IndexByte(v, ','); i >= 0 {
			v = v[:i]
		}
		if v = strings.TrimSpace(v); v != "" {
			return v
		}
	}
	return socketHost(r)
}

func socketHost(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}
