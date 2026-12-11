// The action ledger. These tests are the two protocol sentences that pull in
// opposite directions, written down as behaviour.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STORAGE_KEYS } from "../src/config.js";
import { ActionLedger } from "../src/ledger.js";
import { zombieCutoff, type ActionFrame } from "../src/protocol.js";
import { installChrome, quiet, uninstallChrome, type FakeChrome } from "./harness.js";

const NOW = 1_700_000_000_000;

function action(overrides: Partial<ActionFrame> = {}): ActionFrame {
  return {
    v: 1,
    seq: 1,
    actionId: "a_1",
    sessionId: "s_1",
    type: "input.click",
    createdAt: NOW,
    timeoutMs: 60000,
    expiresAt: NOW + 60000 + 30000,
    lane: "serial",
    replay: false,
    ...overrides,
  };
}

let fake: FakeChrome;

beforeEach(() => {
  fake = installChrome();
  quiet();
});
afterEach(() => {
  uninstallChrome();
  vi.restoreAllMocks();
});

describe("zombieCutoff", () => {
  it("is createdAt plus the timeout plus a 30 second grace", () => {
    expect(zombieCutoff(1000, 60000)).toBe(91000);
  });

  it("uses the 60 second default when the timeout is missing", () => {
    expect(zombieCutoff(1000, 0)).toBe(91000);
  });

  it("treats an action with no createdAt as already expired", () => {
    // A record without a creation time is corrupted, and the safe reading of
    // a corrupted navigate instruction is "do not perform it".
    expect(zombieCutoff(0, 60000)).toBe(0);
    expect(zombieCutoff(Number.NaN, 60000)).toBe(0);
    expect(zombieCutoff(-1, 60000)).toBe(0);
  });
});

