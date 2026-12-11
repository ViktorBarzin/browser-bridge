# browser-bridge extension

The MV3 extension that gives an agent the browser a human is sitting at. It
holds one long-lived stream to the server, survives Chrome killing its service
worker, and runs actions over `chrome.debugger`. `docs/protocol.md` is the
contract; where this README disagrees, the protocol wins.

![sw.ts holds the only top-level listeners and hands work to spine.ts. The spine drives stream.ts (SSE to the server), ledger.ts (each action runs once), the executor and its queue lanes (through cdp.ts and chrome.debugger to the tabs), and keepalive with the watchdog. The connect page and the popup send messages to sw.ts.](../docs/diagrams/extension.svg)

## Files

No command runs JavaScript the caller wrote: the Chrome Web Store forbids code
outside the package. Page calls are functions from `src/page.ts` plus JSON.
The handler table in `Executor` is typed `Record<ActionType, CommandHandler>`,
so a missing handler is a compile error.

| file | owns |
|---|---|
| `manifest.json` | permissions, the pinned key, `externally_connectable` |
| `src/sw.ts` | the service worker entry, and the only top-level listeners |
| `src/spine.ts` | wires everything together, one object per worker life |
| `src/stream.ts` | `GET /v1/stream` over `fetch()`, backoff, the dead-stream deadline |
| `src/sse.ts` | the SSE parser, pure |
| `src/frames.ts` | frame validation, and what to do with a bad one |
| `src/ledger.ts` | what stops an action running twice |
| `src/keepalive.ts` | the wake alarm and the liveness tick |
| `src/navwatch.ts` | `chrome.webNavigation`, attached only while something waits |
| `src/watchdog.ts` | the decision table, and the soft reset |
| `src/enrol.ts` | the credential handoff and its two checks |
| `src/pairlink.ts` | parses a pairing link, `<server>#<CODE>`, and refuses an unsafe server |
| `src/connectmodel.ts` | what the connect page shows and sends, with no DOM |
| `src/connect.ts`, `connect.html` | the connect page, where a person pastes a pairing link |
| `src/activity.ts` | the feed that stands in for an approval gate |
| `src/sink.ts` | the seam an executor plugs into, and what it borrows back |
| `src/executor.ts` | the sink itself: lanes, targets, borrowing, reporting |
| `src/queue.ts` | one serial lane, plus the three kinds of work that skip it |
| `src/cdp.ts` | `chrome.debugger`, and the retained-attachment recovery |
| `src/handles.ts` | the handle map and its reconciliation |
| `src/tabcommands.ts` | `tabs`, `attach`, `detach`, `activate`, `close-tab`, `ping` |
| `src/navcommands.ts` | `open`, `reload`, `back`, `forward`, `url` |
| `src/readcommands.ts` | `read-text`, `read-html`, `query`, `screenshot`, `state`, `storage`, `fetch` |
| `src/locateworld.ts` | built to `dist/locate.js`, which hands `locateAll` to the `chrome.scripting` scan behind `wait-for` |
| `src/inputcommands.ts` | the eight input commands, and the key table |
| `src/waitcommands.ts` | `wait-for`, the one command that may take minutes |
| `src/diagcommands.ts` | `console`, `network`, `emulate` |
| `src/page.ts` | everything that runs INSIDE the page, and the call that gets it there |
| `src/capture.ts` | console lines, requests and open dialogs, per attached tab |
| `src/scan.ts` | the debugger-free page scan `wait-for` polls with |
| `src/overlay.ts` | the cursor and the borrowed-tab marker |
| `src/groups.ts` | one coloured Chrome tab group per agent session |
| `src/browserapi.ts` | `chrome.tabs`, `chrome.windows` and the per-tab badge |
| `src/upload.ts` | results and blobs, with retries and backoff |
| `src/errors.ts` | the thirteen action error codes, and Chrome's text mapped onto them |
| `src/popupmodel.ts` | what the toolbar panel shows and what its buttons do, with no DOM |
| `src/popup.ts`, `popup.html` | the panel itself: rendering and its buttons |
| `rig/` | the built extension, driven end to end in a real Chromium |

## Build and test

```sh
NODE_ENV=development yarn install   # a production NODE_ENV skips the dev dependencies
yarn typecheck     # tsc --noEmit
yarn test          # vitest
yarn build         # esbuild, into dist/
node build.mjs --store       # dist-store/: no key, no update_url, the Chrome Web Store package
node rig/drive.mjs dist      # the spine, in a real Chromium, about two minutes
node rig/tabs.mjs dist       # tab access, in a real Chromium, about 40 seconds
node rig/commands.mjs dist   # every command and the panel, about 50 seconds
```

Unit tests stub the page: the fake reads the page function's name and answers
as the test says. `rig/commands.mjs` covers the real half: a dispatched click
really increments a counter the page owns, and `Page.captureScreenshot` really
returns PNG bytes. esbuild strips types without reading them, so
`yarn typecheck` is a separate, required step; CI runs both.

