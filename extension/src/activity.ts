// The activity record.
//
// Approval was removed by an explicit decision, so this is not a logging
// concern: it is what replaces the approval gate. If it is incomplete, a
// human has no way to answer "what did it just do, and where". Every action
// and every enumeration produces exactly one entry, including off-queue
// commands, including tab.list, including actions that failed and actions a
// stop cancelled.
//
// Two copies with different jobs. The ring buffer in chrome.storage.local is
// authoritative, never leaves the machine, and is what the popup renders with
// no network call, so it still works when the server is unreachable. The
// mirror in Redis is capped live state for the web UI and the CLI, pushed in
// batches, and a browser can turn it off.

import { ACTIVITY_RING_SIZE, MAX_ACTIVITY_BATCH, STORAGE_KEYS } from "./config.js";
import { logger } from "./log.js";
import { readKeys, writeKey } from "./storage.js";
import type { ActivityEntry } from "./protocol.js";
import type { Clock } from "./clock.js";

const log = logger("activity");

/** How long entries accumulate before one POST carries them. */
export const MIRROR_BATCH_MS = 2000;

/** Titles are truncated so one entry cannot fill the popup. */
export const MAX_TITLE_CHARS = 120;

/** Everything about an entry except the parts this file fills in. */
export type ActivityDraft = Omit<ActivityEntry, "seq" | "at"> & { at?: number };

export interface ActivityDeps {
  clock: Clock;
  /** Sends a batch to the server. Returns false when it did not land. */
  push(entries: readonly ActivityEntry[]): Promise<boolean>;
  /** False keeps the feed on this machine. */
  mirrorEnabled(): boolean;
}

/**
 * Splits a URL into the origin and the path the feed shows.
 *
 * The query string is dropped. A query can carry a token or a search term,
 * and this feed is the most shoulder-surfable thing in the system. Origin
 * plus path answers where, and an agent that needs the full URL has it in
 * the tab.list result.
 */
export function splitUrl(url: string): { origin?: string; path?: string } {
  try {
    const parsed = new URL(url);
    return { origin: parsed.origin, path: parsed.pathname };
  } catch {
    return {};
  }
}

export function truncateTitle(title: string): string {
  return title.length <= MAX_TITLE_CHARS ? title : `${title.slice(0, MAX_TITLE_CHARS - 1)}…`;
}

export class ActivityRecorder {
  private ring: ActivityEntry[] = [];
  private seq = 0;
  private loaded = false;
  private pending: ActivityEntry[] = [];
  private flushTimer: number | undefined;
  private lastFlushAt = 0;

  constructor(private readonly deps: ActivityDeps) {}

  /** Reads the ring and the seq back after a worker restart. */
  async load(): Promise<void> {
    const bag = await readKeys([STORAGE_KEYS.activity, STORAGE_KEYS.activitySeq]);
    const stored = bag[STORAGE_KEYS.activity];
    this.ring = Array.isArray(stored) ? (stored as ActivityEntry[]).filter(isEntry) : [];
    const seq = bag[STORAGE_KEYS.activitySeq];
    // The seq is monotonic per browser and never reused, so it is read back
    // rather than restarted. A restarted seq would make two different
    // entries claim the same number across a worker restart.
    this.seq = typeof seq === "number" && Number.isFinite(seq) ? seq : this.ring.length;
    this.loaded = true;
  }

  isLoaded(): boolean {
    return this.loaded;
  }

  /** The newest entries first, which is the order the popup shows them. */
  recent(limit: number): ActivityEntry[] {
    return this.ring.slice(-limit).reverse();
  }

  /** How many entries the ring holds. */
  size(): number {
    return this.ring.length;
  }

