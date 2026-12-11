// Test doubles: a fake chrome global, a manual clock and a fake event
// stream.
//
// None of this pretends to be Chrome. It implements exactly the surface the
// extension touches, and it records every call, because several of the
// behaviours under test ARE calls rather than results. Survival mechanism 2
// is "a storage read happened"; there is nothing else to assert about it.

import { vi } from "vitest";
import type { Clock } from "../src/clock.js";
import type { LiveTab } from "../src/handles.js";
import type { TabsApi, WindowInfo } from "../src/browserapi.js";

// ---------------------------------------------------------------- the clock

export class ManualClock implements Clock {
  private current: number;
  private nextHandle = 1;
  private timers = new Map<number, { at: number; fn: () => void }>();

  constructor(start = 1_700_000_000_000) {
    this.current = start;
  }

  now(): number {
    return this.current;
  }

  setTimeout(fn: () => void, ms: number): number {
    const handle = this.nextHandle++;
    this.timers.set(handle, { at: this.current + Math.max(0, ms), fn });
    return handle;
  }

  clearTimeout(handle: number): void {
    this.timers.delete(handle);
  }

  /** Moves time forward, firing every timer that comes due, in order. */
  advance(ms: number): void {
    const target = this.current + ms;
    for (;;) {
      let soonest: { handle: number; at: number; fn: () => void } | undefined;
      for (const [handle, timer] of this.timers) {
        if (timer.at <= target && (soonest === undefined || timer.at < soonest.at)) {
          soonest = { handle, ...timer };
        }
      }
      if (!soonest) {
        break;
      }
      this.timers.delete(soonest.handle);
      this.current = soonest.at;
      soonest.fn();
    }
    this.current = target;
  }

  /**
   * Moves time forward WITHOUT firing anything. This is what a suspended
   * laptop or an idle-killed worker looks like from inside: the deadlines
   * passed while no JavaScript was running, so the timers never fired and
   * only the wake alarm brings anything back.
   */
  jump(ms: number): void {
    this.current += ms;
  }

  pending(): number {
    return this.timers.size;
  }
}

/**
 * Silences the logger for one test. The extension logs a lot on purpose, and
 * a wall of expected warnings hides the one line a real failure prints.
 */
