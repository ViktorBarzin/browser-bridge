// What the popup shows, and what its buttons do, with no DOM in sight.
//
// The popup is the whole safety story. Approval was removed by an explicit
// decision, so the only thing standing between "an agent can drive every
// tab in this browser" and "a human has no idea what happened" is this
// panel: what is running, what it touched, and a button that stops it.
//
// Two rules shape the code.
//
// Stop does not wait for anything. The click flips this model to stopped
// and renders before the request to the worker is even sent, because the
// case where a human most wants to stop an agent includes the case where
// the network, the server or the worker is the problem. The request follows;
// whatever it answers, the button has already done what the human asked.
//
// The model holds no Chrome and no document, so every one of those paths is
// testable without a browser. popup.ts is the thin part that renders this.

import { DEFAULT_SERVER_URL } from "./config.js";
import type { ActivityEntry } from "./protocol.js";
import type { SpineRequest, SpineResponse, SpineStatus } from "./messages.js";
import { serverHost } from "./pairlink.js";

/** How far back "actions in the last minute" looks. */
export const RECENT_WINDOW_MS = 60000;

/** How many feed lines the panel shows. */
export const FEED_LINES = 12;

/** How many entries it reads to count the last minute, per section 12. */
export const FEED_FETCH = 60;

export type Tone = "live" | "stopped" | "idle" | "warn";

export interface FeedLine {
  seq: number;
  /** The action type, or the kind for an attach, a detach or a stop. */
  what: string;
  /** The tab's title, or an empty string for an entry with no tab. */
  title: string;
  /** Origin and path. The query string never reaches the popup. */
  where: string;
  owner: "agent" | "user" | "";
  outcome: "ok" | "error" | "running";
  /** Relative, because an absolute time in a panel like this reads as noise. */
  when: string;
  agent: string;
}

export interface PopupView {
  version: string;
  /**
   * Who this Chrome is enrolled as, in the words the enrolment used, and
   * "on <host>" after it when the server is not ours.
   */
  identity: string;
  enrolled: boolean;
  /** The server's host when it is not ours, else an empty string. */
  serverHost: string;
  /**
   * Whether Connect, which opens our Authentik-gated enrolment page, means
   * anything here: only while the extension uses our server.
   */
  canEnrol: boolean;
  browserId: string;
  connection: string;
  tone: Tone;
  stopped: boolean;
  /** Actions and enumerations in the last minute. */
  recentCount: number;
  /** What is running right now, in words, or an empty string. */
  current: string;
  attachedTabs: number;
  queueDepth: number;
  offQueueCount: number;
  feed: FeedLine[];
  note: string;
  /** The label on the big button. */
  primary: "Stop" | "Resume";
  busy: boolean;
}

export type Send = (request: SpineRequest) => Promise<SpineResponse>;

export interface PopupDeps {
  send: Send;
  now(): number;
  /** Called every time the view changes. */
  onView(view: PopupView): void;
}

const EMPTY_VIEW: PopupView = {
  version: "",
  identity: "not enrolled",
  enrolled: false,
  serverHost: "",
  canEnrol: false,
  browserId: "",
  connection: "connecting",
  tone: "idle",
  stopped: false,
  recentCount: 0,
  current: "",
  attachedTabs: 0,
  queueDepth: 0,
  offQueueCount: 0,
  feed: [],
  note: "",
  primary: "Stop",
  busy: false,
};

export class PopupController {
  private status: SpineStatus | undefined;
  private entries: ActivityEntry[] = [];
  private note = "";
  private busy = false;
  /**
   * What the human just asked for, held until the worker confirms it. The
   * button has to reflect the click immediately, and the worker may be
   * several seconds behind if it is mid-teardown.
   */
  private pending: { stopped: boolean } | undefined;

  constructor(private readonly deps: PopupDeps) {}

  view(): PopupView {
    return buildView(this.status, this.entries, this.deps.now(), {
      note: this.note,
      busy: this.busy,
      ...(this.pending !== undefined ? { pending: this.pending } : {}),
    });
  }

  private emit(): void {
    this.deps.onView(this.view());
  }

  /** Reads the worker's state and the feed. Safe to call on a timer. */
  async refresh(): Promise<void> {
    try {
      const answer = await this.deps.send({ type: "bb/status" });
      if (answer.type === "status") {
        this.status = answer.status;
        // The worker has spoken, so the optimistic state has served its
        // purpose. Keeping it would freeze the panel on a stale click.
        if (this.pending !== undefined && this.pending.stopped === answer.status.stopped) {
          this.pending = undefined;
        }
        this.note = "";
      } else if (answer.type === "error") {
        this.note = answer.message;
      }
    } catch {
      this.note = "The extension's worker did not answer. Chrome may be restarting it.";
    }
    try {
      const feed = await this.deps.send({ type: "bb/activity", limit: FEED_FETCH });
      if (feed.type === "activity") {
        this.entries = feed.entries;
      }
    } catch {
      // The status line already says the worker is not answering; two
      // messages about one problem is one too many.
    }
    this.emit();
  }

