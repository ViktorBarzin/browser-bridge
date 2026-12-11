# browser-bridge wire protocol, v1

This is the contract between the three parts of browser-bridge. The server, the
extension and the CLI are written independently and must interoperate against
this document alone.

- Server: Go, single static binary, one replica, in either of two auth modes
  (section 2.2).
- Extension: MV3 Chrome extension in the human's own Chrome.
- CLI: `browser-bridge <cmd>`, built from `cmd/browser-bridge` on the `cli`
  and `client` packages in this repo. The homelab's `homelab browser bridge
  <cmd>` is a wrapper over the same `cli` package.

The point of the system is the human's real logged-in Chrome. The agent can see
and drive every open tab, not only the tabs it opened. There is no approval gate
and no denylist. Visibility and the kill switch are what stand in for approval,
so both are part of this protocol rather than a presentation detail.

When the human's session is not needed, a headless browser that no human
watches is the better tool.

## 1. Conventions

**Protocol version.** Every HTTP route lives under `/v1/`. Every SSE frame
carries `"v": 1`. A party that receives a `v` it does not know reports
`protocol_mismatch` and stops, rather than guessing at the payload.

**JSON.** All request and response bodies are JSON objects with lowerCamelCase
field names. Unknown fields are ignored on read. Absent optional fields and
`null` mean the same thing. Times are integer milliseconds since the Unix epoch,
named `...At`. Durations are integer milliseconds, named `...Ms`.

**Identifiers.** Every id carries a two or three character prefix so a
misrouted id fails with a clear message instead of a 404.

| id | shape | bytes | minted by |
|---|---|---|---|
| browserId | `b_` + 22 chars base64url | 16 random | server, at enrolment |
| browserKey | 43 chars base64url, no prefix | 32 random | server, at enrolment, returned once |
| sessionId | `s_` + 22 chars base64url | 16 random | server, on first action from a CLI token |
| actionId | `a_` + 22 chars base64url | 16 random | server, at enqueue |
| blobId | `bl_` + 22 chars base64url | 16 random | server, at upload |
| tab handle | `t_` + 8 chars, alphabet `23456789abcdefghjkmnpqrstuvwxyz` | 40 bits | extension, first time it sees a tab |
| pair code | 6 chars, alphabet `23456789ABCDEFGHJKMNPQRSTUVWXYZ` | 31^6 | server, on `POST /v1/pair` |

The pair-code and tab-handle alphabets drop the characters people misread
(`0`, `O`, `1`, `I`, `l`). The tab handle is lowercase because an agent types it
into a shell; the pair code is uppercase because a human reads it off a screen.

**Secret storage.** The server never stores `browserKey` or a CLI token. It
stores `sha256(id + ":" + secret)` as lowercase hex, where the id is the salt.
Comparison is constant time.

**Errors.** Every non-2xx response has the body:

```json
{ "error": { "code": "tab_closed", "message": "human readable", "hint": "what to do", "retryable": false } }
```

`code` is the machine-readable value from section 5 and is stable. `message` is
for a person. `hint` is optional and names the fix. `retryable` tells a client
whether the same request can be repeated unchanged.

## 2. Identity and authentication

This section describes authentik mode, the homelab deployment. Section 2.2
says what token mode changes.

Four credential kinds. Every route names exactly one, except `POST
/v1/control/stop`, which accepts two: the CLI's bearer and the extension's own
browser credential. A human's copy of that lever is a separate route,
`POST /v1/ui/control/stop`.

**Every route a human writes through lives under `/v1/ui`.** That is a
deployment fact as much as a naming one. Traefik routes by longest matching
prefix, and only the forward-auth router carries the prefixes that stamp
`X-BB-Ingress`, so a mutation parked outside `/v1/ui` reaches the server with
no identity on it and is refused. Keeping the human's routes under one prefix
the ingress lists makes the credential boundary and the path boundary the same
line.

| kind | carried as | who holds it | how the server resolves an owner |
|---|---|---|---|
| **CLI** | `Authorization: Bearer <token>` | each OS user on the devvm, a guest, or a token-mode owner, at `~/.config/browser-bridge/token`, mode 0600 | `bb:token:<sha256(token)>` gives the owner name |
| **BROWSER** | `X-BB-Browser: <browserId>` and `X-BB-Key: <browserKey>` | the extension | the enrolment record names the owner |
| **UI** | Authentik forward-auth headers, see below | a human in a browser at the web UI | the `X-authentik-username` header |
| **CODE** | a one-time pair code in the request body | a Chrome that cannot reach Authentik | the CLI token that minted the code |

Credentials go in headers, never in a query string. The extension uses
`fetch()` streaming rather than `EventSource` (see section 9), so the SSE
request can carry headers, which keeps `browserKey` out of access logs and out
of the Referer header.

### 2.1 The forward-auth rule

The UI credential is a header stamped by an authentication proxy, which means it
is only as good as the ingress in front of it. Three things must hold, and the
first one is already true.

1. **On the authenticated routes, Traefik deletes any inbound copy.** The
   forward-auth middleware lists `X-authentik-username`, `-uid`, `-email`,
   `-name`, `-groups`, `X-Auth-Fallback` and `Set-Cookie` in
   `authResponseHeaders`, and Traefik removes every listed header from the
   client request before copying the auth server's value. That was measured
   against the live homelab config.
   So an `auth = "required"` route needs no extra ordering work.
2. **The unauthenticated `/crx` routes need the strip middleware explicitly.**
   No forward-auth runs there, so nothing removes a client-supplied header.
   `traefik-strip-auth-headers@kubernetescrd` goes on that router, the plain
   variant rather than `strip-auth-headers-keep-fallback`, because on that
   route the header could only have come from the client. The `/crx` routes
   read no identity at all, and this closes the case where a future handler
   starts to.
3. **The server fails closed when the header is absent.** No default user, no
   fallback to the OS user, no "development mode" branch that trusts a query
   parameter. A UI route with no `X-authentik-username` answers `401
   no_credential`.

One hole remains that the ingress cannot close, because it is a path that does
not go through the ingress. Any pod in the cluster can reach the browser-bridge
Service directly, and a forged `X-authentik-username` on that path would be
believed. The server therefore also requires `X-BB-Ingress: <shared secret>` on
every UI route, injected by a Traefik `headers.customRequestHeaders` middleware
and read by the server from its own Vault-backed secret. Both the username
header and the shared secret must be present and the secret must match, or the
route answers `401 no_credential`. CLI and BROWSER routes do not need it,
because their own credentials are already bearer-grade and are checked against
a stored hash.

**Ownership.** Every object belongs to exactly one Authentik username. A
credential that resolves to user A may not read or write an object owned by user
B, and the answer is `403 not_owner` rather than `404`, because the caller is
authenticated and hiding existence buys nothing here. Pair-code redemption is
the one place where ownership is transferred, and it transfers from the
authenticated side: the browser that redeems a code inherits the owner of the
CLI token that minted it.

### 2.2 Token mode and guests

`BB_AUTH_MODE=token` runs the server with no identity proxy, for a person who
hosts their own. What changes:

| | authentik mode | token mode |
|---|---|---|
| human identity | forward-auth headers plus `X-BB-Ingress` | none: every `X-Authentik-*` header is deleted on every request |
| owner of the CLI token | the provisioner or an admin mints one per OS user | one owner, `BB_OWNER` (default `owner`), whose token is `BB_OWNER_TOKEN`, registered at boot |
| web UI, `/enrol`, `/pair`, `/v1/ui/*`, `/v1/admin/*` | served | not registered, protocol 404 |
| `/crx/*`, `/install` | served | not registered: token-mode users install the Chrome Web Store copy |
| how a Chrome gets a credential | `/enrol` under Authentik, or a pair code | a pair code, section 15.1 |
| rate-limit client address | `CF-Connecting-IP` unless configured | the socket address unless configured |

Changing `BB_OWNER_TOKEN` and restarting retires the old token. Registering
the same token again changes nothing.

**Guests** are people without an account in the homelab's Authentik who use
the homelab server. The provisioner mints each one a CLI token through
`POST /v1/provision/tokens` with `osUser` and `authentikUser` both set to
`guest-<name>`, so the guest owns everything under that name. A guest pairs a
Chrome with a pair code and manages it with the bearer routes in section 3.2.
`DELETE /v1/provision/guests/{name}` takes a guest back: it revokes every
browser that guest owns, deletes their pair codes and their token, then
revokes any browser enrolled in the meantime. It answers
`200 {"ok": true, "browsersRevoked": N}` and refuses a name that does not
start with `guest-`. In authentik mode a UI identity whose name starts with
`guest-` gets `401 no_credential`, so no Authentik account can share a guest's
browsers.

## 3. HTTP routes

Base URL: the server's own, `BB_BASE_URL`. The homelab one is
`https://browser-bridge.viktorbarzin.me`. All bodies are JSON unless
stated. `Content-Type: application/json` is required on every request with a
body.

### 3.1 No credential

Authentik mode only. These routes answer without any credential. They serve static, public
content and carry no user data. They live behind a Cloudflare bot and WAF skip,
because Chrome's extension updater carries no cookie and cannot do OIDC, and
behind their own rate limit of 30 requests per minute per IP.

| method | path | returns |
|---|---|---|
| GET | `/crx/update.xml` | Chrome update manifest, `application/xml`. Names the extension id, the current version and the CRX URL. |
| GET | `/crx/browser_bridge.crx` | the packed, signed extension, `application/x-chrome-extension`. `ETag` and `Cache-Control: public, max-age=300`. |
| GET | `/crx/install.sh` | the installer script, `text/x-shellscript`. Generated per request from this server's own extension id and base URL, so the pin it writes into the Chrome policy is never stale. A file of that name in `CRXDir` overrides the generated one. A server with no extension id yet answers `503` with a shell comment and `exit 1`, so `curl -fsSL … | sh` refuses rather than running a broken pin. |
| GET | `/install` | `302` to `/crx/install.sh`, so the documented one-liner stays short. `curl -fsSL` follows it. |

The brief called for exactly one unauthenticated path, `/crx/*`, and separately
for the install one-liner `curl -fsSL https://browser-bridge.viktorbarzin.me/install | sh`.
Those two cannot both hold literally, because `curl | sh` cannot carry an
Authentik session. The resolution above keeps the one-liner and keeps the
unauthenticated content to one static prefix plus a bare redirect into it. See
section 15 and the open questions.

**Health probes are not on this list.** The Kubernetes liveness and readiness
probes hit `/healthz` and `/readyz` on a **second listener**, port 8081, which
is never exposed through the ingress and is not routable from outside the
cluster. That keeps the public route count at four.

### 3.2 CLI credential

#### POST /v1/actions

Enqueue one action for a browser. This is the only route that creates work.

Request:

```json
{
  "browserId": "b_...",
  "type": "input.click",
  "params": { "selector": "#submit" },
  "tab": "t_4k2p9xqa",
  "timeoutMs": 60000,
  "idempotencyKey": "optional-caller-supplied-string"
}
```

- `browserId` is optional. Absent, the server uses the caller's default browser.
  Zero enrolled browsers gives `412 no_browser_live` with the enrolment hint;
  two or more with none marked default gives `409 no_default_browser`.
- `type` is an action type from section 14.
- `params` is the action's own payload, shaped per section 14. An unknown field
  gives `400 bad_request`, because a silently ignored flag is worse than a
  failed command.
- `tab` is optional and may name **any** tab handle in that browser, including
  one the human opened. Absent, the action targets the session's current tab,
  which is the last tab the session created or attached. No current tab and no
  `tab` gives `409 no_target_tab`.
- `timeoutMs` defaults per action type, 60000 where the type has no default.
  Range 1000 to 600000.
- `idempotencyKey` makes a retried POST return the original `actionId` instead of
  creating a second action. Scoped to the session, remembered for 10 minutes.

Response `201`:

```json
{ "actionId": "a_...", "sessionId": "s_...", "browserId": "b_...", "queueDepth": 2, "lane": "serial", "createdAt": 1758380000000, "expiresAt": 1758380060000 }
```

`lane` is `serial`, `offQueue` or `split`, copied from the table in section 14,
so the CLI can set an honest progress message. `expiresAt` is the zombie cutoff
from section 8, not the record TTL.

Errors: `401`, `403 not_owner`, `409 no_default_browser`, `409 no_target_tab`,
`409 queue_full`, `412 no_browser_live`, `423 stopped`, `429`, `503`.

#### GET /v1/actions/{actionId}

Read an action's state and, once it exists, its result. Supports long polling.

Query: `wait` in milliseconds, 0 to 30000, default 25000. The server holds the
request until the action reaches a terminal state or `wait` elapses, then
answers `200` either way. The CLI should not poll on a timer.

Response `200`, still running:

```json
{ "actionId": "a_...", "state": "running", "queuePosition": 0, "startedAt": 1758380000123 }
```

Response `200`, finished:

```json
{
  "actionId": "a_...",
  "state": "done",
  "ok": true,
  "result": { "text": "Sign in" },
  "blob": { "blobId": "bl_...", "bytes": 148213, "contentType": "image/png" },
  "tab": { "handle": "t_4k2p9xqa", "title": "Sign in", "origin": "https://example.com" },
  "startedAt": 1758380000123,
  "finishedAt": 1758380000456
}
```

Response `200`, failed:

```json
{ "actionId": "a_...", "state": "done", "ok": false,
  "error": { "code": "tab_closed", "message": "...", "hint": "...", "retryable": false } }
```

`state` is one of `queued`, `running`, `done`, `expired`, `cancelled`,
`stopped`. Only `done` carries `ok`. The first read of a finished action marks
it delivered, which is what lets the server drop it from the active index
promptly; later reads still return the same body until the TTL runs out.

Errors: `401`, `403 not_owner`, `404 no_action`.

#### DELETE /v1/actions/{actionId}

Cancel a queued action. A queued action becomes `cancelled` and is removed from
the active index. A running action cannot be recalled, so the response is `409
already_running` and the caller should wait or use the kill switch. Response
`200 {"state": "cancelled"}`.

#### POST /v1/control/stop

The kill switch on the machine router. Accepts the CLI credential or the
extension's own browser credential; a browser credential may stop only the
browser it names, whatever the body says. A signed-in human uses
`POST /v1/ui/control/stop`, which takes the same body and gives the same
response.

The extension is why this route takes a browser credential. The popup's Stop
tears the browser down locally first and with no round trip, then posts here.
Without that post a local stop only postpones the action: the server-side
queue keeps it, Resume replays it, and the click the human stopped happens
twenty seconds later.

Request: `{ "browserId": "b_..." }`, optional, defaults to the caller's default
browser.

Response `200`:

```json
{ "browserId": "b_...", "stopEpoch": 7, "cancelled": 3, "browserLive": true }
```

The server bumps the browser's stop epoch, cancels every queued and running
action for that browser with `stopped`, and emits a `control` frame. If the
browser is not live the epoch still bumps, and the extension honours it on its
next `ready` frame before executing anything. See section 13.

#### GET /v1/browsers

List the caller's enrolled browsers.

```json
{ "browsers": [
  { "browserId": "b_...", "label": "wizard-mbp Chrome", "default": true, "live": true,
    "lastSeenAt": 1758380000000, "enrolledAt": 1755780000000, "expiresAt": 1760972000000,
    "extensionVersion": "0.1.0", "queueDepth": 0, "stopEpoch": 7, "stopped": false }
] }
```

`live` reads the liveness key from section 8 and nothing else.

#### GET /v1/status

One call that answers "can I drive a browser right now".

```json
{ "server": { "version": "0.1.0", "protocol": 1, "storeOk": true },
  "user": "wizard",
  "browser": { "browserId": "b_...", "label": "...", "live": true, "stopped": false,
               "queueDepth": 0, "currentAction": null, "extensionVersion": "0.1.0" },
  "session": { "sessionId": "s_...", "expiresAt": 1758466400000, "currentTab": "t_4k2p9xqa" } }
```

`browser` is null when the caller has no enrolled browser. `storeOk` false means
Redis is unreachable, and every action route is answering `503`.

#### POST /v1/pair

Mint a pair code. Requires the CLI credential, so nobody can mint browser
credentials from the browser side.

Request: `{ "label": "work laptop" }`, optional.

Response `201`: `{ "code": "K7M2QX", "expiresAt": 1758380600000, "attemptsLeft": 5 }`

The code lives 10 minutes, redeems once, and burns after 5 failed redemption
attempts.

#### POST /v1/browsers/{browserId}/default

Mark one of the caller's browsers as the default. Response `200 {"ok": true}`.
Errors: `401`, `403 not_owner`, `404 no_browser`. The same as the UI route, for
a caller with no web UI.

#### DELETE /v1/browsers/{browserId}

Revoke one of the caller's browsers. Its stream is closed with `403 revoked`
and it has to pair again. Response `200 {"ok": true}`. Errors: `401`,
`403 not_owner`, `404 no_browser`.

#### GET /v1/blobs/{blobId}

Fetch a large result payload. Returns the raw bytes with the stored
`Content-Type` and `Content-Length`. The caller must own the session that owns
the action that produced the blob. A blob is dropped 60 seconds after its first
successful fetch, or at its 10 minute TTL, whichever comes first.

Errors: `401`, `403 not_owner`, `404 no_blob`.

#### GET /v1/activity

Read the live activity feed for a browser, newest first. This is the same feed
the popup shows, mirrored so the CLI and the web UI can read it.

Query: `browserId` optional, `limit` 1 to 50, default 20.

```json
{ "entries": [
  { "seq": 412, "at": 1758380000456, "kind": "action", "type": "input.click",
    "tab": "t_4k2p9xqa", "title": "Sign in to Example", "origin": "https://example.com",
    "path": "/login", "owner": "user", "sessionId": "s_...", "outcome": "ok" }
] }
```

See section 12 for the field meanings and for what is deliberately not recorded.

### 3.3 Browser credential

#### GET /v1/stream

The action stream. Full grammar in section 6.

Request headers: `X-BB-Browser`, `X-BB-Key`, `Accept: text/event-stream`, and
optionally `Last-Event-ID` and `X-BB-Extension-Version`. The version header is
how the enrolment record learns which build is running, which is what
`GET /v1/browsers` reports as `extensionVersion`; nothing else on the wire
carries it.

Response headers: `Content-Type: text/event-stream; charset=utf-8`,
`Cache-Control: no-cache, no-transform`, `Connection: keep-alive`,
`X-Accel-Buffering: no`.

The server refuses a second concurrent stream for the same browserId: the older
stream is closed with a `control` frame carrying `op: "superseded"` and the new
one takes over. Two live streams would double-deliver every action.

Errors before the stream opens: `401`, `403 revoked`, `404 no_browser`.

#### POST /v1/results

Post the result of one action.

```json
{ "actionId": "a_...", "ok": true, "result": { "text": "Sign in" },
  "blobId": "bl_...", "tab": { "handle": "t_...", "title": "...", "origin": "https://example.com" },
  "startedAt": 1758380000123, "finishedAt": 1758380000456 }
```

On failure, `ok` is false and `error` replaces `result`:

```json
{ "actionId": "a_...", "ok": false,
  "error": { "code": "tab_closed", "message": "...", "hint": "..." },
  "finishedAt": 1758380000456 }
```

Response `200 {"ok": true}`, or `200 {"ok": true, "duplicate": true}` when the
same result was already recorded, which makes a retry after a lost response
safe. A **different** result for an action already in a terminal state gives
`409 already_complete` and is discarded.

Refusing a result for an unapproved action with a 409 would be a server
backstop against a misbehaving extension. Under auto-approve that check has
nothing to guard, so there is none. What replaces it is the
stop epoch: a result whose action was cancelled by a stop is accepted, recorded
and marked `stopped`, so the human can see what ran before the stop landed.

Errors: `401`, `404 no_action`, `409 already_complete`, `410 expired`, `413`.

#### POST /v1/blobs

Upload a large result payload out of band. Never send bytes through SSE and
never put them in Redis.

Request: raw body, any `Content-Type`. `Content-Length` is **required**; a
request without it gets `411 length_required`, which is what stops a chunked
upload from sidestepping the size cap. Query parameter `actionId` binds the blob
to its action.

Caps: 16 MB per blob, 256 MB across all live blobs on the server. Over either
gives `413 too_large`.

Response `201`: `{ "blobId": "bl_...", "bytes": 148213, "expiresAt": 1758380600000 }`

Blobs live in the server process, in memory, not in Redis and not on disk. That
is a deliberate constraint and it pins the deployment to **one replica**.
Scaling out needs blobs moved to object storage first.

#### POST /v1/activity

Push a batch of activity entries. The extension batches every 2 seconds while
active, and flushes immediately on the first entry after an idle period.

```json
{ "entries": [ { "seq": 412, "at": 1758380000456, "kind": "action", "type": "input.click",
                 "tab": "t_...", "title": "...", "origin": "https://example.com", "path": "/login",
                 "owner": "user", "sessionId": "s_...", "outcome": "ok" } ] }
```

At most 50 entries per request. Response `200 {"accepted": 12}`. The extension's
own ring buffer stays authoritative; this mirror exists so the web UI has
something to show.

#### POST /v1/queue-state

Liveness and queue depth while the extension is busy. Sent every 10 seconds
while the queue is non-empty, and once on transition to empty.

```json
{ "queueDepth": 2, "offQueueCount": 1, "currentAction": "a_...", "attachedTabs": 3 }
```

Response `200 {"ok": true}`. The record has a 25 second TTL so it clears itself
when the extension stops reporting.

#### POST /v1/pair/redeem

Redeem a pair code. The **code is the credential** on this route: the request
carries no browser id and no key, because the browser does not have one yet.
This is not an unauthenticated route, and the code is treated as a bearer
secret.

Request: `{ "code": "K7M2QX", "extensionId": "abcdefghijklmnopabcdefghijklmnop", "label": "work laptop" }`

Response `201`: `{ "browserId": "b_...", "browserKey": "...", "owner": "wizard", "expiresAt": 1760972000000 }`

The new enrolment is owned by the Authentik user behind the CLI token that
minted the code. The code is deleted on success. A wrong code decrements the
attempt counter and gives `401 bad_code`; the sixth failure deletes the code.
Rate limit 10 requests per minute per IP.

### 3.4 UI credential

Authentik mode only. All of these also require `X-BB-Ingress`, per section 2.1.

| method | path | does |
|---|---|---|
| GET | `/` | dashboard: enrolled browsers, live activity feed, Stop button |
| GET | `/enrol` | enrolment page, section 15 |
| GET | `/settings` | enrolled browser list with last-seen and Revoke |
| GET | `/pair` | pair-code entry, the fallback in section 15.1 |
| POST | `/v1/enrol` | mint a browser credential for the signed-in user |
| GET | `/v1/ui/stream` | SSE for the web UI: browser list, agent sessions, activity feed, queue depth. Frames in section 6.2 |
| POST | `/v1/ui/browsers/{id}/default` | mark this browser as the caller's default |
| PATCH | `/v1/ui/browsers/{id}` | rename, or merge settings |
| DELETE | `/v1/ui/browsers/{id}` | revoke |
| POST | `/v1/ui/control/stop` | the kill switch, same body and response as the CLI route |
| POST | `/v1/admin/tokens` | provision a CLI token, requires the admin group |
| DELETE | `/v1/admin/tokens/{osUser}` | revoke a CLI token |

`/pair` and `/enrol` hand the browser credential to an extension over
`chrome.runtime.sendMessage`, so the id they send it to is the credential's
destination. Both accept only the id this server publishes, which is the id in
the policy the installer writes and the one the signing key derives; an
unpacked build shares it because the manifest pins the same public key. An
`?ext=` naming anything else is refused, because a link to
`/enrol?ext=<another extension id>` would otherwise render under the victim's
own name and one click would hand that extension a live credential. It
redeems through `POST /v1/pair/redeem` and hands the credential to the
extension the same way `/enrol` does. Section 15.1 has the caveat: a Chrome
that cannot reach Authentik cannot load this page either, so the extension
popup stays the surface for that case and this page covers a handshake that
started and did not finish.

`POST /v1/enrol` request: `{ "extensionId": "...", "nonce": "...", "label": "wizard-mbp Chrome" }`.
Response `201`: `{ "browserId": "b_...", "browserKey": "...", "expiresAt": ..., "default": true }`.
`default` is true when this is the user's first enrolled browser, which is what
lets an agent run immediately with no further human action.

`PATCH /v1/ui/browsers/{id}` takes a partial settings object and merges it field by
field under the version check from section 8, so two open settings tabs cannot
revert each other. Body: `{ "label": "...", "settings": { "cursorOverlay": true, "groupAgentTabs": true, "groupColor": "cyan", "idleDetachMs": 600000 } }`.

`POST /v1/admin/tokens` request: `{ "osUser": "dave", "authentikUser": "dave" }`.
Response `201`: `{ "token": "...", "osUser": "dave" }`. The token is returned
once and never again. The provisioner writes it to
`~/.config/browser-bridge/token` at mode 0600. Who calls this and when is the
infra agent's scope; the record shape is fixed here.

## 4. Sessions

An agent session is created lazily. The first `POST /v1/actions` from a CLI
token with no live session mints one and returns its `sessionId`. The session
carries the current tab, the tab group assigned to its created tabs, and the
24 hour expiry. A CLI can pin a session with `--session`, which matters only
when one OS user runs two agents against one browser at once.

Sessions expire 24 hours after creation, not after last use. An expired session
gives `401 session_expired` and the next action mints a fresh one, so in
practice the expiry is invisible unless an agent holds an attached tab across
it, in which case the extension detaches on the session's expiry.

Several sessions may share one browser. Each gets its own tab group for the tabs
it creates, coloured per session. They share one action queue in the extension,
described in section 10.

## 5. Error codes

Every code is stable and belongs to exactly one HTTP status. A client branches
on the code, never on the message.

| status | code | meaning | retryable |
|---|---|---|---|
| 400 | `bad_request` | malformed JSON, unknown field, value out of range | no |
| 400 | `bad_id` | an id with the wrong prefix or the wrong length | no |
| 401 | `no_credential` | no credential presented, or a UI route reached with no forward-auth header or no ingress secret | no |
| 401 | `bad_credential` | token, browser key or ingress secret did not match | no |
| 401 | `bad_code` | wrong pair code | yes, until attempts run out |
| 401 | `session_expired` | the agent session passed its 24 hour life | no, mint a new one |
| 403 | `not_owner` | the credential is valid but the object belongs to another user | no |
| 403 | `revoked` | the enrolment was revoked in the UI | no |
| 403 | `admin_required` | the caller is not in the admin group | no |
| 404 | `no_browser` | unknown or expired browserId | no |
| 404 | `no_action` | unknown actionId | no |
| 404 | `no_blob` | unknown, fetched or expired blobId | no |
| 409 | `no_default_browser` | two or more browsers enrolled and none marked default | no, pass `--browser` |
| 409 | `no_target_tab` | no `--tab` given and the session has no current tab | no |
| 409 | `queue_full` | more than 64 actions queued for one browser | yes, after a delay |
| 409 | `already_running` | tried to cancel an action already in flight | no |
| 409 | `already_complete` | a second, different result for a finished action | no |
| 409 | `version_conflict` | the record changed under a write, after 5 retries | yes |
| 410 | `expired` | the action passed its zombie cutoff before a result arrived | no |
| 411 | `length_required` | a blob upload with no `Content-Length` | no |
| 412 | `no_browser_live` | no extension stream is open for the target browser | yes, once Chrome is open |
| 413 | `too_large` | over the per-blob or total blob cap | no |
| 423 | `stopped` | the kill switch was pulled and the browser has not resumed | no, resume in the popup |
| 429 | `rate_limited` | over a route's rate limit; `Retry-After` is set | yes |
| 500 | `internal` | a server bug | yes |
| 503 | `store_unavailable` | Redis is unreachable, the server fails closed | yes |

### 5.1 Action error codes

These arrive inside a result body rather than as an HTTP status. The extension
produces them.

| code | meaning |
|---|---|
| `tab_unknown` | the handle is not known to this browser at all |
| `tab_closed` | the handle was known and the tab is gone, possibly closed mid-action by the human |
| `tab_held` | another agent session holds this tab |
| `tab_forbidden` | a `chrome://`, `chrome-extension://`, `devtools://` or Web Store page, where the debugger and script injection are blocked by Chrome |
| `tab_discarded` | the tab's renderer was discarded and the page has not reloaded yet |
| `attach_failed` | `chrome.debugger.attach` failed and the retained-attachment probe did not recover it |
| `selector_not_found` | the locator matched nothing, or could not be parsed |
| `navigation_failed` | the navigation returned a network error |
| `timeout` | the action ran past its `timeoutMs` inside the extension |
| `js_error` | an evaluated expression threw |
| `dialog_absent` | a dialog command ran with no dialog open |
| `stopped` | the kill switch landed while the action was in flight |
| `internal` | an extension bug |

### 5.2 The unpaired message

`412 no_browser_live` is the error an agent hits most, so its text is part of
the protocol. The CLI prints, on stderr, exit code 3:

```
No browser is connected for wizard.

Open Chrome on the machine you paired. The extension reconnects on its own
within about 30 seconds, then retry.

To pair a new Chrome, install the browser-bridge extension in it, then run:
  browser-bridge pair
and paste the link it prints into the extension.
```

The homelab wrapper prints its own program name in place of `browser-bridge`.

## 6. The SSE action stream

`GET /v1/stream`, browser credential, one stream per browserId.

Every frame has an explicit `event:` name and a JSON object in `data:`. The
extension dispatches on the event name alone. There is no unnamed default event,
and no frame is identified by which of its fields happen to be truthy. An
unknown event name is logged and ignored, which is what lets the server add a
frame type without breaking older extensions.

Every frame's data object carries `v` (the protocol version) and `seq` (a
monotonic counter per stream, starting at 1). Every frame also has an `id:`
line, described in section 7.

### 6.1 Frame types

#### event: ready

Sent once, immediately on open, before anything else. Flushes the response
headers.

```json
{ "v": 1, "seq": 1, "browserId": "b_...", "serverTime": 1758380000000,
  "serverVersion": "0.1.0", "heartbeatMs": 15000, "stopEpoch": 7,
  "replayCount": 2, "enrolmentExpiresAt": 1760972000000 }
```

The extension compares `stopEpoch` with the last epoch it honoured. A higher
value means a stop landed while it was offline, so it tears down before
executing anything. `replayCount` is how many actions from the active index
follow, which lets the extension log a meaningful reconnect line.

#### event: heartbeat

Every 15000 ms, whether or not anything else was sent. A named event rather
than an SSE comment, so the extension has one parsing path and can observe
liveness in its own logs.

```json
{ "v": 1, "seq": 42, "serverTime": 1758380015000, "queueDepth": 0 }
```

If the extension sees no frame of any kind for 45000 ms it treats the stream as
dead and reconnects. Three missed heartbeats, not one, because a laptop
suspending for a few seconds is normal.

#### event: action

One action to execute. The only frame that causes side effects.

```json
{ "v": 1, "seq": 43, "actionId": "a_...", "sessionId": "s_...", "type": "input.click",
  "params": { "selector": "#submit" }, "tab": "t_4k2p9xqa",
  "createdAt": 1758380000000, "timeoutMs": 60000, "expiresAt": 1758380090000,
  "lane": "serial", "replay": false, "agentLabel": "wizard@devvm" }
```

- `expiresAt` is the zombie cutoff computed by the server, given so the
  extension does not have to recompute it and the two cannot disagree.
- `lane` tells the extension which queue path to use. The extension still has
  its own table and treats a mismatch as authoritative on its side, because the
  lane is a property of what the extension does, not of what the server thinks.
- `replay` is true when this frame is a redelivery after a reconnect or a
  resend. The extension uses it only for logging; deduplication is by
  `actionId`.
- `agentLabel` is a short human-readable name for the originating session, shown
  in the popup feed and on the tab overlay.

#### event: cancel

Stop caring about an action that is no longer wanted.

```json
{ "v": 1, "seq": 44, "actionId": "a_...", "reason": "expired" }
```

`reason` is `expired`, `cancelled` or `stopped`. If the action has not started,
the extension drops it. If it is running, the extension aborts where it can and
posts a result with the matching error code. A cancel for an unknown actionId is
ignored silently, which is normal after a worker restart.

#### event: control

Out-of-band instructions. Never queued, handled the moment the frame is parsed,
even while the action queue is stuck. That is the whole point of the frame.

```json
{ "v": 1, "seq": 45, "op": "stop", "stopEpoch": 8 }
```

| op | extension does |
|---|---|
| `stop` | full local teardown, section 13. Does not reconnect until the human resumes. |
| `detachAll` | detach every debugger attachment and release every borrowed tab, but keep the stream |
| `superseded` | another stream took over this browserId; close this one and do not reconnect |
| `reloadSettings` | re-read settings from the next `settings` frame |

#### event: settings

The browser's settings, sent once after `ready` and again whenever they change.

```json
{ "v": 1, "seq": 2, "settings": { "cursorOverlay": true, "groupAgentTabs": true,
  "groupColor": "cyan", "idleDetachMs": 600000, "activityMirror": true },
  "label": "wizard-mbp Chrome", "version": 12 }
```

`version` is the browser record's `settingsVer` from section 8, which counts
settings changes on their own. The record's `ver` moves on every liveness
heartbeat as well, and this frame needs a number that climbs only when the
settings do. The extension ignores a settings frame whose `version` is not
greater than the one it already has, which makes a replayed frame harmless.

#### event: error

A server-side problem that did not kill the stream.

```json
{ "v": 1, "seq": 46, "code": "store_unavailable", "message": "..." }
```

The stream stays open. The extension surfaces this in the popup and keeps the
connection, because reconnecting will not fix Redis being down.

### 6.2 The dashboard stream

`GET /v1/ui/stream` is a second event stream with a different credential, a
different audience and a different frame set. The extension never opens it and
nothing in section 6.1 applies to it.

It polls Redis every 2 seconds and writes a `snapshot` frame only when the
state differs from the last one it sent, compared with the timestamp zeroed. An
idle dashboard therefore costs one `heartbeat` every 15 seconds and nothing
else. Frames carry no `id:` line, because there is nothing to resume: a
reconnect gets the current state, which is all the page wants.

| event | body |
|---|---|
| `snapshot` | `{ v, at, user, browsers[], sessions[], feed[] }` |
| `heartbeat` | `{ at }` |
| `error` | the section 5 error envelope. The stream stays open. |

`browsers[]` is the section 3.2 browser plus what the extension last reported
in `POST /v1/queue-state`: `extQueueDepth`, `offQueueCount`, `attachedTabs`,
`currentAction`. `queueDepth` remains the server's own count from the active
index, and `everConnected` is false for a browser that has been enrolled but
has never opened a stream.

`sessions[]` is one entry per live agent session:
`{ sessionId, browserId, browserLabel, browserLive, osUser, currentTab,
groupColor, createdAt, expiresAt, actions }`. `actions` counts the entries the
activity mirror holds for that session, so it is a recent count against a
50-entry cap rather than a total.

`feed[]` is up to 25 section 12 activity entries merged across the caller's
browsers, newest first, each carrying the `browserId` and `browserLabel` it
came from.

### 6.3 What the extension must not do

Do not infer a frame type from its fields. Do not treat a missing event name as
an action. Do not act on a frame whose `v` is unknown. Do not execute an action
whose `actionId` is already in the in-flight set, which lives in
`chrome.storage.local` and therefore survives a service-worker restart.

## 7. Reconnect and replay

### 7.1 We emit the id line and do not replay from it

Every frame carries an `id:` line of the form `<streamEpoch>.<seq>`, where
`streamEpoch` is a server-start-scoped integer. The extension sends the last one
back as `Last-Event-ID` on reconnect.

The server uses it for exactly two things: skipping a `settings` frame whose
version the extension already has, and writing a correlated log line. It does
**not** use it to decide which actions to replay.

The reason is that a replay buffer would be a second source of truth with its
own expiry, sitting next to one that already exists. The active index in Redis
is the authoritative list of work owed to this browser, the server re-reads it
on every reconnect, and the extension deduplicates by `actionId`. Adding an
event log to replay from would let the two disagree, and the disagreement would
show up as a duplicated navigation rather than as an error. The `id:` line is
there because it costs nothing and makes a transcript readable.

There is also a mechanical reason the automatic path would not work anyway. The
extension uses `fetch()` streaming rather than `EventSource`, because
`EventSource` is unreliable in an MV3 service worker, and `fetch()` gets none of
the browser's built-in `Last-Event-ID` handling. The header is sent by our code
or not at all.

### 7.2 What a reconnect replays

On a new stream for a browserId the server:

1. Refreshes the liveness key and the enrolment TTL.
2. Sends `ready` with the current stop epoch and the replay count.
3. Sends `settings`, unless `Last-Event-ID` proves the extension has the current
   version.
4. Runs the expiry sweep from section 7.3 over the active index.
5. Sends one `action` frame, with `replay: true`, for every action still in the
   active index, oldest first.
6. Sends `cancel` for every action the sweep just expired.

An action stays in the active index until a result lands, it expires, or a stop
clears it. So the failure mode the index guards against is the important one: an
extension that executed an action and then died before posting the result. On
reconnect the action is redelivered, the extension sees its `actionId` is not in
the in-flight set (the set died with the worker), and executes it again. That is
why zombie expiry exists, and why the expiry window is short.

While a stream is open, an action that has been sent but has no result is
**resent every 5000 ms**, with `replay: true`. A lost frame, or an extension
that dropped it during a teardown, then recovers without waiting for a
reconnect. The extension's `actionId` dedupe makes the resends free.

### 7.3 Zombie expiry, exactly

An action is a zombie past this cutoff:

```
cutoff = createdAt + timeoutMs + graceMs
graceMs = 30000
timeoutMs = the action's own timeout, or 60000 if absent
```

The server computes `expiresAt = cutoff` at enqueue time, stores it on the
record and sends it on the frame, so the two sides never disagree.

**An action with no `createdAt`, or with a `createdAt` that does not parse as a
positive integer, is treated as already expired.** Its cutoff is 0. It is never
replayed. A record without a creation time is a corrupted record, and the safe
reading of a corrupted navigate instruction is "do not perform it". The
alternative, replaying it for the record's full 24 hour life, is how an
extension reload turns into a navigation the human did not ask for, hours later.

When the sweep expires an action it writes `state: "expired"` and a result with
`error.code: "expired"`, removes the id from the active index, and emits a
`cancel` frame.

**The expiry write must not extend the record's TTL.** Every record carries an
absolute `deadlineAt`, written once at creation as `createdAt + 86400000`. Every
Lua script that touches a record sets its expiry with `PEXPIREAT key deadlineAt`,
never with `PEXPIRE key 86400000`. The rule is: absolute deadlines everywhere,
with exactly two deliberate exceptions, the enrolment record (30 days, refreshed
on every reconnect) and the liveness key (90 seconds, refreshed every 30).

Why this matters. A sweep runs on every reconnect and every 10 seconds on a
timer. If marking an action expired reset its TTL, an action would be rewritten
by each sweep and would live forever, it would keep reappearing in scans, and
the 24 hour storage bound would be a fiction. A bug of this shape is quiet: it
shows up as Redis memory growth weeks later, not as a failure.

## 8. Redis key schema

One Redis, key prefix `bb:`. No history and no audit log. Every key here is
either live state or a bounded, short-lived record.

v1 targets a single non-clustered Redis. Two of the scripts below touch keys
that would land in different slots under Redis Cluster, noted where they do.

### 8.1 Keys

| key | type | fields or value | TTL |
|---|---|---|---|
| `bb:token:<sha256hex>` | hash | `ver`, `owner`, `osUser`, `createdAt` | none, deleted on revoke |
| `bb:browser:<browserId>` | hash | `ver`, `owner`, `keyHash`, `label`, `settingsJson`, `settingsVer`, `extVersion`, `enrolledAt`, `lastSeenAt`, `stopEpoch`, `resumedEpoch`, `revokedAt` | 30 days, refreshed on reconnect |
| `bb:user:<owner>:browsers` | zset | member browserId, score `lastSeenAt` | 30 days, refreshed with the record |
| `bb:user:<owner>:default` | string | a browserId | 30 days |
| `bb:live:<browserId>` | string | the stream's own nonce | **90 seconds**, refreshed every 30 |
| `bb:queuestate:<browserId>` | hash | `queueDepth`, `offQueueCount`, `currentAction`, `attachedTabs`, `at` | 25 seconds |
| `bb:sess:<sessionId>` | hash | `ver`, `owner`, `browserId`, `osUser`, `currentTab`, `groupColor`, `createdAt`, `deadlineAt` | absolute, 24 hours from creation |
| `bb:user:<owner>:sessions` | zset | member sessionId, score `createdAt` | 24 hours |
| `bb:act:<actionId>` | hash | `ver`, `sessionId`, `browserId`, `owner`, `type`, `paramsJson`, `tab`, `lane`, `state`, `createdAt`, `timeoutMs`, `expiresAt`, `deadlineAt`, `startedAt`, `sentAt` | absolute, `deadlineAt` |
| `bb:index:<browserId>` | zset | member actionId, score `createdAt`. The active index. | 24 hours, extended to the newest member's deadline |
| `bb:res:<actionId>` | hash | `ver`, `ok`, `resultJson`, `errCode`, `errMsg`, `errHint`, `blobId`, `tabJson`, `finishedAt`, `deliveredAt`, `deadlineAt` | absolute, the action's `deadlineAt` |
| `bb:idem:<sessionId>:<key>` | string | an actionId | 10 minutes |
| `bb:pair:<code>` | hash | `ver`, `owner`, `label`, `attemptsLeft`, `createdAt` | 10 minutes |
| `bb:activity:<browserId>` | list | JSON entries, `LPUSH` then `LTRIM 0 49` | 1 hour |
| `bb:rate:<bucket>` | string | a counter | per limiter, 60 seconds |

Notes on three of them.

`bb:live:<browserId>` is the only thing that decides whether a browser is
"connected". Nothing else may be consulted for that, and in particular the
presence of the enrolment record must not be read as liveness. The value is the
stream's nonce so a stale stream can tell it has been superseded.

`bb:activity:<browserId>` is capped at 50 entries and 1 hour. It is a live feed
for the web UI, not history. The extension's own ring buffer of 200 entries in
`chrome.storage.local` is the one a human reads, and it never leaves the
machine.

`settingsJson` is stored as JSON inside a hash field, and nothing ever compares
that JSON against a previous copy. The version check is on the `ver` field
alone. `settingsVer` is a second counter, moved only by a settings merge, and
it is what the SSE settings frame carries.

`resumedEpoch` is the stop epoch the extension has come back for, written
whenever a stream opens. A browser counts as stopped while `stopEpoch` is
ahead of it, which is what makes `423 stopped` mean "a stop was pulled and the
browser has not reconnected" rather than "a stop was pulled once".

### 8.2 The version rule

Every mutable record carries an integer `ver`, starting at 1 and incremented by
one on every write. A conditional write reads `ver`, compares it against the
value the caller last saw, and writes only on a match. **No script ever compares
a serialised JSON string against a previous serialised JSON string.**

The failure this avoids is worth stating plainly, because the shape is easy to
reintroduce. Compare-and-set against serialised JSON is correct only if every
round trip through every encoder produces byte-identical output, including key
order and number formatting. Go's `encoding/json` sorts map keys, but a struct's
field order, an omitempty on a zero value, or a float that round-trips as
`1e+06` instead of `1000000` all break it. When it breaks, every write returns a
conflict and every retry returns a conflict, so the system spins at full speed
and reports nothing. An integer version cannot fail this way.

A caller retries a `version_conflict` up to 5 times with a 10 ms jittered
backoff, then returns `409 version_conflict` to its own caller. Five real
conflicts in a row means genuine contention, which is worth surfacing.

### 8.3 Lua scripts

Each is loaded with `SCRIPT LOAD` at boot and called with `EVALSHA`. Keys are
passed as `KEYS`, values as `ARGV`. Each returns a two element array
`{status, payload}` where `status` is `"ok"`, `"conflict"`, `"missing"`,
`"full"`, `"revoked"` or `"duplicate"`.

#### L1 enqueueAction

KEYS: `bb:sess:<sessionId>`, `bb:act:<actionId>`, `bb:index:<browserId>`,
`bb:browser:<browserId>`.
ARGV: `sessionVer`, `actionId`, `type`, `paramsJson`, `tab`, `lane`, `createdAt`,
`timeoutMs`, `expiresAt`, `deadlineAt`, `maxQueue` (64), `browserId`, `owner`.

Checks: the session hash exists and its `ver` equals `sessionVer`; the browser
hash exists, has no `revokedAt`, and its `owner` matches; the action key does
not already exist; `ZCARD` of the index is below `maxQueue`.

Writes, all in the one script: `HSET` the action record with `ver = 1` and
`state = "queued"`; `PEXPIREAT` the action at `deadlineAt`; `ZADD` the index;
`PEXPIREAT` the index at the greater of its current expiry and `deadlineAt`;
`HSET` the session's `currentTab` when `tab` is non-empty and `HINCRBY` its
`ver`.

Returns `{"ok", queueDepth}`.

Cluster note: this touches a session key and a browser key, which are tagged by
different ids. Under Redis Cluster it would need hash tags or a split.

#### L2 claimAction

KEYS: `bb:act:<actionId>`.
ARGV: `expectedVer`, `startedAt`, `sentAt`.

Checks `ver`. Writes `state = "running"`, `startedAt`, `sentAt`, `ver + 1`,
`PEXPIREAT deadlineAt`. Returns `{"ok", newVer}` or `{"conflict", currentVer}`.

#### L3 completeAction

KEYS: `bb:act:<actionId>`, `bb:res:<actionId>`, `bb:index:<browserId>`.
ARGV: `expectedVer`, `ok`, `resultJson`, `errCode`, `errMsg`, `errHint`,
`blobId`, `tabJson`, `finishedAt`, `resultFingerprint`.

Checks: the action exists; if `state` is already terminal, compare the stored
result fingerprint with `resultFingerprint` and return `{"duplicate", ...}` on a
match or `{"conflict", ...}` on a mismatch; otherwise check `ver` against
`expectedVer`.

Writes: `HSET` the result record with `ver = 1` and the action's `deadlineAt`;
`PEXPIREAT` it at `deadlineAt`; `HSET` the action to `state = "done"` with
`ver + 1`; `PEXPIREAT` the action at `deadlineAt`; `ZREM` from the index.

Returns `{"ok"}` or `{"duplicate"}` or `{"conflict", currentVer}`.

The fingerprint is `sha256` of the result body. It is used only to tell an
idempotent retry from a genuinely different second result. It is not a
compare-and-set value, and no write is conditional on it.

#### L4 sweepExpired

KEYS: `bb:index:<browserId>`.
ARGV: `now`, `graceMs` (30000), `defaultTimeoutMs` (60000), `maxScan` (200).

For each member, oldest first, up to `maxScan`: read the action's `createdAt`,
`timeoutMs` and `expiresAt`. Compute the cutoff as `expiresAt` when present,
otherwise `createdAt + (timeoutMs or defaultTimeoutMs) + graceMs`, otherwise 0
when `createdAt` is absent or is not a positive integer. If `now > cutoff`:
write `state = "expired"` with `ver + 1`, write a result record with
`errCode = "expired"`, `PEXPIREAT` both at the action's `deadlineAt`, and `ZREM`
the member.

Returns `{"ok", {expiredActionIds}}`. Never calls `PEXPIRE`, only `PEXPIREAT`.

#### L5 mergeSettings

KEYS: `bb:browser:<browserId>`.
ARGV: `expectedVer`, `patchJson`.

Checks `ver`. Decodes the stored `settingsJson` and the patch with `cjson`,
copies each patch field over the stored object, re-encodes, writes it back with
`ver + 1`. Field-by-field so two concurrent settings writers cannot revert each
other's unrelated fields. The re-encoded JSON is never compared against
anything.

Returns `{"ok", newVer, mergedJson}` or `{"conflict", currentVer}`.

#### L6 bindSession

KEYS: `bb:sess:<sessionId>`, `bb:browser:<browserId>`, `bb:user:<owner>:sessions`.
ARGV: `expectedVer`, `browserId`, `owner`, `createdAt`, `deadlineAt`.

Checks the browser exists, is not revoked and has the same owner. Writes the
session's `browserId` with `ver + 1`, `PEXPIREAT deadlineAt`, and adds the
session to the user's zset. Returns `{"ok"}`, `{"missing"}`, `{"revoked"}` or
`{"conflict", currentVer}`.

Cluster note: same cross-tag problem as L1.

#### L7 touchLiveness

KEYS: `bb:live:<browserId>`, `bb:browser:<browserId>`, `bb:user:<owner>:browsers`.
ARGV: `streamNonce`, `liveTtlMs` (90000), `now`, `enrolTtlMs` (2592000000),
`browserId`, `extVersion`.

`SET` the liveness key to the nonce with `PX liveTtlMs`, `HSET` the browser's
`lastSeenAt` and `extVersion` with `ver + 1`, `PEXPIRE` the browser record and
the user's zset by `enrolTtlMs`. This is one of the two places in the system
where a relative expiry is correct, and it is deliberate: an enrolment that is
used stays alive, an enrolment that is not used expires after 30 days.

Returns `{"ok", newVer}`.

#### L8 pullStop

KEYS: `bb:browser:<browserId>`, `bb:index:<browserId>`.
ARGV: `now`.

`HINCRBY` the browser's `stopEpoch`, then for every member of the index write
`state = "stopped"` with a result carrying `errCode = "stopped"`, `PEXPIREAT` at
each action's own `deadlineAt`, and remove the member. Returns
`{"ok", newEpoch, cancelledCount}`.

#### L9 redeemPairCode

KEYS: `bb:pair:<code>`, `bb:browser:<newBrowserId>`, `bb:user:<owner>:browsers`.
ARGV: `now`, `keyHash`, `label`, `extensionId`, `enrolTtlMs`, `newBrowserId`.

Reads the pair record. Missing gives `{"missing"}`. Present: create the browser
record owned by the code's `owner`, add it to the user's zset, delete the pair
record. Returns `{"ok", owner}`. A wrong code never reaches this script, because
a wrong code is a missing key; the attempt counter is decremented by a separate
`HINCRBY -1` against `bb:pair:<code>` only when the code exists but another
check fails.

## 9. The MV3 survival kit

Chrome idle-kills an MV3 service worker roughly 30 seconds after the last
`chrome.*` API call. **Received network bytes do not reset that timer.** A
worker holding an open SSE stream with traffic flowing on it still dies, because
reading bytes is not an extension API call.

Six mechanisms exist only because of this. Each of them looks like something a
tidy rewrite would delete. Build all six from the start.

| # | mechanism | number | what breaks without it |
|---|---|---|---|
| 1 | server heartbeat on the stream | every 15000 ms | the extension cannot tell a dead stream from an idle one, and a half-open TCP connection looks healthy for minutes |
| 2 | `chrome.storage.local.get('bb-alive')` on **every received SSE chunk** | per chunk | the worker dies 30 s into a live stream, because bytes do not count as API activity. This read is the API call that does. |
| 3 | `chrome.alarms` keepalive `bb-wake` | every 30 s, the floor Chrome allows for a repeating alarm | nothing wakes a worker that has already died, so a killed worker stays dead until the human clicks something |
| 4 | liveness key refresh | `bb:live:<id>`, 90 s TTL, written every 30 s | the server cannot tell "Chrome is closed" from "the worker is between lives", and the CLI gets a timeout instead of `no_browser_live` |
| 5 | `chrome.webNavigation` listeners registered **on activation, never at module top level** | n/a | a top-level listener is itself an MV3 wake source, so a dormant install wakes on every page load in the browser, which drains the battery and is the kind of thing that gets an extension uninstalled |
| 6 | zombie-action expiry | cutoff per section 7.3 | an extension that reloads mid-command re-executes a stale navigation, possibly hours later |

Two more facts to design against.

**Alarms are delivered to the worker.** A worker that is already dead does not
receive its own keepalive alarm immediately; Chrome starts it to deliver the
alarm, which is the recovery, but the gap can be long if the browser is heavily
idle. A worker has been seen staying dead for about 27 minutes. So the alarm is a recovery mechanism, not a guarantee, and the server
must treat an absent liveness key as the normal state of a sleeping laptop
rather than as an error.

**Chrome can retain a debugger attachment across a service-worker restart while
the controller loses its own bookkeeping.** An attach that fails with "Another
debugger is already attached" may well be our own retained attachment. The
extension probes it, by issuing a cheap CDP call such as `Runtime.evaluate` with
`1+1` on that tab, and adopts the attachment if the call succeeds. Bailing out
on the error string is wrong and leaves the tab permanently unusable.

**Reconnect backoff** is `min(1000 * 2^n, 30000)` ms with full jitter, reset to
n = 0 on a stream that stays open for 10 seconds. A stop does not reconnect at
all until the human resumes.

## 10. Queue discipline in the extension

The extension runs one serialised queue per browser, shared by every agent
session. Three categories of work do not go through it, and the reasons are
specific rather than stylistic.

| lane | commands | why |
|---|---|---|
| `offQueue` | `tabs`, `activate`, `close-tab`, `detach`, `wait-for`, `ping` | These touch `chrome.tabs`, `chrome.windows` or `chrome.scripting` and never the shared debugger attachment. `wait-for` routinely runs for minutes on a slow page. `detach` and `ping` must work while the queue is stuck, because that is exactly when a human needs them. |
| `split` | `open`, `reload` | Only the debugger attach plus the navigation dispatch plus the immediate status read is serialised, which is tens of milliseconds. The load wait runs off-queue. Without the split, one cold dev server starves every other command for the length of its load. |
| `serial` | everything else, which is all of `read.*`, `input.*`, `diag.*`, `nav.back`, `nav.forward`, `nav.url`, `tab.attach` | These share the debugger attachment and the cursor overlay, and interleaving them produces wrong results rather than slow ones. |

`tab.attach` is serialised even though it is tab management, because it takes
the debugger attachment and writes the handle map. It is not a recovery lever;
`detach` and `stop` are, and both are off-queue.

Queue depth is capped at 64 per browser, enforced server-side at enqueue.
Off-queue work is not counted against that cap but is counted separately in
`offQueueCount` on `POST /v1/queue-state`.

## 11. The tab access model

The agent can enumerate and drive every tab in the browser, including tabs the
human opened. That is the feature: a half-filled form, a page reached by a POST,
an ephemeral session, a tab behind a login that would take a human to
reproduce. None of those can be recreated by opening a URL.

### 11.1 The tab handle

The CLI and the protocol never use a raw Chrome tab id. They use a **handle**,
`t_` plus 8 characters, minted by the extension the first time it sees a tab and
stored in `chrome.storage.local`.

To be accurate about why, since it changes what the reconciliation has to do:
Chrome tab ids are assigned by the browser process and are unique within a
browser session, so a tab id **does** survive a service-worker restart. What a
tab id does not survive is a browser restart, which renumbers everything, and
`chrome.tabs.discard`, which can hand the same tab a new id. A raw id is also
meaningless across two enrolled browsers, and it stops being resolvable the
moment the tab closes, which makes an activity entry that references one
unreadable after the fact.

The handle fixes all four. It is stable across a discard, it is scoped to one
browser, it keeps meaning after the tab is gone, and because it lives in
`chrome.storage.local` it survives a worker restart for free.

**The handle map.** One `chrome.storage.local` key, `bb-tabs`, holding
`{ handle: { chromeTabId, windowId, lastUrl, lastTitle, owner, sessionId,
createdByAgent, attachedBy, attachedAt, lastActionAt, firstSeenAt, state } }`,
plus a reverse index from `chromeTabId` to handle. Capped at 500 entries, with
closed handles evicted oldest-first once they are more than an hour old. Every
write to this map is also a `chrome.*` call, so it doubles as keepalive
mechanism 2.

**Reconciliation** runs on worker activation and at the start of every
enumeration:

1. `chrome.tabs.query({})` for the live set.
2. Every handle whose `chromeTabId` is still live and whose url still matches
   keeps its binding.
3. Every handle whose `chromeTabId` is gone is a candidate for rebinding. A
   candidate rebinds to a live tab that has no handle when the window id, the
   tab index and the url all match, which is the signature of a discard. The
   rebound handle is flagged `rebound: true` in the next `tabs` result.
4. Any remaining orphan handle moves to `state: "closed"` and keeps its last
   known title and origin, so a later error about it can say something useful.
5. Any live tab with no handle gets a fresh one, `owner: "user"`.

### 11.2 tabs

Action type `tab.list`, lane `offQueue`. Runs on `chrome.tabs.query`, needs no
debugger, attaches to nothing and leaves no trace in the page. It is still
recorded in the activity feed, because enumerating every tab a human has open
is exactly the kind of thing the human should be able to see happened.

Result:

```json
{
  "browserId": "b_...",
  "at": 1758380000000,
  "windows": [ { "windowId": 12, "focused": true, "tabCount": 9, "state": "normal" } ],
  "tabs": [
    { "tab": "t_4k2p9xqa", "chromeTabId": 4471, "title": "Sign in to Example",
      "url": "https://example.com/login", "origin": "https://example.com",
      "windowId": 12, "index": 3, "active": false, "audible": false, "discarded": false,
      "group": { "groupId": 88, "title": "agent wizard@devvm", "color": "cyan" },
      "owner": "agent", "sessionId": "s_...", "attached": true, "attachedBy": "s_...",
      "attachedAt": 1758379000000, "rebound": false, "state": "open" }
  ],
  "truncated": false
}
```

Field meanings that matter:

- `owner` is `agent` when this session or another agent session created the tab,
  and `user` when the human opened it. An agent that is about to close a tab
  should look at this.
- `sessionId` is present only for `owner: "agent"` and names the session that
  created it.
- `attached` and `attachedBy` say whether a debugger is currently held and by
  whom.
- `state` is `open` or `closed`. A closed tab appears in the result for an hour
  after it closes, so an agent that gets `tab_closed` can see what happened
  rather than only that the handle is unknown.
- `truncated` is true when more than 300 tabs exist, in which case the list is
  the 300 most recently active.

The full `url` is returned here, because an agent needs it to decide what to
drive. The activity feed is stricter, see section 12.

Enumeration is recorded like any action. One activity entry per `tabs` call,
naming how many tabs were listed and which windows, per section 12.

### 11.3 attach

Action type `tab.attach`, lane `serial`. Takes control of a tab the human
already had open, or re-takes one the agent created earlier.

What it does:

1. `chrome.debugger.attach({ tabId }, "1.3")`. **Chrome raises its own "…
   started debugging this browser" banner.** We never try to suppress, hide or
   work around that banner. It is the one signal the human gets that is not
   under our control, which is exactly why it is valuable.
2. Injects the cursor overlay and a small corner marker naming the holding
   session, via `chrome.scripting.executeScript`, raced against a 1500 ms
   timeout so a frozen page cannot stall the queue, failing silently on pages
   where injection is not allowed.
3. Sets the per-tab toolbar badge, via `chrome.action.setBadgeText({ tabId })`,
   so the tab is marked even if the page itself blocks injection.
4. Writes `attachedBy`, `attachedAt` and `lastActionAt` into the handle map.
5. Writes an activity entry of kind `attach`.

What it does **not** do: it does not move the tab, does not change its group,
does not focus it, does not reload it, and does not change its window. A
borrowed tab stays exactly where the human left it, because moving a tab in the
strip is the kind of change a person notices and cannot undo. Tab grouping
applies only to tabs the agent creates.

Failure cases: `tab_held` when another session holds it, naming the holder and
the attach time; `tab_forbidden` on `chrome://`, `chrome-extension://`,
`devtools://` and Chrome Web Store pages, where Chrome blocks both the debugger
and script injection; `attach_failed` when the retained-attachment probe from
section 9 also fails.

Result: `{ "tab": "t_...", "title": "...", "origin": "...", "owner": "user", "bannerShown": true }`.

### 11.4 Attachment is sticky, and how it is released

An attach persists across the actions that follow. An agent attaches once and
then issues twenty commands against that handle. Re-attaching per action would
raise and drop Chrome's banner twenty times, which trains a human to ignore it.

An action with `--tab` naming an unattached tab **auto-attaches first**, with
the identical visible treatment, then runs. An implicit borrow is never quieter
than an explicit one. The activity feed records the attach as its own entry.

An attachment is released by any of:

| trigger | what happens |
|---|---|
| `detach` | see below |
| idle, default 600000 ms with no action against that tab | automatic detach, plus an activity entry of kind `autoDetach`. Configurable per browser as `idleDetachMs`. |
| the session's 24 hour expiry | every tab that session holds is detached |
| a stop | every attachment in the browser is dropped |
| the tab closing | the handle moves to `closed` and the attachment is already gone |

The idle detach matters more than it looks. Without it, a forgotten attach
leaves Chrome's banner up and an overlay on a page the human is using, for as
long as the browser stays open, and the human learns that the banner means
nothing.

### 11.5 detach

Action type `tab.detach`, lane `offQueue`.

Restores, by detaching the debugger: every `Emulation` override (device metrics,
touch, user agent, geolocation, emulated media, CPU throttling), network
throttling, extra HTTP headers, and request interception. All of these are bound
to the debugger session and die with it, which is why `emulate` is documented as
lasting until detach.

Also removes: the cursor overlay, the corner marker, the per-tab badge, and
Chrome's own banner, which disappears when the last debugger detaches.

Does **not** restore: text the agent typed into the page, form state it changed,
scroll position, navigation history, cookies, or anything else the page itself
owns. A borrowed tab is handed back exactly where the agent left it. Under
auto-approve this is the honest consequence of the design and it belongs in the
enrolment page's wording, not in a footnote.

Result: `{ "tab": "t_...", "wasAttached": true, "clearedOverrides": ["emulation", "network"] }`.

### 11.6 The human closes a tab the agent holds, mid-action

`chrome.tabs.onRemoved` fires. The extension:

1. Marks the handle `closed`, keeping `lastTitle` and `lastUrl`.
2. Aborts the in-flight action for that tab and posts a result with
   `errCode: "tab_closed"` and a message that says the tab was closed while the
   action was running, with the last known title.
3. Releases the queue slot, so the next action runs immediately.
4. Cancels any queued actions naming that handle, each with `tab_closed`.
5. Writes an activity entry of kind `tabClosed`.
6. Does not retry, does not reopen the tab, and does not pick a different tab.

`chrome.debugger.onDetach` also fires for that tab with reason `target_closed`.
The extension must treat that as expected and must not run its soft-reset path,
which would tear down the stream and every other attachment for a tab the human
simply closed.

### 11.7 A --tab that does not resolve

Two different answers, because they need two different fixes.

| case | code | message includes |
|---|---|---|
| the handle was never seen in this browser | `tab_unknown` | that handles are per-browser, the browser's label, and `run tabs to list them` |
| the handle is known and the tab is gone | `tab_closed` | the last known title and origin, and when it was last seen |

Both carry a `hint` listing the three most recently active live handles with
their titles, so an agent can recover in one step instead of re-enumerating. The
CLI exits 4 for either, distinct from exit 1 for a general action failure, so a
script can branch on it.

A handle from a different browser is `tab_unknown`, not a cross-browser lookup.
Handles carry no browser identity by design, and a silent cross-browser
resolution would let an agent drive the wrong person's Chrome.

## 12. The activity record

Approval was removed by an explicit decision. The activity record is what
replaces it, so it is part of the protocol and not a logging concern. If it is
incomplete, the human has no way to answer "what did it just do, and where".

**Every action and every enumeration produces exactly one entry.** No
exceptions, including for off-queue commands, including for `tabs`, including
for actions that failed, including for actions cancelled by a stop.

Entries are written by the extension, because only the extension knows the tab's
title and origin at the moment of the action. Each one:

```json
{ "seq": 412, "at": 1758380000456, "kind": "action", "type": "input.click",
  "actionId": "a_...", "sessionId": "s_...", "agentLabel": "wizard@devvm",
  "tab": "t_4k2p9xqa", "title": "Sign in to Example", "origin": "https://example.com",
  "path": "/login", "owner": "user", "outcome": "ok", "durationMs": 312 }
```

| field | notes |
|---|---|
| `seq` | monotonic per browser, never reused, survives a worker restart |
| `kind` | `action`, `enumeration`, `attach`, `detach`, `autoDetach`, `tabClosed`, `stop`, `resume` |
| `type` | the action type, or `tab.list` for an enumeration |
| `tab`, `title`, `origin`, `path` | which tab this touched. `title` is truncated to 120 characters. |
| `owner` | `agent` or `user`, so borrowing a human's tab is visibly different from driving one the agent opened |
| `outcome` | `ok`, `error` or `running`. A running entry is updated in place once, on completion. |

**The query string is stripped from `path`.** A URL query can carry a token or a
search term, and the popup feed is the most shoulder-surfable thing in the
system. Origin plus path is enough to answer where, and an agent that needs the
full URL has it in the `tabs` result.

Two copies, with different jobs:

- `chrome.storage.local`, a 200 entry ring buffer, authoritative, never leaves
  the machine, rendered by the popup with no network call so it works when the
  server is unreachable.
- `bb:activity:<browserId>` in Redis, the last 50 entries, 1 hour TTL, pushed by
  `POST /v1/activity` in batches of up to 50 every 2 seconds. This exists so the
  web UI can show the same feed. It is live state,
  not history, which is why it is capped and short-lived. A browser may set
  `activityMirror: false` to keep the feed local only.

The popup shows the count of actions in this browser's current stream and the
last ten entries, each as one line naming the action, the tab title and the
origin.

## 13. The kill switch

Auto-approve makes this load-bearing. Three ways to pull it, one behaviour.

### 13.1 The popup Stop button

Local only. No server round trip, because the case where a human most wants to
stop an agent includes the case where the network is the problem.

On click, in this order:

1. Abort the `fetch()` stream reader.
2. `chrome.debugger.detach` every attachment.
3. Clear the action queue and every off-queue task.
4. Write `stopped: true` and the current epoch to `chrome.storage.local`.
5. Set the toolbar badge to a stop state.
6. Write an activity entry of kind `stop`.
7. Best effort, and only if the network allows: `POST /v1/control/stop`, on
   the extension's own browser credential. Failure here is ignored and does
   not change anything above.

That last step is best effort but it is not optional. Everything above is
local, so without it the server-side queue still holds the action the human
stopped, and Resume replays it: the click happens twenty seconds late rather
than not at all. It is the reason the route takes a browser credential.

**The extension does not reconnect after a local stop.** The 30 second keepalive
alarm checks the stopped flag first and does nothing while it is set. Without
that check the alarm would undo the stop within 30 seconds, which is the most
obvious way to build a kill switch that does not kill anything. A human resumes
from the popup, which clears the flag, writes a `resume` entry and reconnects.

In-flight actions are completed with `errCode: "stopped"` when the stream is
still usable, and simply dropped when it is not. Either way the CLI learns
within the action's timeout plus the 30 second grace, from the server's zombie
expiry.

### 13.2 The CLI and the web UI

`browser-bridge stop` and the web UI button both call
`POST /v1/control/stop` from the CLI, `POST /v1/ui/control/stop` from the web
UI. The server runs L8: it bumps the browser's stop epoch,
cancels every queued and running action with `stopped`, and emits a `control`
frame with `op: "stop"`. The extension performs the same local teardown.

If the browser is not live, the epoch still bumps and the queue is still
cleared. The extension learns about the stop from the `stopEpoch` in the `ready`
frame on its next connection, and tears down before executing anything. A stop
issued while a laptop is shut does not evaporate when the laptop wakes.

## 14. The CLI commands

`browser-bridge <command>`, 32 commands: 27 general commands plus the 5
tab-access commands, and the setup commands in section 14.8a.

**No command runs JavaScript the caller wrote.** `eval` (`read.eval`) was
removed in 0.2.0: the Chrome Web Store forbids running code that is not in the
extension package, and the store is how the extension reaches Windows and
macOS. Every page call is a function shipped in the extension plus JSON data.
What agents used `eval` for is covered by locators (14.1a), `query --text
--visible --attr`, `scroll --in`, `wait-for --ms`, `state`, `storage` and
`fetch`. For raw JavaScript, use a headless browser of your own.
The server refuses a `read.eval` action from an older CLI with `400
bad_request` naming these replacements.

### 14.1 Global flags

| flag | meaning |
|---|---|
| `--browser <id>` | target a specific enrolled browser. Default: the browser marked default in the UI. |
| `--tab <handle>` | target any tab in that browser, including one the human opened. Default: the session's current tab. |
| `--timeout <ms>` | override the action's timeout. Range 1000 to 600000. |
| `--json` | print the raw result object instead of a human line |
| `--session <id>` | pin a specific agent session, for two agents sharing one browser |
| `--server <url>` | override the server, for development |

Resolution order for the target browser: `--browser`, then
`$BROWSER_BRIDGE_BROWSER`, then the user's default, then `409
no_default_browser`.

Exit codes: 0 success, 1 action failed, 2 usage error, 3 no browser connected,
4 tab not resolvable, 5 stopped, 6 server or store unreachable.

### 14.1a Locators

Every argument this section calls a selector is a locator, in one of three
forms, chosen by prefix:

| form | matches |
|---|---|
| plain CSS | `document.querySelectorAll`, unchanged |
| `text=<words>` | elements whose text contains the words, case and whitespace ignored. Only the innermost matching elements, so `text=Save` is the button, not every ancestor of it. `text=/regex/flags` for a regex. Script and style text is ignored. |
| `role=<role>[name="<name>"]` | elements with that ARIA role, explicit (`role=` attribute) or implicit, and that accessible name. `name="Save"` or `name=Save` is an exact match, case and whitespace ignored; `name=/regex/flags` is a regex. The `[name=...]` part is optional. |

Implicit roles: `link` (a or area with href), `button` (button, summary, input
button, submit, reset, image), `textbox` (textarea, input text, email, tel, url,
password, no type), `searchbox`, `checkbox`, `radio`, `slider`, `spinbutton`,
`combobox` and `listbox` (select), `option`, `heading` (h1 to h6), `img` (img
with non-empty alt), `list`, `listitem`, `navigation`, `main`, `form`, `table`,
`row`, `cell`, `columnheader`, `dialog`, `article`, `progressbar`, `separator`.
Anything else needs an explicit `role` attribute. The accessible name is the
first of: aria-labelledby, aria-label, a `<label>` for a form control, alt, an
input button's value, the element's own text, title, placeholder.

A command that acts on one element takes the first visible match, or the first
match when none is visible. A locator that cannot be parsed fails with
`selector_not_found` and a message naming the accepted forms.

### 14.2 Navigation, 5 commands

| command | arguments and flags | action type | params | result | lane |
|---|---|---|---|---|---|
| `open <url>` | `--new-tab`, `--focus`, `--group <name>` | `nav.open` | `{url, newTab, focus, group}` | `{tab, url, title, statusCode, loadMs}` | split |
| `back` | | `nav.back` | `{}` | `{url, title}` | serial |
| `forward` | | `nav.forward` | `{}` | `{url, title}` | serial |
| `reload` | `--hard` | `nav.reload` | `{ignoreCache}` | `{url, title, loadMs}` | split |
| `url` | | `nav.url` | `{}` | `{url, title, origin, readyState}` | serial |

`open` without `--tab` and without `--new-tab` reuses the session's current tab.
With `--new-tab` it creates one, owned by this session, placed in the session's
tab group. `--focus` brings it to the front; the default is background, so an
agent opening a page does not steal the human's attention.

### 14.3 Reading, 7 commands

| command | arguments and flags | action type | params | result | lane |
|---|---|---|---|---|---|
| `read-text` | `[selector]`, `--max <n>` | `read.text` | `{selector, maxChars}` | `{text, truncated}` | serial |
| `read-html` | `[selector]`, `--inner` | `read.html` | `{selector, inner}` | `{html, truncated}` | serial |
| `query <selector>` | `--max <n>` (default 10), `--attrs`, `--attr <name>` (repeatable), `--text <words or /regex/>`, `--visible` | `read.query` | `{selector, max, attrs, attrNames, text, visibleOnly}` | `{count, matches: [{index, tag, text, attrs, visible, box}]}` | serial |
| `screenshot` | `--output <path>` (default `screenshot.png`), `--full-page`, `--selector <sel>` | `read.screenshot` | `{fullPage, selector, format, quality}` | `{blobId, width, height, bytes}` | serial |
| `state` | | `read.state` | `{}` | `{url, title, origin, readyState, visibilityState, hasFocus, viewport: {width, height, devicePixelRatio}, scroll: {x, y}, frames: [{src, visible, box}]}` | serial |
| `storage` | `--session`, `--prefix <p>`, `--max <n>` (default 50) | `read.storage` | `{session, prefix, max}` | `{count, items: [{key, value, truncated}]}` | serial |
| `fetch <url>` | `--method <M>`, `--header <name>:<value>` (repeatable), `--body <text>`, `--max <n>` | `read.fetch` | `{url, method, headers, body, maxChars}` | `{status, statusText, url, redirected, headers, body, truncated}` | serial |

`read-text` and `read-html` default to the whole document when no selector is
given, and truncate at 200000 characters, with `truncated: true` and a blob
carrying the rest. `screenshot` always returns a blob, never inline bytes.

`query --count` is every element that passed the filters, which can exceed the
`--max` matches returned. `--attr` returns only the named attributes and wins
over `--attrs`. `storage` reports every key under the prefix in `count`, sorted,
with values cut at 2000 characters. `fetch` runs `fetch()` inside the page with
`credentials: "include"`, so the request carries the page's own cookies and
origin; a relative url resolves against the page, only http and https are
allowed, a cross-origin url needs CORS like any page request, and a body past
200000 characters continues in the blob. A request that gets no response at
all fails with `navigation_failed`.

### 14.4 Input, 8 commands

| command | arguments and flags | action type | params | result | lane |
|---|---|---|---|---|---|
| `click <selector>` | `--at <x>,<y>`, `--double`, `--button <left\|right\|middle>` | `input.click` | `{selector, at, double, button}` | `{clicked, selector, box}` | serial |
| `type <selector> <text>` | `--clear`, `--enter`, `--delay <ms>` | `input.type` | `{selector, text, clear, submitKey, delayMs}` | `{typed, chars}` | serial |
| `fill <selector> <value>` | repeatable `--set <sel>=<value>` for a whole form | `input.fill` | `{fields: [{selector, value}]}` | `{filled: n, failed: []}` | serial |
| `select <selector> <value>` | `--by <value\|label\|index>` | `input.select` | `{selector, value, by}` | `{selected, options}` | serial |
| `press <key>` | repeatable `--mod <ctrl\|shift\|alt\|meta>` | `input.press` | `{key, modifiers}` | `{pressed}` | serial |
| `hover <selector>` | | `input.hover` | `{selector}` | `{hovered, box}` | serial |
| `scroll` | `--to <selector>`, `--in <selector>`, `--by <dx>,<dy>`, `--direction <up\|down\|left\|right>`, `--amount <px>` | `input.scroll` | `{selector, container, dx, dy}` | `{scrollX, scrollY, atBottom, container?: {scrollTop, scrollLeft, scrollHeight, clientHeight, atBottom}}` | serial |
| `dialog <accept\|dismiss>` | `--text <prompt text>` | `input.dialog` | `{accept, promptText}` | `{handled, dialogType, message}` | serial |

`scroll --in` moves that element's own scroll position by the offset instead
of the window's, for a pane that scrolls inside itself such as a Google Docs
editor or a chat list, and reports where it ended up in `container`.

`click --at` takes coordinates for a canvas or a map, where a selector does not
exist. `fill` with a bare selector and value fills one field; with repeated
`--set` it fills a whole form in one action, which is one queue slot and one
activity entry instead of six.

### 14.5 Waiting, 1 command

| command | arguments and flags | action type | params | result | lane |
|---|---|---|---|---|---|
| `wait-for` | `[text...]`, `--selector <sel>`, `--gone`, `--url <substring>`, `--ms <n>` | `wait.for` | `{texts, selector, gone, urlContains, ms}` | `{matched, what, waitedMs}` | offQueue |

With no arguments it waits for the tab's in-flight load to finish, default
timeout 60000 ms. With text, a selector or a url fragment it polls for that,
default 30000 ms, and resolves on the first condition that matches. Polling uses
`chrome.scripting` and `chrome.tabs`, never the shared debugger, which is why it
can run for minutes off-queue without blocking anything.

After an `open` that timed out, `wait-for` with no arguments is the right next
command. Re-running `open` would create a second tab.

`wait-for --ms <n>` is a plain sleep, `what: "ms"`, and cannot be combined with
the conditions. The CLI raises the action timeout to fit it; the extension caps
the sleep a second short of whatever timeout the action has. `--selector` takes
a locator like every other command: the scan injects the extension's bundled
`locate.js` through `chrome.scripting` first, because `chrome.scripting` passes
JSON arguments only.

### 14.6 Diagnostics, 3 commands

| command | arguments and flags | action type | params | result | lane |
|---|---|---|---|---|---|
| `console` | `--tail <n>` (default 20), `--head <n>`, `--level <log\|info\|warn\|error\|debug>`, `--count`, `--clear` | `diag.console` | `{tail, head, level, countOnly, clear}` | `{count, entries: [{at, level, text, source, line}]}` | serial |
| `network` | `--id <n>` for one request, `--type <resource type>` repeatable, `--limit <n>`, `--all`, `--body <path>` | `diag.network` | `{requestId, types, limit, includePreNav, wantBody}` | list form `{count, requests: [{id, method, url, status, type, bytes, ms}]}`, single form `{request: {...}, responseBlobId}` | serial |
| `emulate` | `--color-scheme <dark\|light\|auto>`, `--cpu <factor>`, `--network <offline\|slow-3g\|fast-3g\|slow-4g\|fast-4g\|none>`, `--geo <lat>,<lon>`, `--user-agent <ua>`, `--viewport <WxH[xDPR][,mobile][,touch]>`, `--headers <json>`, `--reset` | `diag.emulate` | `{colorScheme, cpuThrottle, network, geolocation, userAgent, viewport, extraHeaders, reset}` | `{applied: [...], cleared: [...]}` | serial |

Everything `emulate` sets is bound to the debugger session and is cleared by
`detach`, by a stop, or by the idle detach. It never outlives the attachment,
and that is worth saying in the command's help text, because a viewport override
left on a human's tab is a confusing thing to find.

`network` captures requests from the moment the tab is attached, not from the
start of time. It reports what it has and says so.

### 14.7 Tab access, 5 commands

| command | arguments and flags | action type | params | result | lane |
|---|---|---|---|---|---|
| `tabs` | `--all-windows` (default), `--window <id>`, `--mine` | `tab.list` | `{windowId, onlyAgent}` | section 11.2 | offQueue |
| `attach <tab>` | | `tab.attach` | `{tab}` | section 11.3 | serial |
| `detach <tab>` | `--all` | `tab.detach` | `{tab, all}` | section 11.5 | offQueue |
| `activate <tab>` | | `tab.activate` | `{tab}` | `{tab, windowId, focused}` | offQueue |
| `close-tab <tab>` | `--force` | `tab.close` | `{tab}` | `{tab, closed, owner}` | offQueue |

`activate` focuses the tab and raises its window. It is how an agent shows a
human what it is looking at.

`close-tab` on a tab the human opened is allowed, because the agent can drive
every tab and there is no approval gate. It is recorded with `owner: "user"` and
the CLI prints a warning line naming the title it closed. `--force` suppresses
only the warning, not the record.

### 14.8 Plumbing, 3 commands

| command | arguments and flags | route or action | result | lane |
|---|---|---|---|---|
| `status` | `--json` | `GET /v1/status` | section 3.2 | server only, no action |
| `ping` | | `ctl.ping` | `{roundTripMs, extensionVersion, queueDepth, attachedTabs}` | offQueue |
| `stop` | `--browser <id>` | `POST /v1/control/stop` | `{stopEpoch, cancelled, browserLive}` | control frame, never queued |

`ping` is off-queue on purpose: its diagnostic value is answering while the
queue is stuck. `status` needs no browser at all and answers when Chrome is
closed, which is what makes it the first thing to run.

### 14.8a Setup, 7 commands

| command | arguments and flags | route | does |
|---|---|---|---|
| `login` | `--server <url>`, `--token <t>` or a token on stdin | `GET /v1/status` | checks the pair, then writes `~/.config/browser-bridge/server` and `token` (0600) |
| `enrol` | | none | prints how to pair a Chrome and what it grants |
| `pair` | `--label <l>` | `POST /v1/pair` | prints one link, `<server>#<CODE>`, valid 10 minutes |
| `browsers` | | `GET /v1/browsers` | lists the caller's browsers |
| `default <browserId>` | | `POST /v1/browsers/{id}/default` | section 3.2 |
| `revoke <browserId>` | | `DELETE /v1/browsers/{id}` | section 3.2 |
| `server-token` | | none | prints a fresh token for a token-mode server's `BB_OWNER_TOKEN` |

The server is the first of `--server`, `$BROWSER_BRIDGE_SERVER`,
`$BROWSER_BRIDGE_URL` and `~/.config/browser-bridge/server`. The standalone CLI
has no built-in server. The homelab wrapper falls back to the homelab one.

### 14.9 What v1 leaves out

These commands are deliberately not in v1, and none of them is blocked by
anything in this protocol:

screencast start and stop, performance trace start and stop, drag, upload-file,
new-window, list-windows, group-pages, target, discard-tab, resize-page,
resize-window, mouse-move, focus, repair, new-session, session.

Three notes on the omissions. `focus` is covered by `click`, which focuses what
it clicks. `new-session` and `session` have no meaning once sessions are minted
lazily. A soft reset, the useful half of `repair`, is covered by `stop`
followed by a resume.

## 15. Enrolment, end to end

Two roads. In authentik mode a signed copy of the extension enrols through
`/enrol`, below. Everyone else, which includes every token-mode server, every
guest and every Chrome Web Store install, pairs with a code, section 15.1.

The authentik road, from the human running one command to an agent driving
their browser, with no further human action.

1. The human runs the installer on the machine that has Chrome:
   `curl -fsSL https://browser-bridge.viktorbarzin.me/install | sh`. The
   redirect to `/crx/install.sh` is followed by `-L`, which `-fsSL` includes.
2. The script detects the platform and writes Chrome's managed policy, naming
   the pinned extension id and the update URL `https://browser-bridge.viktorbarzin.me/crx/update.xml`.
   It needs root for the policy directory and says so before asking. On Linux
   the file is `/etc/opt/chrome/policies/managed/browser-bridge.json`, with a
   matching Chromium path. Platform coverage beyond Linux is an open question,
   section 17.
3. The script tells the human to restart Chrome, and prints what to expect: a
   new extension, and one page opening by itself.
4. Chrome's policy engine installs the extension from
   `/crx/browser_bridge.crx`. The CRX is signed with a key we hold, so the
   extension id is stable across every release and the pin in step 2 keeps
   working.
5. On `chrome.runtime.onInstalled` with reason `install`, and only then, the
   extension opens one tab. The signed copy, id
   `hleocpbgnegeofflmfijfanenkmcndai`, generates a random nonce, stores it, and
   opens `https://browser-bridge.viktorbarzin.me/enrol?ext=<extensionId>&nonce=<nonce>`.
   Any other id, which is the Chrome Web Store copy or a fork, opens its own
   `connect.html` instead, section 15.1, and never the homelab's Authentik.
   The other reasons (`update`, `chrome_update`, `shared_module_update`) open
   nothing. See "When a browser is not enrolled" below.
6. Authentik gates that page. The human signs in, or their existing SSO cookie
   carries them straight through.
7. The page states plainly what is being granted: every open tab can be read
   and driven, actions run without per-action approval, the agent can see tab
   titles and URLs, and Stop is in the toolbar popup and on this site. One
   Connect button, no options.
8. Connect posts to `POST /v1/enrol` with `{extensionId, nonce, label}` under
   the Authentik session. The server mints `browserId` and `browserKey`, stores
   the record owned by that Authentik username, and returns the credential to
   the page. It is returned once and never again.
9. The page hands the credential to the extension with
   `chrome.runtime.sendMessage(extensionId, {...})`, which works because the
   manifest's `externally_connectable.matches` lists
   `https://browser-bridge.viktorbarzin.me/*`. The extension checks
   `sender.origin` against that exact origin and checks the nonce against the
   one it generated, then stores the credential in `chrome.storage.local`,
   with the homelab server as the credential's server. The nonce is what stops
   another page, or a second enrolment tab, from injecting a credential the
   extension did not ask for.
10. The extension opens `GET /v1/stream`. The server writes the liveness key,
    and the browser shows as connected in the UI within a second.
11. The server marked this browser the user's default at step 8. The newest
    enrolment always takes the default, so reinstalling the extension, which
    clears its storage and enrols it afresh under a new id, moves the default
    to the browser that is actually live. An agent can now run
    `browser-bridge tabs` with no further human action.

### When a browser is not enrolled

A first install is the only time the extension opens a tab on its own. In
every other state with no usable credential the extension stays quiet and
shows it instead:

| state | what happens |
|---|---|
| installed, the person closed the enrolment tab without connecting | amber `!` badge, no tab |
| an update to the extension, or to Chrome | no tab |
| the enrolment was revoked in the settings page | credential dropped, amber `!` badge, no tab |
| the server no longer knows the browser, or rejects the key | credential dropped, amber `!` badge, no tab |
| storage was cleared | amber `!` badge, no tab |

The way back from all of them is the toolbar popup, which shows "Not enrolled
yet" with a "Pair with a code" button that opens `connect.html`, and, while the
extension points at the homelab server, a Connect button that opens the
enrolment page. Repeated clicks are allowed once a short debounce has passed.

A credential paired with any other server is dropped only when that server
answers with the section 5 error envelope and the code `bad_credential`,
`no_credential`, `revoked` or `no_browser`. Any other refusal, such as a
reverse proxy's login page or a wrong path, is a transient failure with the
normal backoff, so a misconfigured proxy cannot unpair a browser.

Until 2026-09-27 the extension also opened the enrolment page on every worker
activation, behind a ten minute reopen window, and on every `onInstalled`
regardless of reason. An enrolment that was never completed therefore opened a
new tab roughly six times an hour for as long as the browser stayed that way.
`extension/rig/unlinked.mjs` reproduces that against a real Chromium, and it
fails on a build that still does it.

The CLI's own credential is separate and arrives by a different road: the
provisioner writes `~/.config/browser-bridge/token` at mode 0600 for each OS
user, and registers its hash server-side via `POST /v1/admin/tokens`. That is
the infra agent's scope. The mapping from OS user to Authentik username is what
ties a CLI token to the browsers that user enrolled.

### 15.1 Pairing with a code

The road for every server that is not the homelab's Authentik: a token-mode
server, a guest on the homelab server, or a Chrome that cannot reach
Authentik. It cannot be started from the browser side.

1. The human, at a shell with a CLI token, runs `browser-bridge pair`. The CLI
   calls `POST /v1/pair` and prints one link, `<server>#<CODE>`, for example
   `https://bb.example.com#K7M2QX`, valid for 10 minutes.
2. In Chrome, the human opens the extension's `connect.html` (toolbar icon,
   "Pair with a code") and pastes the link. A bare code means the server the
   extension already uses.
3. Before anything is sent, the page shows the server's full origin in
   punycode and says that this server will see and drive every tab without
   asking. If this Chrome is connected elsewhere, it names that origin and says
   pairing replaces it.
4. On Pair, the extension calls `POST /v1/pair/redeem` on the server named in
   the link, with the code and its extension id. The code is the credential on
   that route.
5. The server creates the enrolment **owned by the user behind the CLI token
   that minted the code**, deletes the code, and returns the browser
   credential. The extension stores it together with that server, and every
   later request goes there.
6. From there it is identical to step 10 above.

The link must name an https server. Plain http is accepted only for
`localhost`, `127.0.0.1` and `[::1]`, because plain http to a LAN address would
hand the browser key to whoever holds that address on the next network the
laptop joins. A link carrying a user name, a password or a query string is
refused.

The homelab server also serves `/pair`, a page that redeems a code and hands
the credential over `externally_connectable`. Only the homelab origin can do
that, and the credential it hands over is always the homelab server's.

The important property is that identity flows from the authenticated side. The
browser never asserts who it belongs to; it inherits an owner from a credential
the server already trusted. A browser-side claim of identity would let anyone
mint a credential.

## 16. Diagrams

Happy path, one command from an agent.

```mermaid
sequenceDiagram
    participant A as Agent CLI
    participant S as Server
    participant R as Redis
    participant E as Extension
    participant T as Tab in Chrome

    Note over E,S: stream already open, heartbeat every 15s

    A->>S: POST /v1/actions (CLI bearer)<br/>type input.click, tab t_4k2p9xqa
    S->>R: L1 enqueueAction (Lua, ver check)
    R-->>S: ok, queueDepth 1
    S-->>A: 201 actionId a_...
    S->>E: event: action  {actionId, type, params, tab, expiresAt}
    A->>S: GET /v1/actions/a_... ?wait=25000

    E->>E: handle t_4k2p9xqa -> chromeTabId 4471
    E->>T: chrome.debugger.attach (Chrome shows its banner)
    E->>T: cursor overlay + corner marker + tab badge
    E->>T: Input.dispatchMouseEvent
    T-->>E: ok
    E->>S: POST /v1/activity  (kind action, title, origin, owner user)
    E->>S: POST /v1/results  {actionId, ok true, result}
    S->>R: L3 completeAction (ver check, ZREM index)
    S-->>A: 200 state done, ok true, result

    Note over E,T: attachment stays, idle detach after 600s
```

Reconnect path, worker killed mid-action.

```mermaid
sequenceDiagram
    participant A as Agent CLI
    participant S as Server
    participant R as Redis
    participant E as Extension (MV3 worker)

    A->>S: POST /v1/actions
    S->>R: L1, action in bb:index
    S->>E: event: action a_...
    E->>E: starts executing
    Note over E: Chrome idle-kills the worker<br/>received bytes did not reset the timer
    E--xS: stream dies, no result posted

    Note over S: bb:live key expires after 90s<br/>status now reports browserLive false
    Note over E: chrome.alarms bb-wake fires (30s)

    E->>S: GET /v1/stream (Last-Event-ID: 4.118)
    S->>R: L7 touchLiveness, L4 sweepExpired
    S-->>E: event: ready {stopEpoch 7, replayCount 1}
    S-->>E: event: settings (skipped if version already known)
    S-->>E: event: action a_... {replay true}

    alt within createdAt + timeoutMs + 30000
        E->>E: actionId not in in-flight set (it died with the worker)
        E->>S: POST /v1/results
        S-->>A: 200 done
    else past the cutoff
        S->>R: L4 marks expired, PEXPIREAT deadlineAt (TTL not extended)
        S-->>E: event: cancel {actionId, reason expired}
        S-->>A: 200 state expired, error.code expired
    end
```

## 17. Open questions

Marked open because they are not settled, not because they are unimportant.

1. **macOS and Windows managed policy.** The Linux path,
   `/etc/opt/chrome/policies/managed/*.json`, is well documented and needs no
   device enrolment. On macOS the equivalent is a configuration profile or a
   plist under `/Library/Managed Preferences/`, and I have not tested whether an
   unmanaged Mac honours a hand-written plist for `ExtensionInstallForcelist`
   with an off-store `update_url`. Windows uses the registry under
   `HKLM\SOFTWARE\Policies\Google\Chrome`. The installer should implement all
   three and the macOS path should be tested on a real Mac before we claim it
   works. Until then the installer prints a clear message on macOS rather than
   claiming success.
   Amended 2026-11-20: Chrome on Windows ignores an off-store forcelist entry
   unless the PC is domain-joined or in Chrome Enterprise Core, so the registry
   route does not help an ordinary PC. Windows gets `/crx/install.ps1` instead,
   which unpacks the extension for Load unpacked (README, "Windows").
2. **The unauthenticated route count.** The brief called for exactly one
   unauthenticated path, `/crx/*`, and separately for `curl -fsSL .../install | sh`.
   Section 3.1 resolves this with four static routes: the two CRX files, the
   installer script under the same prefix, and a bare redirect at `/install`.
   All four serve public static content and carry no user data. If the redirect
   is unwanted, the one-liner has to grow a `/crx/` in it.
3. **Redis Cluster.** L1 and L6 touch keys under two different id tags. On a
   single Redis this is fine. If the homelab Redis ever becomes clustered, both
   scripts need hash tags or a split into two round trips with a version check
   across them.
4. **Blob storage pins the server to one replica.** Blobs live in the server
   process's memory, because the brief rules out both SSE and Redis for them.
   That is the right call for v1 and it is a real constraint on the Terraform
   stack. A second replica needs blobs in object storage or a sticky route
   first.
5. **The activity mirror versus "no history".** Storage was decided as Redis
   with no history and no audit log. The 50 entry, 1 hour mirror in
   `bb:activity:<browserId>` exists so the web UI can show the same feed the
   popup shows. It is capped live state rather than a log, and `activityMirror:
   false` turns it off per browser. Worth confirming that reading is the
   intended one.
6. **`chrome.alarms` minimum period.** 30 seconds is used here as the shortest
   repeating period Chrome grants an unpacked or policy-installed extension.
   Chrome has changed this floor before. If a release clamps it to 60 seconds,
   mechanism 3 slows down and the liveness TTL in mechanism 4 may need to grow
   with it.
7. **Screenshot size.** The 16 MB per-blob cap is a guess at a comfortable
   ceiling for a full-page screenshot on a 4K display, not a measurement. Worth
   measuring once and adjusting.