  /** Writes one entry and schedules the mirror push. */
  async record(draft: ActivityDraft): Promise<ActivityEntry> {
    this.seq += 1;
    const entry: ActivityEntry = {
      ...draft,
      seq: this.seq,
      at: draft.at ?? this.deps.clock.now(),
    };
    if (entry.title !== undefined) {
      entry.title = truncateTitle(entry.title);
    }
    this.ring.push(entry);
    if (this.ring.length > ACTIVITY_RING_SIZE) {
      this.ring.splice(0, this.ring.length - ACTIVITY_RING_SIZE);
    }
    await writeKey(STORAGE_KEYS.activity, this.ring);
    await writeKey(STORAGE_KEYS.activitySeq, this.seq);

    if (this.deps.mirrorEnabled()) {
      this.pending.push(entry);
      this.scheduleFlush();
    }
    return entry;
  }

  /**
   * Updates the outcome of an entry already written. An action is recorded
   * when it starts so the popup shows it while it runs, then updated in
   * place once, on completion.
   */
  async settle(
    seq: number,
    outcome: NonNullable<ActivityEntry["outcome"]>,
    durationMs?: number,
  ): Promise<void> {
    const entry = this.ring.find((candidate) => candidate.seq === seq);
    if (!entry) {
      return;
    }
    entry.outcome = outcome;
    if (durationMs !== undefined) {
      entry.durationMs = durationMs;
    }
    await writeKey(STORAGE_KEYS.activity, this.ring);
    if (this.deps.mirrorEnabled()) {
      this.pending.push(entry);
      this.scheduleFlush();
    }
  }

  /**
   * Fills in the tab an entry touched, once the action knows which one it
   * was. An action is recorded before it runs, so the popup shows it while
   * it runs, but which tab it landed on is only known after the target
   * resolves, and for an enumeration there is no tab at all.
   *
   * Local only, deliberately. The mirror push happens on settle, so an
   * entry crosses the network once rather than three times.
   */
  async annotate(
    seq: number,
    patch: Partial<Pick<ActivityEntry, "tab" | "title" | "origin" | "path" | "owner">>,
  ): Promise<void> {
    const entry = this.ring.find((candidate) => candidate.seq === seq);
    if (!entry) {
      return;
    }
    if (patch.tab !== undefined) {
      entry.tab = patch.tab;
    }
    if (patch.title !== undefined) {
      entry.title = truncateTitle(patch.title);
    }
    if (patch.origin !== undefined) {
      entry.origin = patch.origin;
    }
    if (patch.path !== undefined) {
      entry.path = patch.path;
    }
    if (patch.owner !== undefined) {
      entry.owner = patch.owner;
    }
    await writeKey(STORAGE_KEYS.activity, this.ring);
  }

  /** Sends whatever is pending now. */
  async flush(): Promise<void> {
    if (this.flushTimer !== undefined) {
      this.deps.clock.clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (this.pending.length === 0) {
      return;
    }
    const batch = this.pending.splice(0, MAX_ACTIVITY_BATCH);
    this.lastFlushAt = this.deps.clock.now();
    const ok = await this.deps.push(batch);
    if (!ok) {
      // The mirror is live state for a web page, not a log, so a batch that
      // did not land is dropped rather than retried forever. The ring buffer
      // on this machine keeps the authoritative copy either way.
      log.debug(`the mirror refused ${batch.length} entr(ies), dropping them`);
    }
    if (this.pending.length > 0) {
      this.scheduleFlush();
    }
  }

  private scheduleFlush(): void {
    if (this.flushTimer !== undefined) {
      return;
    }
    const sinceLast = this.deps.clock.now() - this.lastFlushAt;
    // The first entry after an idle period goes at once, so a human watching
    // the web UI sees an agent start work without a two second lag. After
    // that the batch window applies.
    const wait = sinceLast >= MIRROR_BATCH_MS ? 0 : MIRROR_BATCH_MS - sinceLast;
    this.flushTimer = this.deps.clock.setTimeout(() => {
      this.flushTimer = undefined;
      void this.flush();
    }, wait);
  }
}

function isEntry(value: unknown): value is ActivityEntry {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const bag = value as Record<string, unknown>;
  return typeof bag["seq"] === "number" && typeof bag["at"] === "number" && typeof bag["kind"] === "string";
}
