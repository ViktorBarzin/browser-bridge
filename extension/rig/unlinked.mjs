// The unlinked rig: an extension that never finishes enrolling, in a real
// Chromium, proving it opens the enrolment page once and never again on its
// own.
//
//   yarn build && node rig/unlinked.mjs dist
//
// Why this exists. Until 2026-09-27 an unlinked extension reopened the
// enrolment page every ten minutes for as long as it stayed unlinked, and
// again on every release, because onInstalled ignored its reason. The unit
// tests never saw it: they asserted a tab opened on activation, which was
// the bug, written down as the spec. Viktor saw it as a stack of tabs.
//
// The ten minute reopen window is too slow to wait out, so this backdates
// the clock it reads. The old code then reopens on the next activation; the
// new code does not. Run it against the old build and it goes red.
//
// Takes about two minutes, most of it one real wake alarm.

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const EXT = process.argv[2];
if (!EXT) {
  console.error("usage: node unlinked.mjs <path to dist>");
  process.exit(2);
}

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  ${detail}` : ""}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- the stand-in server, holding enrolment open so nothing ever links ---
const serverLines = [];
const server = spawn("node", [new URL("./server.mjs", import.meta.url).pathname, "--hold-enrol"], {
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
    if (line) serverLines.push(JSON.parse(line));
  }
});
const enrolPages = () => serverLines.filter((l) => l.event === "enrol-page");

// --- Chromium, not branded Chrome: Chrome 137 dropped --load-extension ---
const PORT = 9335;
const profile = mkdtempSync(join(tmpdir(), "bb-unlinked-"));
const BROWSER =
  process.env.BB_CHROME ?? `${process.env.HOME}/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome`;
const chrome = spawn(
  BROWSER,
  [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    `--user-data-dir=${profile}`,
    `--load-extension=${EXT}`,
    `--disable-extensions-except=${EXT}`,
    `--remote-debugging-port=${PORT}`,
    "--host-resolver-rules=MAP browser-bridge.viktorbarzin.me 127.0.0.1:8443",
    "--ignore-certificate-errors",
    "--no-first-run",
    "--no-default-browser-check",
    "about:blank",
  ],
  { stdio: ["ignore", "ignore", "ignore"] },
);

const cdpTargets = () => fetch(`http://127.0.0.1:${PORT}/json/list`).then((r) => r.json());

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
    const reply = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (reply.result?.exceptionDetails) return { error: reply.result.exceptionDetails.text ?? "threw" };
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
    const targets = await cdpTargets().catch(() => []);
    const w = targets.find((t) => t.type === "service_worker" && t.url.includes("sw.js"));
    if (w) return w;
    await sleep(500);
  }
  return null;
}

async function killWorker() {
  const version = await fetch(`http://127.0.0.1:${PORT}/json/version`).then((r) => r.json());
  const browser = new Session(version.webSocketDebuggerUrl);
  await browser.send("ServiceWorker.enable");
  await browser.send("ServiceWorker.stopAllWorkers");
  browser.close();
  await sleep(1500);
}

async function closeEnrolTabs() {
  for (const t of await cdpTargets()) {
    if (t.type === "page" && (t.url || "").includes("/enrol")) {
      await fetch(`http://127.0.0.1:${PORT}/json/close/${t.id}`).catch(() => undefined);
    }
  }
}

let sw = null;
try {
  await sleep(2500);
  const worker = await findWorker();
  check("the service worker registered", Boolean(worker));
  if (!worker) throw new Error("no service worker");
  const extensionId = new URL(worker.url).host;

  // 1. First install: the one time a tab may open on its own. Wait for the
  // page to actually be requested rather than for a fixed time: an earlier
  // version slept 2s, the install page arrived later, and was then counted
  // as a "reopen", which is exactly the mislabelling a rig must not do.
  const firstBy = Date.now() + 30_000;
  while (enrolPages().length === 0 && Date.now() < firstBy) await sleep(200);
  await sleep(3000); // settle, so a second install-time opener would show up
  check("a first install opens the enrolment page exactly once", enrolPages().length === 1, `${enrolPages().length} opened`);

  // The person closes it without connecting, which is the situation that
  // used to grow tabs.
  await closeEnrolTabs();

  // 2. Backdate the reopen clock past the old ten minute window, then force
  // a fresh activation. The old build reopens the page here.
  sw = new Session(worker.webSocketDebuggerUrl);
  await sw.send("Runtime.enable");
  const eleven = await sw.evaluate(
    "chrome.storage.local.set({ 'bb-enrol-opened-at': Date.now() - 11 * 60 * 1000 }).then(() => 'backdated')",
  );
  check("the reopen clock was backdated past ten minutes", eleven.value === "backdated", String(eleven.value ?? eleven.error));
  sw.close();
  sw = null;

  await killWorker();
  // One real wake alarm brings the worker back and runs activate().
  const before = enrolPages().length;
  await sleep(70_000);
  const reopened = enrolPages().length - before;
  check(
    "nothing reopens the page on its own after the first install",
    reopened === 0,
    reopened === 0 ? "0 new tabs over a wake and a fresh activation" : `${reopened} new enrolment tab(s)`,
  );

  // 3. The way back: the popup names the button, and the button works.
  const res = await fetch(
    `http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(`chrome-extension://${extensionId}/popup.html`)}`,
    { method: "PUT" },
  );
  const popupTarget = await res.json();
  const popup = new Session(popupTarget.webSocketDebuggerUrl);
  await popup.send("Runtime.enable");
  await sleep(1500);

  const row = await popup.evaluate("(() => { const r = document.getElementById('connectRow'); return r ? String(!r.hidden) : 'missing'; })()");
  check("the popup shows a Connect button when unlinked", row.value === "true", String(row.value));
  const note = await popup.evaluate("document.getElementById('note').textContent");
  check("and tells the person to press it", /Connect/.test(note.value ?? ""), note.value ?? "");

  await popup.send("Emulation.setDeviceMetricsOverride", { width: 360, height: 520, deviceScaleFactor: 1, mobile: false });
  const shot = await popup.send("Page.captureScreenshot", { format: "png" });
  if (shot.result?.data) {
    writeFileSync(new URL("./popup-unlinked.png", import.meta.url), Buffer.from(shot.result.data, "base64"));
    check("the unlinked popup was captured", true, "popup-unlinked.png");
  }

  const pressedBefore = enrolPages().length;
  await popup.evaluate("document.getElementById('connect').click(), 'clicked'");
  await sleep(2500);
  check("pressing Connect opens the enrolment page", enrolPages().length === pressedBefore + 1, `${enrolPages().length - pressedBefore} opened`);
  popup.close();
} catch (err) {
  check("the rig ran to the end", false, String(err));
} finally {
  sw?.close();
  chrome.kill("SIGKILL");
  server.stdin.write(JSON.stringify({ cmd: "quit" }) + "\n");
  setTimeout(() => server.kill("SIGKILL"), 500);
  try {
    rmSync(profile, { recursive: true, force: true });
  } catch {
    /* a locked profile dir is not worth failing the rig over */
  }
  const passed = results.filter((r) => r.ok).length;
  console.log(`\n${passed}/${results.length} checks passed`);
  process.exitCode = passed === results.length ? 0 : 1;
}
