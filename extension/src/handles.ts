// The tab handle map, section 11.1.
//
// The CLI never names a raw Chrome tab id. It names a handle, `t_` plus
// eight characters, minted here the first time this extension sees a tab.
//
// A Chrome tab id does survive a service-worker restart, so that is not the
// reason for the indirection. What a tab id does not survive is a browser
// restart, which renumbers everything, and chrome.tabs.discard, which can
// hand the same page a new id. A raw id also means nothing across two
// enrolled browsers and stops resolving the moment the tab closes, which
// makes an activity entry that references one unreadable afterwards. The
// handle fixes all four, and because it lives in chrome.storage.local it
// survives a worker restart for free.
//
// Every write here is also a chrome.* call, so this file doubles as
// survival mechanism 2 whenever actions are flowing.

import { STORAGE_KEYS } from "./config.js";
import { logger } from "./log.js";
import { readKey, writeKey } from "./storage.js";
import type { Clock } from "./clock.js";

const log = logger("handles");

/**
 * The handle alphabet drops the characters people misread: 0, O, 1, I and
 * l. Lowercase, because an agent types a handle into a shell.
 */
export const HANDLE_ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz";
export const HANDLE_LENGTH = 8;

/** The map is capped, with closed handles evicted oldest first. */
export const MAX_HANDLES = 500;

/**
 * A closed handle stays readable for an hour, so an agent that gets
 * tab_closed can be told what the tab was rather than only that the handle
 * is unknown.
 */
export const CLOSED_HANDLE_TTL_MS = 60 * 60 * 1000;

/** Where tab.list truncates, matching wire.MaxTabsListed. */
export const MAX_TABS_LISTED = 300;

export type TabOwner = "agent" | "user";
export type TabState = "open" | "closed";

/** One live tab, as this extension reads it off chrome.tabs. */
export interface LiveTab {
  id: number;
  windowId: number;
  index: number;
  url: string;
  title: string;
  active: boolean;
  audible: boolean;
  discarded: boolean;
  /** Chrome's own group id, or -1 for an ungrouped tab. */
  groupId: number;
  /** Chrome's own load state, "loading" or "complete", when it reports one. */
  status?: string | undefined;
}

/** What the map holds for one handle. */
export interface TabRecord {
  handle: string;
  chromeTabId: number;
  windowId: number;
  index: number;
  lastUrl: string;
  lastTitle: string;
  owner: TabOwner;
  /** Set for an agent-owned tab, naming the session that created it. */
  sessionId?: string;
  createdByAgent: boolean;
  /** The session holding the debugger, when one does. */
  attachedBy?: string;
  attachedAt?: number;
  lastActionAt?: number;
  firstSeenAt: number;
  state: TabState;
  closedAt?: number;
  /** True for one enumeration after reconciliation rebound this handle. */
  rebound: boolean;
}

export interface ReconcileReport {
  rebound: string[];
  closed: string[];
  minted: string[];
  evicted: string[];
}

export interface HandleDeps {
  clock: Clock;
  random(): number;
}

interface StoredMap {
  handles: Record<string, TabRecord>;
}

/**
 * Handles, their bindings to live Chrome tabs, and the reconciliation that
 * keeps the two in step.
 */
export class HandleMap {
  private byHandle = new Map<string, TabRecord>();
  private byTabId = new Map<number, string>();
  private loaded = false;
  /** Only ever used when the random source hands out collisions. */
  private fallbackCounter = 0;

  constructor(private readonly deps: HandleDeps) {}

  /** Reads the map back. Safe to call on every worker life. */
  async load(): Promise<void> {
    const stored = await readKey<StoredMap>(STORAGE_KEYS.tabs);
    this.byHandle = new Map();
    if (stored && typeof stored === "object" && stored.handles) {
      for (const [handle, record] of Object.entries(stored.handles)) {
        if (isRecord(record)) {
          this.byHandle.set(handle, record);
        }
      }
    }
    // The reverse index is rebuilt rather than persisted. Two stored copies
    // of the same fact can disagree after a partial write; one derived copy
    // cannot.
    this.reindex();
    this.loaded = true;
  }

  isLoaded(): boolean {
    return this.loaded;
  }

  get(handle: string): TabRecord | undefined {
    return this.byHandle.get(handle);
  }

  /** The record bound to a live Chrome tab id, if any. */
  forTabId(chromeTabId: number): TabRecord | undefined {
    const handle = this.byTabId.get(chromeTabId);
    return handle === undefined ? undefined : this.byHandle.get(handle);
  }

