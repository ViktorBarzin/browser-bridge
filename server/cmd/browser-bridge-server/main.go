// Command browser-bridge is the server: one static binary, one replica.
//
// Two listeners. The public one carries the protocol and the web UI and sits
// behind Cloudflare then Traefik then Authentik. The admin one carries the
// Kubernetes probes and is never exposed through the ingress, which is what
// keeps the public unauthenticated route count at the four static /crx paths.
//
// BB_AUTH_MODE=token is the self-hosted shape: no Authentik, no web UI, and
// an owner whose bearer comes from BB_OWNER_TOKEN.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/ViktorBarzin/browser-bridge/internal/wire"
	"github.com/ViktorBarzin/browser-bridge/server/auth"
	"github.com/ViktorBarzin/browser-bridge/server/httpapi"
	"github.com/ViktorBarzin/browser-bridge/server/store"
	"github.com/redis/go-redis/v9"
)

// Version is stamped at build time with -ldflags. One vX.Y.Z tag drives the
// server image, the CRX manifest version and the verb.
var Version = "0.0.0-dev"

// Defaults that name this deployment or the published extension. Both
// extension ids are public: the first is what the signing key derives, the
// second is the Chrome Web Store copy. A self-hoster who signs his own build
// sets BB_EXTENSION_ID.
const (
	defaultBaseURL          = "https://browser-bridge.viktorbarzin.me"
	defaultExtensionID      = "hleocpbgnegeofflmfijfanenkmcndai"
	defaultStoreExtensionID = "ieemnanbkklejolafdipiagoldakinkb"
	defaultOwner            = "owner"
	// minOwnerTokenLen holds the owner token to the bar a minted CLI token
	// and the provisioning token meet.
	minOwnerTokenLen = 32
)

type config struct {
	// authMode is the raw flag; mode is what it parsed to.
	authMode      string
	mode          auth.Mode
	addr          string
	adminAddr     string
	redisAddr     string
	redisUsername string
	redisPassword string
	redisDB       int
	baseURL       string
	crxDir        string
	extensionID   string
	storeExtID    string
	ingressSecret string
	// provisionToken lets the devvm provisioner mint CLI tokens with no
	// human at a keyboard. Empty turns POST /v1/provision/tokens off.
	provisionToken string
	adminGroup     string
	clientIPHdr    string
	// owner and ownerToken are token mode's one human. The token is
	// registered as owner's CLI token at boot.
	owner      string
	ownerToken string
}

func main() {
	if err := run(); err != nil {
		slog.Error("browser-bridge: exiting", "err", err)
		os.Exit(1)
	}
}

