# browser-bridge extension

The MV3 Chrome extension that gives an agent the browser a human is sitting
at. It holds one long-lived connection to the server, survives Chrome killing
its service worker, and hands actions to an executor.

`docs/protocol.md` in this repo is the contract. Where this README and that
document disagree, the document is right.

## What is here, and what is not

Three batches. The spine is the manifest, the service worker, the transport,
the survival kit, enrolment and the kill switch. The executor is the
debugger, the queue, the tab handles, the groups, the overlay and the result
upload. The commands are all 30 action types, plus the toolbar panel. No command
runs JavaScript the caller wrote: `read.eval` was removed in 0.2.0, because
the Chrome Web Store forbids running code that is not in the package. Page
calls are functions from `src/page.ts` plus JSON, with the locator engine
`locateAll` composed in as a second argument.

Every command in the v1 surface runs. The handler table in `Executor` is
typed `Record<ActionType, CommandHandler>`, so an action type with no handler
is a compile error rather than something an agent finds out at runtime.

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

The unit tests stub the page, because what a page returns is the page's
behaviour rather than this extension's; a page command goes out as
`(function probeElement(arg){...})({"selector":"#go"})`, so the fake reads
the function's name and answers as the test says. `rig/commands.mjs` answers
the other half against a real page: a dispatched click really increments a
counter the page owns, `Input.insertText` really lands in an input, a real
`confirm()` really reaches `Page.handleJavaScriptDialog`, and
`Page.captureScreenshot` really produces bytes that start `89504e47`.

esbuild rather than webpack: a handful of entry points and no loaders, so webpack would
add a config file and around a hundred transitive packages to do what a
60-line script does in 30 ms. `yarn` rather than `pnpm` because pnpm is not
installed on the devvm.

esbuild strips types without reading them, so `yarn typecheck` is a separate
and required step. Both run in CI.

## The signing key

`manifest.json` pins a `key`, which is the base64 of the DER-encoded public
half of an RSA-2048 key. That is what makes the extension id the same whether
it is loaded unpacked or installed from a CRX, so the managed policy the
installer writes, the enrolment record and the docs can all name one id:

```
hleocpbgnegeofflmfijfanenkmcndai
```

**The private half lives in Vault, never in this repo.**

```sh
vault kv get -field=crx_signing_key secret/browser-bridge
```

The same path holds `crx_public_key_spki_b64` and `extension_id`, so a release
job can check that the manifest it is about to sign still matches the key it
is signing with. `*.pem` is gitignored here and in the repo root. If the key
is ever lost the extension id changes, every enrolled browser has to be
enrolled again, and every managed policy has to be rewritten, so treat it the
way you would treat a signing key for anything else.

Deriving the id from the key, which is what `docs/research-chrome-install.md`
section 5 documents:

```sh
openssl pkey -in key.pem -pubout -outform DER \
  | openssl dgst -sha256 -binary | head -c16 | xxd -p | tr -d '\n' \
  | tr '0-9a-f' 'a-p'
```

## Installing it by hand, for development

Branded Google Chrome dropped `--load-extension` in Chrome 137, so a
development install needs Chromium or Chrome for Testing. Load `dist/` as an
unpacked extension. With the pinned key it gets the signed id and opens the
homelab enrolment page on first install. Any other id, which is the Chrome Web
Store copy or a build without the key, opens `connect.html` instead.

To pair it with any other server, run `browser-bridge pair` against that
server and paste the link into `connect.html`. The credential then carries
its server. For development only, a credential with no server of its own
falls back to this override before the production default:

```js
chrome.storage.local.set({ "bb-server": "https://localhost:8443" });
```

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

Mechanism 5 goes further than the protocol asks. The listeners are reference
counted and exist only while something is waiting on a navigation, because a
listener left attached on a busy browser receives events constantly, and every
delivery resets the idle timer, which keeps the worker alive for no reason.

## The rule about top-level listeners, and its one exception

A listener registered synchronously in the first turn of `sw.ts` is recorded
by Chrome as "start this extension when that event fires". A listener
registered after any await exists only while the worker is alive.

Five listeners are at top level in `sw.ts` and nothing else is. Each one
either has to start a dead worker, or is delivered once and never again, or is
a request waiting for an answer right now. `chrome.webNavigation` is not among
them, which is mechanism 5.

The protocol's wording is "listeners registered on activation, never at module
top level". Taken literally that would include `chrome.alarms.onAlarm`, and a
lazily registered alarm listener is never delivered to a worker Chrome had to
start, which is exactly the case mechanism 3 exists for. The rule is applied
to the listeners it is about: the broad wake sources.

