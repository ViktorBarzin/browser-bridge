// The wire protocol, as the extension sees it. docs/protocol.md is
// authoritative and internal/wire holds the Go half; this file mirrors both
// and must not drift from either.
//
// Everything here is data: types, names and numbers. Nothing in this file
// touches chrome.* or the network.

/** The protocol version carried on every frame and in every route prefix. */
export const PROTOCOL_VERSION = 1;

/** Every versioned route lives under this prefix. */
export const ROUTE_PREFIX = "/v1";

// Stream timing, from internal/wire/protocol.go. The extension does not
// invent any of these.
export const HEARTBEAT_MS = 15000;
/**
 * How long the extension waits with no frame of any kind before it calls the
 * stream dead. Three missed heartbeats rather than one, because a laptop
 * suspending for a few seconds is normal.
 */
export const STREAM_DEAD_MS = 45000;
/** The TTL the server puts on the liveness key, refreshed every 30 s. */
export const LIVENESS_TTL_MS = 90000;
export const LIVENESS_REFRESH_MS = 30000;
/** The TTL on a queue-state report, so it clears itself when we stop reporting. */
export const QUEUE_STATE_TTL_MS = 25000;
/** How often the extension reports queue state while the queue is non-empty. */
export const QUEUE_STATE_REPORT_MS = 10000;

// Action timing.
export const DEFAULT_ACTION_TIMEOUT_MS = 60000;
export const MIN_ACTION_TIMEOUT_MS = 1000;
export const MAX_ACTION_TIMEOUT_MS = 600000;
/** Added to createdAt + timeoutMs to get the zombie cutoff. */
export const GRACE_MS = 30000;

// Reconnect backoff: min(1000 * 2^n, 30000) with full jitter, reset to n = 0
// on a stream that stayed open for RECONNECT_RESET_MS.
export const BACKOFF_BASE_MS = 1000;
export const BACKOFF_CAP_MS = 30000;
export const RECONNECT_RESET_MS = 10000;

/** Header names. Credentials travel in headers, never in a query string. */
export const HEADER_BROWSER_ID = "X-BB-Browser";
export const HEADER_BROWSER_KEY = "X-BB-Key";
export const HEADER_EXTENSION_VERSION = "X-BB-Extension-Version";
export const HEADER_LAST_EVENT_ID = "Last-Event-ID";

/**
 * The SSE event names this protocol version defines. The extension dispatches
 * on the name alone: there is no unnamed default event and no frame is
 * identified by which of its fields happen to be truthy, which is what lets
 * the server add a frame type without breaking an older build.
 */
export const EVENT_NAMES = [
  "ready",
  "heartbeat",
  "action",
  "cancel",
  "control",
  "settings",
  "error",
] as const;

export type EventName = (typeof EVENT_NAMES)[number];

export function isEventName(name: string): name is EventName {
  return (EVENT_NAMES as readonly string[]).includes(name);
}

/** Out-of-band instructions, handled the moment the frame is parsed. */
export const CONTROL_OPS = ["stop", "detachAll", "superseded", "reloadSettings", "revoked"] as const;
export type ControlOp = (typeof CONTROL_OPS)[number];

export function isControlOp(op: string): op is ControlOp {
  return (CONTROL_OPS as readonly string[]).includes(op);
}

/** Why an action is no longer wanted. */
export const CANCEL_REASONS = ["expired", "cancelled", "stopped"] as const;
export type CancelReason = (typeof CANCEL_REASONS)[number];

export function isCancelReason(reason: string): reason is CancelReason {
  return (CANCEL_REASONS as readonly string[]).includes(reason);
}

/** How the extension schedules an action. Section 10 of the protocol. */
export const LANES = ["serial", "offQueue", "split"] as const;
export type Lane = (typeof LANES)[number];

export function isLane(lane: string): lane is Lane {
  return (LANES as readonly string[]).includes(lane);
}

/**
 * Every action type the extension can be asked to run. The spine does not
 * execute any of them; it routes them to an ActionSink. The list is here so a
 * frame naming a type we do not know is caught at the edge with a clear
 * error rather than deep inside an executor.
 */
