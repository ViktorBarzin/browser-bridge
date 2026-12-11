# browser-bridge

Gives an agent the browser a human is actually sitting at. An agent runs
`browser-bridge <cmd>`, the CLI posts an action to a server, the server pushes
it over SSE to a Chrome extension running in that human's own Chrome, and the
extension drives the page over the Chrome DevTools Protocol. The point is the real logged-in session: a half-filled
form, a page behind a POST, a tab that took a login to reach.

The agent can see and drive every open tab, not only tabs it opened. There is
no approval gate. Visibility and a kill switch stand in for one: tabs the
agent creates sit in a coloured tab group, a tab it borrows carries a cursor
overlay for as long as it holds it, Chrome shows its own debugging banner, and
the toolbar popup lists every action with the tab it touched and has a Stop
button that detaches the debugger locally with no server round trip.

When the human's session is not the point, a headless browser that nobody
watches is the better tool.

```mermaid
flowchart LR
    CLI["browser-bridge CLI"] -->|"POST /v1/actions"| S["server"]
    S -->|"SSE /v1/stream"| E["extension, the human's Chrome"]
    E -->|CDP| T["the tab"]
    E -->|"POST /v1/results, or a blob"| S
    S -->|"long poll"| CLI
```

## Use it yourself

You need three things: the CLI where your agents run, the extension in your
Chrome, and a server that both can reach.

