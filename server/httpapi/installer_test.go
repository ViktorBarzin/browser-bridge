package httpapi

import (
	"os/exec"
	"strings"
	"testing"
)

func TestTheInstallerIsGeneratedFromTheIDAndTheBaseURL(t *testing.T) {
	script, err := RenderInstallScript(InstallScriptData{
		ExtensionID: extensionID,
		BaseURL:     "https://browser-bridge.viktorbarzin.me",
		Version:     "0.1.0",
	})
	if err != nil {
		t.Fatalf("RenderInstallScript: %v", err)
	}
	body := string(script)

	cases := []struct {
		name string
		want string
		why  string
	}{
		{"shebang", "#!/bin/sh", "curl | sh needs one"},
		{"extension id", extensionID, "the forcelist pins it"},
		{"update url", "https://browser-bridge.viktorbarzin.me/crx/update.xml", "the forcelist names it"},
		{"crx url", "https://browser-bridge.viktorbarzin.me/crx/browser_bridge.crx", "the macOS branch downloads it"},
		{"enrol url", "https://browser-bridge.viktorbarzin.me/enrol", "the script says where the page comes from"},
		{"version", "0.1.0", "so a human can tell two downloads apart"},
		{"chrome policy dir", "/etc/opt/chrome/policies/managed", "branded Chrome on Linux reads this"},
		{"chromium policy dir", "/etc/chromium/policies/managed", "Chromium on Linux reads a different one"},
		{"forcelist key", "ExtensionInstallForcelist", "the policy that installs it"},
		{"macOS enrolment probe", "profiles status -type enrollment", "the macOS branch turns on it"},
		{"macOS unpacked path", "Library/Application Support/browser-bridge", "where the two-click fallback lands"},
		{"elevation notice", "needs root", "the script says so before it asks"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if !strings.Contains(body, c.want) {
				t.Fatalf("the installer never mentions %q, which %s", c.want, c.why)
			}
		})
	}
}

func TestTheInstallerParsesAsAShellScript(t *testing.T) {
	sh, err := exec.LookPath("sh")
	if err != nil {
		t.Skip("no /bin/sh on this box")
	}
	script, err := RenderInstallScript(InstallScriptData{
		ExtensionID: extensionID,
		BaseURL:     "https://browser-bridge.viktorbarzin.me",
		Version:     "0.1.0",
	})
	if err != nil {
		t.Fatalf("RenderInstallScript: %v", err)
	}
	cmd := exec.Command(sh, "-n")
	cmd.Stdin = strings.NewReader(string(script))
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("sh -n rejected the generated installer: %v\n%s", err, out)
	}
}

func TestTheInstallerPassesShellcheck(t *testing.T) {
	// sh -n catches a syntax error. This catches the class above it:
	// unquoted expansions, a word split nobody meant, a variable read
	// before it is set.
	bin, err := exec.LookPath("shellcheck")
	if err != nil {
		t.Skip("no shellcheck on this box")
	}
	script, err := RenderInstallScript(InstallScriptData{
		ExtensionID: extensionID,
		BaseURL:     "https://browser-bridge.viktorbarzin.me",
		Version:     "0.1.0",
	})
	if err != nil {
		t.Fatalf("RenderInstallScript: %v", err)
	}
	cmd := exec.Command(bin, "-s", "sh", "-")
	cmd.Stdin = strings.NewReader(string(script))
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("shellcheck on the generated installer:\n%s", out)
	}
}

func TestTheInstallerRefusesValuesItCannotQuoteSafely(t *testing.T) {
	cases := []struct {
		name string
		data InstallScriptData
	}{
		{"no extension id", InstallScriptData{BaseURL: "https://x.example", Version: "0.1.0"}},
		{"extension id out of the a-p alphabet", InstallScriptData{
			ExtensionID: "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz", BaseURL: "https://x.example", Version: "0.1.0"}},
		{"extension id carrying a quote", InstallScriptData{
			ExtensionID: `abc'; rm -rf /; echo '`, BaseURL: "https://x.example", Version: "0.1.0"}},
		{"base url that is not https", InstallScriptData{
			ExtensionID: extensionID, BaseURL: "ftp://x.example", Version: "0.1.0"}},
		{"base url carrying a space", InstallScriptData{
			ExtensionID: extensionID, BaseURL: "https://x.example /etc", Version: "0.1.0"}},
		{"version carrying a shell metacharacter", InstallScriptData{
			ExtensionID: extensionID, BaseURL: "https://x.example", Version: "0.1.0$(id)"}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if _, err := RenderInstallScript(c.data); err == nil {
				t.Fatal("the generator accepted a value it cannot put in a shell script")
			}
		})
	}
}

func TestTheInstallerAllowsAPlainHTTPBaseURLForLocalTesting(t *testing.T) {
	// The stack runs behind Cloudflare on https, but a developer pointing
	// the server at 127.0.0.1 should still get a script.
	if _, err := RenderInstallScript(InstallScriptData{
		ExtensionID: extensionID, BaseURL: "http://127.0.0.1:8080", Version: "0.0.0-dev",
	}); err != nil {
		t.Fatalf("RenderInstallScript: %v", err)
	}
}

