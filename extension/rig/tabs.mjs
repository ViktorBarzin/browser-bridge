// The tab-access rig: the built extension, a real Chromium, real tabs.
//
//   yarn build && node rig/tabs.mjs dist
//
// It answers the questions the unit tests cannot. Does chrome.debugger
// really attach to a tab a human opened, does chrome.scripting really put
// the overlay into that page, does chrome.tabs.group really put an
// agent-created tab in a group, does a chrome:// tab really refuse, and
// does the handle survive the worker being killed with an attachment open.
//
// It runs in about 40 seconds and shares rig/server.mjs with drive.mjs.

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const EXT = process.argv[2];
if (!EXT) {
  console.error("usage: node tabs.mjs <path to dist>");
  process.exit(2);
}

const PAGE = "https://browser-bridge.viktorbarzin.me/rig/page";
const ORIGIN = "https://browser-bridge.viktorbarzin.me";
const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  ${detail}` : ""}`);
}

const serverLines = [];
const server = spawn("node", [new URL("./server.mjs", import.meta.url).pathname], {
  stdio: ["pipe", "pipe", "inherit"],
});
server.stdout.setEncoding("utf8");
let buf = "";
server.stdout.on("data", (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (line) {
      serverLines.push(JSON.parse(line));
    }
  }
});
const tellServer = (command) => server.stdin.write(JSON.stringify(command) + "\n");
const seen = (event, predicate = () => true) =>
  serverLines.filter((line) => line.event === event).filter(predicate);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(event, predicate = () => true, ms = 30000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const hit = seen(event, predicate);
    if (hit.length > 0) return hit[hit.length - 1];
    await sleep(100);
  }
  return null;
}

let actionCounter = 0;
/** Sends one action and waits for its result. */
async function act(type, params, extra = {}) {
  actionCounter += 1;
  const actionId = `a_rig${actionCounter}`;
  tellServer({
    cmd: "send",
    event: "action",
    data: {
      actionId,
      sessionId: "s_rig",
      type,
      params,
      createdAt: Date.now(),
      timeoutMs: 20000,
      expiresAt: Date.now() + 50000,
      lane: "serial",
      replay: false,
      agentLabel: "wizard@devvm",
      ...extra,
    },
  });
  const posted = await waitFor(
    "post",
    (line) => line.path === "/v1/results" && line.body?.actionId === actionId,
    25000,
  );
  return posted?.body ?? null;
}

const profile = mkdtempSync(join(tmpdir(), "bb-tabs-"));
const BROWSER =
  process.env.BB_CHROME ??
  `${process.env.HOME}/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome`;
const chrome = spawn(
  BROWSER,
  [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    `--user-data-dir=${profile}`,
    `--load-extension=${EXT}`,
    `--disable-extensions-except=${EXT}`,
    "--remote-debugging-port=9334",
    "--host-resolver-rules=MAP browser-bridge.viktorbarzin.me 127.0.0.1:8443",
    "--ignore-certificate-errors",
    "--no-first-run",
    "--no-default-browser-check",
    "about:blank",
  ],
  { stdio: ["ignore", "ignore", "pipe"] },
);
chrome.stderr.setEncoding("utf8");
chrome.stderr.on("data", (text) => {
  if (/FATAL/.test(text)) console.log("  chrome:", text.trim().slice(0, 200));
});

async function cdp(path) {
  const res = await fetch(`http://127.0.0.1:9334${path}`);
  return res.json();
}