describe("ActionLedger", () => {
  it("runs an action it has never seen", async () => {
    const ledger = new ActionLedger();
    await ledger.load(NOW);
    expect(await ledger.claim(action(), NOW)).toBe("run");
    expect(ledger.runningCount()).toBe(1);
  });

  it("drops a resend of an action running right now", async () => {
    const ledger = new ActionLedger();
    await ledger.load(NOW);
    await ledger.claim(action(), NOW);
    expect(await ledger.claim(action({ replay: true }), NOW + 5000)).toBe("inFlight");
  });

  it("drops a resend of an action the server already has a result for", async () => {
    const ledger = new ActionLedger();
    await ledger.load(NOW);
    await ledger.claim(action(), NOW);
    await ledger.complete("a_1", NOW + 300);
    expect(await ledger.claim(action({ replay: true }), NOW + 5000)).toBe("duplicate");
  });

  it("refuses an action that arrived past its zombie cutoff", async () => {
    const ledger = new ActionLedger();
    await ledger.load(NOW);
    expect(await ledger.claim(action(), NOW + 90001)).toBe("expired");
    expect(ledger.runningCount()).toBe(0);
  });

  it("refuses an action with no createdAt and no expiresAt, however fresh it looks", async () => {
    const ledger = new ActionLedger();
    await ledger.load(NOW);
    expect(await ledger.claim(action({ createdAt: 0, expiresAt: 0 }), NOW)).toBe("expired");
  });

  it("recomputes the cutoff when the frame carries no expiresAt", async () => {
    const ledger = new ActionLedger();
    await ledger.load(NOW);
    const frame = action({ expiresAt: 0, createdAt: NOW - 100000, timeoutMs: 60000 });
    expect(await ledger.claim(frame, NOW)).toBe("expired");
  });

  // Section 6.3 says the in-flight set survives a worker restart. Section 7.2
  // says a replay after a worker death runs again. Both hold, because the
  // entry carries a state rather than only an id.
  it("runs an action again when the worker died while it was running", async () => {
    const first = new ActionLedger();
    await first.load(NOW);
    await first.claim(action(), NOW);

    // The worker dies. A new one reads the same storage.
    const second = new ActionLedger();
    await second.load(NOW + 1000);
    expect(second.runningCount()).toBe(0);
    expect(await second.claim(action({ replay: true }), NOW + 1000)).toBe("retry");
  });

  it("does not run it again once the server has the result, even across a restart", async () => {
    const first = new ActionLedger();
    await first.load(NOW);
    await first.claim(action(), NOW);
    await first.complete("a_1", NOW + 200);

    const second = new ActionLedger();
    await second.load(NOW + 1000);
    expect(await second.claim(action({ replay: true }), NOW + 1000)).toBe("duplicate");
  });

  it("does not run an orphan again once its cutoff has passed", async () => {
    const first = new ActionLedger();
    await first.load(NOW);
    await first.claim(action(), NOW);

    const second = new ActionLedger();
    await second.load(NOW + 95000);
    expect(await second.claim(action({ replay: true }), NOW + 95000)).toBe("expired");
  });

  it("forgets a cancelled action, so a later frame for it is fresh", async () => {
    const ledger = new ActionLedger();
    await ledger.load(NOW);
    await ledger.claim(action(), NOW);
    await ledger.forget("a_1");
    expect(await ledger.claim(action(), NOW + 100)).toBe("run");
  });

  it("abandons running work on a soft reset, so a redelivery runs", async () => {
    const ledger = new ActionLedger();
    await ledger.load(NOW);
    await ledger.claim(action(), NOW);
    await ledger.abandonRunning(NOW + 10);
    expect(ledger.runningCount()).toBe(0);
    expect(await ledger.claim(action({ replay: true }), NOW + 20)).toBe("retry");
  });

  it("writes through to storage, which is what makes it survive a restart", async () => {
    const ledger = new ActionLedger();
    await ledger.load(NOW);
    await ledger.claim(action(), NOW);
    const stored = fake.store[STORAGE_KEYS.actions] as Record<string, { state: string }>;
    expect(stored["a_1"]?.state).toBe("running");
  });

  it("ignores a stored entry that is not shaped like one", async () => {
    fake.store[STORAGE_KEYS.actions] = { a_1: { nonsense: true }, a_2: "a string" };
    const ledger = new ActionLedger();
    await ledger.load(NOW);
    expect(ledger.snapshot()).toHaveLength(0);
  });

  it("stays bounded, and never evicts something it thinks is running", async () => {
    const ledger = new ActionLedger();
    await ledger.load(NOW);
    for (let i = 0; i < 400; i++) {
      await ledger.claim(action({ actionId: `a_${i}` }), NOW + i);
    }
    // Every one of those is running, so none may be evicted however far the
    // cap is exceeded: evicting a running entry would let a resend start a
    // second copy of work already in flight.
    expect(ledger.runningCount()).toBe(400);

    for (let i = 0; i < 400; i++) {
      await ledger.complete(`a_${i}`, NOW + i);
    }
    expect(ledger.snapshot().length).toBeLessThanOrEqual(256);
  });

  it("drops entries long past their cutoff, on any claim at all", async () => {
    const ledger = new ActionLedger();
    await ledger.load(NOW);
    await ledger.claim(action(), NOW);
    await ledger.complete("a_1", NOW);

    // A fresh action arriving ten minutes and one millisecond past the old
    // one's cutoff. The old entry can never run again, so it goes.
    const later = NOW + 90000 + 600001;
    const fresh = action({ actionId: "a_2", createdAt: later, expiresAt: later + 90000 });
    expect(await ledger.claim(fresh, later)).toBe("run");
    expect(ledger.snapshot().map((e) => e.actionId)).toEqual(["a_2"]);
  });

  it("prunes even when the claim is refused, so a late-only browser stays bounded", async () => {
    const ledger = new ActionLedger();
    await ledger.load(NOW);
    await ledger.claim(action(), NOW);
    await ledger.complete("a_1", NOW);

    const later = NOW + 90000 + 600001;
    // This one is itself past its cutoff, so nothing is recorded for it. The
    // stale entry still has to go.
    expect(await ledger.claim(action({ actionId: "a_2" }), later)).toBe("expired");
    expect(ledger.snapshot()).toHaveLength(0);
  });

  it("clears everything when the credential changes", async () => {
    const ledger = new ActionLedger();
    await ledger.load(NOW);
    await ledger.claim(action(), NOW);
    await ledger.clear();
    expect(ledger.snapshot()).toHaveLength(0);
    expect(fake.store[STORAGE_KEYS.actions]).toEqual({});
  });
});