  /**
   * The kill switch.
   *
   * Everything the human can see changes before the request goes out, and
   * nothing below depends on the request succeeding. A worker that never
   * answers leaves the panel showing stopped, which is the truthful answer:
   * the worker performs the teardown before it replies, and a worker that
   * is not running is not driving anything either.
   */
  async stop(): Promise<void> {
    this.pending = { stopped: true };
    this.busy = true;
    this.note = "";
    this.emit();
    try {
      const answer = await this.deps.send({ type: "bb/stop" });
      if (answer.type === "status") {
        this.status = answer.status;
        this.pending = undefined;
      }
    } catch {
      this.note = "Stopped here. The server will be told when it can be reached.";
    } finally {
      this.busy = false;
      this.emit();
    }
  }

  /** Clears the stop and lets the stream reconnect. */
  async resume(): Promise<void> {
    this.pending = { stopped: false };
    this.busy = true;
    this.note = "";
    this.emit();
    try {
      const answer = await this.deps.send({ type: "bb/resume" });
      if (answer.type === "status") {
        this.status = answer.status;
        this.pending = undefined;
      }
    } catch {
      this.note = "The worker did not answer. Reopen this panel to check.";
    } finally {
      this.busy = false;
      this.emit();
    }
  }

  /** Hands every borrowed tab back, without stopping the agent. */
  async detachAll(): Promise<void> {
    this.busy = true;
    this.emit();
    try {
      const answer = await this.deps.send({ type: "bb/detach-all" });
      if (answer.type === "status") {
        this.status = answer.status;
      }
    } catch {
      this.note = "The worker did not answer, so the tabs may still be held.";
    } finally {
      this.busy = false;
      this.emit();
    }
    await this.refresh();
  }

  /**
   * Opens the enrolment page, for an unlinked browser. The only way back
   * from unlinked now that nothing reopens the page on its own: a first
   * install is the single automatic opener.
   */
  async connect(): Promise<void> {
    this.busy = true;
    this.emit();
    try {
      await this.deps.send({ type: "bb/enrol" });
    } catch {
      // Return without a refresh: a later successful status read clears the
      // note, and a Connect that silently did nothing is the failure this
      // button exists to avoid.
      this.busy = false;
      this.note = "The worker did not answer. Try Connect again in a moment.";
      this.emit();
      return;
    }
    this.busy = false;
    await this.refresh();
  }

  /** Opens connect.html, where a person pastes a pairing link. */
  async pairWithCode(): Promise<void> {
    this.busy = true;
    this.emit();
    try {
      await this.deps.send({ type: "bb/pair-page" });
    } catch {
      this.busy = false;
      this.note = "The worker did not answer. Try Pair with a code again in a moment.";
      this.emit();
      return;
    }
    this.busy = false;
    await this.refresh();
  }

  /** Reconnects the stream by hand, for a human watching it fail. */
  async reconnect(): Promise<void> {
    this.busy = true;
    this.emit();
    try {
      await this.deps.send({ type: "bb/reconnect" });
    } catch {
      this.note = "The worker did not answer.";
    } finally {
      this.busy = false;
    }
    await this.refresh();
  }
}

