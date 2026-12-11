// The action ledger: what stops one action running twice, and what decides
// whether a replayed action runs again.
//
// Two sentences in the protocol have to hold at once and they pull in
// opposite directions.
//
// Section 6.3: do not execute an action whose actionId is already in the
// in-flight set, which lives in chrome.storage.local and therefore survives a
// service-worker restart.
//
// Section 7.2: an extension that executed an action and then died before
// posting the result gets the action redelivered, sees the actionId is not in
// its in-flight set, and executes it again. That redelivery is the failure
// the active index exists to cover.
//
// Both are satisfied by giving each entry a state rather than treating the
// set as a flat list of ids.
//
//   running   this worker is executing it now. A second frame for it is a
//             resend and is dropped. That is 6.3.
//   orphaned  a previous worker was executing it when Chrome killed the
//             worker. We do not know whether it finished. Within its zombie
//             cutoff a replay runs it again, which is 7.2.
//   done      the server accepted a result for it. It never runs again, and
//             this is the part a purely in-memory set cannot do.
//
// `done` is set when POST /v1/results succeeds, not when execution finishes.
// If the upload fails the entry stays `running`, so the server's five-second
// resend gets a real attempt rather than a silent skip.

import { LEDGER_MAX_ENTRIES, STORAGE_KEYS } from "./config.js";
import { logger } from "./log.js";
import { readKey, writeKey } from "./storage.js";
import { zombieCutoff, type ActionFrame } from "./protocol.js";

const log = logger("ledger");

export type LedgerState = "running" | "orphaned" | "done";

export interface LedgerEntry {
  actionId: string;
  state: LedgerState;
  /** The zombie cutoff the server computed, copied so the two cannot disagree. */
  expiresAt: number;
  /** When this entry last changed, used to evict the oldest first. */
  at: number;
}

export type ClaimDecision =
  /** Never seen. Run it. */
  | "run"
  /** A previous worker started it and died. Within the cutoff, run it again. */
  | "retry"
  /** Running in this worker right now. The frame is a resend; drop it. */
  | "inFlight"
  /** The server already has a result for it. Drop it. */
  | "duplicate"
  /** Past its zombie cutoff. Never run it; the server's sweep will expire it. */
  | "expired";

type LedgerFile = Record<string, LedgerEntry>;

/**
 * The ledger, held in memory and mirrored to chrome.storage.local.
 *
 * Every mutation writes storage. That write is also a chrome.* call, so the
 * ledger doubles as a keepalive source while actions are flowing, which is
 * the same accident the tab handle map relies on.
 */
export class ActionLedger {
  private entries: LedgerFile = {};
  private loaded = false;

  /**
   * Reads the ledger back after a worker restart and marks everything that
   * was running as orphaned, because nothing is running in a worker that has
   * only just started.
   */
  async load(now: number): Promise<void> {
    const stored = await readKey<LedgerFile>(STORAGE_KEYS.actions);
    this.entries = {};
    let orphaned = 0;
    if (stored && typeof stored === "object") {
      for (const [actionId, entry] of Object.entries(stored)) {
        if (!isEntry(entry)) {
          continue;
        }
        if (entry.state === "running") {
          // This worker did not start it, so it cannot be in flight here.
          this.entries[actionId] = { ...entry, state: "orphaned", at: now };
          orphaned += 1;
        } else {
          this.entries[actionId] = entry;
        }
      }
    }
    this.loaded = true;
    this.prune(now);
    if (orphaned > 0) {
      log.info(`${orphaned} action(s) were running when the worker died`);
      await this.flush();
    }
  }

  /** True once load() has run, so a caller cannot decide from an empty ledger. */
  isLoaded(): boolean {
    return this.loaded;
  }

