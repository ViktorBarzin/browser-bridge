# browser-bridge

browser-bridge lets an AI agent drive the Chrome you are sitting at, with your
logins and open tabs. The agent runs a CLI; a Chrome extension carries out
each command in your browser while you watch. Use it when the logged-in
session matters: a half-filled form, a page behind a POST, a tab that took a
login to reach. For anything else, a headless browser is simpler.

The agent can drive every tab, and no action waits for approval. You see every
action instead: Chrome's debugging banner, a cursor overlay on each tab the
agent uses, a tab group for the agent's own tabs, and a feed in the toolbar
popup. The popup's Stop button works with no server round trip.

## How it works

```mermaid
flowchart LR
  agent["Agent<br/>(any shell)"] --> cli["browser-bridge CLI<br/>Go"]
  cli -- "HTTPS /v1/actions" --> server["browser-bridge server<br/>Go, one replica"]
  server <--> redis[("Redis<br/>actions, results,<br/>browsers, tokens")]
  ext["MV3 extension<br/>in your Chrome"] -- "SSE /v1/stream<br/>(extension opens it)" --> server
  ext -- "chrome.debugger (CDP)" --> tabs["Your tabs"]
  human(["You"]) -. "popup feed, Stop" .-> ext
```

*The extension dials out to the server, so your Chrome needs no open port.*

Three parts, all in this repo:

- **CLI** (`cmd/browser-bridge`, `cli/`, `client/`): one Go binary with about
  40 verbs such as `open`, `click`, `fill`, `read-text`, `screenshot` and
  `wait-for`. Each verb posts one action and waits for its result.
- **Server** (`server/`): a Go binary that queues actions in Redis, holds one
  SSE stream per paired browser, and hands results back to the waiting CLI.
  Large results such as screenshots stay in its memory as blobs.
- **Extension** (`extension/`): a TypeScript MV3 extension. Its service worker
  keeps the stream open, runs each action over `chrome.debugger`, and posts
  the result. No command runs JavaScript the caller wrote; all page code ships
  in the package.

```mermaid
sequenceDiagram
  participant A as Agent (CLI)
  participant S as Server
  participant R as Redis
  participant E as Extension
  participant T as Tab
  A->>S: POST /v1/actions
  S->>R: queue the action
  S-->>E: action frame on the SSE stream
  E->>T: run it over CDP
  E->>S: POST /v1/results
  S-->>A: GET /v1/actions/{id}?wait= returns the result
```

*One action, end to end. The CLI long polls, so it never loops on a timer.*

[`docs/protocol.md`](docs/protocol.md) is the full contract: every route,
frame, Redis key and exit code.

## Getting started

You need Docker with Compose for the server, and Chrome. The steps below run
everything on one machine; [`docs/self-host.md`](docs/self-host.md) covers
reaching the server from other machines through an https proxy.

1. Install the CLI where your agents run (Linux or macOS):

   ```sh
   curl -fsSL https://github.com/ViktorBarzin/browser-bridge/releases/latest/download/install-cli.sh | sh
   ```

   It checks the binary against the release's `SHA256SUMS` and puts it in
   `~/.local/bin`. On Windows, or from source, use
   `go install github.com/ViktorBarzin/browser-bridge/cmd/browser-bridge@latest`.

2. Start a server in token mode:

   ```sh
   mkdir browser-bridge && cd browser-bridge
   curl -fsSLO https://raw.githubusercontent.com/ViktorBarzin/browser-bridge/master/compose.yaml
   umask 077
   echo "BB_OWNER_TOKEN=$(browser-bridge server-token)" > .env
   echo "BB_BASE_URL=http://localhost:8080" >> .env
   docker compose up -d
   ```

3. Log the CLI in with the token from `.env`:

   ```sh
   browser-bridge login --server http://localhost:8080 --token "<BB_OWNER_TOKEN>"
   ```

4. Add the extension from the
   [Chrome Web Store](https://chromewebstore.google.com/detail/ieemnanbkklejolafdipiagoldakinkb).
   It opens its pairing page.

5. Pair your Chrome. `browser-bridge pair` prints a one-time link such as
   `http://localhost:8080#K7M2QX`, valid for 10 minutes. Paste it into the
   pairing page, check the server it names, and click Pair.

6. Drive it:

   ```sh
   browser-bridge status
   browser-bridge tabs
   browser-bridge open https://example.com --new-tab
   browser-bridge read-text
   ```

`browser-bridge --help` lists every verb, the global flags and the exit codes.
`browser-bridge stop` drops every queued action and detaches every tab.

A guest of someone else's server skips step 2: the owner gives you a token,
and you run steps 3 to 5 against their URL. That server sees page text,
screenshots and network details from your tabs, and keeps actions and results
in Redis for up to 24 hours.

## Build from source

Run what CI runs, from the repo root (Go and Node with Yarn):

```sh
gofmt -l . && go vet ./... && go test ./...
go build -o browser-bridge ./cmd/browser-bridge
cd extension && NODE_ENV=development yarn install --frozen-lockfile
yarn typecheck && yarn test && node build.mjs
```

`node build.mjs` writes the extension to `extension/dist/`.
[`AGENTS.md`](AGENTS.md) has the end-to-end rigs and the rules that keep
enrolled browsers working; `server/README.md` and `extension/README.md`
explain each part.

![Repository map: cmd/browser-bridge and the infra wrapper use cli/, which uses client/; client/ and server/ share internal/wire, which docs/protocol.md defines; the extension talks to the server; cmd/crxpack signs the CRX.](docs/diagrams/repo-map.svg)

## The homelab deployment

`browser-bridge.viktorbarzin.me` runs the server in Authentik mode, with a web
dashboard and sign-in. `homelab browser bridge` in the infra repo wraps this
repo's `cli` package and adds `invite` and `uninvite` for guests.

![Install routes: the Web Store copy on any OS; Linux installs through a managed policy file; macOS without MDM and Windows load the extension unpacked with two or three clicks.](docs/diagrams/install-routes.svg)

| Where | Install |
|---|---|
| any OS | the [Chrome Web Store copy](https://chromewebstore.google.com/detail/ieemnanbkklejolafdipiagoldakinkb) |
| Linux, macOS | `curl -fsSL https://browser-bridge.viktorbarzin.me/install \| sh` |
| Windows | `irm https://browser-bridge.viktorbarzin.me/crx/install.ps1 \| iex` |
| by hand | unzip `https://browser-bridge.viktorbarzin.me/crx/browser_bridge.zip`, then **Load unpacked** |

`docs/research-chrome-install.md` shows why Chrome needs clicks on an
unmanaged Mac or PC.

## Release

1. Set the same version in `extension/manifest.json`, `extension/package.json`
   and `client/version.go`. `go test ./internal/release` checks they agree.
2. Tag `vX.Y.Z` on Forgejo. CI builds, signs, releases and deploys.
3. Upload `browser-bridge-store-<version>.zip` from the release to the Chrome
   Web Store. Google reviews every update.

## The signing key

The RSA key in Vault at `secret/browser-bridge`, field `crx_signing_key`,
fixes the extension id at `hleocpbgnegeofflmfijfanenkmcndai`. Its public half
is `key` in `extension/manifest.json`. A new key means a new id, and every
enrolled browser would need a manual reinstall. CI reads it as the
`CRX_SIGNING_KEY` secret.
