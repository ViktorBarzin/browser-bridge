// The Chrome DevTools Protocol controller: one attachment per tab, and the
// bookkeeping that survives a service-worker restart.
//
// The hazard this file exists for is in section 9 of the protocol. Chrome
// can keep this extension's debugger attachment alive across a worker
// restart while the controller that recorded it has been thrown away. The
// next attach then fails with "Another debugger is already attached", and an
// implementation that reads that string and bails leaves the tab unusable
// for as long as the browser stays open. The fix is a probe: send a cheap
// command on that tab, and if it answers, the retained attachment is ours,
// so adopt it.
//
// The probe is raced against a deadline. A frozen renderer never answers
// Runtime.evaluate, and an attach runs inside the serialised queue, so a
// probe with no timeout would hang every other action behind it.

import { logger } from "./log.js";
import { ActionFailure, asFailure, classifyChromeError, errorText } from "./errors.js";
import type { Clock } from "./clock.js";

const log = logger("cdp");

/** The CDP version this extension speaks. */
export const CDP_VERSION = "1.3";

/**
 * How long the retained-attachment probe waits. Short, because it runs
 * inside the serialised queue and because a renderer that cannot answer
 * 1+1 in two seconds is not going to run an action either.
 */
export const PROBE_TIMEOUT_MS = 2000;

export type DetachListener = (tabId: number | undefined, reason: string) => void;
export type CdpEventListener = (tabId: number | undefined, method: string, params: unknown) => void;

/** chrome.debugger, as this file uses it. Injected so tests need no Chrome. */
export interface DebuggerTransport {
  attach(tabId: number, version: string): Promise<void>;
  detach(tabId: number): Promise<void>;
  send(tabId: number, method: string, params?: Record<string, unknown>): Promise<unknown>;
  getTargets(): Promise<Array<{ tabId?: number | undefined; attached: boolean }>>;
  addDetachListener(fn: DetachListener): void;
  removeDetachListener(fn: DetachListener): void;
  addEventListener(fn: CdpEventListener): void;
  removeEventListener(fn: CdpEventListener): void;
}

/** What an attach did. */
export interface AttachOutcome {
  tabId: number;
  /** True when the attachment was a retained one this controller adopted. */
  adopted: boolean;
  /** True when this controller already held the tab and did nothing. */
  alreadyHeld: boolean;
}

export interface CdpDeps {
  transport: DebuggerTransport;
  clock: Clock;
  /** Chrome dropped an attachment. `target_closed` is the human closing a tab. */
  onDetach?(tabId: number, reason: string): void;
  onEvent?(tabId: number, method: string, params: unknown): void;
}

/**
 * The real transport, over chrome.debugger.
 *
 * chrome.debugger takes the same function reference back on removal, and the
 * wrappers below are not the caller's function, so each wrapper is kept
 * against the listener it wraps. Without that the listeners could go up and
 * never come down, and an install with nothing attached would keep being
 * woken by debugger events.
 */
const detachWrappers = new WeakMap<
  DetachListener,
  (source: chrome.debugger.Debuggee, reason: string) => void
>();
const eventWrappers = new WeakMap<
  CdpEventListener,
  (source: chrome.debugger.Debuggee, method: string, params?: object) => void
>();

export const chromeDebuggerTransport: DebuggerTransport = {
  attach: (tabId, version) => chrome.debugger.attach({ tabId }, version),
  detach: (tabId) => chrome.debugger.detach({ tabId }),
  send: (tabId, method, params) =>
    chrome.debugger.sendCommand({ tabId }, method, params) as Promise<unknown>,
  getTargets: () => chrome.debugger.getTargets(),
  addDetachListener: (fn) => {
    const wrapper = (source: chrome.debugger.Debuggee, reason: string): void => {
      fn(source.tabId, String(reason));
    };
    detachWrappers.set(fn, wrapper);
    chrome.debugger.onDetach.addListener(wrapper);
  },
  removeDetachListener: (fn) => {
    const wrapper = detachWrappers.get(fn);
    if (wrapper) {
      chrome.debugger.onDetach.removeListener(wrapper);
      detachWrappers.delete(fn);
    }
  },
  addEventListener: (fn) => {
    const wrapper = (
      source: chrome.debugger.Debuggee,
      method: string,
      params?: object,
    ): void => {
      fn(source.tabId, method, params);
    };
    eventWrappers.set(fn, wrapper);
    chrome.debugger.onEvent.addListener(wrapper);
  },
  removeEventListener: (fn) => {
    const wrapper = eventWrappers.get(fn);
    if (wrapper) {
      chrome.debugger.onEvent.removeListener(wrapper);
      eventWrappers.delete(fn);
    }
  },
};

/**
 * Every debugger attachment this extension holds, and the only place that
 * talks to chrome.debugger.
 */
export class CdpController {
  private readonly held = new Set<number>();
  private listening = false;

  private readonly detachListener: DetachListener = (tabId, reason) => {
    if (tabId === undefined) {
      return;
    }
    const wasHeld = this.held.delete(tabId);
    if (this.held.size === 0) {
      this.stopListening();
    }
    if (!wasHeld) {
      return;
    }
    log.info(`chrome detached tab ${tabId} (${reason})`);
    this.deps.onDetach?.(tabId, reason);
  };

  private readonly eventListener: CdpEventListener = (tabId, method, params) => {
    if (tabId === undefined) {
      return;
    }
    this.deps.onEvent?.(tabId, method, params);
  };

  constructor(private readonly deps: CdpDeps) {}

  isAttached(tabId: number): boolean {
    return this.held.has(tabId);
  }

