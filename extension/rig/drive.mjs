// The rig: the built extension, loaded into a real Chromium, driven end to
// end against a stand-in server.
//
//   yarn build && node rig/drive.mjs dist
//
// It takes about two minutes, most of which is waiting out two real 30 second
// wake alarms to prove the kill switch is not undone by one.
//
// This exists because the unit tests cannot reach the things that actually
// break in MV3. Whether Chrome really registers the service worker, whether
// chrome.alarms really grants a 30 second period, whether the origin check on
// externally_connectable really admits our enrolment page, whether a stop
// written to storage really survives into the next worker: none of that has
// an answer outside a browser.
//
// browser-bridge.viktorbarzin.me is mapped to the local server with
// --host-resolver-rules, so the page's ORIGIN is the production one and the
// extension's origin check is exercised for real rather than relaxed.
//
// Chromium rather than the Google Chrome on this box: Chrome 137 removed
// --load-extension from branded stable builds, so an unpacked extension
// cannot be loaded into it at all. Set BB_CHROME to point elsewhere.

import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  console.error("usage: node drive.mjs <path to dist>");
  process.exit(2);
}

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
      console.log("  server:", line);
    }
  }
});
function tellServer(command) {
  server.stdin.write(JSON.stringify(command) + "\n");
}
function seen(event, predicate = () => true) {
  return serverLines.filter((line) => line.event === event).filter(predicate);
}
async function waitFor(event, predicate = () => true, ms = 60000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const hit = seen(event, predicate);
    if (hit.length > 0) return hit[hit.length - 1];
    await sleep(100);
  }
  return null;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const profile = mkdtempSync(join(tmpdir(), "bb-rig-"));
// Chromium, not the branded Google Chrome on this box: Chrome 137 removed
// --load-extension from stable builds, so an unpacked extension cannot be
// loaded into it at all. This is Playwright's bundled Chromium, same engine.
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
    "--remote-debugging-port=9333",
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
  if (/ERROR|FATAL/.test(text) && !/cert|GPU|gpu|Vulkan|dbus|DevTools listening/.test(text)) {
    console.log("  chrome:", text.trim().slice(0, 300));
  }
});

async function cdpTargets() {
  const res = await fetch("http://127.0.0.1:9333/json/list");
  return res.json();
}

// A minimal CDP session over the built-in WebSocket.
class Session {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.next = 1;
    this.waiting = new Map();
    this.events = [];
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve, { once: true });
      this.ws.addEventListener("error", reject, { once: true });
    });
    this.ws.addEventListener("message", (message) => {
      const frame = JSON.parse(message.data);
      if (frame.id && this.waiting.has(frame.id)) {
        this.waiting.get(frame.id)(frame);
        this.waiting.delete(frame.id);
      } else if (frame.method) {
        this.events.push(frame);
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
      /* closing a closed socket */
    }
  }
}

/** Opens the popup as a tab and returns a CDP session on it. */
async function openPopup(extensionId) {
  const res = await fetch(
    `http://127.0.0.1:9333/json/new?${encodeURIComponent(`chrome-extension://${extensionId}/popup.html`)}`,
    { method: "PUT" },
  );
  const target = await res.json();
  const session = new Session(target.webSocketDebuggerUrl);
  await session.send("Runtime.enable");
  await sleep(1200);
  return { session, targetId: target.id };
}

async function closeTarget(targetId) {
  await fetch(`http://127.0.0.1:9333/json/close/${targetId}`).catch(() => undefined);
}

async function findWorker(tries = 120) {
  for (let i = 0; i < tries; i++) {
    const targets = await cdpTargets().catch(() => []);
    const worker = targets.find((t) => t.type === "service_worker" && t.url.includes("sw.js"));
    if (worker) return worker;
    await sleep(500);
  }
  return null;
}

