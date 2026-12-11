// The seam between the spine and whatever runs the actions.
//
// The spine connects, survives, and decides what may run. It does not touch
// the Chrome DevTools Protocol, does not own the queue and does not know what
// a selector is. An ActionSink does all of that, and this file is the
// interface plus the one implementation that exists before the executor
// lands: a sink that refuses everything with an honest error, so an agent
// that points a CLI at a spine-only build gets an answer instead of a
// timeout.

import { logger } from "./log.js";
import type { ActionFrame, CancelReason, Settings } from "./protocol.js";
import type { ActivityRecorder } from "./activity.js";
import type { ApiConfig } from "./api.js";
import type { NavigationWatch } from "./navwatch.js";

const log = logger("sink");

/** What the extension reports on POST /v1/queue-state. */
export interface QueueSnapshot {
  queueDepth: number;
  /** Counted separately, because off-queue work is not capped with the rest. */
  offQueueCount: number;
  currentAction?: string;
  attachedTabs: number;
}

/** Why the queue is being emptied. */
export type ClearReason = "stopped" | "reset";

/**
 * What a sink needs from the spine. The spine owns the credential, the
 * feed's sequence and the ledger; a sink borrows them rather than keeping
 * a second copy, because two activity sequences or two ledgers would
 * disagree the first time a worker restarted.
 */
export interface SinkHost {
  /** The browser credential, or undefined before enrolment. */
  apiConfig(): ApiConfig | undefined;
  /** The one activity recorder, shared so seq stays monotonic per browser. */
  activity: ActivityRecorder;
  /** The server took a result; the ledger marks the action done. */
  onResultAccepted(actionId: string): Promise<void>;
  /** The navigation watch, held only while something waits on a load. */
  navigation: NavigationWatch;
  settings(): Settings;
  /**
   * serverTime minus this machine's clock, in milliseconds.
   *
   * Every deadline on the wire is a server timestamp, and comparing one
   * against Date.now() assumes the two clocks agree. A Chrome 91 seconds
   * fast, which is an ordinary suspend and resume before NTP catches up,
   * read every action as already past its cutoff and dropped it without
   * posting a result: each command then took about 90 seconds to come back
   * as expired, and the popup feed showed it arriving with no failure.
   * Smaller skews are not benign either, because the same comparison
   * shortens the action's budget.
   */
  serverSkewMs(): number;
}

export interface ActionSink {
  /**
   * Reads back whatever the last worker left behind. Called on every
   * activation, so it must be idempotent and cheap on the second call.
   */
  prepare?(): Promise<void>;
  /**
   * The periodic housekeeping a sink cannot schedule for itself: a timer
   * does not survive an idle-killed worker, so the wake alarm drives this.
   */
  sweep?(): Promise<void>;
  /**
   * Hands one action over. The spine has already checked the ledger, the
   * stop state and the zombie cutoff, so a frame that reaches here is one
   * the sink should run.
   */
  submit(frame: ActionFrame): void;
  /**
   * Drops an action the server no longer wants. If it has not started, the
   * sink forgets it. If it is running, the sink aborts where it can and
   * posts a result carrying the matching error code.
   */
  cancel(actionId: string, reason: CancelReason): void;
  /** The browser's settings changed. */
  applySettings(settings: Settings): void;
  /** Empties the queue and abandons in-flight work. */
  clear(reason: ClearReason): Promise<void>;
  /** Releases every debugger attachment and every borrowed tab. */
  detachAll(): Promise<void>;
  snapshot(): QueueSnapshot;
}

/**
 * Detaches every debugger target this Chrome reports as attached.
 *
 * It does not check who attached each one, and it does not need to: Chrome
 * refuses a detach for a session we do not hold, which this swallows. The
 * looseness is deliberate, because of the MV3 hazard in section 9. Chrome can
 * retain OUR attachment across a service-worker restart while the controller
 * loses its own bookkeeping, so the set of attachments we remember is exactly
 * the set that can be wrong at the moment a human presses Stop.
 */
export async function detachEveryTarget(): Promise<number> {
  let detached = 0;
  let targets: chrome.debugger.TargetInfo[] = [];
  try {
    targets = await chrome.debugger.getTargets();
  } catch (err) {
    log.warn("listing debugger targets failed", err);
    return 0;
  }
  for (const target of targets) {
    if (!target.attached || target.tabId === undefined) {
      continue;
    }
    try {
      await chrome.debugger.detach({ tabId: target.tabId });
      detached += 1;
    } catch {
      // The attachment belongs to DevTools or to another extension. Nothing
      // to do and nothing to report: we asked, Chrome said no.
    }
  }
  return detached;
}

/**
 * The sink used until the executor lands. It runs nothing and says so, which
 * is the one behaviour that beats silence: the CLI gets an error in under a
 * second rather than waiting out a 60 second timeout on an action that was
 * never going to run.
 */
export class UnimplementedSink implements ActionSink {
  constructor(
    private readonly refuse: (frame: ActionFrame, code: string, message: string) => void,
  ) {}

  submit(frame: ActionFrame): void {
    this.refuse(
      frame,
      "internal",
      `this browser-bridge build has the transport but no executor, so it cannot run ${frame.type}`,
    );
  }

  cancel(actionId: string, reason: CancelReason): void {
    log.debug(`nothing to cancel for ${actionId} (${reason})`);
  }

  applySettings(): void {
    // No executor, so no settings to apply.
  }

  async clear(): Promise<void> {
    // No queue to empty.
  }

  async detachAll(): Promise<void> {
    const detached = await detachEveryTarget();
    if (detached > 0) {
      log.info(`detached ${detached} debugger target(s)`);
    }
  }

  snapshot(): QueueSnapshot {
    return { queueDepth: 0, offQueueCount: 0, attachedTabs: 0 };
  }
}
