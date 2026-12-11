// The command rig: every command in the v1 surface, against a real page in
// a real Chromium.
//
//   yarn build && node rig/commands.mjs dist
//
// The unit tests stub the page, because what a page returns is the page's
// behaviour and not this extension's. This answers the other half: does the
// CDP call this extension makes actually do the thing. Does a dispatched
// mouse event really increment a counter the page owns, does insertText
// really land in an input, does Page.captureScreenshot really produce a
// PNG, does a confirm() dialog really reach Page.handleJavaScriptDialog.
//
// It runs in about 50 seconds and shares rig/server.mjs with the other two.

import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The version comes from the manifest under test, never a literal. A
// hard-coded "0.1.0" here turned the 0.1.2 bump into two red rig checks
// against an extension that was reporting its own version correctly.
const EXPECTED_VERSION = JSON.parse(
  readFileSync(new URL("../manifest.json", import.meta.url), "utf8"),
).version;


const EXT = process.argv[2];
if (!EXT) {
  console.error("usage: node commands.mjs <path to dist>");
  process.exit(2);
}

const APP = "https://browser-bridge.viktorbarzin.me/rig/app";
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
  const actionId = `a_cmd${actionCounter}`;
  tellServer({
    cmd: "send",
    event: "action",
    data: {
      actionId,
      sessionId: "s_rig",
      type,
      params,
      createdAt: Date.now(),
      timeoutMs: 15000,
      expiresAt: Date.now() + 45000,
      lane: "serial",
      replay: false,
      agentLabel: "wizard@devvm",
      ...extra,
    },
  });
  const posted = await waitFor(
    "post",
    (line) => line.path === "/v1/results" && line.body?.actionId === actionId,
    20000,
  );
  return posted?.body ?? null;
}

const profile = mkdtempSync(join(tmpdir(), "bb-cmd-"));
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
    "--remote-debugging-port=9336",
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
  const res = await fetch(`http://127.0.0.1:9336${path}`);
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

async function openTab(url) {
  await fetch(`http://127.0.0.1:9336/json/new?${encodeURIComponent(url)}`, { method: "PUT" });
  await sleep(900);
}