func run() error {
	slog.SetDefault(slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelInfo})))

	cfg, err := parseConfig(flag.CommandLine, os.Args[1:], os.Getenv)
	if err != nil {
		return err
	}

	rdb := redis.NewClient(redisOptions(cfg))
	st, err := store.New(rdb)
	if err != nil {
		return fmt.Errorf("store: %w", err)
	}
	defer func() { _ = st.Close() }()

	authenticator, err := auth.New(st, auth.Config{
		Mode:           cfg.mode,
		IngressSecret:  cfg.ingressSecret,
		AdminGroup:     cfg.adminGroup,
		ProvisionToken: cfg.provisionToken,
	})
	if err != nil {
		return fmt.Errorf("auth: %w", err)
	}

	api, err := httpapi.New(httpapi.Config{
		Store:                 st,
		Auth:                  authenticator,
		BaseURL:               cfg.baseURL,
		Version:               Version,
		CRXDir:                cfg.crxDir,
		ExtensionID:           cfg.extensionID,
		StoreExtensionID:      cfg.storeExtID,
		TrustedClientIPHeader: cfg.clientIPHdr,
	})
	if err != nil {
		return fmt.Errorf("httpapi: %w", err)
	}

	// A Redis that is down at boot is reported, not fatal. The readiness
	// probe keeps the pod out of the Service until it answers, and every
	// action route fails closed with store_unavailable meanwhile.
	bootCtx, cancelBoot := context.WithTimeout(context.Background(), 3*time.Second)
	storeOK := st.Ping(bootCtx) == nil
	cancelBoot()

	slog.Info("browser-bridge: starting",
		"version", Version,
		"authMode", string(cfg.mode),
		"baseURL", cfg.baseURL,
		"clientIPHeader", cfg.clientIPHdr,
		"protocol", wire.Version,
		"addr", cfg.addr,
		"adminAddr", cfg.adminAddr,
		"redis", cfg.redisAddr,
		"storeReachable", storeOK,
		"scripts", strings.Join(st.Scripts(), ","),
		"extensionId", cfg.extensionID,
		"storeExtensionId", cfg.storeExtID,
		"adminGroup", cfg.adminGroup)

	public := &http.Server{
		Addr:              cfg.addr,
		Handler:           api.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		// No WriteTimeout: the SSE stream is a long-lived response and a write
		// deadline would cut it at a fixed age. Per-handler deadlines are what
		// bound everything else.
		IdleTimeout: 120 * time.Second,
	}
	admin := &http.Server{
		Addr:              cfg.adminAddr,
		Handler:           api.AdminHandler(),
		ReadHeaderTimeout: 5 * time.Second,
		WriteTimeout:      10 * time.Second,
	}

	errc := make(chan error, 2)
	go func() { errc <- serve("public", public) }()
	go func() { errc <- serve("admin", admin) }()

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	if cfg.mode == auth.ModeToken {
		slog.Info("browser-bridge: token mode, no web UI and no /crx routes", "owner", cfg.owner)
		go registerOwnerToken(ctx, st, cfg.owner, cfg.ownerToken)
	}

	select {
	case err := <-errc:
		return err
	case <-ctx.Done():
		slog.Info("browser-bridge: shutting down")
	}

	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_ = admin.Shutdown(shutdownCtx)
	return public.Shutdown(shutdownCtx)
}