export const ACTION_TYPES = [
  "nav.open",
  "nav.back",
  "nav.forward",
  "nav.reload",
  "nav.url",
  "read.text",
  "read.html",
  "read.query",
  "read.screenshot",
  "read.state",
  "read.storage",
  "read.fetch",
  "input.click",
  "input.type",
  "input.fill",
  "input.select",
  "input.press",
  "input.hover",
  "input.scroll",
  "input.dialog",
  "wait.for",
  "diag.console",
  "diag.network",
  "diag.emulate",
  "tab.list",
  "tab.attach",
  "tab.detach",
  "tab.activate",
  "tab.close",
  "ctl.ping",
] as const;

export type ActionType = (typeof ACTION_TYPES)[number];

export function isActionType(type: string): type is ActionType {
  return (ACTION_TYPES as readonly string[]).includes(type);
}

/**
 * The lane each action runs in. The server sends a lane on the frame and the
 * extension keeps its own copy, because the lane is a property of what the
 * extension does rather than of what the server thinks. A mismatch is
 * resolved in favour of this table.
 */
export const ACTION_LANES: Readonly<Record<ActionType, Lane>> = {
  "nav.open": "split",
  "nav.reload": "split",
  "nav.back": "serial",
  "nav.forward": "serial",
  "nav.url": "serial",
  "read.text": "serial",
  "read.html": "serial",
  "read.query": "serial",
  "read.screenshot": "serial",
  "read.state": "serial",
  "read.storage": "serial",
  "read.fetch": "serial",
  "input.click": "serial",
  "input.type": "serial",
  "input.fill": "serial",
  "input.select": "serial",
  "input.press": "serial",
  "input.hover": "serial",
  "input.scroll": "serial",
  "input.dialog": "serial",
  "diag.console": "serial",
  "diag.network": "serial",
  "diag.emulate": "serial",
  // tab.attach is serialised even though it is tab management, because it
  // takes the debugger attachment and writes the handle map.
  "tab.attach": "serial",
  "tab.list": "offQueue",
  "tab.detach": "offQueue",
  "tab.activate": "offQueue",
  "tab.close": "offQueue",
  "wait.for": "offQueue",
  "ctl.ping": "offQueue",
};

/** Error codes the extension produces inside a result body. */
export type ActionErrorCode =
  | "tab_unknown"
  | "tab_closed"
  | "tab_held"
  | "tab_forbidden"
  | "tab_discarded"
  | "attach_failed"
  | "selector_not_found"
  | "navigation_failed"
  | "timeout"
  | "js_error"
  | "dialog_absent"
  | "stopped"
  | "expired"
  | "internal";

/** The error envelope every non-2xx response carries. */
export interface WireError {
  code: string;
  message: string;
  hint?: string;
  retryable?: boolean;
}

/** Per-browser settings, sent in full on the settings frame. */
export interface Settings {
  cursorOverlay: boolean;
  groupAgentTabs: boolean;
  groupColor: string;
  /**
   * How long a borrowed tab may sit with no action before the extension
   * detaches on its own. Without it a forgotten attach leaves Chrome's
   * debugging banner up on a page the human is using, and the human learns
   * the banner means nothing.
   */
  idleDetachMs: number;
  /** False keeps the activity feed on this machine. */
  activityMirror: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  cursorOverlay: true,
  groupAgentTabs: true,
  groupColor: "cyan",
  idleDetachMs: 600000,
  activityMirror: true,
};

// The seven frame types. Each carries v and seq.

export interface ReadyFrame {
  v: number;
  seq: number;
  browserId: string;
  serverTime: number;
  serverVersion: string;
  heartbeatMs: number;
  /**
   * Higher than the epoch we last honoured means a stop landed while we were
   * offline, so we tear down before executing anything.
   */
  stopEpoch: number;
  /** How many replayed action frames follow. */
  replayCount: number;
  enrolmentExpiresAt: number;
}