/** Reads something out of the page through the extension's own scripting. */
async function inPage(chromeTabId, funcSource) {
  const out = await sw.evaluate(
    `chrome.scripting.executeScript({ target: { tabId: ${chromeTabId} }, func: ${funcSource} })` +
      `.then(r => r[0] && r[0].result).catch(e => "threw: " + e.message)`,
  );
  return out.value ?? out.error ?? null;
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

  await openTab(APP);
  const listed = await act("tab.list", {}, { lane: "offQueue" });
  const target = (listed?.result?.tabs ?? []).find((tab) => tab.url.includes("/rig/app"));
  const tab = target?.tab;
  const chromeTabId = target?.chromeTabId;
  check("the rig page is enumerated", Boolean(tab), tab ?? "");

  // ----------------------------------------------------------- navigation

  const where = await act("nav.url", {}, { tab });
  check(
    "nav.url reads the location and the readyState from the page",
    where?.result?.readyState === "complete" && where.result.url.includes("/rig/app"),
    JSON.stringify(where?.result ?? where?.error ?? {}),
  );

  const toPage2 = await act("nav.open", { url: `${APP}?page=2` }, { tab, lane: "split" });
  check(
    "nav.open navigates the tab it was given",
    toPage2?.result?.url?.includes("page=2") && toPage2.result.statusCode === 200,
    JSON.stringify(toPage2?.error ?? toPage2?.result ?? {}),
  );

  const back = await act("nav.back", {}, { tab });
  check(
    "nav.back returns to the previous page",
    back?.ok === true && !String(back.result?.url ?? "").includes("page=2"),
    JSON.stringify(back?.error ?? back?.result ?? {}),
  );

  const forward = await act("nav.forward", {}, { tab });
  check(
    "nav.forward goes the other way",
    forward?.ok === true && String(forward.result?.url ?? "").includes("page=2"),
    JSON.stringify(forward?.error ?? forward?.result ?? {}),
  );
  await act("nav.back", {}, { tab });

  // -------------------------------------------------------------- reading

  const text = await act("read.text", { selector: "#intro" }, { tab });
  check(
    "read.text reads the element's text",
    text?.result?.text === "The quick brown fox jumps over the lazy dog.",
    JSON.stringify(text?.result ?? text?.error ?? {}),
  );

  const truncated = await act("read.text", { selector: "#intro", maxChars: 9 }, { tab });
  check(
    "read.text truncates and spills the rest into a blob",
    truncated?.result?.truncated === true && typeof truncated.blobId === "string",
    JSON.stringify(truncated?.result ?? {}) + " " + String(truncated?.blobId),
  );

  const html = await act("read.html", { selector: "#intro", inner: true }, { tab });
  check(
    "read.html reads innerHTML when asked",
    html?.result?.html === "The quick brown fox jumps over the lazy dog.",
    String(html?.result?.html ?? html?.error?.code ?? "").slice(0, 60),
  );

  const query = await act("read.query", { selector: "button", attrs: true }, { tab });
  check(
    "read.query counts the matches and describes them",
    query?.result?.count === 4 && query.result.matches[0]?.tag === "button" &&
      typeof query.result.matches[0]?.attrs?.id === "string" &&
      query.result.matches[0]?.box?.width > 0,
    JSON.stringify(query?.result?.matches?.[0] ?? query?.error ?? {}),
  );

  const missing = await act("read.query", { selector: "#nothing-here" }, { tab });
  check(
    "a query that matches nothing is an answer, not a failure",
    missing?.ok === true && missing.result?.count === 0,
    JSON.stringify(missing?.result ?? missing?.error ?? {}),
  );

  const evaluated = await act(
    "read.eval",
    { expression: "document.querySelectorAll('button').length" },
    { tab },
  );
  check(
    "read.eval returns the value and its type",
    evaluated?.result?.value === 4 && evaluated.result.type === "number",
    JSON.stringify(evaluated?.result ?? evaluated?.error ?? {}),
  );

  const threw = await act("read.eval", { expression: "notAFunction()" }, { tab });
  check(
    "a page-side throw comes back as js_error with what the page said",
    threw?.error?.code === "js_error" && /not defined|not a function/.test(threw.error.message),
    JSON.stringify(threw?.error ?? {}),
  );

  const shot = await act("read.screenshot", {}, { tab });
  const blob = seen("blob").pop();
  check(
    "read.screenshot uploads a real png and reports its size",
    shot?.result?.bytes > 1000 && blob?.magic === "89504e47",
    JSON.stringify({ ...(shot?.result ?? {}), magic: blob?.magic }),
  );

  const clipped = await act("read.screenshot", { selector: "#heading" }, { tab });
  check(
    "a clipped screenshot is smaller than the whole viewport",
    clipped?.result?.bytes > 0 && clipped.result.width < shot.result.width,
    JSON.stringify(clipped?.result ?? clipped?.error ?? {}),
  );

  // ---------------------------------------------------------------- input

  await act("input.click", { selector: "#go" }, { tab });
  const clicks = await inPage(chromeTabId, "() => document.getElementById('clicks').textContent");
  check("input.click really fires the page's own click handler", clicks === "1", String(clicks));

  await act("input.click", { selector: "#go", double: true }, { tab });
  const afterDouble = await inPage(
    chromeTabId,
    "() => document.getElementById('clicks').textContent",
  );
  check("a double click lands twice", afterDouble === "3", String(afterDouble));

  await act("input.hover", { selector: "#go" }, { tab });
  const hovers = await inPage(chromeTabId, "() => document.getElementById('hovers').textContent");
  check("input.hover moves the pointer over the element", Number(hovers) > 0, String(hovers));

  const typed = await act(
    "input.type",
    { selector: "#email", text: "viktor@example.com" },
    { tab },
  );
  const typedValue = await inPage(chromeTabId, "() => document.getElementById('email').value");
  check(
    "input.type puts the text in the field",
    typedValue === "viktor@example.com" && typed?.result?.chars === 18,
    String(typedValue),
  );

  await act("input.type", { selector: "#who", text: "replaced", clear: true }, { tab });
  const cleared = await inPage(chromeTabId, "() => document.getElementById('who').value");
  check("--clear empties a field that already had something in it", cleared === "replaced", String(cleared));

  const filled = await act(
    "input.fill",
    {
      fields: [
        { selector: "#who", value: "from fill" },
        { selector: "#email", value: "two@example.com" },
        { selector: "#missing", value: "x" },
      ],
    },
    { tab },
  );
  const fieldValues = await inPage(
    chromeTabId,
    "() => document.getElementById('who').value + '|' + document.getElementById('email').value",
  );
  check(
    "input.fill sets a whole form in one action and names what it could not",
    filled?.result?.filled === 2 &&
      filled.result.failed?.[0]?.selector === "#missing" &&
      fieldValues === "from fill|two@example.com",
    JSON.stringify(filled?.result ?? filled?.error ?? {}),
  );

  const selected = await act("input.select", { selector: "#country", value: "bg" }, { tab });
  const selectValue = await inPage(chromeTabId, "() => document.getElementById('country').value");
  check(
    "input.select picks the option and reports what was on offer",
    selectValue === "bg" && selected?.result?.options?.length === 2,
    JSON.stringify(selected?.result ?? selected?.error ?? {}),
  );

  const badOption = await act("input.select", { selector: "#country", value: "de" }, { tab });
  check(
    "a value no option matches lists the options in the hint",
    badOption?.error?.code === "selector_not_found" &&
      String(badOption.error.hint).includes("United Kingdom"),
    JSON.stringify(badOption?.error ?? {}),
  );

  await act("input.press", { key: "a", modifiers: ["ctrl"] }, { tab });
  const afterCtrlA = await inPage(chromeTabId, "() => document.getElementById('email').value");
  check(
    "ctrl+a does not type the letter a into the page",
    afterCtrlA === "two@example.com",
    String(afterCtrlA),
  );

  const scrolled = await act("input.scroll", { dy: 1500 }, { tab });
  check(
    "input.scroll moves the page and reports where it stopped",
    scrolled?.result?.scrollY > 1000,
    JSON.stringify(scrolled?.result ?? scrolled?.error ?? {}),
  );

  const toBottom = await act("input.scroll", { selector: "#bottom" }, { tab });
  check(
    "scrolling to an element reaches the bottom of the page",
    toBottom?.result?.atBottom === true,
    JSON.stringify(toBottom?.result ?? {}),
  );
  await act("input.scroll", { dy: -4000 }, { tab });

  const gone = await act("input.click", { selector: "#not-a-real-button" }, { tab });
  check(
    "a click at a selector that matches nothing says so by name",
    gone?.error?.code === "selector_not_found" && gone.error.message.includes("#not-a-real-button"),
    JSON.stringify(gone?.error ?? {}),
  );

  // --------------------------------------------------------------- dialog

  const noDialog = await act("input.dialog", { accept: true }, { tab });
  check(
    "input.dialog says dialog_absent when there is none",
    noDialog?.error?.code === "dialog_absent",
    JSON.stringify(noDialog?.error ?? {}),
  );

  await act("input.click", { selector: "#dialoger" }, { tab });
  await sleep(1200); // the page opens the confirm 600 ms after the click
  const handled = await act("input.dialog", { accept: true }, { tab });
  check(
    "input.dialog handles a real confirm() the page opened",
    handled?.result?.handled === true && handled.result.dialogType === "confirm" &&
      handled.result.message === "Delete everything?",
    JSON.stringify(handled?.result ?? handled?.error ?? {}),
  );

  // -------------------------------------------------------------- waiting

  await act("nav.reload", {}, { tab, lane: "split" });
  const waited = await act(
    "wait.for",
    { selector: "#later" },
    { tab, lane: "offQueue", timeoutMs: 8000 },
  );
  check(
    "wait-for polls until the element appears",
    waited?.result?.matched === true && waited.result.what === "selector",
    JSON.stringify(waited?.result ?? waited?.error ?? {}),
  );

  const waitedText = await act(
    "wait.for",
    { texts: ["it is ready now"] },
    { tab, lane: "offQueue", timeoutMs: 8000 },
  );
  check(
    "wait-for matches on text the page is showing",
    waitedText?.result?.what === "text",
    JSON.stringify(waitedText?.result ?? waitedText?.error ?? {}),
  );

  const waitFail = await act(
    "wait.for",
    { selector: "#never" },
    { tab, lane: "offQueue", timeoutMs: 2000 },
  );
  check(
    "a wait that never matches names what it was waiting for",
    waitFail?.error?.code === "timeout" && waitFail.error.message.includes("#never"),
    JSON.stringify(waitFail?.error ?? {}),
  );

  // ---------------------------------------------------------- diagnostics

  await act("input.click", { selector: "#noisy" }, { tab });
  await sleep(300);
  const console_ = await act("diag.console", { tail: 5 }, { tab });
  const lines = console_?.result?.entries ?? [];
  check(
    "diag.console reports what the page printed, with levels and a source",
    lines.length === 3 &&
      lines.map((line) => line.level).join(",") === "log,warn,error" &&
      lines[0].text === "the button was clicked" &&
      String(lines[0].source).includes("/rig/app"),
    JSON.stringify(lines[0] ?? console_?.error ?? {}),
  );

  const errorsOnly = await act("diag.console", { level: "error", countOnly: true }, { tab });
  check(
    "it filters by level",
    errorsOnly?.result?.count === 1 && errorsOnly.result.entries === undefined,
    JSON.stringify(errorsOnly?.result ?? {}),
  );

  await act("input.click", { selector: "#fetcher" }, { tab });
  await sleep(500);
  const network = await act("diag.network", {}, { tab });
  const fetched = (network?.result?.requests ?? []).find((request) =>
    request.url.includes("/rig/data.json"),
  );
  check(
    "diag.network captures the request the page made",
    Boolean(fetched) && fetched.status === 200 && fetched.method === "GET",
    JSON.stringify(fetched ?? network?.result ?? network?.error ?? {}),
  );

  const body = await act(
    "diag.network",
    { requestId: fetched?.id ?? 1, wantBody: true },
    { tab },
  );
  const bodyBlob = seen("blob").pop();
  check(
    "it fetches the response body into a blob when asked",
    typeof body?.result?.responseBlobId === "string" &&
      String(bodyBlob?.head).includes("from the rig"),
    JSON.stringify({ blobId: body?.result?.responseBlobId, head: bodyBlob?.head }),
  );

  await act("diag.emulate", { viewport: { width: 390, height: 844, dpr: 3, mobile: true } }, { tab });
  const width = await act("read.eval", { expression: "innerWidth" }, { tab });
  check(
    "diag.emulate really resizes the page's viewport",
    width?.result?.value === 390,
    JSON.stringify(width?.result ?? width?.error ?? {}),
  );

  const scheme = await act("diag.emulate", { colorScheme: "dark" }, { tab });
  const isDark = await act(
    "read.eval",
    { expression: "matchMedia('(prefers-color-scheme: dark)').matches" },
    { tab },
  );
  check(
    "it forces the colour scheme the page sees",
    scheme?.result?.applied?.includes("colorScheme") && isDark?.result?.value === true,
    JSON.stringify(isDark?.result ?? {}),
  );

  const reset = await act("diag.emulate", { reset: true }, { tab });
  const widthAgain = await act("read.eval", { expression: "innerWidth" }, { tab });
  check(
    "--reset puts the viewport and the scheme back",
    reset?.result?.cleared?.includes("viewport") && widthAgain?.result?.value !== 390,
    JSON.stringify({ cleared: reset?.result?.cleared, width: widthAgain?.result?.value }),
  );

  // ------------------------------------------------- the rest of the tabs

  const ping = await act("ctl.ping", {}, { lane: "offQueue" });
  check(
    "ping answers with the build and the queue",
    ping?.result?.extensionVersion === EXPECTED_VERSION && typeof ping.result.roundTripMs === "number",
    JSON.stringify(ping?.result ?? {}),
  );

  const activated = await act("tab.activate", { tab }, { lane: "offQueue" });
  check("tab.activate focuses the tab", activated?.result?.focused === true);

  const detached = await act("tab.detach", { tab }, { lane: "offQueue" });
  check(
    "tab.detach hands the tab back and names what it cleared",
    detached?.result?.wasAttached === true,
    JSON.stringify(detached?.result ?? {}),
  );

  const opened = await act("nav.open", { url: `${APP}?page=3`, newTab: true }, { lane: "split" });
  const closed = await act("tab.close", { tab: opened?.result?.tab }, { lane: "offQueue" });
  check(
    "close-tab closes a tab the agent opened and says who owned it",
    closed?.result?.closed === true && closed.result.owner === "agent",
    JSON.stringify(closed?.result ?? closed?.error ?? {}),
  );

  // ----------------------------------------------------- the popup, for real

  const extensionId = new URL(worker.url).host;
  await openTab(`chrome-extension://${extensionId}/popup.html`);
  const targets = await cdp("/json/list");
  const popupTarget = targets.find((t) => t.url.endsWith("/popup.html"));
  const popup = new Session(popupTarget.webSocketDebuggerUrl);
  await popup.send("Runtime.enable");
  await sleep(1500);

  const panel = await popup.evaluate("document.body.innerText");
  const panelText = String(panel.value ?? "");
  check(
    "the popup names the tab each action touched, by title and origin",
    panelText.includes("Command rig") && panelText.includes("browser-bridge.viktorbarzin.me"),
    panelText.replace(/\n/g, " | ").slice(0, 400),
  );
  check(
    "it shows what has run and what is attached",
    /actions in the last minute/.test(panelText) && /tabs? held/.test(panelText),
    "",
  );
  const feedCount = await popup.evaluate("document.querySelectorAll('.entry').length");
  check("the feed has lines in it", Number(feedCount.value) > 5, String(feedCount.value));

  const shotPanel = await popup.send("Page.captureScreenshot", { format: "png" });
  if (shotPanel.result?.data) {
    const { writeFileSync } = await import("node:fs");
    writeFileSync(
      new URL("./popup-commands.png", import.meta.url),
      Buffer.from(shotPanel.result.data, "base64"),
    );
    check("the popup was captured", true, "popup-commands.png");
  }

  // The kill switch, from the button, with the server already gone.
  tellServer({ cmd: "dropStream" });
  await popup.evaluate("document.getElementById('stop').click(), 'clicked'");
  await sleep(600);
  const buttonNow = await popup.evaluate("document.getElementById('stop').textContent");
  check(
    "Stop flips the button without waiting for anything",
    buttonNow.value === "Resume",
    String(buttonNow.value),
  );
  const stopState = await sw.evaluate(
    "chrome.storage.local.get('bb-stop').then(o => JSON.stringify(o['bb-stop']))",
  );
  check(
    "and the worker really stopped",
    String(stopState.value ?? "").includes('"stopped":true'),
    String(stopState.value ?? ""),
  );
  // The rig itself holds a DevTools session on the popup tab, and chrome
  // counts that as an attachment like any other, so the question is about
  // page tabs rather than about this extension's own pages.
  const attachedAfterStop = await sw.evaluate(
    "chrome.debugger.getTargets().then(t => JSON.stringify(" +
      "t.filter(x => x.attached && x.tabId !== undefined).map(x => x.url)))",
  );
  const stillAttached = JSON.parse(attachedAfterStop.value ?? "[]").filter(
    (url) => !url.startsWith("chrome-extension://"),
  );
  check(
    "every debugger attachment on a page was dropped by the stop",
    stillAttached.length === 0,
    attachedAfterStop.value ?? "",
  );
  popup.close();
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
