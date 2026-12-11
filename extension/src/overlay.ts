// The cursor overlay and the borrowed-tab marker.
//
// Under auto-approve, visibility is the whole safety story, and a borrowed
// tab has no coloured group to signal with. So every tab the agent touches
// gets a pointer that moves with the actions and, when the tab is the
// human's, a corner marker naming the session that is holding it.
//
// Two rules make this cosmetic rather than load-bearing:
//
//   It never blocks an action. The injection is raced against a 1.5 second
//   deadline, because a frozen renderer never answers chrome.scripting and
//   an action waiting on one would hold the serial queue.
//
//   It never fails an action. Chrome refuses injection on chrome:// pages,
//   the Web Store and a PDF viewer, and none of those is a reason to refuse
//   the work. The overlay reports that it did not paint and the action goes
//   ahead; the per-tab badge and Chrome's own debugging banner still mark
//   the tab.

import { logger } from "./log.js";
import type { Clock } from "./clock.js";

const log = logger("overlay");

/**
 * How long an injection may take before the action stops waiting for it.
 * Short on purpose: this runs inside the serial queue.
 */
export const OVERLAY_TIMEOUT_MS = 1500;

/** The single argument the injected function takes. */
export interface OverlayPayload {
  mode: "paint" | "clear";
  /** The agent session, shown on a borrowed tab's marker. */
  label: string;
  /** True for a tab the human opened, which gets the corner marker. */
  borrowed: boolean;
  x?: number;
  y?: number;
}

/**
 * chrome.scripting, as this file uses it.
 *
 * The return value carries the injected function's own answer, because
 * "the injection ran" and "the marker is on the page" are different facts.
 * A tab that is still loading has no document.body yet, and an injection
 * that found none used to be recorded as painted, so the marker was never
 * drawn and nothing ever tried again.
 */
export interface Injector {
  execute(
    tabId: number,
    func: (payload: OverlayPayload) => boolean,
    args: [OverlayPayload],
  ): Promise<boolean>;
}

export const chromeInjector: Injector = {
  execute: async (tabId, func, args) => {
    const frames = await chrome.scripting.executeScript({ target: { tabId }, func, args });
    return frames.some((frame) => frame.result === true);
  },
};

export interface OverlayDeps {
  injector: Injector;
  clock: Clock;
  /** The browser's cursorOverlay setting. */
  enabled(): boolean;
}

export interface PaintOptions {
  label: string;
  borrowed: boolean;
  at?: { x: number; y: number };
}

export class Overlay {
  private readonly painted = new Set<number>();

  constructor(private readonly deps: OverlayDeps) {}

  /** The tabs currently carrying an overlay. */
  paintedTabs(): number[] {
    return [...this.painted];
  }

  /** Draws or moves the pointer. Resolves false when nothing was drawn. */
  async paint(tabId: number, options: PaintOptions): Promise<boolean> {
    if (!this.deps.enabled()) {
      return false;
    }
    const payload: OverlayPayload = {
      mode: "paint",
      label: options.label,
      borrowed: options.borrowed,
      ...(options.at ? { x: options.at.x, y: options.at.y } : {}),
    };
    const drawn = await this.inject(tabId, payload);
    if (drawn) {
      this.painted.add(tabId);
    }
    return drawn;
  }

  /**
   * Removes the overlay from one tab. It runs even when the setting has
   * since been turned off: leaving a marker on a human's tab because a
   * setting changed is worse than one extra injection.
   */
  async clear(tabId: number): Promise<void> {
    if (!this.painted.has(tabId)) {
      return;
    }
    this.painted.delete(tabId);
    await this.inject(tabId, { mode: "clear", label: "", borrowed: false });
  }

  /** Removes every overlay. A stop and a detachAll both land here. */
  async clearAll(): Promise<void> {
    for (const tabId of [...this.painted]) {
      await this.clear(tabId);
    }
  }

