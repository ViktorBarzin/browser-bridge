// The toolbar popup: the rendering half.
//
// Every decision worth arguing about is in popupmodel.ts, which holds no
// Chrome and no document. This file turns one PopupView into nodes and
// sends its clicks back, and that is deliberately all it does: the Stop
// path is the most important code in the extension and it is not going to
// be tested through a DOM.
//
// Nodes rather than innerHTML, everywhere. Half of what the feed shows is a
// page title, which is a string an arbitrary website chose, and
// textContent cannot be talked into being markup.

import { PopupController, type FeedLine, type PopupView } from "./popupmodel.js";
import type { SpineRequest, SpineResponse } from "./messages.js";

/** How often the panel re-reads the worker while a human is looking at it. */
const REFRESH_MS = 1000;

function el(id: string): HTMLElement {
  const node = document.getElementById(id);
  if (!node) {
    throw new Error(`the popup markup has no #${id}`);
  }
  return node;
}

function send(request: SpineRequest): Promise<SpineResponse> {
  return chrome.runtime.sendMessage(request) as Promise<SpineResponse>;
}

const stopButton = el("stop") as HTMLButtonElement;
const detachButton = el("detach") as HTMLButtonElement;
const reconnectButton = el("reconnect") as HTMLButtonElement;
const connectButton = el("connect") as HTMLButtonElement;
const pairButton = el("pair") as HTMLButtonElement;

const controller = new PopupController({
  send,
  now: () => Date.now(),
  onView: (view) => render(view),
});

export function render(view: PopupView): void {
  el("version").textContent = view.version === "" ? "" : `v${view.version}`;
  el("connection").textContent = view.connection;
  el("identity").textContent = view.identity;
  el("dot").className = `dot ${view.tone}`;

  el("recent").textContent = String(view.recentCount);
  el("current").textContent = view.current === "" ? "idle" : view.current;

  stopButton.textContent = view.primary;
  stopButton.className = view.primary === "Resume" ? "resume" : "";
  stopButton.disabled = view.busy;

  el("attached").textContent = String(view.attachedTabs);
  el("attachedWord").textContent = view.attachedTabs === 1 ? "tab held" : "tabs held";
  detachButton.disabled = view.busy || view.attachedTabs === 0;

  // The reconnect lever only exists while it would do something: a stream
  // that is open needs no button, and a stopped browser stays stopped
  // until the human resumes it.
  el("reconnectRow").hidden = view.stopped || !view.enrolled || view.tone === "live";
  reconnectButton.disabled = view.busy;
  // The way back from unlinked. A first install is the only thing that
  // opens the enrolment page on its own, so this row has to be here.
  el("connectRow").hidden = view.enrolled;
  // Connect opens our Authentik-gated page, so it is offered only while the
  // extension uses our server. Pairing with a code works with any server.
  connectButton.hidden = !view.canEnrol;
  connectButton.disabled = view.busy;
  pairButton.disabled = view.busy;

  renderFeed(view.feed);
  el("note").textContent = view.note;
}

function renderFeed(lines: readonly FeedLine[]): void {
  const feed = el("feed");
  feed.replaceChildren();
  if (lines.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "Nothing has happened in this browser yet.";
    feed.append(empty);
    return;
  }
  for (const line of lines) {
    feed.append(entryNode(line));
  }
}

/**
 * One line of the feed. It names the tab, because "input.click" on its own
 * does not answer the question this panel exists for: what did it just do,
 * and where.
 */
function entryNode(line: FeedLine): HTMLElement {
  const entry = document.createElement("div");
  entry.className = `entry ${line.outcome}`;

  const top = document.createElement("div");
  top.className = "top";
  const what = document.createElement("span");
  what.className = "what";
  what.textContent = line.what;
  top.append(what);
  if (line.owner !== "") {
    const tag = document.createElement("span");
    tag.className = `tag ${line.owner}`;
    // "yours" reads better than "user" on a tab the human opened, and that
    // distinction is the one a human most wants at a glance.
    tag.textContent = line.owner === "user" ? "your tab" : "agent tab";
    top.append(tag);
  }
  const when = document.createElement("span");
  when.className = "when";
  when.textContent = line.when;
  top.append(when);
  entry.append(top);

  if (line.title !== "") {
    const title = document.createElement("div");
    title.className = "title";
    title.textContent = line.title;
    entry.append(title);
  }
  if (line.where !== "") {
    const where = document.createElement("div");
    where.className = "where";
    where.textContent = line.where;
    entry.append(where);
  }
  return entry;
}

stopButton.addEventListener("click", () => {
  // No await and no round trip on the click path. The controller renders
  // the new state before it sends anything.
  void (stopButton.textContent === "Resume" ? controller.resume() : controller.stop());
});

detachButton.addEventListener("click", () => {
  void controller.detachAll();
});

connectButton.addEventListener("click", () => {
  void controller.connect();
});

pairButton.addEventListener("click", () => {
  void controller.pairWithCode();
});

reconnectButton.addEventListener("click", () => {
  void controller.reconnect();
});

void controller.refresh();
// The panel is open for seconds at a time, so polling it is cheap, and the
// messages keep the worker awake for exactly as long as somebody is looking.
setInterval(() => void controller.refresh(), REFRESH_MS);
