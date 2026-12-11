# browser-bridge server

Go, one static binary, one replica. Server-rendered HTML plus SSE, no Node and
no framework. `docs/protocol.md` in this repo is the contract; this file covers
how the server is put together and how to run it.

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

Inside `server/httpapi` the lifecycle is four files. `stream.go` is the SSE
endpoint and the loop behind it, `hub.go` is the in-process registry of open
streams and waiting polls, `actions.go` is intake, the long poll, the cancel,
the kill switch and `GET /v1/status`, and `results.go` is results, blobs,
queue state and the activity mirror.

The web UI is four more. `pages.go` renders every page and holds the template
helpers, `templates/*.html` are the pages themselves, `uistream.go` is
`GET /v1/ui/stream` and the snapshot the dashboard renders from, and
`installer.go` generates the shell script behind `curl … /install | sh`.

Anything mounted later goes on the same router through `httpapi.Server.Mux()`
and reuses what is already wired through `Store()`, `Auth()` and `Blobs()`.
The scrub middleware is applied once, in `Handler()`, so it covers whatever is
added.

## The pages

`/` is the dashboard, `/settings` the browser registry, `/pair` the pair-code
fallback and `/enrol` the page the extension opens on install. All four need
the UI credential; only `/crx/*` and `/install` do not.

Each page is one `html/template` file embedded in the binary, one inline
`<style>` in `base.html` and one inline `<script>`. No build step, no npm, no
CDN, and a Content-Security-Policy that loads nothing from anywhere else.
Dark and light come from `prefers-color-scheme` over a dozen CSS variables.

The dashboard renders its first paint server side from the same
`uiSnapshot` the stream sends, then re-renders three regions from every later
frame. That means the browser list, the session list and the feed are built
twice, once in Go and once in JavaScript, and a change to one needs the other.
The alternative was a page that is blank without JavaScript and a template
test with nothing to assert.

Two things the screenshots caught that no test would have. A `.row` whose text
column had `flex-basis: auto` wrapped the Stop button onto its own line
instead of shrinking, on exactly the cards with the longest meta line. And the
answer a Stop gives lasted two seconds, until the next snapshot re-rendered
the card over it, so the note is now kept per browser for 30 seconds and
re-applied on each render.

`installer.go` generates the install script rather than shipping a file, so
the extension id and update URL in it are the ones this server publishes.
Every value interpolated into it sits inside single quotes in a shell, so the
generator validates all three and refuses rather than escaping. The Linux
branch of the generated script is exercised in `debian:bookworm-slim` as root,
as a non-root user with passwordless sudo, as a non-root user with no sudo at
all, and with no Chrome installed. The macOS branch is not exercised anywhere,
because no Mac was available; its CRX-unpacking arithmetic was checked against
a real CRX3 layout.

## The two rules the code is shaped around

**Never compare-and-set on serialised JSON.** Every mutable record carries an
integer `ver`. A Lua script reads it, compares it against the version the
caller last saw, and writes only on a match. A compare-and-set against a
serialised JSON string is correct only while every encoder round trip is
byte-identical, and the moment one is not, every write conflicts, every retry
conflicts, and the system spins at full speed reporting nothing. Section 8.2 of
the protocol has the long version. Two tests hold the line:
`TestConcurrentWritersProduceExactlyOneWinner` and
`TestReencodingWithADifferentKeyOrderIsNotAConflict`.

**Fail closed on identity.** `auth.Scrub` deletes every `X-Authentik-*` header
unless the request carries the shared secret Traefik injects, and it runs
outermost on every route including the ones that read no identity. `RequireUI`
then needs both that secret and a username. A live measurement could not confirm that Traefik's strip middleware
removes a forged header on the unauthenticated routes, so the server does not
lean on it. In authentik mode a server started with no `BB_INGRESS_SECRET`
refuses to boot. Token mode has no ingress, so Scrub deletes those headers
on every request and no UI route exists.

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

## Token provisioning, and the Vault path shape

The provisioner is the infra batch's work. This is the contract it writes
against.

One token per OS user. Minting a second for the same user retires the first, so
a re-provision cannot leave two live credentials.

```
POST /v1/admin/tokens          {"osUser": "dave", "authentikUser": "dave"}
  -> 201 {"token": "bbt_...", "osUser": "dave"}
DELETE /v1/admin/tokens/dave    -> 200 {"ok": true}
```

Both need the UI credential plus the `Home Server Admins` group. The token is
returned once. The server stores `sha256(token)` and nothing else, so a lost
token is re-minted rather than recovered.

Guests, people with no account in our Authentik, get a token the same way on
the provisioner's route, under the name `guest-<name>`, and are taken back on
another provisioner route:

```
POST   /v1/provision/tokens        {"osUser": "guest-alex", "authentikUser": "guest-alex"}
DELETE /v1/provision/guests/guest-alex  -> 200 {"ok": true, "browsersRevoked": 1}
```

The delete revokes every browser the guest owns, drops their pair codes and
their token, then revokes any browser enrolled in between. It refuses a name
without the `guest-` prefix, and no Authentik identity under that prefix can
sign in to the web UI. `homelab browser bridge invite` and `uninvite` drive
these two routes, with the token kept in Vault at
`secret/browser-bridge/guests/<name>`.

Vault paths, matching how the rest of the homelab lays out a service's
secrets:

