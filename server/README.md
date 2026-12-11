# browser-bridge server

Go, one static binary, one replica. Server-rendered HTML plus SSE, no Node and
no framework. `docs/protocol.md` is the contract; this file covers how the
server is built and run.

![Clients: the CLI, the extension and the provisioner call the /v1 API with their own credentials; a web browser reaches the web pages through Traefik and Authentik, which add X-BB-Ingress. Inside the public listener: the /v1 API, the hub of open streams and polls, in-memory blobs, the web pages and /crx. Redis holds state behind Lua scripts with version checks. Probes are on :8081.](../docs/diagrams/server.svg)

## Packages

| package | holds |
|---|---|
| `server/store` | every Redis key in protocol section 8, and every conditional write as a Lua script |
| `server/auth` | the four credential kinds, the header scrub, and the middlewares |
| `server/httpx` | one JSON writer, one error writer, the store-error to HTTP-status mapping |
| `server/httpapi` | enrolment, the browser registry, token provisioning, the `/crx` artifacts, the probes, the whole action lifecycle, and the four web pages |
| `server/sse` | writing server-sent events: one frame, one event name, one flush |
| `server/blobs` | the large result payloads, in this process's memory |
| `server/cmd/browser-bridge-server` | the two listeners and the flags |

In `server/httpapi`, `stream.go` is the SSE endpoint, `hub.go` the registry of
open streams and waiting polls, `actions.go` intake, long poll, cancel, the
kill switch and status, and `results.go` results, blobs and the activity
mirror. The web UI is `pages.go`, `templates/*.html`, `uistream.go` and
`installer.go`. Mount new routes through `httpapi.Server.Mux()`; the scrub
middleware in `Handler()` covers them.

## The pages

`/` is the dashboard, `/settings` the browser registry, `/pair` the pair-code
fallback and `/enrol` the page the extension opens on install. All four need
the UI credential and exist only in authentik mode; `/crx/*` and `/install`
need none. Each page is one embedded `html/template` with inline style and
script, and a Content-Security-Policy that loads nothing from elsewhere.

The dashboard renders its first paint in Go from the same `uiSnapshot` the
stream sends, then re-renders from each frame in JavaScript. A change to one
renderer needs the same change in the other.

`installer.go` generates the install script, so its extension id and update
URL are the ones this server publishes. It validates every interpolated value
and refuses rather than escaping. The Linux branch is tested in
`debian:bookworm-slim`; the macOS branch is not tested on a Mac.

## The two rules the code is shaped around

**Never compare-and-set on serialised JSON.** Every mutable record carries an
integer `ver`, which a Lua script compares before it writes. A compare against
a JSON string fails forever once one encoder round trip changes the bytes.
Protocol section 8.2 has the details;
`TestConcurrentWritersProduceExactlyOneWinner` and
`TestReencodingWithADifferentKeyOrderIsNotAConflict` hold the line.

**Fail closed on identity.** `auth.Scrub` runs outermost on every route and
deletes every `X-Authentik-*` header unless the request carries the secret
Traefik injects. `RequireUI` needs that secret and a username. In authentik
mode the server refuses to boot without `BB_INGRESS_SECRET`. Token mode
deletes those headers on every request and has no UI route.

## Running it

```sh
go build -ldflags "-X main.Version=v0.1.0" -o bb-server ./server/cmd/browser-bridge-server
BB_INGRESS_SECRET=... ./bb-server \
  -redis redis:6379 -crx-dir /srv/crx -base-url https://browser-bridge.viktorbarzin.me
```

Self-hosted, with no Authentik: `docs/self-host.md`, or

```sh
BB_AUTH_MODE=token BB_OWNER_TOKEN="$(browser-bridge server-token)" \
  BB_BASE_URL=https://bb.example.com ./bb-server -redis 127.0.0.1:6379
```