  attachedTabIds(): number[] {
    return [...this.held];
  }

  count(): number {
    return this.held.size;
  }

  /**
   * Takes the debugger on one tab. Chrome raises its own "started debugging
   * this browser" banner, which we never try to suppress: it is the one
   * signal the human gets that is not under our control.
   */
  async attach(tabId: number): Promise<AttachOutcome> {
    if (this.held.has(tabId)) {
      return { tabId, adopted: false, alreadyHeld: true };
    }
    this.startListening();
    try {
      await this.deps.transport.attach(tabId, CDP_VERSION);
      this.held.add(tabId);
      return { tabId, adopted: false, alreadyHeld: false };
    } catch (err) {
      const text = errorText(err);
      if (!isAnotherDebugger(text)) {
        if (this.held.size === 0) {
          this.stopListening();
        }
        throw asFailure(err, "attach_failed");
      }
      // The interesting branch. Somebody holds this tab. If it is us, from a
      // previous worker life, a command still works.
      const ours = await this.probe(tabId);
      if (ours) {
        log.info(`adopted the debugger attachment chrome retained on tab ${tabId}`);
        this.held.add(tabId);
        return { tabId, adopted: true, alreadyHeld: false };
      }
      if (this.held.size === 0) {
        this.stopListening();
      }
      throw new ActionFailure(
        "attach_failed",
        `another debugger is already attached to that tab and it is not ours`,
        "close DevTools on that tab, or any other extension driving it, then retry",
      );
    }
  }

  /**
   * Finds the attachments Chrome kept for this extension and takes them
   * back. Run on worker activation: without it the controller starts empty
   * and every borrowed tab looks unusable until something attaches again.
   */
  async adoptRetained(): Promise<number[]> {
    let targets: Array<{ tabId?: number | undefined; attached: boolean }> = [];
    try {
      targets = await this.deps.transport.getTargets();
    } catch (err) {
      log.warn("listing debugger targets failed", err);
      return [];
    }
    const adopted: number[] = [];
    for (const target of targets) {
      if (!target.attached || target.tabId === undefined || this.held.has(target.tabId)) {
        continue;
      }
      if (await this.probe(target.tabId)) {
        this.startListening();
        this.held.add(target.tabId);
        adopted.push(target.tabId);
      }
    }
    if (adopted.length > 0) {
      log.info(`adopted ${adopted.length} retained attachment(s)`);
    }
    return adopted;
  }

  /** One CDP command. Every failure comes back as a typed ActionFailure. */
  async send<T>(tabId: number, method: string, params?: Record<string, unknown>): Promise<T> {
    if (!this.held.has(tabId)) {
      throw new ActionFailure(
        "attach_failed",
        `this browser holds no debugger attachment for tab ${tabId}`,
        "attach the tab first",
      );
    }
    try {
      return (await this.deps.transport.send(tabId, method, params)) as T;
    } catch (err) {
      throw asFailure(err, "internal");
    }
  }

  /**
   * Releases one tab. Returns whether anything was held. A detach for a tab
   * that has already gone is not a failure: the attachment died with it.
   */
  async detach(tabId: number): Promise<boolean> {
    const held = this.held.delete(tabId);
    try {
      await this.deps.transport.detach(tabId);
    } catch (err) {
      log.debug(`detaching tab ${tabId} said: ${errorText(err)}`);
    }
    if (this.held.size === 0) {
      this.stopListening();
    }
    return held;
  }

  /** Releases everything. The kill switch and session expiry both land here. */
  async detachAll(): Promise<number> {
    const tabs = [...this.held];
    let count = 0;
    for (const tabId of tabs) {
      if (await this.detach(tabId)) {
        count += 1;
      }
    }
    return count;
  }

  /**
   * Asks a tab to evaluate 1+1 over the debugger session. It answers only if
   * this extension holds the attachment, which is exactly the question.
   */
  private async probe(tabId: number): Promise<boolean> {
    const deadline = new Promise<"timeout">((resolve) => {
      this.deps.clock.setTimeout(() => resolve("timeout"), PROBE_TIMEOUT_MS);
    });
    const call = this.deps.transport
      .send(tabId, "Runtime.evaluate", { expression: "1+1", returnByValue: true })
      .then((value) => value, (err: unknown) => new Error(errorText(err)));
    const outcome = await Promise.race([call, deadline]);
    if (outcome === "timeout") {
      log.warn(`the retained-attachment probe on tab ${tabId} timed out`);
      return false;
    }
    if (outcome instanceof Error) {
      const classified = classifyChromeError(outcome.message);
      log.debug(`the probe on tab ${tabId} failed (${classified ?? "unclassified"})`);
      return false;
    }
    const value = (outcome as { result?: { value?: unknown } } | undefined)?.result?.value;
    return value === 2;
  }

  /**
   * The Chrome listeners go up on the first attachment and come down with
   * the last one. A debugger listener is an MV3 wake source like any other,
   * and an install with nothing attached has no reason to be woken by one.
   */
  private startListening(): void {
    if (this.listening) {
      return;
    }
    this.deps.transport.addDetachListener(this.detachListener);
    this.deps.transport.addEventListener(this.eventListener);
    this.listening = true;
  }

  private stopListening(): void {
    if (!this.listening) {
      return;
    }
    this.deps.transport.removeDetachListener(this.detachListener);
    this.deps.transport.removeEventListener(this.eventListener);
    this.listening = false;
  }
}

function isAnotherDebugger(message: string): boolean {
  return message.toLowerCase().includes("another debugger");
}
