import { describe, expect, it } from "vitest";
import { assess } from "../src/watchdog.js";

// A laptop that sleeps mid-connect does not get a rejected fetch. The socket
// is dead, the promise never settles, and the stream sits in "connecting"
// forever. Measured live on 2026-09-21: the stream went quiet at 14:38:29 and
// did not come back until 14:55:36, seventeen minutes, while a 30 second wake
// alarm fired the whole time and the watchdog answered "a connection is in
// progress" to every one of them.
//
// The same shape applies to "backoff": the retry rides a setTimeout, and a
// throttled or suspended worker can sail past it with nothing left to fire.
//
// So neither state may be trusted on its own. Both need to be read together
// with how long they have been true.
const base = {
  stopped: false,
  hasCredential: true,
  halt: undefined,
  lastFrameAt: 0,
  retryDueAt: 0,
};

describe("a connect that never finishes", () => {
  it("is left alone while it is still plausible", () => {
    const v = assess({ ...base, streamState: "connecting", stateSince: 1_000, now: 6_000 });
    expect(v.action).toBe("idle");
  });

  it("is forced to reconnect once it has hung too long", () => {
    const v = assess({ ...base, streamState: "connecting", stateSince: 1_000, now: 1_000 + 120_000 });
    expect(v.action).toBe("reconnect");
    expect(v.why).toMatch(/connect/i);
  });

  it("does not hang forever when the worker never recorded a start time", () => {
    // stateSince 0 means a fresh worker adopted a stream it did not start.
    // Treating that as "still plausible" is how the bug survives a restart.
    const v = assess({ ...base, streamState: "connecting", stateSince: 0, now: 5_000_000 });
    expect(v.action).toBe("reconnect");
  });
});

describe("a backoff whose timer never fired", () => {
  it("is left alone before the retry is due", () => {
    const v = assess({ ...base, streamState: "backoff", stateSince: 1_000, retryDueAt: 30_000, now: 10_000 });
    expect(v.action).toBe("idle");
  });

  it("is forced to reconnect once the retry is overdue", () => {
    const v = assess({ ...base, streamState: "backoff", stateSince: 1_000, retryDueAt: 30_000, now: 60_000 });
    expect(v.action).toBe("reconnect");
    expect(v.why).toMatch(/backoff|overdue|retry/i);
  });

  it("does not wait on a retry time no worker ever set", () => {
    const v = assess({ ...base, streamState: "backoff", stateSince: 0, retryDueAt: 0, now: 5_000_000 });
    expect(v.action).toBe("reconnect");
  });
});

describe("what must not change", () => {
  it("still does nothing when the kill switch is on, however stale the state", () => {
    const v = assess({
      ...base,
      stopped: true,
      streamState: "connecting",
      stateSince: 0,
      now: 5_000_000,
    });
    expect(v.action).toBe("idle");
    expect(v.why).toMatch(/kill switch/i);
  });

  it("still leaves a healthy open stream alone", () => {
    const v = assess({ ...base, streamState: "open", stateSince: 1_000, lastFrameAt: 9_000, now: 10_000 });
    expect(v.action).toBe("idle");
  });

  it("still soft-resets an open stream that has gone silent", () => {
    const v = assess({ ...base, streamState: "open", stateSince: 1_000, lastFrameAt: 1_000, now: 10_000_000 });
    expect(v.action).toBe("softReset");
  });
});
