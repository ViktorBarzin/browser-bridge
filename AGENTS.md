# AGENTS.md

browser-bridge lets an agent drive the Chrome a human is sitting at. A Go
server queues actions in Redis and streams them over SSE to an MV3 extension,
which runs them over the Chrome DevTools Protocol. `README.md` shows the
system in pictures. `docs/protocol.md` is the contract.

## Where things live

| Path | Holds |
|---|---|
| `docs/protocol.md` | the contract: routes, SSE frames, Redis keys, exit codes. Wins over every README |
| `internal/wire/` | Go types for the protocol, shared by client and server |
| `client/` | Go client; `client/version.go` holds the release version |
| `cli/` | every CLI verb: parsing, output, help. `cmd/browser-bridge` and the infra repo's `homelab browser bridge` both embed it |
| `server/` | Go server; `server/README.md` covers packages, settings and the stream timers |
| `extension/` | the TypeScript extension; `extension/README.md` maps every file in `src/` |
| `extension/rig/` | end-to-end checks in a real Chromium |
| `cmd/crxpack/`, `internal/crx/` | signing the CRX and deriving the extension id |
| `compose.yaml`, `docs/self-host.md` | a self-hosted server in token mode |
| `docs/diagrams/` | the README pictures, as Excalidraw SVGs |
| `.github/workflows/build.yml` | CI: test, build, sign, release, deploy |

## Verify a change

Run what CI runs, from the repo root:

```sh
gofmt -l . && go vet ./... && go test ./...
cd extension && NODE_ENV=development yarn install --frozen-lockfile
yarn typecheck && yarn test && node build.mjs
```

- `yarn install` skips the dev dependencies when the shell has
  `NODE_ENV=production`, so set it to `development`.
- `yarn typecheck` is required: esbuild strips types without checking them.
- `go test ./...` includes `internal/release`, which fails when the three
  version files disagree.

For extension behaviour, run a rig against the build. Each rig starts a real
Chromium with `dist/` loaded:

```sh
node rig/drive.mjs dist      # the stream, survival and kill switch, about 2 min
node rig/tabs.mjs dist       # tab access, about 40 s
node rig/commands.mjs dist   # every command and the popup, about 50 s
```

- The rigs need Chromium or Chrome for Testing. Branded Chrome ignores
  `--load-extension` since Chrome 137. Set `BB_CHROME` to the binary when the
  default Playwright path is missing.
- For a full loop, start `compose.yaml` with a locally built image, then
  `browser-bridge login` and `pair`. Pair the signed `dist/` build. An
  unpacked `dist-store/` gets a random id, and the server refuses to pair it.

## Rules that protect enrolled browsers

- **Extension id.** The signing key in Vault fixes the id
  `hleocpbgnegeofflmfijfanenkmcndai`. Keep `key`, `update_url` and
  `externally_connectable` in `extension/manifest.json` as they are. Enrolled
  browsers and the force-install policy depend on them. `node build.mjs --store`
  removes `key` and `update_url` for the store package only.
- **One version.** Change `extension/manifest.json`, `extension/package.json`
  and `client/version.go` together.
- **Protocol first.** A change to the wire changes `docs/protocol.md` in the
  same commit. Old CLIs and store copies of the extension must keep working
  against a newer server, so add fields and routes. Do not repurpose them.
- **Code in the package.** Every page script is a function in
  `extension/src/page.ts`. The Chrome Web Store rejects an extension that runs
  code it did not ship, so no command accepts caller-written JavaScript.
- **Visibility.** Actions run with no approval and no denylist; this is the
  owner's decision. The human's controls are the debugging banner, the
  overlay, the popup feed and a local Stop. Keep each of them working.
- **Worker survival.** Top-level listeners go in `extension/src/sw.ts` only.
  Six mechanisms keep the service worker alive. They look removable, and each
  carries a comment that says why it stays. `extension/README.md` lists them.
- **Redis writes.** Every mutable record carries an integer `ver`, compared
  inside a Lua script. Compare versions, never serialised JSON.
- **One replica.** The server's stream hub and blobs live in process memory.

## Add a command

1. Specify it in `docs/protocol.md` section 14.
2. Go: add the action type and parameters in `internal/wire/`, and the verb
   in `internal/wire/command.go`.
3. CLI: add it to the list in `cli/cli.go`, its flags and parameters in
   `cli/parse.go`, and its output in `cli/render.go`.
4. Extension: add the type to `ACTION_TYPES` and `ACTION_LANES` in
   `extension/src/protocol.ts`. Put any page code in `extension/src/page.ts`,
   and the handler in its category file, such as `inputcommands.ts` or
   `readcommands.ts`. `extension/src/executor.ts` merges those tables into one
   typed per action type, so a missing handler fails `yarn typecheck`.
5. Extend `extension/rig/commands.mjs` and run it.

## Public repository

Anyone can read this repository. Commit no secrets: name the Vault path
instead. Commit no personal data: tests use names such as `dave` and
`erin`, and addresses under `example.com`.

## Diagrams

Each file in `docs/diagrams/` is an Excalidraw export with the scene embedded.
To change one, open the SVG at excalidraw.com, edit it, export as SVG with
**Embed scene** on, and replace the file. Each image in Markdown carries alt
text that states what the picture shows; update it with the picture.

## Release by hand

CI does this on a `vX.Y.Z` tag. The manual steps, in order:

```sh
cd extension && node build.mjs && cd ..
BB_CRX_KEY="$(vault kv get -field=crx_signing_key secret/browser-bridge)" \
  go run ./cmd/crxpack --version vX.Y.Z --expect-id hleocpbgnegeofflmfijfanenkmcndai
docker build --build-arg VERSION=vX.Y.Z -t ghcr.io/viktorbarzin/browser-bridge:vX.Y.Z .
```

`crxpack` refuses a key, version or id that does not match. Without its
output in `crx/`, the image answers 404 on `/crx/browser_bridge.crx`.
