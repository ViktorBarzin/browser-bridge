package httpapi

import (
	"bytes"
	_ "embed"
	"errors"
	"strings"
	"text/template"
)

// The installer is generated rather than shipped as a file, so the extension
// id and the update URL in it are always the ones this server is publishing.
// A stale pin in a hand-maintained script is a silent failure: Chrome
// installs an extension nobody holds the key for, or installs nothing and
// says why only in chrome://policy.
//
// Everything interpolated into the script ends up inside single quotes in a
// shell, so every value is validated first and a value that cannot be quoted
// safely is a refusal rather than an escape attempt.

//go:embed templates/install.sh.tmpl
var installTemplateSource string

var installTemplate = template.Must(template.New("install.sh").Parse(installTemplateSource))

//go:embed templates/install.ps1.tmpl
var windowsInstallTemplateSource string

// The Windows installer interpolates the same three values into single
// quoted PowerShell strings. shellSafe refuses the quote that would end one,
// and the backtick and dollar sign PowerShell expands inside a double quoted
// string the script builds from them.
var windowsInstallTemplate = template.Must(template.New("install.ps1").Parse(windowsInstallTemplateSource))

// InstallScriptData is what the installer needs to know about this server.
type InstallScriptData struct {
	// ExtensionID is the 32 character id the signing key derives. It goes
	// into the Chrome policy's forcelist, so a wrong one installs nothing.
	ExtensionID string
	// BaseURL is the public origin, with no trailing slash.
	BaseURL string
	// Version is the one vX.Y.Z, printed so a human can tell two downloads
	// apart.
	Version string
}

// ErrInstallerNotConfigured is what a server with no signed extension yet
// answers. It is a distinct error because the fix is a release, not a
// request change.
var ErrInstallerNotConfigured = errors.New("this server has no extension id, so it cannot generate an installer")

// RenderInstallScript builds the installer for one server.
func RenderInstallScript(data InstallScriptData) ([]byte, error) {
	return renderInstaller(installTemplate, data)
}

// RenderWindowsInstallScript builds the PowerShell installer for one server.
// Chrome on Windows will not force-install an off-store extension on a PC
// that is not domain-joined, so this one unpacks the extension and walks the
// human through Load unpacked instead of writing a policy.
func RenderWindowsInstallScript(data InstallScriptData) ([]byte, error) {
	return renderInstaller(windowsInstallTemplate, data)
}

func renderInstaller(tmpl *template.Template, data InstallScriptData) ([]byte, error) {
	if data.ExtensionID == "" {
		return nil, ErrInstallerNotConfigured
	}
	if !ValidExtensionID(data.ExtensionID) {
		return nil, errors.New("the extension id is not 32 characters over a-p, so it would pin nothing")
	}
	if err := validBaseURL(data.BaseURL); err != nil {
		return nil, err
	}
	if !shellSafe(data.Version) {
		return nil, errors.New("the version carries a character that cannot go in a shell script")
	}
	var buf bytes.Buffer
	if err := tmpl.Execute(&buf, data); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// validBaseURL checks the origin is one that can be pasted into a single
// quoted shell string and fetched by curl. http is allowed because a
// developer pointing the server at 127.0.0.1 should still get a script; the
// deployed origin is https and the Terraform stack is what holds that.
func validBaseURL(raw string) error {
	if raw == "" {
		return errors.New("the installer needs the public base URL")
	}
	if !strings.HasPrefix(raw, "https://") && !strings.HasPrefix(raw, "http://") {
		return errors.New("the base URL has to be http or https, curl cannot fetch anything else here")
	}
	if strings.HasSuffix(raw, "/") {
		return errors.New("the base URL carries a trailing slash, which would double every path in the script")
	}
	if !shellSafe(raw) {
		return errors.New("the base URL carries a character that cannot go in a shell script")
	}
	return nil
}

// shellSafe reports whether s can sit inside a single quoted shell string
// unchanged. A single quote ends the string, and whitespace or a control
// character turns one word into two, so both are refused rather than escaped.
func shellSafe(s string) bool {
	if s == "" {
		return false
	}
	for _, r := range s {
		switch {
		case r == '\'' || r == '\\' || r == '`' || r == '$':
			return false
		case r <= ' ' || r == 0x7f:
			return false
		}
	}
	return true
}
