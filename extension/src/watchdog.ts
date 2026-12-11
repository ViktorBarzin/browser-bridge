// The watchdog: one function that looks at the whole extension and says what
// should happen next, plus the soft reset it can call for.
//
// It runs on the 30 second wake alarm, which is the only thing that happens
// in a worker Chrome has killed and restarted. Everything the watchdog looks
// at is therefore read fresh: a field held in a variable from a previous
// worker life does not exist any more.
//
// The decision is a pure function so it can be tested without a browser, and
// so the one rule that makes the kill switch real is visible in one place:
// a stopped extension does nothing, however broken the rest of the state
// looks. Without that rule the alarm would undo a stop within 30 seconds,
// which is the most obvious way to build a kill switch that does not kill
// anything.

import { logger } from "./log.js";
import { STREAM_DEAD_MS } from "./protocol.js";
import type { HaltReason, StreamState } from "./stream.js";

const log = logger("watchdog");

export interface WatchdogInput {
  stopped: boolean;
  hasCredential: boolean;
  streamState: StreamState;
  halt: HaltReason | undefined;
  /** When the last frame of any kind arrived, or 0 if none has this worker life. */
  lastFrameAt: number;
  /**
   * When the stream entered its current state, or 0 when no worker recorded
   * it. Zero must read as "long ago", not "just now": a fresh worker that
   * adopts a stream it did not start is exactly the case where a stuck state
   * would otherwise survive the restart that should have cleared it.
   */
  stateSince: number;
  /** When the backoff retry is due, or 0 when nothing scheduled one. */
  retryDueAt: number;
  now: number;
}

export type WatchdogVerdict =
  /** Nothing to do. */
  | { action: "idle"; why: string }
  /** Start or restart the stream. */
  | { action: "connect"; why: string }
  /** The stream looks alive but is not. Tear it down and reconnect. */
  | { action: "softReset"; why: string }
  /** The stream is stuck mid-connect or past its retry. Force a fresh attempt. */
  | { action: "reconnect"; why: string }
  /** There is no usable credential. Open the enrolment page. */
  | { action: "enrol"; why: string };

/**
 * How long a stream may look open with no frame before the watchdog stops
 * believing it. The stream's own 45 second dead timer normally catches this,
 * but that timer lives in a worker Chrome may have killed, in which case it
 * never fired. Double the deadline, so the in-worker timer always gets first
 * refusal and the two never race.
 */
export const STALE_STREAM_MS = STREAM_DEAD_MS * 2;

/**
 * How long a connect may sit in progress before it is treated as hung.
 * Generous, because a slow network is not a bug, but far short of the
 * seventeen minutes a sleeping laptop produced on 2026-09-21.
 */
export const STALLED_CONNECT_MS = 90_000;

/** Slack on a backoff retry, so a late timer is not mistaken for a dead one. */
export const BACKOFF_GRACE_MS = 15_000;

export function assess(input: WatchdogInput): WatchdogVerdict {
  // Rule one, before anything else. A stopped extension stays stopped until
  // a human resumes it from the popup.
  if (input.stopped) {
    return { action: "idle", why: "the kill switch is on" };
  }

  switch (input.halt) {
    case "stopped":
      return { action: "idle", why: "the server sent a stop and the human has not resumed" };
    case "superseded":
      return { action: "idle", why: "another stream took over this browser" };
    case "protocolMismatch":
      return { action: "idle", why: "the server speaks a protocol version this build does not" };
    case "revoked":
      return { action: "enrol", why: "this enrolment was revoked" };
    case "noBrowser":
      return { action: "enrol", why: "the server has no record of this browser" };
    case "credentialRejected":
      return { action: "enrol", why: "the stored credential was rejected" };
    case "notEnrolled":
    case undefined:
      break;
  }

  if (!input.hasCredential) {
    return { action: "enrol", why: "this Chrome has no credential" };
  }

  switch (input.streamState) {
    case "open":
      if (input.lastFrameAt > 0 && input.now - input.lastFrameAt > STALE_STREAM_MS) {
        return {
          action: "softReset",
          why: `the stream says open but nothing has arrived for ${input.now - input.lastFrameAt} ms`,
        };
      }
      return { action: "idle", why: "the stream is open" };
    case "connecting": {
      // A sleeping machine does not reject an in-flight fetch. The socket
      // dies, the promise never settles, and without this the stream stays
      // "connecting" for as long as the worker lives.
      const waiting = input.stateSince > 0 ? input.now - input.stateSince : Number.POSITIVE_INFINITY;
      if (waiting > STALLED_CONNECT_MS) {
        return {
          action: "reconnect",
          why: `the connect has been in progress for ${waiting === Number.POSITIVE_INFINITY ? "an unknown time" : `${waiting} ms`}`,
        };
      }
      return { action: "idle", why: "a connection is in progress" };
    }
    case "backoff": {
      // The retry rides a setTimeout, which a throttled or suspended worker
      // can sail straight past with nothing left to fire it.
      const due = input.retryDueAt;
      if (due <= 0 || input.now > due + BACKOFF_GRACE_MS) {
        return {
          action: "reconnect",
          why: due <= 0 ? "in backoff with no retry scheduled" : `the backoff retry was due ${input.now - due} ms ago`,
        };
      }
      return { action: "idle", why: "waiting out the reconnect backoff" };
    }
    case "idle":
    case "halted":
      return { action: "connect", why: `the stream is ${input.streamState}` };
  }
}

export interface SoftResetSteps {
  /** Forget what this worker thought it was running. */
  abandonInFlight(): Promise<void>;
  /** Empty the queue, including off-queue work. */
  clearQueue(): Promise<void>;
  /** Drop every debugger attachment. */
  detachAll(): Promise<void>;
  /** Drop the connection and open a fresh one. */
  reconnect(): void;
}

/**
 * The soft reset. The order matters: stop believing in the work first, then
 * release the browser, then reconnect. Reconnecting first would let a
 * replayed action arrive while the old attachments are still up.
 */
export async function softReset(steps: SoftResetSteps, why: string): Promise<void> {
  log.warn(`soft reset: ${why}`);
  await steps.abandonInFlight();
  await steps.clearQueue();
  await steps.detachAll();
  steps.reconnect();
}