  /**
   * Decides what to do with an incoming action frame and records the
   * decision. Returns without writing storage when nothing changed.
   */
  async claim(frame: ActionFrame, now: number): Promise<ClaimDecision> {
    // Pruning happens first, not after the decision. Every other path out of
    // this method returns early, so a browser that only ever receives late
    // or duplicate frames would otherwise never prune at all and the ledger
    // would grow for the life of the install.
    if (this.prune(now)) {
      await this.flush();
    }
    const existing = this.entries[frame.actionId];
    if (existing?.state === "running") {
      return "inFlight";
    }
    if (existing?.state === "done") {
      return "duplicate";
    }

    // The server sends expiresAt so the two sides cannot disagree about the
    // cutoff. A frame with no usable expiresAt is recomputed here from
    // createdAt, and a frame with no usable createdAt has a cutoff of 0,
    // which means it is already expired and is never replayed. The safe
    // reading of a corrupted navigate instruction is "do not perform it".
    const cutoff =
      Number.isFinite(frame.expiresAt) && frame.expiresAt > 0
        ? frame.expiresAt
        : zombieCutoff(frame.createdAt, frame.timeoutMs);
    if (cutoff <= 0 || now >= cutoff) {
      return "expired";
    }

    const decision: ClaimDecision = existing?.state === "orphaned" ? "retry" : "run";
    this.entries[frame.actionId] = {
      actionId: frame.actionId,
      state: "running",
      expiresAt: cutoff,
      at: now,
    };
    this.prune(now);
    await this.flush();
    return decision;
  }

  /** Records that the server accepted a result. The action never runs again. */
  async complete(actionId: string, now: number): Promise<void> {
    const existing = this.entries[actionId];
    this.entries[actionId] = {
      actionId,
      state: "done",
      expiresAt: existing?.expiresAt ?? now,
      at: now,
    };
    this.prune(now);
    await this.flush();
  }

  /**
   * Forgets an action entirely, so a later frame for it is treated as fresh.
   * Used for a cancel: the server has stopped caring, and if it ever sends
   * the action again it means it changed its mind.
   */
  async forget(actionId: string): Promise<void> {
    if (this.entries[actionId] === undefined) {
      return;
    }
    delete this.entries[actionId];
    await this.flush();
  }

  /**
   * Marks everything currently running as orphaned. A soft reset abandons
   * whatever was in flight, and the next frame for it should be allowed to
   * run rather than be dropped as a resend.
   */
  async abandonRunning(now: number): Promise<void> {
    let changed = false;
    for (const entry of Object.values(this.entries)) {
      if (entry.state === "running") {
        entry.state = "orphaned";
        entry.at = now;
        changed = true;
      }
    }
    if (changed) {
      await this.flush();
    }
  }

  /** Everything the ledger holds, for the popup and for tests. */
  snapshot(): readonly LedgerEntry[] {
    return Object.values(this.entries);
  }

  /** How many actions this worker believes it is running. */
  runningCount(): number {
    return Object.values(this.entries).filter((entry) => entry.state === "running").length;
  }

  /** Drops everything. Used when the credential changes. */
  async clear(): Promise<void> {
    this.entries = {};
    await this.flush();
  }

  /**
   * Keeps the ledger bounded. An entry past its cutoff can never run again,
   * so it is held only long enough to answer a late resend, then dropped
   * oldest-first once the cap is reached.
   */
  private prune(now: number): boolean {
    let changed = false;
    const keepAfterExpiryMs = 10 * 60 * 1000;
    for (const [actionId, entry] of Object.entries(this.entries)) {
      if (entry.expiresAt > 0 && now - entry.expiresAt > keepAfterExpiryMs) {
        delete this.entries[actionId];
        changed = true;
      }
    }
    const all = Object.values(this.entries);
    if (all.length <= LEDGER_MAX_ENTRIES) {
      return changed;
    }
    all.sort((a, b) => a.at - b.at);
    for (const entry of all.slice(0, all.length - LEDGER_MAX_ENTRIES)) {
      // A running entry is never evicted by age: evicting it would let a
      // resend start a second copy of work already in flight.
      if (entry.state !== "running") {
        delete this.entries[entry.actionId];
        changed = true;
      }
    }
    return changed;
  }

  private async flush(): Promise<void> {
    await writeKey(STORAGE_KEYS.actions, this.entries);
  }
}

function isEntry(value: unknown): value is LedgerEntry {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const bag = value as Record<string, unknown>;
  return (
    typeof bag["actionId"] === "string" &&
    (bag["state"] === "running" || bag["state"] === "orphaned" || bag["state"] === "done") &&
    typeof bag["expiresAt"] === "number" &&
    typeof bag["at"] === "number"
  );
}
