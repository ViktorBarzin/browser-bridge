// A stand-in browser-bridge server, just enough of it to drive the real
// extension in a real Chrome. Logs every request to stdout as JSON lines.

import { createServer } from "node:https";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

// --hold-enrol keeps the extension unlinked; see the /enrol route.
const HOLD_ENROL = process.argv.includes("--hold-enrol");

const PORT = Number(process.env.BB_RIG_PORT ?? "8443");
const keyPath = new URL("./key.pem", import.meta.url);
const certPath = new URL("./cert.pem", import.meta.url);

// The cert is made here rather than committed: a private key does not belong
// in a repository, even a throwaway one for a host that resolves to
// 127.0.0.1. Both files are gitignored.
if (!existsSync(keyPath) || !existsSync(certPath)) {
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes",
    "-keyout", keyPath.pathname, "-out", certPath.pathname,
    "-days", "2", "-subj", "/CN=browser-bridge.viktorbarzin.me",
    "-addext", "subjectAltName=DNS:browser-bridge.viktorbarzin.me",
  ], { stdio: "ignore" });
}

const key = readFileSync(keyPath);
const cert = readFileSync(certPath);

let streamRes = null;
let seq = 0;
let blobCount = 0;
const blobs = new Map();
let stopEpoch = Number(process.env.STOP_EPOCH ?? "0");

function log(event, detail) {
  process.stdout.write(JSON.stringify({ at: Date.now(), event, ...detail }) + "\n");
}

function send(event, data) {
  if (!streamRes) return false;
  seq += 1;
  const body = JSON.stringify({ v: 1, seq, ...data });
  streamRes.write(`id: 1.${seq}\nevent: ${event}\ndata: ${body}\n\n`);
  return true;
}

