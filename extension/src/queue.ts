// The action queue, section 10 of the protocol.
//
// One serialised queue per browser, shared by every agent session, because
// the actions in it share one debugger attachment and one cursor overlay,
// and interleaving them produces wrong answers rather than slow ones.
//
// Three kinds of work do not go through it. Each exception has a reason,
// and the reason is not tidiness:
//
//   offQueue  tabs, activate, close-tab, detach, wait-for and ping touch
//             chrome.tabs, chrome.windows or chrome.scripting and never the
//             shared debugger. wait-for routinely runs for minutes on a slow
//             page, and detach and ping have to answer while the queue is
//             stuck, because that is exactly when a human reaches for them.
//
//   split     open and reload serialise the attach, the navigation dispatch
//             and the immediate status read, which is tens of milliseconds,
//             and wait for the load off-queue. Without the split one cold
//             dev server starves every other command for the length of its
//             load.
//
//   serial    everything else.
//
// The queue runs bodies and counts them. It does not know what an action is,
// does not post results and does not touch Chrome, so the executor can wrap
// a body in whatever reporting it needs without this file growing a reason
// to care.

import { logger } from "./log.js";

const log = logger("queue");

export type QueueLane = "serial" | "offQueue" | "split";

/** What a cancel did, which decides whether a result is owed. */
export type CancelOutcome = "dropped" | "aborted" | "unknown";

/**
 * The serial lane, handed to a split task so it can serialise the part of
 * itself that shares the debugger.
 */
export interface SerialGate {
  hold<T>(fn: () => Promise<T>): Promise<T>;
}

export interface TaskContext {
  signal: AbortSignal;
  gate: SerialGate;
}

export type TaskBody = (ctx: TaskContext) => Promise<void>;

interface Entry {
  /** The action this entry belongs to. A gate entry shares its action's id. */
  actionId: string;
  run(): Promise<void>;
  /** Only a whole action counts towards queue depth; a gate entry does not. */
  counts: boolean;
  signal: AbortSignal;
}

interface Task {
  actionId: string;
  lane: QueueLane;
  controller: AbortController;
  started: boolean;
}

export class ActionQueue {
  private pending: Entry[] = [];
  private running: Entry | undefined;
  private draining = false;
  private readonly tasks = new Map<string, Task>();

  /** Actions waiting in the serial lane plus the one holding it. */
  depth(): number {
    const waiting = this.pending.filter((entry) => entry.counts).length;
    return waiting + (this.running?.counts ? 1 : 0);
  }

  /**
   * Off-queue work in flight, counted separately because it is not capped
   * with the rest. A split task is counted here for its whole life,
   * including the moment it holds the gate, so nothing is counted twice.
   */
  offQueueCount(): number {
    let count = 0;
    for (const task of this.tasks.values()) {
      if (task.lane !== "serial") {
        count += 1;
      }
    }
    return count;
  }

  /** The action currently holding the serial lane. */
  currentAction(): string | undefined {
    return this.running?.actionId;
  }

  /** Whether this action is queued or running here. */
  isKnown(actionId: string): boolean {
    return this.tasks.has(actionId);
  }

  /** Every action the queue is carrying, running and waiting. */
  known(): string[] {
    return [...this.tasks.keys()];
  }

  submit(actionId: string, lane: QueueLane, body: TaskBody): void {
    const controller = new AbortController();
    const task: Task = { actionId, lane, controller, started: false };
    this.tasks.set(actionId, task);

    const context: TaskContext = {
      signal: controller.signal,
      gate: this.gateFor(actionId, controller.signal),
    };

    if (lane === "serial") {
      this.pending.push({
        actionId,
        counts: true,
        signal: controller.signal,
        run: async () => {
          task.started = true;
          await this.finish(actionId, body(context));
        },
      });
      void this.drain();
      return;
    }

    // offQueue and split both start now. A split serialises its own
    // critical section from the inside, through the gate.
    task.started = true;
    void this.finish(actionId, body(context));
  }

  /**
   * Stops caring about an action. A task that has not started is dropped
   * without ever running, which is what a cancel for a queued action means;
   * one that has started is aborted and its body decides how to unwind.
   */
  cancel(actionId: string): CancelOutcome {
    const task = this.tasks.get(actionId);
    if (!task) {
      return "unknown";
    }
    task.controller.abort();
    if (!task.started) {
      this.pending = this.pending.filter((entry) => entry.actionId !== actionId);
      this.tasks.delete(actionId);
      return "dropped";
    }
    return "aborted";
  }

  /**
   * Empties the queue and abandons what is in flight. Both the kill switch
   * and the soft reset land here.
   */
  async clear(): Promise<void> {
    const dropped = [...this.tasks.values()];
    for (const task of dropped) {
      task.controller.abort();
    }
    this.pending = [];
    this.tasks.clear();
    // Nothing is awaited: a body that ignores its abort signal must not be
    // able to hold the kill switch open.
    log.info(`cleared ${dropped.length} action(s)`);
  }

  private gateFor(actionId: string, signal: AbortSignal): SerialGate {
    return {
      hold: <T>(fn: () => Promise<T>): Promise<T> =>
        new Promise<T>((resolve, reject) => {
          this.pending.push({
            actionId,
            // A gate entry belongs to a task already counted off-queue.
            counts: false,
            signal,
            run: async () => {
              if (signal.aborted) {
                reject(new DOMException("aborted", "AbortError"));
                return;
              }
              try {
                // Raced against the abort, because the work inside a held
                // section is usually a CDP call and a CDP call on a hung
                // renderer never returns. Without the race, a cancel or a
                // timeout would leave the serial lane held for the life of
                // the worker, which is the one failure the off-queue lanes
                // exist to avoid.
                resolve(await Promise.race([fn(), aborted(signal)]));
              } catch (err) {
                reject(err instanceof Error ? err : new Error(String(err)));
              }
            },
          });
          void this.drain();
        }),
    };
  }

  private async finish(actionId: string, work: Promise<void>): Promise<void> {
    try {
      await work;
    } catch (err) {
      // The executor's wrapper reports the failure. Here it only matters
      // that one bad action does not wedge the lane behind it.
      log.debug(`action ${actionId} ended with an error`, err);
    } finally {
      this.tasks.delete(actionId);
    }
  }

  private async drain(): Promise<void> {
    if (this.draining) {
      return;
    }
    this.draining = true;
    try {
      for (;;) {
        const entry = this.pending.shift();
        if (!entry) {
          return;
        }
        if (entry.signal.aborted) {
          this.tasks.delete(entry.actionId);
          continue;
        }
        this.running = entry;
        try {
          await entry.run();
        } catch (err) {
          log.debug(`a queue entry for ${entry.actionId} threw`, err);
        } finally {
          this.running = undefined;
        }
      }
    } finally {
      this.draining = false;
    }
  }
}

/** Rejects when the signal aborts, and never resolves otherwise. */
function aborted(signal: AbortSignal): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("aborted", "AbortError"));
      return;
    }
    signal.addEventListener(
      "abort",
      () => reject(new DOMException("aborted", "AbortError")),
      { once: true },
    );
  });
}