| path | field | who reads it |
|---|---|---|
| `secret/browser-bridge` | `ingress_secret` | the server, as `BB_INGRESS_SECRET`; the same value goes into the Traefik `customRequestHeaders` middleware |
| `secret/redis/users` | `browser-bridge` | the server, as `BB_REDIS_PASSWORD`, with `BB_REDIS_USERNAME=browser-bridge`: the shared Redis's ACL user for this namespace, kept by infra `stacks/redis` |
| `secret/browser-bridge/tokens/<osUser>` | `token` | the provisioner, which writes the file; kept so a re-run is idempotent and a user can be handed their token again |
| `secret/browser-bridge/tokens/<osUser>` | `authentik_user` | the provisioner, for the OS user to Authentik username mapping |
| `secret/browser-bridge/tokens/<osUser>` | `minted_at` | the provisioner, so a stale token is visible |

The provisioner's loop lives in `infra/scripts/t3-provision-users.sh`, step
5d-quater, and runs per user in `roster.yaml`: read
`secret/browser-bridge/tokens`; if that user's token is absent, call
`POST /v1/provision/tokens` and write the result back to Vault; then write
`~/.config/browser-bridge/token` at mode 0600 owned by that user. The client
refuses a token file any other user can read, so the mode is not optional.

The route it calls is `/v1/provision/tokens`, not `/v1/admin/tokens`. The
admin one sits behind Authentik forward-auth and the outpost answers a
request with no SSO cookie with a 302 to a login page, which a shell script
cannot follow. The provisioning route is on the machine router instead and
takes one bearer, `BB_PROVISION_TOKEN`, read from Vault through the same
ExternalSecret as the ingress secret. A server started without it answers the
route `admin_required` rather than accepting an empty bearer, and a token
under 32 characters is a boot failure, because this one mints a credential
for any user on the roster.

The Vault copy matters: the server returns a token once and never again, so
without it a rebuilt devvm would mint a second token per user and leave the
first live in Redis forever. The file is the contract on the box, and the
provisioner never mints over one that is already there.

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

**Every action goes out through one delivery pass**, which reads the active
index, claims what has never been sent and resends what has no result yet.
The reconnect replay is the same pass, so the two cannot drift apart.
`deliverable` is the one place that decides whether an action may be written
to the stream. Approval is automatic, so it is true for `queued` and
`running`. If an approval gate is ever added it is a state transition and not
a new code path: a pending action is simply never written, which puts the
enforcement on the server rather than on the extension's good behaviour.

**Zombie expiry never extends a record.** Past `createdAt + timeoutMs + 30s`
the sweep writes `state: expired` and a result carrying `expired`, both with
`PEXPIREAT` at the action's own absolute deadline. An action with no
`createdAt` has a cutoff of zero and is expired on sight. A poll also sweeps
when it finds an action past its cutoff, because a browser with no stream open
has nothing else running the sweep for it.

**The id line is `<epoch>.<seq>` with an epoch per stream**, allocated from
`serverStartMs * 1000 + n`. The protocol calls it server-start-scoped and one
per stream is a refinement of that: it makes a returned `Last-Event-ID` name
the exact stream that wrote it, which is what lets the settings frame be
skipped on reconnect without guessing whose seq numbering it came from. The
value stays under 2^53 so a client that parses it as a JavaScript number does
not lose the low digits.

## Two things the schema did not cover

`bb:tokenuser:<osUser>` is not in protocol section 8.1. It holds the current
token's hash, because `DELETE /v1/admin/tokens/{osUser}` has no other way to
find the record, and because a re-provision has to retire the old token.

`bb:res:<actionId>` carries two fields section 8.1 does not list. `fingerprint`
is the sha256 the protocol's own L3 description compares to tell an idempotent
retry from a genuinely different second result. `stoppedFirst` marks a result
that arrived after the kill switch had already cancelled its action, which
section 3.3 says to record rather than reject.

`bb:browser:<browserId>` carries two more. `settingsVer` counts settings
changes on their own, because the record's `ver` also moves on every liveness
heartbeat and the SSE settings frame needs a number that climbs only when the
settings do. `resumedEpoch` is the stop epoch the extension has come back for,
so `stopped` means "a stop was pulled and the browser has not reconnected"
rather than "a stop was pulled once"; an extension does not reconnect after a
local stop until the human resumes, which is what makes the reconnect the
right signal.

Three Lua scripts sit outside the protocol's L1 to L9 for the same kind of
reason. `mark_resumed` reads the stop epoch and writes it back as
`resumedEpoch` in one script, so a stop landing between the read and the write
is not swallowed. `mark_delivered` stamps the first read of a finished action;
it cannot be an `HSETNX` because `complete_action` writes `deliveredAt` as
zero, and it must not recreate a result that has just expired, which a bare
`HSET` would. `rate_limit` is the fixed window counter the `/crx` and redeem
routes use.

## Three calls where the protocol left a choice

`GET /v1/stream` rather than `/api/stream`: every versioned route lives under
`/v1/`, per protocol section 1, and section 3.3 names this one `/v1/stream`.

`startedAt` on a finished action is the moment the server sent it on the
stream, not the moment the extension began. The result hash in section 8.1 has
no field for the extension's own value, and the time an action spent waiting
for the browser is the number a person asks about. The extension still sends
`startedAt` and the server accepts it; how long the work itself took is in the
activity entry's `durationMs`.

`X-BB-Extension-Version` is optional on `GET /v1/stream`, and is how the
enrolment record learns which build is running. `GET /v1/browsers` reports it
as `extensionVersion`, and nothing else on the wire carries it.