## The extension id

`manifest.json` pins `key`, the public half of the signing key, so every copy
loaded from `dist/` gets the id `hleocpbgnegeofflmfijfanenkmcndai`. The root
`README.md` covers the key itself. The Chrome Web Store copy has its own id,
`ieemnanbkklejolafdipiagoldakinkb`.

## Installing it by hand, for development

Load `dist/` unpacked in Chromium or Chrome for Testing; branded Chrome ignores
`--load-extension` since Chrome 137. With the signed id it opens the homelab
enrolment page on first install. Any other id opens `connect.html`. To pair
with another server, run `browser-bridge pair` there and paste the link into
`connect.html`; the credential then carries its server.

## The six survival mechanisms

Chrome idle-kills an MV3 service worker roughly 30 seconds after the last
`chrome.*` API call, and received network bytes do not reset that timer. Six
mechanisms exist only because of that, each of them looks like something a
tidy rewrite would delete, and every one of them has a comment saying so where
it lives.

| # | mechanism | where | what breaks without it |
|---|---|---|---|
| 1 | the server's 15 s heartbeat | the server, plus the 45 s deadline in `stream.ts` | a half-open connection looks healthy for minutes |
| 2 | `chrome.storage.local.get('bb-alive')` on every received chunk | `storage.ts`, called from the read loop in `stream.ts` | the worker dies 30 s into a live stream |
| 3 | the `bb-wake` alarm, every 30 s | `keepalive.ts` | nothing wakes a worker that has already died |
| 4 | the liveness key, 90 s TTL refreshed at 30 s | the server writes it; `keepalive.ts` keeps the local half ticking | the CLI cannot tell "Chrome is closed" from "the worker is between lives" |
| 5 | `chrome.webNavigation` never registered at module top level | `navwatch.ts` | a dormant install wakes on every page load in the browser |
| 6 | zombie-action expiry | `ledger.ts` and `protocol.ts` | an extension reloading mid-command re-executes a stale navigation hours later |

Mechanism 5 goes further than the protocol asks: the navigation listeners are
reference counted, because every delivered event resets the idle timer.

## Top-level listeners

A listener registered in the first turn of `sw.ts` tells Chrome to start the
worker for that event; one registered after an await lives only while the
worker does. Five listeners sit at top level in `sw.ts` and nothing else does.
`chrome.alarms.onAlarm` is among them, because a lazy alarm listener never
reaches a worker Chrome had to start, which is the case mechanism 3 exists for.

## The action ledger

Each entry carries a state. `running` is dropped as a resend, `orphaned` runs
again inside its cutoff, and `done` never runs again. `done` is written when
`POST /v1/results` succeeds, so a lost upload gets a real retry.

## Tab access

The agent can drive every tab. A tab it creates goes in a coloured tab group
named for its session. A tab it borrows is not moved, focused or reloaded; it
carries Chrome's debugging banner, which is never suppressed, an overlay with
a corner marker, and a toolbar badge where Chrome forbids injection.

An attach is sticky, so the banner does not flash per action. It ends on
`detach`, a stop, the tab closing, the session's 24 hours, or ten idle
minutes. `handles.ts` mints `t_` handles because Chrome tab ids change across
a browser restart or a discard; reconciliation rebinds a discarded tab by
window, index and url and flags it `rebound`.

## The lanes, and why three kinds of work skip the queue

One serialised queue per browser, shared by every agent session, because the
actions in it share one debugger attachment and one overlay.

| lane | commands | why |
|---|---|---|
| `offQueue` | `tabs`, `activate`, `close-tab`, `detach`, `wait-for`, `ping` | they never touch the shared debugger, `wait-for` runs for minutes, and `detach` and `ping` have to answer while the queue is stuck, because that is when a human reaches for them |
| `split` | `open`, `reload` | the attach, the dispatch and the status read are serialised, which is tens of milliseconds; the load wait is not, because one cold dev server would otherwise starve every other command |
| `serial` | everything else | interleaving them produces wrong answers rather than slow ones |

A held serial section races the action's cancel, so one hung renderer cannot
hold the lane for the life of the worker.

## Add a command

Write a handler that takes a `CommandContext` from `src/commands.ts` and add
it to the table at the top of `Executor`. The context resolves the target tab,
borrows it visibly when the command needs the debugger, records the feed entry
and uploads large results. `AGENTS.md` lists every file a new command touches.

## The toolbar panel

The panel replaces an approval gate. It shows the enrolled identity, recent
and running actions, the tabs the agent holds with a button that hands them
back, and a feed naming the tab each action touched. Stop renders as stopped
before it messages the worker, the worker tears down locally, and
`POST /v1/control/stop` is not awaited, so a dead server cannot leave Stop
looking stuck. `popupmodel.ts` has no DOM, which is what lets tests drive a
hanging and a failing `send`.