| variable or flag | default | what it is |
|---|---|---|
| `-auth-mode` / `BB_AUTH_MODE` | `authentik` | `authentik` trusts Authentik forward-auth behind the ingress secret; `token` has no web UI and one owner, protocol section 2.2 |
| `-owner` / `BB_OWNER` | `owner` | token mode: the owner's name. Must not start with `guest-` |
| `BB_OWNER_TOKEN` | none, required in token mode | token mode: the owner's CLI token, at least 32 characters, env only. Registered at boot; a new value retires the old one |
| `BB_INGRESS_SECRET` | none, required in authentik mode | the shared secret Traefik injects as `X-BB-Ingress`, at least 16 characters. Token mode ignores it |
| `BB_EXTENSION_ID` | `hleocpbgnegeofflmfijfanenkmcndai` | the extension id the signing key derives, pinned in the managed policy. A fork signed with its own key sets its own |
| `BB_STORE_EXTENSION_ID` | `ieemnanbkklejolafdipiagoldakinkb` | the id the Chrome Web Store gave its copy of the extension. Enrolment accepts it beside `BB_EXTENSION_ID`, because the store signs its copy with its own key. When set, the install cards on the dashboard and settings pages also link the store listing |
| `BB_REDIS_PASSWORD` | empty | read from the environment, never a flag, so it stays out of a process listing |
| `-addr` / `BB_ADDR` | `:8080` | the public listener |
| `-admin-addr` / `BB_ADMIN_ADDR` | `:8081` | the probe listener, never exposed through the ingress |
| `-redis` / `BB_REDIS_ADDR` | `redis:6379` | |
| `-redis-username` / `BB_REDIS_USERNAME` | empty | the Redis ACL user; empty logs in as `default`, which is what a Redis with only `requirepass` expects |
| `-base-url` / `BB_BASE_URL` | `https://browser-bridge.viktorbarzin.me`; required in token mode | the public origin, used to build the CRX URL in the update manifest |
| `-crx-dir` / `BB_CRX_DIR` | `/srv/crx` | holds `browser_bridge.crx`, `install.sh`, and optionally `update.xml` |
| `-admin-group` / `BB_ADMIN_GROUP` | `Home Server Admins` | the Authentik group that may provision CLI tokens |
| `-client-ip-header` / `BB_CLIENT_IP_HEADER` | `CF-Connecting-IP` in authentik mode, none in token mode | what the rate limiter keys on. With none set, the socket address. Set it in token mode only behind a proxy that overwrites the header |

`update.xml` is generated from `BB_EXTENSION_ID`, the build version and
`-base-url`, so one `vX.Y.Z` tag drives the image, the CRX and the manifest
together. A file of that name in `-crx-dir` wins if one is there.

## Probes

`/healthz`, `/readyz` and `/api/health` are on the admin listener only. Liveness
is about the process and stays up while Redis is down, because restarting the
pod would not bring Redis back. Readiness pings Redis and fails closed, so the
pod leaves the Service until the store answers. Keeping them off the public
listener is what holds the public unauthenticated route count at the four
static `/crx` paths.

## Token provisioning

One token per OS user; minting a second retires the first. The server stores
`sha256(token)` only, so a lost token is minted again, never recovered.

| Route | Credential | Use |
|---|---|---|
| `POST /v1/admin/tokens`, `DELETE /v1/admin/tokens/{osUser}` | UI + `Home Server Admins` | a human at the web UI |
| `POST /v1/provision/tokens` | `BB_PROVISION_TOKEN` bearer | the devvm provisioner, and guest invites |
| `DELETE /v1/provision/guests/guest-<name>` | `BB_PROVISION_TOKEN` bearer | removes a guest: browsers, pair codes, token |

The provisioner uses the bearer route because the admin route sits behind
Authentik, which answers a script with a login redirect. The bearer must be at
least 32 characters; a server without it answers `admin_required`. Guests are
owners named `guest-<name>`, and no Authentik identity under that prefix can
sign in.