export function quiet(): void {
  for (const level of ["debug", "info", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation(() => undefined);
  }
}

/** Lets queued promise callbacks run. Several rounds, because they chain. */
export async function flush(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

// --------------------------------------------------------------- the chrome

interface FakeEvent<Args extends unknown[]> {
  addListener(fn: (...args: Args) => void): void;
  removeListener(fn: (...args: Args) => void): void;
  hasListener(fn: (...args: Args) => void): boolean;
  /** Test-only: how many listeners are attached. */
  count(): number;
  /** Test-only: deliver an event. */
  emit(...args: Args): void;
}

function fakeEvent<Args extends unknown[]>(): FakeEvent<Args> {
  const listeners = new Set<(...args: Args) => void>();
  return {
    addListener: (fn) => void listeners.add(fn),
    removeListener: (fn) => void listeners.delete(fn),
    hasListener: (fn) => listeners.has(fn),
    count: () => listeners.size,
    emit: (...args) => {
      for (const fn of [...listeners]) {
        fn(...args);
      }
    },
  };
}

export interface FakeChrome {
  storage: {
    local: {
      get: ReturnType<typeof vi.fn>;
      set: ReturnType<typeof vi.fn>;
      remove: ReturnType<typeof vi.fn>;
      clear: ReturnType<typeof vi.fn>;
    };
  };
  alarms: {
    create: ReturnType<typeof vi.fn>;
    clear: ReturnType<typeof vi.fn>;
    onAlarm: FakeEvent<[{ name: string }]>;
  };
  runtime: {
    id: string;
    getManifest(): { version: string };
    onInstalled: FakeEvent<[]>;
    onStartup: FakeEvent<[]>;
    onMessage: FakeEvent<[unknown, unknown, (response: unknown) => void]>;
    onMessageExternal: FakeEvent<[unknown, unknown, (response: unknown) => void]>;
  };
  tabs: { create: ReturnType<typeof vi.fn> };
  action: {
    setBadgeText: ReturnType<typeof vi.fn>;
    setBadgeBackgroundColor: ReturnType<typeof vi.fn>;
  };
  debugger: {
    getTargets: ReturnType<typeof vi.fn>;
    detach: ReturnType<typeof vi.fn>;
  };
  webNavigation: {
    onCommitted: FakeEvent<[{ tabId: number; frameId: number; url: string }]>;
    onCompleted: FakeEvent<[{ tabId: number; frameId: number; url: string }]>;
    onErrorOccurred: FakeEvent<[{ tabId: number; frameId: number; url: string; error: string }]>;
  };
  /** Test-only: the backing store, so a test can seed or inspect it. */
  store: Record<string, unknown>;
}

/**
 * Installs a fake chrome on globalThis and hands it back. Every test that
 * touches storage, alarms or tabs calls this in beforeEach.
 */
export function installChrome(seed: Record<string, unknown> = {}): FakeChrome {
  const store: Record<string, unknown> = { ...seed };

  const fake: FakeChrome = {
    storage: {
      local: {
        get: vi.fn(async (keys: string | string[] | undefined) => {
          if (keys === undefined) {
            return { ...store };
          }
          const wanted = typeof keys === "string" ? [keys] : keys;
          const out: Record<string, unknown> = {};
          for (const key of wanted) {
            if (key in store) {
              out[key] = store[key];
            }
          }
          return out;
        }),
        set: vi.fn(async (values: Record<string, unknown>) => {
          Object.assign(store, values);
        }),
        remove: vi.fn(async (key: string | string[]) => {
          for (const one of typeof key === "string" ? [key] : key) {
            delete store[one];
          }
        }),
        clear: vi.fn(async () => {
          for (const key of Object.keys(store)) {
            delete store[key];
          }
        }),
      },
    },
    alarms: {
      create: vi.fn(async () => undefined),
      clear: vi.fn(async () => true),
      onAlarm: fakeEvent(),
    },
    runtime: {
      id: "hleocpbgnegeofflmfijfanenkmcndai",
      getManifest: () => ({ version: "0.1.0" }),
      onInstalled: fakeEvent(),
      onStartup: fakeEvent(),
      onMessage: fakeEvent(),
      onMessageExternal: fakeEvent(),
    },
    tabs: { create: vi.fn(async () => ({ id: 1 })) },
    action: {
      setBadgeText: vi.fn(async () => undefined),
      setBadgeBackgroundColor: vi.fn(async () => undefined),
    },
    debugger: {
      getTargets: vi.fn(async () => [] as chrome.debugger.TargetInfo[]),
      detach: vi.fn(async () => undefined),
    },
    webNavigation: {
      onCommitted: fakeEvent(),
      onCompleted: fakeEvent(),
      onErrorOccurred: fakeEvent(),
    },
    store,
  };

  (globalThis as unknown as { chrome: unknown }).chrome = fake;
  return fake;
}

export function uninstallChrome(): void {
  delete (globalThis as unknown as { chrome?: unknown }).chrome;
}

// ---------------------------------------------------------- the fake stream

/**
 * A fetch stand-in that hands back an SSE response a test writes into.
 *
 * Every connection is recorded, so a test can assert on the headers the
 * transport sent, and each one exposes a write() and a close(), so a test
 * can deliver a chunk at exactly the moment it wants to.
 */
export interface RecordedPost {
  url: string;
  headers: Headers;
  body: unknown;
}

export class FakeStreamServer {
  readonly connections: FakeConnection[] = [];
  /** Every non-stream request, so a test can assert what the extension sent. */
  readonly posts: RecordedPost[] = [];
  private queue: Array<{ status: number; body?: unknown }> = [];
  private answers: Array<{ suffix: string; status: number; body: unknown }> = [];

  /** The next connection gets this refusal rather than a stream. */
  refuseNext(status: number, body?: unknown): void {
    this.queue.push({ status, body });
  }

  /** Answers every POST to a path ending in this suffix with this status and body. */
  answerPosts(suffix: string, status: number, body: unknown): void {
    this.answers.push({ suffix, status, body });
  }

  /** Every POST to a path ending in this suffix. */
  postsTo(suffix: string): RecordedPost[] {
    return this.posts.filter((post) => post.url.endsWith(suffix));
  }

  fetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : String(input);
    const headers = new Headers(init?.headers as HeadersInit | undefined);

    if ((init?.method ?? "GET") !== "GET") {
      let body: unknown = undefined;
      if (typeof init?.body === "string") {
        try {
          body = JSON.parse(init.body);
        } catch {
          body = init.body;
        }
      }
      this.posts.push({ url, headers, body });
      const answer = this.answers.find((one) => url.endsWith(one.suffix));
      if (answer) {
        return new Response(JSON.stringify(answer.body), {
          status: answer.status,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true, accepted: 1 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    const refusal = this.queue.shift();
    if (refusal) {
      const conn = new FakeConnection(url, headers, init?.signal ?? null);
      conn.refused = refusal.status;
      this.connections.push(conn);
      // A string body goes out as HTML, which is what a reverse proxy's
      // login page or a wrong path looks like; anything else as JSON.
      if (typeof refusal.body === "string") {
        return new Response(refusal.body, {
          status: refusal.status,
          headers: { "Content-Type": "text/html" },
        });
      }
      return new Response(JSON.stringify(refusal.body ?? {}), {
        status: refusal.status,
        headers: { "Content-Type": "application/json" },
      });
    }
    const conn = new FakeConnection(url, headers, init?.signal ?? null);
    this.connections.push(conn);
    return new Response(conn.stream, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });
  };

  latest(): FakeConnection {
    const conn = this.connections[this.connections.length - 1];
    if (!conn) {
      throw new Error("nothing has connected yet");
    }
    return conn;
  }
}

export class FakeConnection {
  readonly stream: ReadableStream<Uint8Array>;
  refused = 0;
  closed = false;
  private controller!: ReadableStreamDefaultController<Uint8Array>;
  private readonly encoder = new TextEncoder();

  constructor(
    readonly url: string,
    readonly headers: Headers,
    readonly signal: AbortSignal | null,
  ) {
    this.stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.controller = controller;
      },
    });
    signal?.addEventListener("abort", () => {
      this.closed = true;
      try {
        this.controller.close();
      } catch {
        // Already closed.
      }
    });
  }

  /** Writes raw text, which may be a partial frame. */
  write(text: string): void {
    this.controller.enqueue(this.encoder.encode(text));
  }

  /** Writes one complete SSE frame. */
  send(event: string, data: unknown, id?: string): void {
    const prefix = id === undefined ? "" : `id: ${id}\n`;
    this.write(`${prefix}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  close(): void {
    this.closed = true;
    try {
      this.controller.close();
    } catch {
      // Already closed.
    }
  }
}

// ------------------------------------------------------- the CDP transport

/**
 * A stand-in for chrome.debugger.
 *
 * The three sets are the three situations an attach can land in, and telling
 * them apart is the whole job of the controller under test:
 *
 *   attached  we hold it.
 *   retained  Chrome kept OUR attachment across a worker restart. The attach
 *             fails with "Another debugger", and a command still works,
 *             which is what the probe discovers.
 *   foreign   DevTools or another extension holds it. The attach fails the
 *             same way and a command does not work.
 */
export class FakeDebugger {
  readonly attached = new Set<number>();
  readonly retained = new Set<number>();
  readonly foreign = new Set<number>();
  readonly failAttachWith = new Map<number, string>();
  readonly failDetachWith = new Map<number, string>();
  /** Methods that never answer, which is what a frozen renderer looks like. */
  readonly hangOn = new Set<string>();
  readonly attachCalls: Array<{ tabId: number; version: string }> = [];
  readonly calls: Array<{ tabId: number; method: string; params: unknown }> = [];

  sendHandler: (tabId: number, method: string, params: unknown) => Promise<unknown> = async (
    _tabId,
    method,
    params,
  ) => {
    if (method === "Runtime.evaluate" && (params as { expression?: string })?.expression === "1+1") {
      return { result: { type: "number", value: 2 } };
    }
    return {};
  };

  private detachFns = new Set<(tabId: number | undefined, reason: string) => void>();
  private eventFns = new Set<(tabId: number | undefined, method: string, params: unknown) => void>();

  get detachListeners(): number {
    return this.detachFns.size;
  }

  get eventListeners(): number {
    return this.eventFns.size;
  }

  async attach(tabId: number, version: string): Promise<void> {
    this.attachCalls.push({ tabId, version });
    const forced = this.failAttachWith.get(tabId);
    if (forced !== undefined) {
      throw new Error(forced);
    }
    if (this.retained.has(tabId) || this.foreign.has(tabId)) {
      throw new Error(`Another debugger is already attached to the tab with id: ${tabId}`);
    }
    this.attached.add(tabId);
  }

  async detach(tabId: number): Promise<void> {
    const forced = this.failDetachWith.get(tabId);
    if (forced !== undefined) {
      throw new Error(forced);
    }
    this.attached.delete(tabId);
    this.retained.delete(tabId);
  }

  async send(tabId: number, method: string, params?: Record<string, unknown>): Promise<unknown> {
    this.calls.push({ tabId, method, params });
    if (this.hangOn.has(method)) {
      return new Promise<unknown>(() => undefined);
    }
    if (!this.attached.has(tabId) && !this.retained.has(tabId)) {
      throw new Error(`Debugger is not attached to the tab with id: ${tabId}`);
    }
    return this.sendHandler(tabId, method, params);
  }

  async getTargets(): Promise<Array<{ tabId?: number; attached: boolean }>> {
    const out: Array<{ tabId?: number; attached: boolean }> = [];
    for (const tabId of [...this.attached, ...this.retained, ...this.foreign]) {
      out.push({ tabId, attached: true });
    }
    return out;
  }

  addDetachListener(fn: (tabId: number | undefined, reason: string) => void): void {
    this.detachFns.add(fn);
  }

  removeDetachListener(fn: (tabId: number | undefined, reason: string) => void): void {
    this.detachFns.delete(fn);
  }

  addEventListener(
    fn: (tabId: number | undefined, method: string, params: unknown) => void,
  ): void {
    this.eventFns.add(fn);
  }

  removeEventListener(
    fn: (tabId: number | undefined, method: string, params: unknown) => void,
  ): void {
    this.eventFns.delete(fn);
  }

  /** Test-only: Chrome dropped an attachment. */
  fireDetach(tabId: number, reason: string): void {
    this.attached.delete(tabId);
    this.retained.delete(tabId);
    for (const fn of [...this.detachFns]) {
      fn(tabId, reason);
    }
  }

  /** Test-only: a CDP event arrived. */
  fireEvent(tabId: number, method: string, params: unknown): void {
    for (const fn of [...this.eventFns]) {
      fn(tabId, method, params);
    }
  }
}

// ----------------------------------------------------------- chrome.tabs

/**
 * A stand-in for chrome.tabs, chrome.windows and the per-tab badge.
 *
 * It records the calls that a borrowed tab must NOT receive (move, focus,
 * reload, group) as well as the ones it should, because "left the human's
 * tab where it was" is only checkable by what did not happen.
 */
export class FakeTabs implements TabsApi {
  private list: LiveTab[] = [];
  private nextId = 7000;
  private removedListeners = new Set<(tabId: number) => void>();
  private navigatedListeners = new Set<(tabId: number) => void>();

  readonly created: LiveTab[] = [];
  readonly updates: Array<{ tabId: number; opts: Record<string, unknown> }> = [];
  readonly reloads: Array<{ tabId: number; bypassCache: boolean }> = [];
  readonly removed: number[] = [];
  readonly focusedWindows: number[] = [];
  readonly badges: Array<{ tabId: number; text: string; colour: string }> = [];
  readonly failGet = new Map<number, string>();

  /** Replaces the live set. Index and url default to something distinct. */
  seed(tabs: Array<Partial<LiveTab> & { id: number }>): void {
    this.list = tabs.map((tab, position) => ({
      windowId: 12,
      index: position,
      url: `https://example.com/tab-${tab.id}`,
      title: `Tab ${tab.id}`,
      active: false,
      audible: false,
      discarded: false,
      groupId: -1,
      status: "complete",
      ...tab,
    }));
  }

  /** Test-only: the tab went away with no event, as after a browser crash. */
  remove_(tabId: number): void {
    this.list = this.list.filter((tab) => tab.id !== tabId);
  }

  /** Test-only: the human closed a tab. */
  fireRemoved(tabId: number): void {
    this.remove_(tabId);
    for (const fn of [...this.removedListeners]) {
      fn(tabId);
    }
  }

  async query(): Promise<LiveTab[]> {
    return this.list.map((tab) => ({ ...tab }));
  }

  async get(tabId: number): Promise<LiveTab> {
    const forced = this.failGet.get(tabId);
    if (forced !== undefined) {
      throw new Error(forced);
    }
    const tab = this.list.find((candidate) => candidate.id === tabId);
    if (!tab) {
      throw new Error(`No tab with id: ${tabId}`);
    }
    return { ...tab };
  }

  async create(opts: { url: string; active: boolean }): Promise<LiveTab> {
    const tab: LiveTab = {
      id: this.nextId++,
      windowId: 12,
      index: this.list.length,
      url: opts.url,
      title: opts.url,
      active: opts.active,
      audible: false,
      discarded: false,
      groupId: -1,
      status: "complete",
    };
    this.list.push(tab);
    this.created.push({ ...tab });
    return { ...tab };
  }

  async update(tabId: number, opts: { url?: string; active?: boolean }): Promise<LiveTab> {
    this.updates.push({ tabId, opts });
    const tab = await this.get(tabId);
    if (opts.url !== undefined) {
      tab.url = opts.url;
    }
    if (opts.active !== undefined) {
      tab.active = opts.active;
    }
    this.list = this.list.map((candidate) => (candidate.id === tabId ? tab : candidate));
    return { ...tab };
  }

  async reload(tabId: number, opts: { bypassCache: boolean }): Promise<void> {
    this.reloads.push({ tabId, bypassCache: opts.bypassCache });
  }

  async remove(tabId: number): Promise<void> {
    this.removed.push(tabId);
    this.remove_(tabId);
  }

  async windows(): Promise<WindowInfo[]> {
    const ids = [...new Set(this.list.map((tab) => tab.windowId))];
    return ids.map((windowId, position) => ({
      windowId,
      focused: position === 0,
      tabCount: this.list.filter((tab) => tab.windowId === windowId).length,
      state: "normal",
    }));
  }

  async focusWindow(windowId: number): Promise<void> {
    this.focusedWindows.push(windowId);
  }

  onRemoved(fn: (tabId: number) => void): () => void {
    this.removedListeners.add(fn);
    return () => this.removedListeners.delete(fn);
  }

  onNavigated(fn: (tabId: number) => void): () => void {
    this.navigatedListeners.add(fn);
    return () => this.navigatedListeners.delete(fn);
  }

  /** Test-only: a tab finished loading a new document. */
  fireNavigated(tabId: number): void {
    for (const fn of [...this.navigatedListeners]) {
      fn(tabId);
    }
  }

  /** Test-only: how many navigation listeners are attached. */
  navigatedListenerCount(): number {
    return this.navigatedListeners.size;
  }

  /** Test-only: how many close listeners are attached. */
  removedListenerCount(): number {
    return this.removedListeners.size;
  }

  async setTabBadge(tabId: number, text: string, colour: string): Promise<void> {
    this.badges.push({ tabId, text, colour });
  }
}