// --- Windows -----------------------------------------------------------------

func renderWindows(t *testing.T) string {
	t.Helper()
	script, err := RenderWindowsInstallScript(InstallScriptData{
		ExtensionID: extensionID,
		BaseURL:     "https://browser-bridge.viktorbarzin.me",
		Version:     "0.1.0",
	})
	if err != nil {
		t.Fatalf("RenderWindowsInstallScript: %v", err)
	}
	return string(script)
}

func TestTheWindowsInstallerIsGeneratedFromTheIDAndTheBaseURL(t *testing.T) {
	body := renderWindows(t)
	cases := []struct {
		name string
		want string
		why  string
	}{
		{"extension id", extensionID, "the script checks the unpacked copy carries it"},
		{"zip url", "https://browser-bridge.viktorbarzin.me/crx/browser_bridge.zip", "Load unpacked wants the zip, not the CRX"},
		{"its own url", "https://browser-bridge.viktorbarzin.me/crx/install.ps1", "re-running it is how an update lands"},
		{"enrol url", "https://browser-bridge.viktorbarzin.me/enrol", "the script says where the Connect page comes from"},
		{"version", "0.1.0", "so a human can tell two downloads apart"},
		{"unpacked path", `browser-bridge\extension`, "a fixed folder, so a re-run replaces the same copy Chrome loaded"},
		{"per-user folder", "LOCALAPPDATA", "no admin rights needed"},
		{"clipboard", "Set-Clipboard", "the folder picker step becomes a paste"},
		{"extensions page", "chrome://extensions", "the script opens it"},
		{"developer mode step", "Developer mode", "the first click"},
		{"load unpacked step", "Load unpacked", "the second click"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if !strings.Contains(body, c.want) {
				t.Fatalf("the Windows installer never mentions %q, which %s", c.want, c.why)
			}
		})
	}
}

func TestTheWindowsInstallerNeverExitsTheCallersShell(t *testing.T) {
	// irm | iex runs the script inside the window the human typed it into.
	// A bare exit there closes that window and takes the error with it.
	for i, line := range strings.Split(renderWindows(t), "\n") {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "#") {
			continue
		}
		for _, word := range strings.Fields(trimmed) {
			if strings.EqualFold(word, "exit") {
				t.Fatalf("line %d calls exit: %s", i+1, line)
			}
		}
	}
}

func TestTheWindowsInstallerParsesAsPowerShell(t *testing.T) {
	bin, err := exec.LookPath("pwsh")
	if err != nil {
		t.Skip("no pwsh on this box")
	}
	cmd := exec.Command(bin, "-NoProfile", "-NonInteractive", "-Command",
		`$errs = $null; $null = [System.Management.Automation.Language.Parser]::ParseInput([Console]::In.ReadToEnd(), [ref]$null, [ref]$errs); if ($errs) { $errs | ForEach-Object { $_.ToString() }; exit 1 }`)
	cmd.Stdin = strings.NewReader(renderWindows(t))
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("PowerShell rejected the generated installer: %v\n%s", err, out)
	}
}

func TestTheWindowsInstallerRefusesValuesItCannotQuoteSafely(t *testing.T) {
	cases := []struct {
		name string
		data InstallScriptData
	}{
		{"no extension id", InstallScriptData{BaseURL: "https://x.example", Version: "0.1.0"}},
		{"extension id carrying a quote", InstallScriptData{
			ExtensionID: `abc'; Remove-Item -Recurse C:\; '`, BaseURL: "https://x.example", Version: "0.1.0"}},
		{"base url carrying a quote", InstallScriptData{
			ExtensionID: extensionID, BaseURL: "https://x.example/'+(calc)+'", Version: "0.1.0"}},
		{"version carrying a subexpression", InstallScriptData{
			ExtensionID: extensionID, BaseURL: "https://x.example", Version: "0.1.0$(calc)"}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if _, err := RenderWindowsInstallScript(c.data); err == nil {
				t.Fatal("the generator accepted a value it cannot put in a PowerShell string")
			}
		})
	}
}

func TestTheWindowsInstallerNeverHandsAChromeURLToTheCommandLine(t *testing.T) {
	// Chrome on Windows ignores a chrome:// URL passed on its command line
	// and opens a New Tab instead (Chrome 157 on VM 300, 2026-11-20). The
	// script has to put the address on the clipboard for the human instead.
	for i, line := range strings.Split(renderWindows(t), "\n") {
		if strings.Contains(line, "Start-Process") && strings.Contains(line, "chrome://") {
			t.Fatalf("line %d starts Chrome on a chrome:// URL, which Chrome ignores: %s", i+1, line)
		}
	}
	if !strings.Contains(renderWindows(t), "Set-Clipboard -Value 'chrome://extensions'") {
		t.Fatal("the script never puts chrome://extensions on the clipboard for the human to paste")
	}
}