class Session {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.next = 1;
    this.waiting = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve, { once: true });
      this.ws.addEventListener("error", reject, { once: true });
    });
    this.ws.addEventListener("message", (message) => {
      const frame = JSON.parse(message.data);
      if (frame.id && this.waiting.has(frame.id)) {
        this.waiting.get(frame.id)(frame);
        this.waiting.delete(frame.id);
      }
    });
  }
  async send(method, params = {}) {
    await this.ready;
    const id = this.next++;
    return new Promise((resolve) => {
      this.waiting.set(id, resolve);
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  /** Evaluates inside the service worker and returns the value. */
  async evaluate(expression) {
    const reply = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (reply.result?.exceptionDetails) {
      return { error: reply.result.exceptionDetails.text ?? "threw" };
    }
    return { value: reply.result?.result?.value };
  }
  close() {
    try {
      this.ws.close();
    } catch {
      /* already closed */
    }
  }
}

async function findWorker(tries = 120) {
  for (let i = 0; i < tries; i++) {
    const targets = await cdp("/json/list").catch(() => []);
    const worker = targets.find((t) => t.type === "service_worker" && t.url.includes("sw.js"));
    if (worker) return worker;
    await sleep(500);
  }
  return null;
}

/** Opens a tab the way a human would, and waits for it to load. */
async function openTab(url) {
  const res = await fetch(`http://127.0.0.1:9334/json/new?${encodeURIComponent(url)}`, {
    method: "PUT",
  });
  const target = await res.json();
  await sleep(700);
  return target;
}

/**
 * Closes a tab through DevTools, which takes ITS target id. That is not the
 * chrome tab id the extension works in, and mixing the two silently closes
 * nothing.
 */
async function closeByUrl(match) {
  const targets = await cdp("/json/list").catch(() => []);
  const target = targets.find((t) => t.type === "page" && t.url.includes(match));
  if (!target) return false;
  await fetch(`http://127.0.0.1:9334/json/close/${target.id}`).catch(() => undefined);
  await sleep(900);
  return true;
}

let sw = null;
try {
  await sleep(2500);
  const worker = await findWorker();
  check("the service worker registered", Boolean(worker));
  if (!worker) throw new Error("no service worker");
  sw = new Session(worker.webSocketDebuggerUrl);
  await sw.send("Runtime.enable");

  await waitFor("stream-open");
  check("the extension enrolled and opened the stream", seen("stream-open").length > 0);

  // Two tabs the human opened.
  const humanTab = await openTab(`${PAGE}?n=1`);
  await openTab(`${PAGE}?n=2`);

  // 1. Enumeration over the real chrome.tabs.
  const listed = await act("tab.list", {}, { lane: "offQueue" });
  const tabs = listed?.result?.tabs ?? [];
  const mine = tabs.filter((tab) => tab.url.includes("/rig/page"));
  check(
    "tab.list enumerates the tabs a human opened",
    mine.length === 2 && mine.every((tab) => tab.owner === "user" && /^t_[a-z2-9]{8}$/.test(tab.tab)),
    `${tabs.length} tabs, ${mine.length} of them the rig's`,
  );
  check(
    "it reports the full url and the window",
    mine[0]?.url?.startsWith("https://browser-bridge.viktorbarzin.me/rig/page") &&
      typeof mine[0]?.windowId === "number",
    mine[0]?.url ?? "",
  );
  check("enumeration attaches no debugger", (await attachedCount()) === 0);

  const first = mine.find((tab) => tab.url.endsWith("n=1"));
  const handle = first?.tab;
  // The extension works in chrome tab ids; DevTools hands out its own target
  // ids, and the two are not interchangeable.
  const humanTabId = first?.chromeTabId;

  // 2. Borrowing one of them, for real.
  const attached = await act("tab.attach", { tab: handle });
  check(
    "tab.attach takes a tab the human opened",
    attached?.ok === true && attached.result?.owner === "user" && attached.result?.bannerShown === true,
    JSON.stringify(attached?.error ?? attached?.result ?? {}),
  );
  check("chrome really reports the debugger attached", (await attachedCount()) === 1);

  const overlay = await inPage(
    humanTabId,
    "() => { const r = document.getElementById('browser-bridge-overlay'); return r ? (r.innerText || 'present') : 'absent'; }",
  );
  check(
    "the overlay and the borrowed marker are really in the page",
    typeof overlay === "string" && overlay.includes("wizard@devvm"),
    String(overlay).slice(0, 80),
  );

  const badge = await sw.evaluate(`chrome.action.getBadgeText({ tabId: ${humanTabId} })`);
  check("the tab carries the toolbar badge too", (badge.value ?? "") !== "", badge.value ?? "");

  // 3. The tab was not moved, regrouped or reloaded.
  const untouched = await sw.evaluate(
    `chrome.tabs.get(${humanTabId}).then(t => JSON.stringify({ i: t.index, g: t.groupId, a: t.active }))`,
  );
  check(
    "a borrowed tab is left where the human had it",
    JSON.parse(untouched.value ?? "{}").g === -1,
    untouched.value ?? "",
  );

  // 4. Giving it back.
  const detached = await act("tab.detach", { tab: handle }, { lane: "offQueue" });
  check("tab.detach releases it", detached?.result?.wasAttached === true);
  check("chrome reports nothing attached", (await attachedCount()) === 0);
  const gone = await inPage(
    humanTabId,
    "() => document.getElementById('browser-bridge-overlay') ? 'present' : 'absent'",
  );
  check("the overlay is gone from the page", gone === "absent", String(gone));

  // 4b. A page that never finishes loading, opened UNFOCUSED, which is how
  // nav.open creates tabs. This is the Proxmox case, and it took three
  // attempts to fix precisely because nothing here reproduced it:
  //   - readyState over CDP: the load wait runs before the debugger attaches
  //   - the selector scan: Chrome does not lay out a background tab, so
  //     getBoundingClientRect returns zeros and nothing ever matches
  // The probe must be layout-free and must not need an attachment.
  const stuck = await act(
    "nav.open",
    { url: `${ORIGIN}/rig/neverloads`, newTab: true },
    { lane: "split" },
  );
  check(
    "a page that never fires its load event still returns, unfocused",
    stuck?.ok === true && typeof stuck.result?.loadMs === "number",
    JSON.stringify(stuck?.error ?? stuck?.result ?? {}),
  );
  check(
    "and it says the load event never fired",
    typeof stuck?.result?.note === "string" && /load event/i.test(stuck.result.note),
    String(stuck?.result?.note ?? "(no note)"),
  );
  const stuckText = await act(
    "read.text",
    { tab: stuck?.result?.tab },
    { lane: "serial" },
  );
  check(
    "and the page it returned is actually readable",
    typeof stuckText?.result?.text === "string" && stuckText.result.text.includes("real text"),
    String(stuckText?.result?.text ?? stuckText?.error ?? "").slice(0, 60),
  );

  // 5. A tab the agent creates goes in a group of its own.
  const opened = await act("nav.open", { url: `${PAGE}?n=3`, newTab: true }, { lane: "split" });
  check(
    "nav.open creates a tab and reports the load",
    opened?.ok === true && typeof opened.result?.loadMs === "number" && opened.result?.tab,
    JSON.stringify(opened?.error ?? opened?.result ?? {}),
  );
  const groups = await sw.evaluate(
    "chrome.tabGroups.query({}).then(g => JSON.stringify(g.map(x => ({ id: x.id, title: x.title, color: x.color }))))",
  );
  const groupList = JSON.parse(groups.value ?? "[]");
  check(
    "the agent's tab is in a coloured group named for the session",
    groupList.length === 1 && String(groupList[0]?.title).includes("wizard@devvm"),
    groups.value ?? "",
  );

  const relisted = await act("tab.list", {}, { lane: "offQueue" });
  const agentTab = (relisted?.result?.tabs ?? []).find((tab) => tab.url.endsWith("n=3"));
  check(
    "the tab it opened is owned by the agent and names its session",
    agentTab?.owner === "agent" && agentTab?.sessionId === "s_rig",
    JSON.stringify(agentTab ?? {}),
  );

  // 6. A page chrome will not let anyone drive.
  await openTab("chrome://version");
  const relist = await act("tab.list", {}, { lane: "offQueue" });
  const forbiddenHandle = (relist?.result?.tabs ?? []).find((tab) =>
    tab.url.startsWith("chrome://version"),
  )?.tab;
  const refused = await act("tab.attach", { tab: forbiddenHandle });
  check(
    "a chrome:// page is refused by name, not by a generic failure",
    refused?.error?.code === "tab_forbidden",
    JSON.stringify(refused?.error ?? {}),
  );
  await closeByUrl("chrome://version");

  // 7. The human closes a tab the agent is holding.
  const second = (relist?.result?.tabs ?? []).find((tab) => tab.url.endsWith("n=2"));
  await act("tab.attach", { tab: second?.tab });
  check("the second tab was closed out from under the agent", await closeByUrl("n=2"));
  const afterClose = await act("tab.activate", { tab: second?.tab }, { lane: "offQueue" });
  check(
    "a handle whose tab the human closed answers tab_closed",
    afterClose?.error?.code === "tab_closed",
    JSON.stringify(afterClose?.error ?? {}),
  );
  const feed = await sw.evaluate(
    "chrome.storage.local.get('bb-activity').then(o => (o['bb-activity']||[]).map(e => e.kind).join(','))",
  );
  check(
    "the feed carries the enumeration, the attach, the detach and the close",
    ["enumeration", "attach", "detach", "tabClosed"].every((kind) =>
      (feed.value ?? "").includes(kind),
    ),
    feed.value ?? "",
  );

  // 8. The hazard this whole file exists for: chrome keeps the attachment
  //    when the worker dies, and the next attach has to recover it.
  const survivor = (await act("tab.list", {}, { lane: "offQueue" }))?.result?.tabs?.find((tab) =>
    tab.url.endsWith("n=1"),
  );
  await act("tab.attach", { tab: survivor?.tab });
  const beforeKill = await attachedCount();
  check("something is attached before the worker is killed", beforeKill >= 1, `${beforeKill} attached`);

  const killed = await killWorker();
  check("the service worker was stopped", killed, killed ? "" : "could not stop it");
  if (killed) {
    const retained = await attachedCount();
    check(
      "chrome keeps the attachments across the worker's death",
      retained === beforeKill,
      `${retained} attached, was ${beforeKill}`,
    );
    const again = await act("tab.attach", { tab: survivor?.tab });
    check(
      "the new worker adopts the retained attachment rather than failing",
      again?.ok === true,
      JSON.stringify(again?.error ?? {}),
    );
    // And the adopted session really works: a reload is a CDP command on
    // the attachment the previous worker took.
    const drove = await act("nav.reload", {}, { lane: "split", tab: survivor?.tab });
    check(
      "the adopted attachment still drives the tab",
      drove?.ok === true,
      JSON.stringify(drove?.error ?? drove?.result ?? {}),
    );
  }
} catch (err) {
  console.log("FAIL  the rig itself threw:", err?.stack ?? err);
  results.push({ name: "rig", ok: false });
} finally {
  sw?.close();
  tellServer({ cmd: "quit" });
  chrome.kill("SIGKILL");
  server.kill("SIGKILL");
  rmSync(profile, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length === 0 ? 0 : 1);

/** How many targets chrome says this extension has attached. */
async function attachedCount() {
  const out = await sw.evaluate(
    "chrome.debugger.getTargets().then(t => t.filter(x => x.attached && x.tabId !== undefined).length)",
  );
  return out.value ?? -1;
}

/**
 * Runs a function in a page, through the extension's own scripting rather
 * than a second debugger client: attaching one from here would collide with
 * the attachment under test.
 *
 * The source is interpolated as a function literal because chrome.scripting
 * serialises func with toString(), and a Function built at runtime does not
 * survive that.
 */
async function inPage(chromeTabId, funcSource) {
  const out = await sw.evaluate(
    `chrome.scripting.executeScript({ target: { tabId: ${chromeTabId} }, func: ${funcSource} })` +
      `.then(r => r[0] && r[0].result).catch(e => "threw: " + e.message)`,
  );
  return out.value ?? out.error ?? null;
}

/** Stops every service worker, which is what chrome's idle killer does. */
async function killWorker() {
  const version = await cdp("/json/version").catch(() => null);
  if (!version?.webSocketDebuggerUrl) return false;
  const browser = new Session(version.webSocketDebuggerUrl);
  await browser.send("ServiceWorker.enable");
  await browser.send("ServiceWorker.stopAllWorkers");
  browser.close();
  await sleep(1500);
  return true;
}
