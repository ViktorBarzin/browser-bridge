// The internal message API, between the popup and the service worker.
//
// It is separate from the externally-connectable handoff in enrol.ts and the
// two must never be confused: this one is reachable only from inside the
// extension, that one is reachable from our server's pages and carries a
// credential.
//
// The popup and connect.html send these; the spine answers every one.

import type { ActivityEntry, Settings } from "./protocol.js";
import type { LogLine } from "./log.js";
import type { HaltReason, StreamState } from "./stream.js";

export type SpineRequest =
  | { type: "bb/status" }
  /** The kill switch. Local teardown, no server round trip required. */
  | { type: "bb/stop" }
  | { type: "bb/resume" }
  | { type: "bb/reconnect" }
  | { type: "bb/activity"; limit?: number }
  /** Gives back every borrowed tab, without stopping the agent. */
  | { type: "bb/detach-all" }
  | { type: "bb/log" }
  /** Opens the enrolment page, even inside the reopen window. */
  | { type: "bb/enrol" }
  /**
   * Redeems a pair code at a server, from connect.html. `server` is the base
   * URL from the pasted link; absent means the server already in use. The
   * worker accepts this one only from the extension's own pages.
   */
  | { type: "bb/pair"; code: string; server?: string }
  /** Opens connect.html, where a person pastes a pairing link. */
  | { type: "bb/pair-page" };

export interface SpineStatus {
  /** The build that is running, as reported on the stream. */
  version: string;
  enrolled: boolean;
  browserId?: string;
  owner?: string;
  enrolmentExpiresAt?: number;
  streamState: StreamState;
  halt?: HaltReason;
  stopped: boolean;
  /** The stop epoch this extension has honoured. */
  stopEpoch: number;
  /** Actions seen on the current stream, which is the count the popup shows. */
  actionCount: number;
  queueDepth: number;
  offQueueCount: number;
  attachedTabs: number;
  currentAction?: string;
  lastFrameAt: number;
  settings: Settings;
  serverUrl: string;
}

export type SpineResponse =
  | { type: "status"; status: SpineStatus }
  | { type: "activity"; entries: ActivityEntry[] }
  | { type: "log"; lines: LogLine[] }
  | { type: "ok" }
  | { type: "error"; message: string };

export function isSpineRequest(value: unknown): value is SpineRequest {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const type = (value as Record<string, unknown>)["type"];
  return (
    type === "bb/status" ||
    type === "bb/stop" ||
    type === "bb/resume" ||
    type === "bb/reconnect" ||
    type === "bb/activity" ||
    type === "bb/detach-all" ||
    type === "bb/log" ||
    type === "bb/enrol" ||
    type === "bb/pair" ||
    type === "bb/pair-page"
  );
}