  /** Every record the map holds, open and closed. */
  records(): TabRecord[] {
    return [...this.byHandle.values()];
  }

  liveRecords(): TabRecord[] {
    return [...this.byHandle.values()].filter((record) => record.state === "open");
  }

  /**
   * Binds a live tab to a handle, minting one when the tab is new. An
   * existing binding keeps its handle and its owner: a tab the agent created
   * does not become the human's because the human then used it.
   */
  ensure(tab: LiveTab, opts: { owner: TabOwner; sessionId?: string }): TabRecord {
    const existing = this.forTabId(tab.id);
    if (existing) {
      this.refresh(existing, tab);
      return existing;
    }
    const now = this.deps.clock.now();
    const handle = this.mintHandle();
    const record: TabRecord = {
      handle,
      chromeTabId: tab.id,
      windowId: tab.windowId,
      index: tab.index,
      lastUrl: tab.url,
      lastTitle: tab.title,
      owner: opts.owner,
      createdByAgent: opts.owner === "agent",
      firstSeenAt: now,
      state: "open",
      rebound: false,
      ...(opts.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
    };
    this.byHandle.set(handle, record);
    this.byTabId.set(tab.id, handle);
    this.evict(now);
    return record;
  }

  /**
   * Reconciliation, the five steps of section 11.1. Runs on worker
   * activation and at the start of every enumeration.
   */
  reconcile(live: readonly LiveTab[]): ReconcileReport {
    const now = this.deps.clock.now();
    const report: ReconcileReport = { rebound: [], closed: [], minted: [], evicted: [] };
    const liveById = new Map<number, LiveTab>();
    for (const tab of live) {
      liveById.set(tab.id, tab);
    }
    const claimed = new Set<number>();

    // The flag marks exactly one enumeration, the one whose reconciliation
    // found the rebind, so it is cleared before this pass decides anything.
    for (const record of this.byHandle.values()) {
      record.rebound = false;
    }

    // Step 2. A handle whose tab id is still live keeps its binding. The url
    // is refreshed rather than compared: a human navigating a tab is the
    // normal case and must not cost anyone their handle.
    const orphans: TabRecord[] = [];
    for (const record of this.byHandle.values()) {
      if (record.state !== "open") {
        continue;
      }
      const tab = liveById.get(record.chromeTabId);
      if (tab) {
        this.refresh(record, tab);
        claimed.add(tab.id);
      } else {
        orphans.push(record);
      }
    }

    // Step 3. A handle whose tab id is gone rebinds to an unclaimed live tab
    // when the window, the index and the url all match, which is the
    // signature of a discard.
    const unclaimed = live.filter((tab) => !claimed.has(tab.id));
    for (const record of orphans) {
      const match = unclaimed.find(
        (tab) =>
          !claimed.has(tab.id) &&
          tab.windowId === record.windowId &&
          tab.index === record.index &&
          tab.url === record.lastUrl,
      );
      if (match) {
        this.byTabId.delete(record.chromeTabId);
        record.chromeTabId = match.id;
        record.rebound = true;
        this.byTabId.set(match.id, record.handle);
        this.refresh(record, match);
        claimed.add(match.id);
        report.rebound.push(record.handle);
        continue;
      }
      // Step 4. Anything still orphaned is closed, keeping its last title
      // and url so a later error about it can say something useful.
      this.byTabId.delete(record.chromeTabId);
      record.state = "closed";
      record.closedAt = now;
      delete record.attachedBy;
      delete record.attachedAt;
      report.closed.push(record.handle);
    }

    // Step 5. Any live tab with no handle gets a fresh one, owned by the
    // human, because the agent did not create it.
    for (const tab of live) {
      if (claimed.has(tab.id) || this.byTabId.has(tab.id)) {
        continue;
      }
      const record = this.ensure(tab, { owner: "user" });
      report.minted.push(record.handle);
    }

    report.evicted = this.evict(now);
    return report;
  }

  /** Chrome says the tab is gone. Returns the record it belonged to. */
  markClosed(chromeTabId: number): TabRecord | undefined {
    const record = this.forTabId(chromeTabId);
    if (!record) {
      return undefined;
    }
    record.state = "closed";
    record.closedAt = this.deps.clock.now();
    delete record.attachedBy;
    delete record.attachedAt;
    this.byTabId.delete(chromeTabId);
    return record;
  }

  /** Records that an action just ran against this tab. */
  touch(handle: string): void {
    const record = this.byHandle.get(handle);
    if (record) {
      record.lastActionAt = this.deps.clock.now();
    }
  }

  setAttached(handle: string, sessionId: string): void {
    const record = this.byHandle.get(handle);
    if (!record) {
      return;
    }
    const now = this.deps.clock.now();
    record.attachedBy = sessionId;
    record.attachedAt = now;
    record.lastActionAt = now;
  }

  clearAttached(handle: string): void {
    const record = this.byHandle.get(handle);
    if (!record) {
      return;
    }
    delete record.attachedBy;
    delete record.attachedAt;
  }

  /** Marks a tab as created by an agent session, for the tabs result. */
  claimForSession(handle: string, sessionId: string): void {
    const record = this.byHandle.get(handle);
    if (!record) {
      return;
    }
    record.owner = "agent";
    record.createdByAgent = true;
    record.sessionId = sessionId;
  }

  /**
   * The three most recently active live handles, with their titles. Both
   * unresolvable-tab errors carry this, so an agent recovers in one step
   * instead of re-enumerating.
   */
  recentHint(limit = 3): string {
    const live = this.liveRecords()
      .slice()
      .sort((a, b) => (b.lastActionAt ?? b.firstSeenAt) - (a.lastActionAt ?? a.firstSeenAt))
      .slice(0, limit);
    if (live.length === 0) {
      return "no tabs are open in that browser";
    }
    return live.map((record) => `${record.handle} (${record.lastTitle || record.lastUrl})`).join(", ");
  }

  /** Writes the map. Also an extension API call, so also a keepalive. */
  async save(): Promise<void> {
    const handles: Record<string, TabRecord> = {};
    for (const [handle, record] of this.byHandle) {
      handles[handle] = record;
    }
    const ok = await writeKey(STORAGE_KEYS.tabs, { handles } satisfies StoredMap);
    if (!ok) {
      log.warn("the handle map did not persist, handles may be re-minted after a restart");
    }
  }

  private refresh(record: TabRecord, tab: LiveTab): void {
    record.chromeTabId = tab.id;
    record.windowId = tab.windowId;
    record.index = tab.index;
    record.lastUrl = tab.url;
    record.lastTitle = tab.title;
    record.state = "open";
    delete record.closedAt;
    this.byTabId.set(tab.id, record.handle);
  }

  private reindex(): void {
    this.byTabId = new Map();
    for (const record of this.byHandle.values()) {
      if (record.state === "open") {
        this.byTabId.set(record.chromeTabId, record.handle);
      }
    }
  }

  /**
   * Drops closed handles past their hour, then trims to the cap oldest
   * first. An open handle is never evicted: an agent may be holding it.
   */
  private evict(now: number): string[] {
    const dropped: string[] = [];
    for (const [handle, record] of [...this.byHandle]) {
      if (record.state === "closed" && now - (record.closedAt ?? 0) > CLOSED_HANDLE_TTL_MS) {
        this.byHandle.delete(handle);
        dropped.push(handle);
      }
    }
    if (this.byHandle.size > MAX_HANDLES) {
      const closed = [...this.byHandle.values()]
        .filter((record) => record.state === "closed")
        .sort((a, b) => (a.closedAt ?? 0) - (b.closedAt ?? 0));
      for (const record of closed) {
        if (this.byHandle.size <= MAX_HANDLES) {
          break;
        }
        this.byHandle.delete(record.handle);
        dropped.push(record.handle);
      }
    }
    return dropped;
  }

  private mintHandle(): string {
    for (let attempt = 0; attempt < 8; attempt++) {
      let out = "t_";
      for (let i = 0; i < HANDLE_LENGTH; i++) {
        const index = Math.floor(this.deps.random() * HANDLE_ALPHABET.length);
        out += HANDLE_ALPHABET.charAt(Math.min(Math.max(index, 0), HANDLE_ALPHABET.length - 1));
      }
      if (!this.byHandle.has(out)) {
        return out;
      }
    }
    // Eight collisions over a 31^8 space means the random source is broken,
    // and a handle that collides would hand an agent someone else's tab. The
    // fallback is a counter rather than the clock, because a clock that is
    // frozen (a test, a suspended machine) makes a clock-derived fallback
    // collide with itself on the very next call.
    this.fallbackCounter += 1;
    return `t_x${this.fallbackCounter.toString(36).padStart(HANDLE_LENGTH - 1, "0")}`;
  }
}

function isRecord(value: unknown): value is TabRecord {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const bag = value as Record<string, unknown>;
  return (
    typeof bag["handle"] === "string" &&
    typeof bag["chromeTabId"] === "number" &&
    (bag["state"] === "open" || bag["state"] === "closed")
  );
}