export interface HeartbeatFrame {
  v: number;
  seq: number;
  serverTime: number;
  queueDepth: number;
}

export interface ActionFrame {
  v: number;
  seq: number;
  actionId: string;
  sessionId: string;
  type: ActionType;
  /** Stays unparsed on this hop: the executor picks the shape by type. */
  params?: unknown;
  tab?: string;
  createdAt: number;
  timeoutMs: number;
  /** The zombie cutoff, computed by the server so the two sides cannot disagree. */
  expiresAt: number;
  lane: Lane;
  /** True on a redelivery. Used for logging only; dedupe is by actionId. */
  replay: boolean;
  agentLabel?: string;
}

export interface CancelFrame {
  v: number;
  seq: number;
  actionId: string;
  reason: CancelReason;
}

export interface ControlFrame {
  v: number;
  seq: number;
  op: ControlOp;
  stopEpoch?: number;
  reason?: string;
}

export interface SettingsFrame {
  v: number;
  seq: number;
  settings: Settings;
  label?: string;
  /**
   * The browser record's settingsVer, which climbs only when the settings do.
   * A frame whose version is not greater than the one we hold is ignored,
   * which makes a replayed frame harmless.
   */
  version: number;
}

export interface ErrorFrame {
  v: number;
  seq: number;
  code: string;
  message: string;
}

/** One parsed, validated frame, tagged by its event name. */
export type ServerFrame =
  | { event: "ready"; data: ReadyFrame }
  | { event: "heartbeat"; data: HeartbeatFrame }
  | { event: "action"; data: ActionFrame }
  | { event: "cancel"; data: CancelFrame }
  | { event: "control"; data: ControlFrame }
  | { event: "settings"; data: SettingsFrame }
  | { event: "error"; data: ErrorFrame };

/** The body of POST /v1/results. */
export interface ResultRequest {
  actionId: string;
  ok: boolean;
  result?: unknown;
  error?: WireError;
  /** Names a payload already uploaded through POST /v1/blobs. */
  blobId?: string;
  tab?: { handle: string; title?: string; origin?: string };
  startedAt?: number;
  finishedAt?: number;
}

/** The body of POST /v1/queue-state. */
export interface QueueStateRequest {
  queueDepth: number;
  /** Counted separately, because off-queue work does not count against the cap. */
  offQueueCount: number;
  currentAction?: string;
  attachedTabs: number;
}

/** What produced an activity entry. */
export type ActivityKind =
  | "action"
  | "enumeration"
  | "attach"
  | "detach"
  | "autoDetach"
  | "tabClosed"
  | "stop"
  | "resume";

export type ActivityOutcome = "ok" | "error" | "running";

/**
 * One line of the feed the popup renders. The extension writes every entry,
 * because only the extension knows a tab's title and origin at the moment of
 * the action.
 */
export interface ActivityEntry {
  /** Monotonic per browser, never reused, survives a worker restart. */
  seq: number;
  at: number;
  kind: ActivityKind;
  type?: ActionType;
  actionId?: string;
  sessionId?: string;
  agentLabel?: string;
  tab?: string;
  /** Truncated to 120 characters. */
  title?: string;
  origin?: string;
  /**
   * No query string. A query can carry a token or a search term and this feed
   * is the most shoulder-surfable thing in the system. An agent that needs
   * the full URL has it in the tab.list result.
   */
  path?: string;
  owner?: "agent" | "user";
  outcome?: ActivityOutcome;
  durationMs?: number;
}

/** The zombie cutoff for an action, section 7.3. */
export function zombieCutoff(createdAt: number, timeoutMs: number): number {
  // A record with no creation time is a corrupted record, and the safe
  // reading of a corrupted navigate instruction is "do not perform it". Its
  // cutoff is 0, so it is already expired and is never replayed.
  if (!Number.isFinite(createdAt) || createdAt <= 0) {
    return 0;
  }
  const timeout =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_ACTION_TIMEOUT_MS;
  return createdAt + timeout + GRACE_MS;
}