let sw = null;
try {
  await sleep(2500);

  const worker = await findWorker();
  check("the service worker registered and is running", Boolean(worker), worker?.url ?? "");
  if (!worker) throw new Error("no service worker");

  sw = new Session(worker.webSocketDebuggerUrl);
  await sw.send("Runtime.enable");

  // 1. Enrolment opened itself and the handoff completed.
  const enrolPage = await waitFor("enrol-page");
  check("the extension opened the enrolment page on install", Boolean(enrolPage));
  check(
    "it passed its own extension id and a 43 character nonce",
    enrolPage?.ext?.length === 32 && enrolPage?.nonce?.length === 43,
    `ext=${enrolPage?.ext} nonceLen=${enrolPage?.nonce?.length}`,
  );

  const handoff = await waitFor("rig", (line) => line.path === "/rig/handoff");
  check(
    "the page handed the credential over and the extension accepted it",
    handoff?.body === '{"ok":true}',
    handoff?.body ?? "no reply",
  );

  // 2. The stream opened, with the credential in headers.
  const stream = await waitFor("stream-open");
  check("the extension opened the action stream", Boolean(stream));
  check(
    "the credential travels in headers, not the query string",
    stream?.browser === "b_rigtest" && stream?.keyLen === 43 && stream?.queryHadKey === false,
  );
  check("it reports its build version", stream?.version === EXPECTED_VERSION, `${stream?.version ?? ""} (want ${EXPECTED_VERSION})`);

  // 3. Survival mechanisms that are visible from inside.
  const alarms = await sw.evaluate("chrome.alarms.getAll().then(a => JSON.stringify(a))");
  const parsed = JSON.parse(alarms.value ?? "[]");
  check(
    "the 30 second wake alarm exists (survival mechanism 3)",
    parsed.length === 1 && parsed[0].name === "bb-wake" && parsed[0].periodInMinutes === 0.5,
    alarms.value ?? "",
  );

  const nav = await sw.evaluate(
    "JSON.stringify({committed: chrome.webNavigation.onCommitted.hasListeners()})",
  );
  check(
    "no webNavigation listener is attached while nothing waits on one (mechanism 5)",
    nav.value === '{"committed":false}',
    nav.value ?? nav.error ?? "",
  );

  const stored = await sw.evaluate("chrome.storage.local.get(null).then(o => Object.keys(o).sort().join(','))");
  check(
    "the credential and the stop state are in chrome.storage.local",
    (stored.value ?? "").includes("bb-credential"),
    stored.value ?? "",
  );

  // 4. An action the spine cannot run is answered, not dropped.
  tellServer({
    cmd: "send",
    event: "action",
    data: {
      actionId: "a_rig1",
      sessionId: "s_rig",
      type: "input.click",
      params: { selector: "#go" },
      createdAt: Date.now(),
      timeoutMs: 60000,
      expiresAt: Date.now() + 90000,
      lane: "serial",
      replay: false,
    },
  });
  const result = await waitFor("post", (line) => line.path === "/v1/results");
  check(
    "an action reaches the extension and comes back as a result",
    result?.body?.actionId === "a_rig1" && result?.body?.ok === false,
    JSON.stringify(result?.body?.error ?? {}),
  );

  // 5. A malformed frame does not take the stream down.
  const before = seen("stream-closed").length;
  tellServer({ cmd: "send", event: "action", data: { actionId: null, type: 42 } });
  tellServer({ cmd: "send", event: "notAFrameType", data: { hello: "world" } });
  await sleep(1200);
  check(
    "a malformed frame and an unknown event name are dropped, stream stays open",
    seen("stream-closed").length === before,
  );

  // 6. An action already answered is not run twice.
  tellServer({
    cmd: "send",
    event: "action",
    data: {
      actionId: "a_rig1",
      sessionId: "s_rig",
      type: "input.click",
      createdAt: Date.now(),
      timeoutMs: 60000,
      expiresAt: Date.now() + 90000,
      lane: "serial",
      replay: true,
    },
  });
  await sleep(1200);
  check(
    "a resend of an answered action is dropped rather than answered twice",
    seen("post", (line) => line.path === "/v1/results" && line.body?.actionId === "a_rig1").length === 1,
  );

  // 7. The kill switch, pressed in the real popup.
  const extensionId = new URL(worker.url).host;
  const popup = await openPopup(extensionId);

  const rendered = await popup.session.evaluate("document.body.innerText");
  check(
    "the popup renders live status from the worker",
    (rendered.value ?? "").includes("connected"),
    (rendered.value ?? "").replace(/\n/g, " | ").slice(0, 110),
  );
  const identity = await popup.session.evaluate("document.getElementById('identity').textContent");
  check(
    "the popup names the identity this chrome is enrolled as",
    (identity.value ?? "") !== "" && identity.value !== "not enrolled",
    identity.value ?? "",
  );

  await popup.session.send("Emulation.setDeviceMetricsOverride", {
    width: 360,
    height: 520,
    deviceScaleFactor: 2,
    mobile: false,
  });
  const shot = await popup.session.send("Page.captureScreenshot", { format: "png" });
  if (shot.result?.data) {
    writeFileSync(new URL("./popup-light.png", import.meta.url), Buffer.from(shot.result.data, "base64"));
    check("the popup rendered and was captured", true, "popup-light.png");
  } else {
    check("the popup rendered and was captured", false);
  }

  const stopBefore = seen("stream-closed").length;
  await popup.session.evaluate("document.getElementById('stop').click(), 'clicked'");
  await sleep(2500);

  const closed = await waitFor("stream-closed", () => seen("stream-closed").length > stopBefore, 8000);
  check("Stop drops the stream", Boolean(closed));
  const stopPost = await waitFor("post", (line) => line.path === "/v1/control/stop", 8000);
  check("Stop tells the server too, best effort", Boolean(stopPost));

  const shotStopped = await popup.session.send("Page.captureScreenshot", { format: "png" });
  if (shotStopped.result?.data) {
    writeFileSync(
      new URL("./popup-stopped.png", import.meta.url),
      Buffer.from(shotStopped.result.data, "base64"),
    );
  }

  const buttonNow = await popup.session.evaluate("document.getElementById('stop').textContent");
  check("the popup offers Resume once stopped", buttonNow.value === "Resume", buttonNow.value ?? "");

  const stopState = await sw.evaluate(
    "chrome.storage.local.get('bb-stop').then(o => JSON.stringify(o['bb-stop']))",
  );
  check(
    "the stop is written to storage, so a new worker will not connect",
    (stopState.value ?? "").includes('"stopped":true'),
    stopState.value ?? "",
  );

  // 8. The kill switch is not undone by the wake alarm. The alarm fires every
  //    30 seconds on its own; this waits out two of them.
  const connectionsBefore = seen("stream-open").length;
  await sleep(65000);
  check(
    "no reconnect while stopped, across two real 30 second wake alarms",
    seen("stream-open").length === connectionsBefore,
    `${seen("stream-open").length} opens`,
  );

  // 9. Resume brings it back, from the same button.
  await popup.session.evaluate("document.getElementById('stop').click(), 'clicked'");
  const back = await waitFor("stream-open", () => seen("stream-open").length > connectionsBefore, 15000);
  check("Resume reconnects", Boolean(back), `${seen("stream-open").length} opens`);

  // 10. A stop that landed while the browser was offline is honoured on ready.
  tellServer({ cmd: "bumpEpoch", to: 9 });
  tellServer({ cmd: "dropStream" });
  await sleep(6000);
  const afterEpoch = await sw.evaluate(
    "chrome.storage.local.get('bb-stop').then(o => JSON.stringify(o['bb-stop']))",
  );
  check(
    "a stop that landed while offline is honoured on the next ready frame",
    (afterEpoch.value ?? "").includes('"stopped":true') && (afterEpoch.value ?? "").includes('"epoch":9'),
    afterEpoch.value ?? afterEpoch.error ?? "",
  );

  await closeTarget(popup.targetId);
  popup.session.close();

  // 11. The activity feed survives in local storage for the popup.
  const feed = await sw.evaluate(
    "chrome.storage.local.get('bb-activity').then(o => (o['bb-activity']||[]).map(e => e.kind).join(','))",
  );
  check(
    "the local activity ring records the stop and the resume",
    (feed.value ?? "").includes("stop") && (feed.value ?? "").includes("resume"),
    feed.value ?? "",
  );
} catch (err) {
  console.log("FAIL  the rig itself threw:", err?.message ?? err);
  results.push({ name: "rig", ok: false });
} finally {
  sw?.close();
  chrome.kill("SIGKILL");
  tellServer({ cmd: "quit" });
  await sleep(300);
  server.kill("SIGKILL");
  rmSync(profile, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length === 0 ? 0 : 1);