/** The whole panel, as one value. Pure, so the tests need no browser. */
export function buildView(
  status: SpineStatus | undefined,
  entries: readonly ActivityEntry[],
  now: number,
  extra: { note?: string; busy?: boolean; pending?: { stopped: boolean } } = {},
): PopupView {
  if (!status) {
    // A panel opened a moment ago, before the worker has answered. Stop
    // still has to work here: a human who clicks it in that half second
    // must see it land, and the worker performs the teardown whether or
    // not it has told the popup anything yet.
    const stoppedEarly = extra.pending?.stopped ?? false;
    return {
      ...EMPTY_VIEW,
      stopped: stoppedEarly,
      primary: stoppedEarly ? "Resume" : "Stop",
      note: extra.note ?? "",
      busy: extra.busy ?? false,
      feed: entries.slice(0, FEED_LINES).map((entry) => toLine(entry, now)),
    };
  }
  const stopped = extra.pending?.stopped ?? status.stopped;
  const ours = status.serverUrl === DEFAULT_SERVER_URL;
  const host = ours ? "" : serverHost(status.serverUrl);
  const who = status.owner ?? "enrolled";
  return {
    version: status.version,
    // Empty when not enrolled: there is no who, and the connection label
    // beside it already says "not enrolled". Both saying it made the header
    // read "not enrolled not enrolled".
    identity: status.enrolled ? (host === "" ? who : `${who} on ${host}`) : "",
    enrolled: status.enrolled,
    serverHost: host,
    canEnrol: ours,
    browserId: status.browserId ?? "",
    connection: connectionLabel(status, stopped),
    tone: toneOf(status, stopped),
    stopped,
    recentCount: countRecent(entries, now),
    current: describeCurrent(status, entries),
    attachedTabs: status.attachedTabs,
    queueDepth: status.queueDepth,
    offQueueCount: status.offQueueCount,
    feed: entries.slice(0, FEED_LINES).map((entry) => toLine(entry, now)),
    // An empty note from the caller means "nothing to add", not "say
    // nothing": the standing note for the state still applies.
    note: extra.note !== undefined && extra.note !== "" ? extra.note : noteFor(status, stopped, ours),
    primary: stopped ? "Resume" : "Stop",
    busy: extra.busy ?? false,
  };
}

/**
 * How many actions ran in the last minute.
 *
 * Attaches, detaches and stops are left out on purpose: this number
 * answers "how hard is something driving my browser right now", and a
 * detach is the opposite of that.
 */
export function countRecent(entries: readonly ActivityEntry[], now: number): number {
  const since = now - RECENT_WINDOW_MS;
  return entries.filter(
    (entry) => entry.at >= since && (entry.kind === "action" || entry.kind === "enumeration"),
  ).length;
}

function describeCurrent(status: SpineStatus, entries: readonly ActivityEntry[]): string {
  const running = entries.find((entry) => entry.outcome === "running");
  if (running) {
    const what = running.type ?? running.kind;
    return running.title === undefined || running.title === ""
      ? what
      : `${what} on ${running.title}`;
  }
  return status.currentAction === undefined ? "" : `running ${status.currentAction}`;
}

function connectionLabel(status: SpineStatus, stopped: boolean): string {
  if (stopped) {
    return "stopped";
  }
  if (!status.enrolled) {
    return "not enrolled";
  }
  return status.streamState === "open" ? "connected" : status.streamState;
}

function toneOf(status: SpineStatus, stopped: boolean): Tone {
  if (stopped) {
    return "stopped";
  }
  if (!status.enrolled) {
    return "warn";
  }
  return status.streamState === "open" ? "live" : "idle";
}

function noteFor(status: SpineStatus, stopped: boolean, ours: boolean): string {
  if (!status.enrolled) {
    return ours
      ? "This Chrome is not enrolled. Press Connect to enrol it, or Pair with a code."
      : "This Chrome is not paired. Press Pair with a code and paste the link from browser-bridge pair.";
  }
  if (stopped) {
    return "Stopped locally. Nothing runs and the stream stays closed until you resume.";
  }
  if (status.halt !== undefined) {
    return `The stream halted: ${status.halt}.`;
  }
  return "";
}

/** One feed entry as the line the panel renders. */
export function toLine(entry: ActivityEntry, now: number): FeedLine {
  return {
    seq: entry.seq,
    what: labelFor(entry),
    title: entry.title ?? "",
    where: whereOf(entry),
    owner: entry.owner ?? "",
    outcome: entry.outcome ?? "ok",
    when: ago(entry.at, now),
    agent: entry.agentLabel ?? "",
  };
}

function labelFor(entry: ActivityEntry): string {
  if (entry.kind === "action" || entry.kind === "enumeration") {
    return entry.type ?? entry.kind;
  }
  switch (entry.kind) {
    case "attach":
      return "took the tab";
    case "detach":
      return "gave the tab back";
    case "autoDetach":
      return "released an idle tab";
    case "tabClosed":
      return "the tab closed";
    case "stop":
      return "stopped";
    case "resume":
      return "resumed";
    default:
      return entry.kind;
  }
}

function whereOf(entry: ActivityEntry): string {
  if (entry.origin === undefined || entry.origin === "") {
    return "";
  }
  return `${entry.origin}${entry.path ?? ""}`;
}

/** Relative time, short enough for a 320 pixel panel. */
export function ago(at: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 3) {
    return "now";
  }
  if (seconds < 60) {
    return `${seconds}s`;
  }
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) {
    return `${minutes}m`;
  }
  return `${Math.round(minutes / 60)}h`;
}
