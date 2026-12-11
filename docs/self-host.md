# Run your own browser-bridge server

This guide sets up a browser-bridge server that you own. Your agents use it to
drive your own Chrome. You need Docker with Compose and Chrome.

The server runs in token mode: there is no web UI and no sign-in service. You
hold one owner token. A Chrome pairs with a one-time code that your token mints.

![The server and Redis run on your server machine; the server listens on 127.0.0.1:8080 and reads the owner token from .env. Agents with the CLI and your Chrome reach it directly on that machine, or through an https proxy from other machines.](diagrams/self-host.svg)

## 1. Start the server

Get the CLI first (any machine where your agents run):

```sh
curl -fsSL https://github.com/ViktorBarzin/browser-bridge/releases/latest/download/install-cli.sh | sh
```

On Windows, download `browser-bridge-windows-amd64.exe` from the
[latest release](https://github.com/ViktorBarzin/browser-bridge/releases/latest),
or run `go install github.com/ViktorBarzin/browser-bridge/cmd/browser-bridge@latest`.

Then, on the machine that will run the server:

```sh
mkdir browser-bridge && cd browser-bridge
curl -fsSLO https://raw.githubusercontent.com/ViktorBarzin/browser-bridge/master/compose.yaml
umask 077
echo "BB_OWNER_TOKEN=$(browser-bridge server-token)" > .env
echo "BB_BASE_URL=http://localhost:8080" >> .env
docker compose up -d
```

`.env` holds your owner token. Keep it private. The server listens on
`127.0.0.1:8080` only. Redis keeps its data in the `redis-data` volume.

| Variable in `.env` | Meaning |
|---|---|
| `BB_OWNER_TOKEN` | required; the owner's CLI token, at least 32 characters |
| `BB_BASE_URL` | required; the URL that your agents and your Chrome use for this server |
| `BB_PORT` | optional; the local port, default 8080 |
| `BB_VERSION` | optional; an image tag such as `v0.3.0`, default `latest` |

## 2. Log in the CLI

```sh
browser-bridge login --server http://localhost:8080 --token "<BB_OWNER_TOKEN>"
```

This writes `~/.config/browser-bridge/server` and `~/.config/browser-bridge/token`
(mode 0600). Do this on each machine where an agent runs.

## 3. Pair your Chrome

![Pairing: browser-bridge pair prints a one-time link; paste it into the extension's connect page; the page shows the full origin; Pair redeems the code for a browser key.](diagrams/pairing.svg)

1. Install the extension from the
   [Chrome Web Store](https://chromewebstore.google.com/detail/ieemnanbkklejolafdipiagoldakinkb).
   It opens its "Pair browser-bridge with a server" page.
2. Run `browser-bridge pair`. It prints a link such as
   `http://localhost:8080#K7M2QX`. The link works once, for 10 minutes.
3. Paste the link into the page. Check that the page names your server, then
   click Pair.

To open the page again later, click the extension's toolbar icon, then
"Pair with a code".

Then an agent can run:

```sh
browser-bridge status
browser-bridge tabs
browser-bridge open https://example.com --new-tab
```

`browser-bridge --help` lists every command.

## Reach the server from another machine

The extension accepts plain http only for `localhost`, `127.0.0.1` and `[::1]`.
Plain http to a LAN address would send the browser key to whoever holds that
address on the next network your laptop joins. If Chrome or an agent is on a
different machine, put https in front of the server:

- [Tailscale Serve](https://tailscale.com/kb/1312/serve):
  `tailscale serve --bg 8080` gives `https://<machine>.<tailnet>.ts.net`.
- Any reverse proxy with a certificate, such as Caddy:
  `caddy reverse-proxy --from bb.example.com --to 127.0.0.1:8080`.

Set `BB_BASE_URL` to that https URL, run `docker compose up -d` again, and log
in with the https URL. The server streams to the extension with server-sent
events, so the proxy must not buffer responses.

The rate limiter uses the socket address by default. Behind a proxy every
request then comes from the proxy. If your proxy overwrites a client address
header, set `BB_CLIENT_IP_HEADER` to that header in the compose file.

## Manage browsers

| Task | Command |
|---|---|
| list paired browsers | `browser-bridge browsers` |
| choose the default browser | `browser-bridge default <browserId>` |
| remove a browser | `browser-bridge revoke <browserId>` |
| stop every agent action now | `browser-bridge stop`, or Stop in the toolbar popup |
| replace the owner token | put a new `BB_OWNER_TOKEN` in `.env`, run `docker compose up -d`, log in again |

Replacing the owner token makes the old one stop working at once.

## Upgrade

```sh
docker compose pull && docker compose up -d
```

The CLI prints a note when its version and the server's differ. Upgrade the
older one. The Chrome Web Store updates the extension on its own.

## What you trust

The server sees everything your agents read from your tabs: page text,
screenshots and network details. It keeps actions and results in Redis for at
most 24 hours, and screenshots in memory for at most 10 minutes. The extension
runs every action without asking. You see each action in the toolbar popup,
and Chrome shows its own "started debugging this browser" banner.
`docs/protocol.md` is the full contract.
