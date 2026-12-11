// What a command handler is given, and the small amount of parsing every
// handler needs.
//
// The executor owns the queue, the attachments, the handle map and the
// reporting. A handler owns one action's behaviour and nothing else: it
// asks the context for a target, does the work, and returns the result
// object the protocol names for its type. Everything it throws is turned
// into a typed failure by the executor.

import type { ActionFrame, ActionType, ActivityEntry, Settings } from "./protocol.js";
import type { CaptureStore } from "./capture.js";
import type { CdpController } from "./cdp.js";
import type { Clock } from "./clock.js";
import type { HandleMap, LiveTab, TabRecord } from "./handles.js";
import type { NavigationWatch } from "./navwatch.js";
import type { Overlay } from "./overlay.js";
import type { PageReadiness, ScanHit, ScanProbe } from "./scan.js";
import type { SerialGate } from "./queue.js";
import type { SessionGroups } from "./groups.js";
import type { TabsApi } from "./browserapi.js";

/** A target tab, resolved and, when the command needs it, attached. */
export interface ResolvedTab {
  record: TabRecord;
  live: LiveTab;
}

export interface TargetOptions {
  /** Take the debugger. An unattached tab is borrowed here, visibly. */
  attach?: boolean;
  /**
   * False accepts a handle whose tab has gone. Only detach wants this:
   * releasing a tab that closed under the agent is a no-op that should
   * succeed, not a tab_closed failure.
   */
  requireLive?: boolean;
  /**
   * True accepts a chrome://, about: or Web Store tab. Chrome blocks the
   * debugger and script injection there and nothing else, so activate,
   * close and detach work on one and are the only callers. The default is
   * false, so a command added later gets the safe answer without knowing
   * this option exists.
   */
  allowForbidden?: boolean;
}

/** Everything a handler may touch. */
export interface CommandContext {
  readonly frame: ActionFrame;
  readonly signal: AbortSignal;
  /** The serial lane, for a split command's critical section. */
  readonly gate: SerialGate;
  readonly clock: Clock;
  readonly handles: HandleMap;
  readonly cdp: CdpController;
  readonly overlay: Overlay;
  readonly groups: SessionGroups;
  readonly tabs: TabsApi;
  readonly navigation: NavigationWatch;
  /** What the attached tabs have said and fetched, for the diag commands. */
  readonly capture: CaptureStore;
  readonly settings: Settings;
  readonly version: string;
  /** The browser this extension is enrolled as, for the tabs result. */
  readonly browserId: string;
  /** Whether a target tab can be resolved without naming one. */
  hasTarget(): boolean;
  /**
   * Whether nav.open may navigate the session's current tab rather than
   * create one. False when the session is driving a tab it borrowed from
   * the human and the action did not name a tab: Page.navigate there
   * destroys the half-filled form or the page behind a POST that borrowing
   * exists to reach, which is the one thing an agent cannot recreate by
   * opening a URL.
   */
  navigableTarget(): boolean;
  /** The queue's own numbers, for ctl.ping. */
  readonly stats: () => { queueDepth: number; offQueueCount: number; attachedTabs: number };

  /** The tab this action names, or the session's current one. */
  target(options?: TargetOptions): Promise<ResolvedTab>;
  /** A tab named in the params rather than in --tab. */
  resolve(handle: string, options?: TargetOptions): Promise<ResolvedTab>;
  /** Names the tab this action touched, for the result and the feed. */
  note(record: TabRecord): void;
  /** One line of summary for an enumeration, which has no tab to name. */
  summarise(text: string): void;
  /** Names a payload uploaded out of band. */
  setBlob(blobId: string): void;
  upload(bytes: Uint8Array, contentType: string): Promise<string | undefined>;
  /** A separate feed entry, for an attach or a detach inside an action. */
  record(draft: Omit<ActivityEntry, "seq" | "at">): Promise<void>;
  /** Releases a tab: debugger, overlay, badge and bookkeeping. */
  release(
    record: TabRecord,
    kind: "detach" | "autoDetach",
  ): Promise<{ wasAttached: boolean; clearedOverrides: string[] }>;
  /** Creates a tab owned by this session, grouped and marked. */
  createTab(url: string, focus: boolean, group?: string): Promise<ResolvedTab>;
  /**
   * Moves the cursor overlay to where the action is about to land. Cosmetic
   * and never awaited for correctness: it is raced against its own deadline
   * inside the overlay, and a page that refuses injection still gets the
   * badge and Chrome's banner.
   */
  movePointer(target: ResolvedTab, at: { x: number; y: number }): Promise<void>;
  /**
   * Asks a page a question without the debugger, for wait-for. Returns the
   * condition that matched, or null.
   */
  scan(tabId: number, probe: ScanProbe): Promise<ScanHit | null>;
  /** Layout-free page readiness. Works in a background tab; scan does not. */
  readiness(tabId: number): Promise<PageReadiness | null>;
  /**
   * Records which override families a tab is carrying, so a detach can say
   * what died with the debugger session. Emulation overrides never outlive
   * the attachment, and the human deserves to be told which ones were on.
   */
  markOverrides(tabId: number, groups: readonly string[]): void;
  /** Forgets override families, after a reset cleared them. */
  unmarkOverrides(tabId: number, groups: readonly string[]): void;
}

export type CommandHandler = (ctx: CommandContext) => Promise<unknown>;

/**
 * The whole surface, with no gaps. The executor's table is typed with this,
 * so an action type nobody wrote a handler for does not compile.
 */
export type HandlerTable = Readonly<Record<ActionType, CommandHandler>>;

/** Reads the params bag without pretending to know more than it does. */
export function params(frame: ActionFrame): Record<string, unknown> {
  const bag = frame.params;
  return typeof bag === "object" && bag !== null ? (bag as Record<string, unknown>) : {};
}

export function stringParam(bag: Record<string, unknown>, name: string): string | undefined {
  const value = bag[name];
  return typeof value === "string" && value !== "" ? value : undefined;
}

export function boolParam(bag: Record<string, unknown>, name: string): boolean {
  return bag[name] === true;
}

export function numberParam(bag: Record<string, unknown>, name: string): number | undefined {
  const value = bag[name];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** A list of strings, with anything that is not one dropped. */
export function stringArrayParam(bag: Record<string, unknown>, name: string): string[] {
  const value = bag[name];
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item): item is string => typeof item === "string" && item !== "");
}

/** A nested object, for the params that carry one. */
export function objectParam(
  bag: Record<string, unknown>,
  name: string,
): Record<string, unknown> | undefined {
  const value = bag[name];
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** A string-to-string map, for extra HTTP headers. */
export function stringMapParam(
  bag: Record<string, unknown>,
  name: string,
): Record<string, string> | undefined {
  const nested = objectParam(bag, name);
  if (!nested) {
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(nested)) {
    if (typeof value === "string") {
      out[key] = value;
    }
  }
  return out;
}
