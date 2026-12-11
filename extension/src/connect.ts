// connect.html: the rendering half of the pairing page.
//
// Every decision is in connectmodel.ts, which holds no Chrome and no
// document. This file turns one ConnectView into nodes and sends the Pair
// click back.
//
// textContent everywhere and never innerHTML. The origin shown here comes
// from a link somebody pasted, maybe from a stranger, and it must not be
// able to become markup on the page that grants it this browser.

import { ConnectController, GRANT_SENTENCE, type ConnectView } from "./connectmodel.js";
import type { SpineRequest, SpineResponse } from "./messages.js";

function el(id: string): HTMLElement {
  const node = document.getElementById(id);
  if (!node) {
    throw new Error(`the pairing page markup has no #${id}`);
  }
  return node;
}

const input = el("link") as HTMLInputElement;
const pairButton = el("pair") as HTMLButtonElement;

const controller = new ConnectController({
  send: (request: SpineRequest) => chrome.runtime.sendMessage(request) as Promise<SpineResponse>,
  onView: (view) => render(view),
});

function render(view: ConnectView): void {
  const plan = view.plan;
  input.disabled = view.phase === "pairing";
  el("error").textContent = plan.kind === "invalid" ? plan.error : "";

  el("confirm").hidden = plan.kind !== "ready";
  if (plan.kind === "ready") {
    el("origin").textContent = plan.origin;
    el("path").textContent = plan.path === "" ? "" : `path ${plan.path}`;
    el("path").hidden = plan.path === "";
    el("grant").textContent = GRANT_SENTENCE;
    el("warning").textContent = plan.warning;
    el("warning").hidden = plan.warning === "";
  }

  pairButton.disabled = !view.canPair;
  pairButton.textContent = view.phase === "pairing" ? "Pairing..." : "Pair";

  const message = el("message");
  message.textContent = view.message;
  message.className = view.phase;
}

input.addEventListener("input", () => {
  controller.setInput(input.value);
});

pairButton.addEventListener("click", () => {
  void controller.pair();
});

void controller.load();