  /** Forgets a tab without injecting, for one that has closed. */
  forget(tabId: number): void {
    this.painted.delete(tabId);
  }

  private async inject(tabId: number, payload: OverlayPayload): Promise<boolean> {
    let timer: number | undefined;
    const deadline = new Promise<"timeout">((resolve) => {
      timer = this.deps.clock.setTimeout(() => resolve("timeout"), OVERLAY_TIMEOUT_MS);
    });
    const call = this.deps.injector
      .execute(tabId, overlayScript, [payload])
      .then((drew) => (drew ? ("done" as const) : ("failed" as const)))
      .catch((err: unknown) => {
        log.debug(`the overlay did not paint on tab ${tabId}`, err);
        return "failed" as const;
      });
    const outcome = await Promise.race([call, deadline]);
    if (timer !== undefined) {
      this.deps.clock.clearTimeout(timer);
    }
    if (outcome === "timeout") {
      log.debug(`the overlay timed out on tab ${tabId}, carrying on without it`);
    }
    return outcome === "done";
  }
}

/**
 * What runs in the page. Chrome serialises this function and evaluates it
 * there, so it closes over nothing: everything it needs is in the payload.
 *
 * It writes into a single container with a fixed id, keeps pointer-events
 * off so it can never swallow a click meant for the page, and removes
 * itself on clear.
 */
export function overlayScript(payload: OverlayPayload): boolean {
  const ROOT_ID = "browser-bridge-overlay";
  const existing = document.getElementById(ROOT_ID);
  if (payload.mode === "clear") {
    existing?.remove();
    return true;
  }
  if (!document.body) {
    // Nothing to attach to yet. Saying so rather than resolving quietly is
    // what lets the caller try again once the document exists.
    return false;
  }
  let root = existing;
  if (!root) {
    root = document.createElement("div");
    root.id = ROOT_ID;
    root.setAttribute("aria-hidden", "true");
    root.style.cssText = [
      "position:fixed",
      "inset:0",
      "pointer-events:none",
      "z-index:2147483647",
    ].join(";");

    const pointer = document.createElement("div");
    pointer.dataset["bbRole"] = "pointer";
    pointer.style.cssText = [
      "position:absolute",
      "width:22px",
      "height:22px",
      "margin:-11px 0 0 -11px",
      "border-radius:50%",
      "border:2px solid rgba(255,255,255,0.9)",
      "background:rgba(56,132,255,0.55)",
      "box-shadow:0 0 0 2px rgba(0,0,0,0.25)",
      "transition:left 120ms ease-out, top 120ms ease-out",
      "left:-100px",
      "top:-100px",
    ].join(";");
    root.appendChild(pointer);

    const marker = document.createElement("div");
    marker.dataset["bbRole"] = "marker";
    marker.style.cssText = [
      "position:absolute",
      "top:12px",
      "right:12px",
      "padding:6px 10px",
      "border-radius:6px",
      "font:600 12px/1.3 system-ui,-apple-system,Segoe UI,sans-serif",
      "color:#fff",
      "background:rgba(20,22,28,0.88)",
      "box-shadow:0 2px 10px rgba(0,0,0,0.35)",
      "display:none",
    ].join(";");
    root.appendChild(marker);
    document.body.appendChild(root);
  }

  const pointer = root.querySelector<HTMLElement>('[data-bb-role="pointer"]');
  if (pointer && typeof payload.x === "number" && typeof payload.y === "number") {
    pointer.style.left = `${payload.x}px`;
    pointer.style.top = `${payload.y}px`;
  }
  const marker = root.querySelector<HTMLElement>('[data-bb-role="marker"]');
  if (marker) {
    if (payload.borrowed) {
      marker.textContent = `browser-bridge: ${payload.label} is driving this tab`;
      marker.style.display = "block";
    } else {
      marker.style.display = "none";
    }
  }
  return true;
}
