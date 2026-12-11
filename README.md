# browser-bridge

An agent drives the Chrome a human is sitting at, with that human's logins and
open tabs. Use it when the logged-in session matters: a half-filled form, a
page behind a POST, a tab that took a login to reach. For anything else, a
headless browser is simpler.

![An agent runs the CLI, which talks to the server over HTTPS; the extension in the human's Chrome opens an SSE stream to the server and drives every tab over CDP; the human watches the popup feed and can press Stop.](docs/diagrams/overview.svg)

The agent can drive every tab, and no action waits for approval. The human
sees every action instead: Chrome's debugging banner, a cursor overlay on each
borrowed tab, a tab group for the agent's own tabs, and a feed in the toolbar
popup. The popup's Stop button works with no server round trip.

## How one action runs

![1: the CLI posts an action. 2: the server queues it in Redis. 3: the server sends it to the extension over SSE. 4: the extension runs it in the tab over CDP. 5: the extension posts the result. 6: the CLI's long poll returns it.](docs/diagrams/action-flow.svg)

`docs/protocol.md` is the full contract: every route, frame, Redis key and
exit code.

## Use it yourself

![Three ways to run it: your own server with docker compose in token mode; a guest token on someone else's server; or the homelab deployment with Authentik sign-in.](docs/diagrams/ways-to-run.svg)

1. Install the CLI where your agents run:
   `curl -fsSL https://github.com/ViktorBarzin/browser-bridge/releases/latest/download/install-cli.sh | sh`.
   `go install github.com/ViktorBarzin/browser-bridge/cmd/browser-bridge@latest`
   and the [release binaries](https://github.com/ViktorBarzin/browser-bridge/releases/latest) also work.
2. Add the extension to your Chrome from the
   [Chrome Web Store](https://chromewebstore.google.com/detail/ieemnanbkklejolafdipiagoldakinkb).
3. Get a server: [run your own](docs/self-host.md) in about five minutes, or
   ask a server's owner for a guest token.
4. Log in and pair:

   ```sh
   browser-bridge login --server <url> --token <token>
   browser-bridge pair
   ```

![Pairing: browser-bridge pair prints a one-time link; paste it into the extension's connect page; the page shows the full origin; Pair redeems the code for a browser key.](docs/diagrams/pairing.svg)

A guest's tabs pass through the owner's server. That server sees page text,
screenshots and network details, and keeps actions and results in Redis for
up to 24 hours.

## The homelab deployment

`browser-bridge.viktorbarzin.me` signs people in through Authentik.
`homelab browser bridge` in the infra repo wraps this repo's `cli` package and
adds `invite` and `uninvite` for guests.

![Install routes: the Web Store copy on any OS; Linux installs through a managed policy file; macOS without MDM and Windows load the extension unpacked with two or three clicks.](docs/diagrams/install-routes.svg)

| Where | Install |
|---|---|
| any OS | the [Chrome Web Store copy](https://chromewebstore.google.com/detail/ieemnanbkklejolafdipiagoldakinkb) |
| Linux, macOS | `curl -fsSL https://browser-bridge.viktorbarzin.me/install \| sh` |
| Windows | `irm https://browser-bridge.viktorbarzin.me/crx/install.ps1 \| iex` |
| by hand | unzip `https://browser-bridge.viktorbarzin.me/crx/browser_bridge.zip`, then **Load unpacked** |

`docs/research-chrome-install.md` shows why Chrome needs clicks on an
unmanaged Mac or PC.

## The code

![Repository map: cmd/browser-bridge and the infra wrapper use cli/, which uses client/; client/ and server/ share internal/wire, which docs/protocol.md defines; the extension talks to the server; cmd/crxpack signs the CRX.](docs/diagrams/repo-map.svg)

[`AGENTS.md`](AGENTS.md) has the build, test and verify commands, and the
rules that keep enrolled browsers working. `server/README.md` and
`extension/README.md` explain each part.

## Release

![Release: bump the version in three files and tag vX.Y.Z on Forgejo; Woodpecker starts GitHub Actions, which pushes the ghcr image and the GitHub release; Woodpecker deploys the image; you upload the store zip to the Chrome Web Store.](docs/diagrams/release.svg)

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