| Vault path | Field | Reader |
|---|---|---|
| `secret/browser-bridge` | `ingress_secret`, `provision_token` | the server, as `BB_INGRESS_SECRET` and `BB_PROVISION_TOKEN` |
| `secret/redis/users` | `browser-bridge` | the server, as `BB_REDIS_PASSWORD` |
| `secret/browser-bridge/tokens` | one key per OS user | `infra/scripts/t3-provision-users.sh`, which mints when absent and writes `~/.config/browser-bridge/token` at mode 0600 |
| `secret/browser-bridge/guests/<name>` | `token` | `homelab browser bridge invite` |

The Vault copy matters: the server returns a token once, so without it a
rebuilt devvm would mint a second token and leave the first live.

## Tests

```sh
go test ./server/...                                     # offline, miniredis
BB_TEST_REDIS=127.0.0.1:6379 go test ./server/store/ -run Integration
```

The offline suite runs against miniredis, which speaks the Lua we need
including `cjson`, so it needs no daemon and no image pull. The integration
file runs every script against a real Redis, which is where `cjson`,
`PEXPIREAT`, `PTTL` and `ZRANGE` behave for real. It skips when
`BB_TEST_REDIS` is unset. It namespaces its own keys and cleans up, so it is
safe against an instance a server is already using.

## The action stream

One replica, because two would each hold their own streams and their own
blobs. Everything the hub holds is process local and disposable: Redis has the
authoritative answers, and losing the hub on a restart costs the latency of
one resend tick, nothing else.

Four timers run while a stream is open and each of them is load bearing.

| timer | interval | what breaks without it |
|---|---|---|
| heartbeat | 15s | the extension cannot tell a dead stream from an idle one, and the response falls out of Cloudflare's idle window |
| liveness refresh | 30s, 90s TTL | the browser stops counting as connected and intake answers `no_browser_live` |
| sweep | 10s | an action past its cutoff is replayed to a reconnecting extension, which re-executes a stale navigation |
| resend | 5s | an action whose result upload died is never retried until the next reconnect |

`StreamTimings` in the `Config` turns all four down for a test; the zero value
is the table above.

**One delivery pass.** It claims what was never sent and resends what has no
result. The reconnect replay is the same pass. `deliverable` alone decides
whether an action may go on the stream; an approval gate, if ever added, is a
state that is never deliverable.

**Zombie expiry never extends a record.** Past `createdAt + timeoutMs + 30s`
the sweep writes `expired` with `PEXPIREAT` at the action's own deadline. A
poll sweeps too, for a browser with no stream open.

**The event id is `<epoch>.<seq>`, one epoch per stream**, from
`serverStartMs * 1000 + n`. A returned `Last-Event-ID` names the exact stream,
which lets a reconnect skip the settings frame. It stays under 2^53 for
JavaScript.

## Beyond protocol section 8.1

| Key or script | Extra | Why |
|---|---|---|
| `bb:tokenuser:<osUser>` | the current token's hash | revoke by user, and retire the old token on re-provision |
| `bb:res:<actionId>` | `fingerprint`, `stoppedFirst` | tell an idempotent retry from a second result; mark a result that arrived after a stop |
| `bb:browser:<browserId>` | `settingsVer`, `resumedEpoch` | a counter that moves only on settings changes; the stop epoch the extension came back for |
| `mark_resumed`, `mark_delivered`, `rate_limit` | Lua scripts | atomic resume, first-read stamp without recreating an expired result, the `/crx` and redeem rate limit |

## Where the protocol left a choice

- `GET /v1/stream`, under `/v1/` like every versioned route.
- `startedAt` on a finished action is when the server sent it, because the
  wait for the browser is what people ask about. The work's own duration is
  the activity entry's `durationMs`.
- `X-BB-Extension-Version` on `GET /v1/stream` is optional. `GET /v1/browsers`
  reports it as `extensionVersion`.
