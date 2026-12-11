package main

import (
	"flag"
	"io"
	"strings"
	"testing"

	"github.com/ViktorBarzin/browser-bridge/server/auth"
)

const (
	testIngressSecret = "s3cret-from-vault-long-enough"
	testOwnerToken    = "owner-token-the-operator-chose-0123456789"
)

func parse(t *testing.T, env map[string]string, args ...string) (config, error) {
	t.Helper()
	fs := flag.NewFlagSet("browser-bridge", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	return parseConfig(fs, args, func(k string) string { return env[k] })
}

func mustParse(t *testing.T, env map[string]string, args ...string) config {
	t.Helper()
	cfg, err := parse(t, env, args...)
	if err != nil {
		t.Fatalf("parseConfig: %v", err)
	}
	return cfg
}

func TestAuthentikModeIsTheDefaultAndKeepsItsDefaults(t *testing.T) {
	cfg := mustParse(t, map[string]string{"BB_INGRESS_SECRET": testIngressSecret})
	if cfg.mode != auth.ModeAuthentik {
		t.Fatalf("mode %q", cfg.mode)
	}
	if cfg.baseURL != "https://browser-bridge.viktorbarzin.me" {
		t.Fatalf("base URL %q", cfg.baseURL)
	}
	if cfg.clientIPHdr != "CF-Connecting-IP" {
		t.Fatalf("client IP header %q", cfg.clientIPHdr)
	}
	if cfg.ingressSecret != testIngressSecret {
		t.Fatal("the ingress secret was dropped")
	}
}

func TestAuthentikModeStillNeedsTheIngressSecret(t *testing.T) {
	if _, err := parse(t, map[string]string{}); err == nil {
		t.Fatal("authentik mode started with no ingress secret")
	}
}

func TestBothModesDefaultTheExtensionIDs(t *testing.T) {
	for _, env := range []map[string]string{
		{"BB_INGRESS_SECRET": testIngressSecret},
		{"BB_AUTH_MODE": "token", "BB_OWNER_TOKEN": testOwnerToken, "BB_BASE_URL": "https://bb.example.org"},
	} {
		cfg := mustParse(t, env)
		if cfg.extensionID != "hleocpbgnegeofflmfijfanenkmcndai" || cfg.storeExtID != "ieemnanbkklejolafdipiagoldakinkb" {
			t.Fatalf("%v: ids %q %q", env, cfg.extensionID, cfg.storeExtID)
		}
	}
}

func TestTheEnvironmentOverridesTheExtensionIDs(t *testing.T) {
	cfg := mustParse(t, map[string]string{
		"BB_INGRESS_SECRET":     testIngressSecret,
		"BB_EXTENSION_ID":       "abcdefghijklmnopabcdefghijklmnop",
		"BB_STORE_EXTENSION_ID": "ponmlkjihgfedcbaponmlkjihgfedcba",
	})
	if cfg.extensionID != "abcdefghijklmnopabcdefghijklmnop" || cfg.storeExtID != "ponmlkjihgfedcbaponmlkjihgfedcba" {
		t.Fatalf("ids %q %q", cfg.extensionID, cfg.storeExtID)
	}
}

func tokenEnv() map[string]string {
	return map[string]string{
		"BB_AUTH_MODE":   "token",
		"BB_OWNER_TOKEN": testOwnerToken,
		"BB_BASE_URL":    "https://bb.example.org",
	}
}

func TestTokenModeDefaults(t *testing.T) {
	env := tokenEnv()
	// Set, and ignored: token mode has no ingress path.
	env["BB_INGRESS_SECRET"] = testIngressSecret
	cfg := mustParse(t, env)
	if cfg.mode != auth.ModeToken {
		t.Fatalf("mode %q", cfg.mode)
	}
	if cfg.owner != "owner" || cfg.ownerToken != testOwnerToken {
		t.Fatalf("owner %q token %q", cfg.owner, cfg.ownerToken)
	}
	if cfg.clientIPHdr != "" {
		t.Fatalf("client IP header %q, want the socket address", cfg.clientIPHdr)
	}
	if cfg.ingressSecret != "" {
		t.Fatal("the ingress secret was kept in token mode")
	}
	if cfg.baseURL != "https://bb.example.org" {
		t.Fatalf("base URL %q", cfg.baseURL)
	}
}

func TestTokenModeTakesTheModeAndOwnerAsFlags(t *testing.T) {
	env := tokenEnv()
	delete(env, "BB_AUTH_MODE")
	env["BB_INGRESS_SECRET"] = ""
	cfg := mustParse(t, env, "-auth-mode", "token", "-owner", "alice", "-client-ip-header", "X-Real-IP")
	if cfg.mode != auth.ModeToken || cfg.owner != "alice" || cfg.clientIPHdr != "X-Real-IP" {
		t.Fatalf("%+v", cfg)
	}
}

func TestTokenModeRefusesABadStart(t *testing.T) {
	cases := map[string]func(map[string]string){
		"no base URL":       func(e map[string]string) { delete(e, "BB_BASE_URL") },
		"no owner token":    func(e map[string]string) { delete(e, "BB_OWNER_TOKEN") },
		"short owner token": func(e map[string]string) { e["BB_OWNER_TOKEN"] = strings.Repeat("x", 31) },
		"bad owner":         func(e map[string]string) { e["BB_OWNER"] = "al:ice" },
		"guest owner":       func(e map[string]string) { e["BB_OWNER"] = "guest-alice" },
		"unknown mode":      func(e map[string]string) { e["BB_AUTH_MODE"] = "oidc" },
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			env := tokenEnv()
			mutate(env)
			if _, err := parse(t, env); err == nil {
				t.Fatal("accepted")
			}
		})
	}
}

func TestTheOwnerTokenIsNotAFlag(t *testing.T) {
	env := tokenEnv()
	delete(env, "BB_OWNER_TOKEN")
	if _, err := parse(t, env, "-owner-token", testOwnerToken); err == nil {
		t.Fatal("the owner token was accepted on the command line, where a process listing shows it")
	}
}
