// The watchdog's decision table, and the soft reset's ordering.
//
// assess() is pure, so the whole table is one parameterised test. The rule
// worth reading first is the top one: a stopped extension does nothing,
// whatever else is wrong, because the wake alarm would otherwise undo a stop
// within 30 seconds.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STALE_STREAM_MS, assess, softReset, type WatchdogInput } from "../src/watchdog.js";
import { quiet } from "./harness.js";

beforeEach(() => quiet());
afterEach(() => vi.restoreAllMocks());

const NOW = 1_700_000_000_000;

function input(overrides: Partial<WatchdogInput> = {}): WatchdogInput {
  return {
    stopped: false,
    hasCredential: true,
    streamState: "open",
    halt: undefined,
    lastFrameAt: NOW - 1000,
    // Fresh by default: these two only matter to the stall checks, which
    // have their own file. A default of 0 would read as "stuck since the
    // epoch" and turn every connecting/backoff case here into a reconnect.
    stateSince: NOW - 1000,
    retryDueAt: NOW + 10_000,
    now: NOW,
    ...overrides,
  };
}

describe("assess", () => {
  it("does nothing at all while the kill switch is on", () => {
    // Every other input here is one that would otherwise cause an action.
    const cases: Array<Partial<WatchdogInput>> = [
      { stopped: true, streamState: "idle" },
      { stopped: true, hasCredential: false },
      { stopped: true, halt: "revoked" },
      { stopped: true, streamState: "open", lastFrameAt: NOW - 10 * 60 * 1000 },
    ];
    for (const overrides of cases) {
      expect(assess(input(overrides)).action).toBe("idle");
    }
  });

  it("connects when the stream is idle or halted with no reason left", () => {
    expect(assess(input({ streamState: "idle" })).action).toBe("connect");
    expect(assess(input({ streamState: "halted" })).action).toBe("connect");
  });

  it("waits while a connection or a backoff is in progress", () => {
    expect(assess(input({ streamState: "connecting" })).action).toBe("idle");
    expect(assess(input({ streamState: "backoff" })).action).toBe("idle");
  });

  it("leaves a stopped or superseded halt alone", () => {
    expect(assess(input({ halt: "stopped", streamState: "halted" })).action).toBe("idle");
    expect(assess(input({ halt: "superseded", streamState: "halted" })).action).toBe("idle");
    expect(assess(input({ halt: "protocolMismatch", streamState: "halted" })).action).toBe("idle");
  });

  it("re-enrols when the credential can never work again", () => {
    for (const halt of ["revoked", "noBrowser", "credentialRejected"] as const) {
      expect(assess(input({ halt, streamState: "halted" })).action).toBe("enrol");
    }
    expect(assess(input({ hasCredential: false, streamState: "idle" })).action).toBe("enrol");
  });

  // The stream's own 45 second timer normally catches this. It cannot when
  // the worker holding that timer was killed, which is the case this exists
  // for, so the window here is twice as long and the two never race.
  it("calls for a soft reset when a stream says open but has gone quiet", () => {
    expect(assess(input({ lastFrameAt: NOW - STALE_STREAM_MS })).action).toBe("idle");
    const verdict = assess(input({ lastFrameAt: NOW - STALE_STREAM_MS - 1 }));
    expect(verdict.action).toBe("softReset");
    expect(verdict.why).toContain("nothing has arrived");
  });

  it("does not call a freshly opened stream stale", () => {
    // lastFrameAt is 0 in a worker that has just connected and not yet been
    // sent anything.
    expect(assess(input({ lastFrameAt: 0 })).action).toBe("idle");
  });
});

describe("softReset", () => {
  it("stops believing in the work, releases the browser, then reconnects", async () => {
    const order: string[] = [];
    await softReset(
      {
        abandonInFlight: async () => void order.push("abandon"),
        clearQueue: async () => void order.push("clear"),
        detachAll: async () => void order.push("detach"),
        reconnect: () => void order.push("reconnect"),
      },
      "a test",
    );
    // Reconnecting first would let a replayed action arrive while the old
    // attachments were still up.
    expect(order).toEqual(["abandon", "clear", "detach", "reconnect"]);
  });

  it("lets a failing step surface rather than reconnecting on top of it", async () => {
    const reconnect = vi.fn();
    await expect(
      softReset(
        {
          abandonInFlight: async () => undefined,
          clearQueue: async () => {
            throw new Error("the queue would not clear");
          },
          detachAll: async () => undefined,
          reconnect,
        },
        "a test",
      ),
    ).rejects.toThrow("the queue would not clear");
    expect(reconnect).not.toHaveBeenCalled();
  });
});