const server = createServer({ key, cert }, (req, res) => {
  const url = new URL(req.url, "https://browser-bridge.viktorbarzin.me");

  // --hold-enrol: serve an enrolment page that does NOT complete the
  // handoff, so the extension stays unlinked. The unlinked rig uses it to
  // prove nothing reopens the page on its own after the first install.
  if (url.pathname === "/enrol" && HOLD_ENROL) {
    log("enrol-page", { ext: url.searchParams.get("ext"), nonce: url.searchParams.get("nonce"), held: true });
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end("<!doctype html><meta charset=utf-8><title>enrol</title><body><p>left unlinked on purpose</p></body>");
    return;
  }

  if (url.pathname === "/enrol") {
    log("enrol-page", { ext: url.searchParams.get("ext"), nonce: url.searchParams.get("nonce") });
    const ext = url.searchParams.get("ext");
    const nonce = url.searchParams.get("nonce");
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(`<!doctype html><meta charset=utf-8><title>enrol</title><body><p id=s>working</p>
<script>
  chrome.runtime.sendMessage(${JSON.stringify(ext)}, {
    type: "browser-bridge/enrolled",
    nonce: ${JSON.stringify(nonce)},
    browserId: "b_rigtest",
    browserKey: "${"r".repeat(43)}",
    expiresAt: Date.now() + 2592000000,
    isDefault: true
  }, function (reply) {
    var out = chrome.runtime.lastError ? ("lastError: " + chrome.runtime.lastError.message)
                                       : JSON.stringify(reply);
    document.getElementById("s").textContent = out;
    fetch("/rig/handoff", { method: "POST", body: out });
  });
</script></body>`);
    return;
  }

  if (url.pathname === "/v1/stream") {
    log("stream-open", {
      browser: req.headers["x-bb-browser"],
      keyLen: (req.headers["x-bb-key"] ?? "").length,
      version: req.headers["x-bb-extension-version"],
      lastEventId: req.headers["last-event-id"] ?? null,
      accept: req.headers["accept"],
      queryHadKey: url.search.includes("Key") || url.search.includes("key"),
    });
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write(": connected\n\n");
    streamRes = res;
    seq = 0;
    send("ready", {
      browserId: "b_rigtest",
      serverTime: Date.now(),
      serverVersion: "rig",
      heartbeatMs: 15000,
      stopEpoch,
      replayCount: 0,
      enrolmentExpiresAt: Date.now() + 2592000000,
    });
    send("settings", {
      settings: {
        cursorOverlay: true,
        groupAgentTabs: true,
        groupColor: "cyan",
        idleDetachMs: 600000,
        activityMirror: true,
      },
      label: "rig",
      version: 1,
    });
    const beat = setInterval(() => send("heartbeat", { serverTime: Date.now(), queueDepth: 0 }), 15000);
    req.on("close", () => {
      clearInterval(beat);
      if (streamRes === res) streamRes = null;
      log("stream-closed", {});
    });
    return;
  }

  // A page for the tab rig to borrow. It has to be served from this origin,
  // because that is the only host the browser's resolver maps here.
  // A page shaped like Proxmox: it paints immediately and then NEVER
  // finishes loading, because it holds a response open from first paint.
  // chrome.tabs.status stays "loading" forever and webNavigation.onCompleted
  // never fires, so nav.open has nothing to resolve on.
  //
  // Three fixes for this shipped before one worked, because nothing in the
  // suite reproduced it. The page that broke it lived on Viktor's screen.
  if (url.pathname === "/rig/neverloads") {
    res.writeHead(200, { "Content-Type": "text/html", "Transfer-Encoding": "chunked" });
    res.write(`<!doctype html><meta charset=utf-8><title>Never Loads</title>
<body><h1>rendered already</h1><p id=content>real text a reader would want</p>`);
    // Deliberately no res.end(). The socket stays open, exactly like a
    // long-poll, so the document never reaches readyState "complete".
    const keep = setInterval(() => res.write("<!-- still here -->"), 5000);
    res.on("close", () => clearInterval(keep));
    return;
  }

  if (url.pathname === "/rig/page") {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(`<!doctype html><meta charset=utf-8><title>Rig page ${url.searchParams.get("n") ?? ""}</title>
<body><h1>rig page ${url.searchParams.get("n") ?? ""}</h1><form><input id=who value="half typed"></form></body>`);
    return;
  }

  // A page with something to read, click, type into, scroll and wait for.
  // The command rig drives this one.
  if (url.pathname === "/rig/app") {
    const page = url.searchParams.get("page") ?? "1";
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(`<!doctype html><meta charset=utf-8><title>Command rig ${page}</title>
<meta name=viewport content="width=device-width, initial-scale=1">
<body style="font:14px system-ui;margin:20px">
<h1 id=heading>Command rig page ${page}</h1>
<p id=intro>The quick brown fox jumps over the lazy dog.</p>
<form id=form onsubmit="return false">
  <input id=who name=who value="half typed">
  <input id=email name=email>
  <select id=country>
    <option value=uk>United Kingdom</option>
    <option value=bg>Bulgaria</option>
  </select>
  <button type=button id=go>Go</button>
</form>
<p>clicks: <b id=clicks>0</b></p>
<p>hovers: <b id=hovers>0</b></p>
<button type=button id=noisy>Log</button>
<button type=button id=fetcher>Fetch</button>
<button type=button id=dialoger>Confirm later</button>
<div id=later style="display:none">it is ready now</div>
<div style="height:2400px"></div>
<div id=bottom>the bottom of the page</div>
<p><a id=next href="/rig/app?page=2">next page</a></p>
<script>
  var clicks = 0, hovers = 0;
  document.getElementById('go').addEventListener('click', function () {
    clicks += 1; document.getElementById('clicks').textContent = String(clicks);
  });
  document.getElementById('go').addEventListener('mouseover', function () {
    hovers += 1; document.getElementById('hovers').textContent = String(hovers);
  });
  document.getElementById('noisy').addEventListener('click', function () {
    console.log('the button was clicked');
    console.warn('a warning from the page');
    console.error('an error from the page');
  });
  document.getElementById('fetcher').addEventListener('click', function () {
    fetch('/rig/data.json').then(function (r) { return r.json(); });
  });
  // The dialog opens AFTER the click handler returns, so the click itself
  // is not blocked by the modal and the queue is free when it appears.
  document.getElementById('dialoger').addEventListener('click', function () {
    setTimeout(function () { window.confirm('Delete everything?'); }, 600);
  });
  setTimeout(function () {
    document.getElementById('later').style.display = 'block';
  }, 1200);
</script></body>`);
    return;
  }

  if (url.pathname === "/rig/data.json") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ hello: "from the rig", n: 7 }));
    return;
  }

  // Blob uploads are raw bytes, so they never go near JSON.parse.
  if (url.pathname === "/v1/blobs") {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const bytes = Buffer.concat(chunks);
      blobCount += 1;
      const blobId = `bl_rig${blobCount}`;
      blobs.set(blobId, bytes);
      log("blob", {
        blobId,
        bytes: bytes.length,
        contentType: req.headers["content-type"] ?? "",
        // The first four bytes, so a test can say it really is a PNG.
        magic: bytes.subarray(0, 4).toString("hex"),
        head: bytes.subarray(0, 60).toString("utf8").replace(/[^\x20-\x7e]/g, "."),
      });
      res
        .writeHead(201, { "Content-Type": "application/json" })
        .end(JSON.stringify({ blobId, bytes: bytes.length, expiresAt: Date.now() + 600000 }));
    });
    return;
  }

  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    if (url.pathname.startsWith("/rig/")) {
      log("rig", { path: url.pathname, body });
      res.writeHead(200).end("ok");
      return;
    }
    log("post", {
      path: url.pathname,
      browser: req.headers["x-bb-browser"],
      body: body ? JSON.parse(body) : null,
    });
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true, accepted: 1 }));
  });
});

server.listen(PORT, "127.0.0.1", () => log("listening", { port: PORT }));

// Commands from the driver, one JSON line per command on stdin.
process.stdin.setEncoding("utf8");
let pending = "";
process.stdin.on("data", (chunk) => {
  pending += chunk;
  let index;
  while ((index = pending.indexOf("\n")) >= 0) {
    const line = pending.slice(0, index).trim();
    pending = pending.slice(index + 1);
    if (!line) continue;
    const command = JSON.parse(line);
    if (command.cmd === "send") {
      log("sent", { event: command.event, delivered: send(command.event, command.data) });
    } else if (command.cmd === "bumpEpoch") {
      stopEpoch = command.to;
      log("epoch", { stopEpoch });
    } else if (command.cmd === "dropStream") {
      streamRes?.end();
      streamRes = null;
      log("dropped", {});
    } else if (command.cmd === "quit") {
      process.exit(0);
    }
  }
});