1. **The CLI.** `curl -fsSL https://github.com/ViktorBarzin/browser-bridge/releases/latest/download/install-cli.sh | sh`,
   or `go install github.com/ViktorBarzin/browser-bridge/cmd/browser-bridge@latest`,
   or a binary from the [latest release](https://github.com/ViktorBarzin/browser-bridge/releases/latest).
2. **The extension.** The [Chrome Web Store copy](https://chromewebstore.google.com/detail/ieemnanbkklejolafdipiagoldakinkb)
   works with any server.
3. **A server.** Either run your own with Docker Compose, which takes about
   five minutes ([docs/self-host.md](docs/self-host.md)), or ask the owner of an
   existing server for a guest token.

Then `browser-bridge login --server <url> --token <token>`, `browser-bridge pair`,
and paste the link it prints into the extension's connect page.

A guest on someone else's server should know that the server sees what the
agents read from the guest's tabs: page text, screenshots and network details.
It keeps actions and results in Redis for up to 24 hours. The server owner can
remove a guest and every browser the guest paired at any time.

## The homelab deployment

The rest of this file is about the deployment at
`browser-bridge.viktorbarzin.me`, which signs people in through Authentik and
which `homelab browser bridge` talks to. That verb is a wrapper over this
repo's `cli` package.

On Windows, macOS or ChromeOS, add it from the Chrome Web Store:
https://chromewebstore.google.com/detail/ieemnanbkklejolafdipiagoldakinkb

The listing is unlisted, so only people with the link find it. The store copy
updates itself, opens the Connect page on install, and has its own extension
id, which the server accepts through `BB_STORE_EXTENSION_ID`
(`server/README.md`). A store release goes through Google's review first, so a
change reaches the store copy days after it reaches the server's own copy.

The server's own signed copy installs with one command, on the machine whose
Chrome you want to lend:

```sh
curl -fsSL https://browser-bridge.viktorbarzin.me/install | sh
```

On Linux that writes one Chrome policy file naming the extension id and our
own update URL. Chrome reads the file live, so the extension appears within a
few seconds and opens one page with a single Connect button. The policy
directory is under `/etc`, so the script asks for a password, and it says why
before it asks.

On macOS the same command works but the silent part does not. Chrome refuses
to force-install an extension from outside the Web Store on a Mac that is not
managed by MDM, so the script downloads the extension, unpacks it to
`~/Library/Application Support/browser-bridge/extension`, opens
`chrome://extensions` and prints the two clicks that finish the job. The
pinned key means the manually loaded copy gets the same extension id as the
signed one. `docs/research-chrome-install.md` has the chain of Chromium source
that makes this so.

### Windows

One command in PowerShell, no admin rights:

```powershell
irm https://browser-bridge.viktorbarzin.me/crx/install.ps1 | iex
```

Chrome on Windows refuses to force-install an off-store extension unless the
PC is joined to Active Directory or Azure AD, or enrolled in Chrome
Enterprise Core. A local policy file does not qualify. So the script unpacks
the extension to `%LOCALAPPDATA%\browser-bridge\extension` and opens a Chrome
window with `chrome://extensions` on the clipboard: Chrome ignores a
`chrome://` URL passed on its command line, so the human pastes it into the
address bar. After an Enter in PowerShell the folder path replaces it on the
clipboard, and three clicks are left: turn on Developer mode, click
**Load unpacked**, paste the path into the folder box. Tested end to end on
Windows 10 with Chrome 157 and Windows PowerShell 5.1 on 2026-11-20. The script is generated by the server like the `sh` one, from
`server/httpapi/templates/install.ps1.tmpl`.

An unpacked extension does not update itself. Running the same command again
replaces the folder with the current release, and the new code runs after a
Chrome restart or a click on the reload arrow in `chrome://extensions`.
Chrome shows a "Disable developer mode extensions" bubble on each start,
which is the cost of this route.

### Any Mac or PC where the one-liner will not do

Load unpacked by hand:

1. Download `https://browser-bridge.viktorbarzin.me/crx/browser_bridge.zip`
2. Unzip it somewhere you will not delete by accident.
3. Open `chrome://extensions`, turn on Developer mode, click **Load unpacked**
   and pick that folder.

The extension id is the same either way, because `manifest.json` pins the
public key, so a copy loaded this way enrols exactly like a signed one.

That zip is the signed CRX with its header removed, generated by the server
from the CRX it is serving at that moment rather than packed separately, so
the two can never be different code.

Linux has no such gate, which is why Linux really is one command.

The Chrome Web Store copy, at the top of this section, needs none of these
steps.

## The parts

| directory | holds |
|---|---|
| `server/` | Go server: enrolment, the SSE action stream, results, the web UI. See `server/README.md` |
| `extension/` | the MV3 Chrome extension. See `extension/README.md` |
| `client/` | the Go client package the CLI runs on |
| `cli/` | the CLI's commands, flags and output; `homelab browser bridge` wraps it |
| `cmd/browser-bridge/` | the standalone `browser-bridge` CLI |
| `compose.yaml` | a self-hosted server in token mode, with Redis. See `docs/self-host.md` |
| `internal/wire/` | the protocol types the three parts share |
| `internal/crx/` | packs and signs the CRX, derives the extension id, renders the update manifest |
| `cmd/crxpack/` | the release step that turns `extension/dist` into a signed extension |
| `docs/` | `protocol.md` is the contract. The rest is research the build depends on |

The homelab infrastructure lives in the infra repo: the Terraform stack at
`stacks/browser-bridge/` and the verb at `cli/cmd_browser_bridge.go`.

## Develop on it

The server and the client are ordinary Go:

```sh
go test ./...
go run ./server/cmd/browser-bridge-server --help
go run ./cmd/browser-bridge --help
```

`go test ./...` includes `internal/release`, which fails when the version in
`extension/manifest.json`, `extension/package.json` and `client.Version` stop
agreeing.

The extension is TypeScript bundled by esbuild, with no framework:

```sh
cd extension
yarn install
yarn typecheck          # tsc --noEmit, required: esbuild strips types without reading them
yarn test               # vitest
node build.mjs          # writes dist/, loadable as an unpacked extension
node build.mjs --watch
```

`extension/rig/` drives a real Chromium against a real page, which is where
the bugs a unit test cannot see turn up. `node rig/commands.mjs dist` after a
build.

To load a development build, open `chrome://extensions`, turn on Developer
mode and load `extension/dist` unpacked. It gets the same extension id as the
signed build, because `manifest.json` pins the public key.

## Release it

One `vX.Y.Z` drives the server image, the version inside the CRX and the
client package. Three files carry it and they are checked against each other:
`extension/manifest.json`, `extension/package.json` and `client/version.go`.

1. Bump all three, commit, and let CI tag with svu, or tag by hand on Forgejo.
2. CI does the rest. `.github/workflows/build.yml` builds the extension, signs
   the CRX, builds and pushes the image to `ghcr.io/viktorbarzin/browser-bridge`
   (tagged with the commit, `latest` and the version), attaches the CRX, the
   six CLI binaries, `install-cli.sh`, `SHA256SUMS` and the Chrome Web Store
   package to the GitHub release, and asks Woodpecker to roll the deployment.
3. Upload `browser-bridge-store-<version>.zip` from the release to the Chrome
   Web Store dashboard. Each store release goes through Google's review.

By hand, the same three steps in order:

```sh
cd extension && node build.mjs && cd ..
BB_CRX_KEY="$(vault kv get -field=crx_signing_key secret/browser-bridge)" \
  go run ./cmd/crxpack --version v0.1.0 --expect-id hleocpbgnegeofflmfijfanenkmcndai
docker build --build-arg VERSION=v0.1.0 -t ghcr.io/viktorbarzin/browser-bridge:v0.1.0 .
```

`crxpack` writes `crx/browser_bridge.crx` and `crx/update.xml`, and the
Dockerfile copies that directory to `/srv/crx` in the image, which is where
the server serves both from. An image built without that step answers 404 on
`/crx/browser_bridge.crx`, and the install command then does nothing.

The packer refuses rather than publishes when something does not line up. The
signing key has to be the private half of the key pinned in the manifest, the
manifest version has to be the release version, the derived id has to be the
one that is already installed everywhere, and the CRX it wrote has to parse
and verify before it exits.

## The signing key

RSA-2048, generated once, in Vault at `secret/browser-bridge`, field
`crx_signing_key`. Its public half is pinned as `key` in
`extension/manifest.json`, and together they fix the extension id at
`hleocpbgnegeofflmfijfanenkmcndai`.

Losing the key or changing it means a new id, which means every browser that
enrolled is running an extension nobody can update, and each one has to
install the new extension by hand. Treat it the way the id suggests: it is
part of the public interface, not an implementation detail.

CI needs the key as a GitHub secret:

```sh
gh secret set CRX_SIGNING_KEY < <(vault kv get -field=crx_signing_key secret/browser-bridge)
```