## The action ledger, and two sentences that disagree

Section 6.3 of the protocol says an action already in the in-flight set is not
executed, and that the set survives a worker restart. Section 7.2 says an
action redelivered after a worker death is executed again. Both hold here,
because an entry carries a state rather than only an id: `running` is dropped
as a resend, `orphaned` runs again inside its cutoff, and `done` never runs
again. `done` is written when `POST /v1/results` succeeds, not when execution
finishes, so a lost upload gets a real retry rather than a silent skip.

## The tab access model

The agent can drive every tab in the browser, not only the ones it opened.
That is the feature: a half-filled form, a page reached by a POST, a session
behind a login that would take a human to reproduce. None of those can be
recreated by opening a URL.

A tab the agent CREATES goes in a coloured Chrome tab group named for its
session, and closing that group is a valid way to end the session.

A tab the agent BORROWS is not moved, not regrouped, not focused and not
reloaded. It is marked three ways instead:

- Chrome's own "started debugging this browser" banner, which we never try to
  suppress, hide or work around. It is the one signal the human gets that is
  not under our control.
- an overlay and a corner marker naming the session, injected with
  `chrome.scripting` and raced against a 1.5 second deadline, so a frozen page
  costs the action a bounded wait and never fails it.
- the per-tab toolbar badge, which is what marks a page where Chrome forbids
  injection: the Web Store, a `chrome://` page, a PDF.

An attach is sticky, because re-attaching per action would raise and drop
Chrome's banner twenty times and train the human to ignore it. It is released
by `detach`, by a stop, by the tab closing, by the session's 24 hours, or by
ten minutes with no action against that tab. That last one matters more than
it looks: without it a forgotten attach leaves the banner up on a page the
human is using for as long as the browser stays open.

`handles.ts` mints the `t_` handle the CLI uses. A Chrome tab id does survive
a worker restart, so that is not why. It does not survive a browser restart,
which renumbers everything, or `chrome.tabs.discard`, which can hand the same
page a new id; it means nothing across two enrolled browsers; and it stops
resolving the moment the tab closes, which would make an activity entry that
references one unreadable afterwards. Reconciliation rebinds a handle across a
discard by matching the window, the index and the url, and flags it `rebound`
in the next `tabs` result.

## The lanes, and why three kinds of work skip the queue

One serialised queue per browser, shared by every agent session, because the
actions in it share one debugger attachment and one overlay.

| lane | commands | why |
|---|---|---|
| `offQueue` | `tabs`, `activate`, `close-tab`, `detach`, `wait-for`, `ping` | they never touch the shared debugger, `wait-for` runs for minutes, and `detach` and `ping` have to answer while the queue is stuck, because that is when a human reaches for them |
| `split` | `open`, `reload` | the attach, the dispatch and the status read are serialised, which is tens of milliseconds; the load wait is not, because one cold dev server would otherwise starve every other command |
| `serial` | everything else | interleaving them produces wrong answers rather than slow ones |

A held serial section is raced against the action's cancel. A CDP call on a
hung renderer never returns, and without that race one hung page would hold
the lane for the life of the worker.

## What an executor has to implement

`ActionSink` in `src/sink.ts`. Call `spine.useSink(yourSink)` before
`activate()`, and pass it `spine.services()`, which is the credential, the one
activity recorder, the ledger's completion and the navigation watch. The spine
has already checked the ledger, the stop state and the zombie cutoff before
anything reaches `submit()`.

To add a command, write a handler taking a `CommandContext` from
`src/commands.ts` and put it in the table at the top of `Executor`. The
context resolves the target tab, borrows it visibly when the command needs the
debugger, records the feed entry and uploads anything too big for a result
body, so a handler is usually the CDP calls and nothing else.

## The panel in the toolbar

Approval was removed by an explicit decision, so this panel is what replaces
it. It shows the identity this Chrome is enrolled as, how many actions ran in
the last minute, what is running now, how many tabs the agent is holding with
a button that hands them all back, and a feed naming the tab each action and
each enumeration touched, by title and origin.

Stop does not wait for anything. The click flips `popupmodel.ts` to stopped
and renders before the message to the worker is sent, the worker tears down
locally before it replies, and `POST /v1/control/stop` is fired without being
awaited. A server that never answers therefore cannot leave a Stop button
looking stuck on a browser that has already stopped.

`popupmodel.ts` holds no Chrome and no document, which is what makes those
paths testable: the tests drive a `send` that hangs and a `send` that throws,
and assert the panel still reads stopped.