// parseConfig reads the flags and the environment, applies the defaults that
// depend on the auth mode, and refuses a start that would run unsafe.
func parseConfig(fs *flag.FlagSet, args []string, getenv func(string) string) (config, error) {
	env := func(key, fallback string) string {
		if v := strings.TrimSpace(getenv(key)); v != "" {
			return v
		}
		return fallback
	}
	cfg := config{}
	fs.StringVar(&cfg.authMode, "auth-mode", env("BB_AUTH_MODE", string(auth.ModeAuthentik)), "authentik (forward-auth headers and the web UI) or token (bearers only, no web UI)")
	fs.StringVar(&cfg.addr, "addr", env("BB_ADDR", ":8080"), "public listener address")
	fs.StringVar(&cfg.adminAddr, "admin-addr", env("BB_ADMIN_ADDR", ":8081"), "probe listener address, never exposed through the ingress")
	fs.StringVar(&cfg.redisAddr, "redis", env("BB_REDIS_ADDR", "redis:6379"), "Redis address")
	fs.StringVar(&cfg.redisUsername, "redis-username", env("BB_REDIS_USERNAME", ""), "Redis ACL user; empty logs in as default")
	fs.StringVar(&cfg.baseURL, "base-url", env("BB_BASE_URL", ""), "public origin; required in token mode, "+defaultBaseURL+" in authentik mode")
	fs.StringVar(&cfg.crxDir, "crx-dir", env("BB_CRX_DIR", "/srv/crx"), "directory holding the packed extension and the installer")
	fs.StringVar(&cfg.extensionID, "extension-id", env("BB_EXTENSION_ID", defaultExtensionID), "the pinned Chrome extension id")
	fs.StringVar(&cfg.storeExtID, "store-extension-id", env("BB_STORE_EXTENSION_ID", defaultStoreExtensionID), "the id the Chrome Web Store gave its copy")
	fs.StringVar(&cfg.adminGroup, "admin-group", env("BB_ADMIN_GROUP", "Home Server Admins"), "Authentik group that may provision CLI tokens")
	fs.StringVar(&cfg.clientIPHdr, "client-ip-header", env("BB_CLIENT_IP_HEADER", ""), "header carrying the real client address; CF-Connecting-IP in authentik mode, the socket address in token mode")
	fs.StringVar(&cfg.owner, "owner", env("BB_OWNER", defaultOwner), "token mode: the owner BB_OWNER_TOKEN belongs to")
	if err := fs.Parse(args); err != nil {
		return config{}, err
	}

	// Secrets come from the environment, never a flag, so they do not land in
	// a process listing.
	cfg.redisPassword = getenv("BB_REDIS_PASSWORD")
	cfg.ingressSecret = getenv("BB_INGRESS_SECRET")
	cfg.provisionToken = getenv("BB_PROVISION_TOKEN")
	cfg.ownerToken = getenv("BB_OWNER_TOKEN")

	mode, err := auth.ParseMode(cfg.authMode)
	if err != nil {
		return config{}, err
	}
	cfg.mode = mode

	switch mode {
	case auth.ModeAuthentik:
		if cfg.ingressSecret == "" {
			return config{}, errors.New("BB_INGRESS_SECRET is required, see docs/protocol.md section 2.1: without it a pod inside the cluster could reach a UI route with a forged identity header")
		}
		if cfg.baseURL == "" {
			cfg.baseURL = defaultBaseURL
		}
		if cfg.clientIPHdr == "" {
			cfg.clientIPHdr = httpapi.DefaultClientIPHeader
		}
		// Token mode's owner means nothing here.
		cfg.ownerToken = ""
	case auth.ModeToken:
		// No ingress path exists, so a secret would stand for nothing.
		cfg.ingressSecret = ""
		if cfg.baseURL == "" {
			return config{}, errors.New("BB_BASE_URL is required in token mode: it is the public origin of this server, the one the CLI and the extension are pointed at")
		}
		if !auth.ValidUsername(cfg.owner) {
			return config{}, fmt.Errorf("BB_OWNER %q is not a usable name: letters, digits, and . - _ @ +", cfg.owner)
		}
		if auth.IsGuest(cfg.owner) {
			return config{}, fmt.Errorf("BB_OWNER %q starts with %s, which names guests the provisioner can remove", cfg.owner, auth.GuestPrefix)
		}
		if len(cfg.ownerToken) < minOwnerTokenLen {
			return config{}, fmt.Errorf("BB_OWNER_TOKEN is required in token mode and must be at least %d characters, for example: openssl rand -hex 32", minOwnerTokenLen)
		}
	}
	if cfg.extensionID == "" {
		return config{}, errors.New("BB_EXTENSION_ID is required, it is the id the signing key derives and the installer pins")
	}
	return cfg, nil
}

// registerOwnerToken makes BB_OWNER_TOKEN the owner's CLI token. A Redis that
// is down at boot is not fatal anywhere else, so this retries until it lands
// or the server stops. Registering the same token again changes nothing.
func registerOwnerToken(ctx context.Context, st *store.Store, owner, token string) {
	delay := time.Second
	for {
		attemptCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		err := st.RegisterCLIToken(attemptCtx, owner, owner, token)
		cancel()
		if err == nil {
			slog.Info("browser-bridge: owner token registered", "owner", owner)
			return
		}
		slog.Warn("browser-bridge: could not register the owner token, retrying",
			"owner", owner, "err", err, "retryIn", delay.String())
		select {
		case <-ctx.Done():
			return
		case <-time.After(delay):
		}
		if delay < 30*time.Second {
			delay *= 2
		}
	}
}

func serve(name string, srv *http.Server) error {
	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		return fmt.Errorf("%s listener: %w", name, err)
	}
	return nil
}

// redisOptions logs in as cfg.redisUsername when it is set (a Redis ACL
// user), and as the default user otherwise.
func redisOptions(cfg config) *redis.Options {
	return &redis.Options{
		Addr:     cfg.redisAddr,
		Username: cfg.redisUsername,
		Password: cfg.redisPassword,
		DB:       cfg.redisDB,
	}
}
