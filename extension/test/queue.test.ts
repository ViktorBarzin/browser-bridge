// The action queue, section 10.
//
// One serialised queue per browser, shared by every agent session, with
// three exceptions that are the whole reason the file is not a for loop:
// tab and window management stays responsive while a hung renderer holds
// the queue, wait.for polls for minutes and must not hold anything, and a
// navigate serialises only its attach and dispatch so one cold dev server
// cannot starve every other command.

import { beforeEach, describe, expect, it } from "vitest";
import { ActionQueue } from "../src/queue.js";
import { flush, quiet } from "./harness.js";

interface Deferred {
  promise: Promise<void>;
  resolve(): void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("the action queue", () => {
  let queue: ActionQueue;
  let order: string[];

  beforeEach(() => {
    quiet();
    order = [];
    queue = new ActionQueue();
  });

  it("runs serial actions one at a time, in the order they arrived", async () => {
    const first = deferred();
    queue.submit("a_1", "serial", async () => {
      order.push("first:start");
      await first.promise;
      order.push("first:end");
    });
    queue.submit("a_2", "serial", async () => {
      order.push("second:start");
    });
    await flush();
    expect(order).toEqual(["first:start"]);
    first.resolve();
    await flush();
    expect(order).toEqual(["first:start", "first:end", "second:start"]);
  });

  it("runs an off-queue action while a serial one is still in flight", async () => {
    const blocked = deferred();
    queue.submit("a_slow", "serial", async () => {
      order.push("slow:start");
      await blocked.promise;
      order.push("slow:end");
    });
    queue.submit("a_tabs", "offQueue", async () => {
      order.push("tabs");
    });
    await flush();
    // This is the point of the lane: tab management answered while a hung
    // renderer held the queue.
    expect(order).toEqual(["slow:start", "tabs"]);
    blocked.resolve();
    await flush();
    expect(order).toEqual(["slow:start", "tabs", "slow:end"]);
  });

  it("splits a navigate, so only its critical section is serialised", async () => {
    const holdSerial = deferred();
    const loadFinished = deferred();
    queue.submit("a_busy", "serial", async () => {
      order.push("busy:start");
      await holdSerial.promise;
      order.push("busy:end");
    });
    queue.submit("a_open", "split", async ({ gate }) => {
      order.push("open:prologue");
      await gate.hold(async () => {
        order.push("open:attach+navigate");
      });
      order.push("open:waiting");
      await loadFinished.promise;
      order.push("open:loaded");
    });
    await flush();
    // The prologue ran at once; the critical section is behind the queue.
    expect(order).toEqual(["busy:start", "open:prologue"]);

    holdSerial.resolve();
    await flush();
    expect(order).toEqual([
      "busy:start",
      "open:prologue",
      "busy:end",
      "open:attach+navigate",
      "open:waiting",
    ]);

    // And the load wait holds nothing: another serial action runs through it.
    queue.submit("a_after", "serial", async () => {
      order.push("after");
    });
    await flush();
    expect(order).toContain("after");
    expect(order).not.toContain("open:loaded");
    loadFinished.resolve();
    await flush();
    expect(order[order.length - 1]).toBe("open:loaded");
  });

  it("counts a waiting split against the off-queue tally, never twice", async () => {
    const holdSerial = deferred();
    queue.submit("a_busy", "serial", async () => {
      await holdSerial.promise;
    });
    queue.submit("a_open", "split", async ({ gate }) => {
      await gate.hold(async () => undefined);
    });
    queue.submit("a_queued", "serial", async () => undefined);
    await flush();
    expect(queue.depth()).toBe(2); // the running serial plus the queued one
    expect(queue.offQueueCount()).toBe(1); // the split
    holdSerial.resolve();
    await flush();
    expect(queue.depth()).toBe(0);
    expect(queue.offQueueCount()).toBe(0);
  });

  it("names the action holding the queue", async () => {
    const hold = deferred();
    queue.submit("a_1", "serial", async () => {
      await hold.promise;
    });
    await flush();
    expect(queue.currentAction()).toBe("a_1");
    hold.resolve();
    await flush();
    expect(queue.currentAction()).toBeUndefined();
  });

  it("drops a queued action that is cancelled before it starts", async () => {
    const hold = deferred();
    queue.submit("a_1", "serial", async () => {
      await hold.promise;
    });
    queue.submit("a_2", "serial", async () => {
      order.push("second ran");
    });
    await flush();
    expect(queue.cancel("a_2")).toBe("dropped");
    hold.resolve();
    await flush();
    expect(order).toEqual([]);
    expect(queue.depth()).toBe(0);
  });

  it("aborts a running action rather than dropping it", async () => {
    let aborted = false;
    queue.submit("a_1", "serial", async ({ signal }) => {
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => {
          aborted = true;
          resolve();
        });
      });
    });
    await flush();
    expect(queue.cancel("a_1")).toBe("aborted");
    await flush();
    expect(aborted).toBe(true);
  });

  it("says so when asked to cancel something it has never heard of", () => {
    expect(queue.cancel("a_nope")).toBe("unknown");
  });

  it("empties everything on a stop, running and queued alike", async () => {
    let aborted = false;
    queue.submit("a_running", "serial", async ({ signal }) => {
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => {
          aborted = true;
          resolve();
        });
      });
    });
    queue.submit("a_queued", "serial", async () => {
      order.push("must not run");
    });
    queue.submit("a_wait", "offQueue", async ({ signal }) => {
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
    });
    await flush();
    await queue.clear();
    await flush();
    expect(aborted).toBe(true);
    expect(order).toEqual([]);
    expect(queue.depth()).toBe(0);
    expect(queue.offQueueCount()).toBe(0);
  });

  it("keeps draining after a task throws", async () => {
    queue.submit("a_bad", "serial", async () => {
      throw new Error("the page went away");
    });
    queue.submit("a_good", "serial", async () => {
      order.push("still ran");
    });
    await flush();
    expect(order).toEqual(["still ran"]);
  });

  it("surfaces a failure inside a held gate to the split task, not the queue", async () => {
    let caught = "";
    queue.submit("a_open", "split", async ({ gate }) => {
      try {
        await gate.hold(async () => {
          throw new Error("attach failed");
        });
      } catch (err) {
        caught = (err as Error).message;
      }
      order.push("prologue survived");
    });
    queue.submit("a_next", "serial", async () => {
      order.push("next ran");
    });
    await flush();
    expect(caught).toBe("attach failed");
    expect(order).toEqual(["prologue survived", "next ran"]);
  });

  it("tells a caller whether it is already running an action", async () => {
    const hold = deferred();
    queue.submit("a_1", "serial", async () => {
      await hold.promise;
    });
    await flush();
    expect(queue.isKnown("a_1")).toBe(true);
    expect(queue.isKnown("a_2")).toBe(false);
    hold.resolve();
    await flush();
    expect(queue.isKnown("a_1")).toBe(false);
  });
});

describe("a held serial section", () => {
  it("releases the lane when the action is cancelled, even mid-call", async () => {
    // A CDP call on a hung renderer never returns. If a cancel could not
    // take the lane back, one hung page would stop every other action for
    // the life of the worker.
    quiet();
    const queue = new ActionQueue();
    const ran: string[] = [];
    queue.submit("a_stuck", "split", async ({ gate }) => {
      await gate.hold(() => new Promise<void>(() => undefined));
    });
    await flush();
    queue.submit("a_next", "serial", async () => {
      ran.push("next");
    });
    await flush();
    expect(ran).toEqual([]);
    queue.cancel("a_stuck");
    await flush();
    expect(ran).toEqual(["next"]);
  });
});
