// The activity record. It stands in for the approval gate that was removed,
// so "every action produces exactly one entry" is a correctness property
// rather than a logging nicety.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ACTIVITY_RING_SIZE, STORAGE_KEYS } from "../src/config.js";
import {
  ActivityRecorder,
  MAX_TITLE_CHARS,
  MIRROR_BATCH_MS,
  splitUrl,
  truncateTitle,
} from "../src/activity.js";
import type { ActivityEntry } from "../src/protocol.js";
import { ManualClock, flush, installChrome, quiet, uninstallChrome, type FakeChrome } from "./harness.js";

let fake: FakeChrome;

beforeEach(() => {
  fake = installChrome();
  quiet();
});
afterEach(() => {
  uninstallChrome();
  vi.restoreAllMocks();
});

function recorder(mirror = true) {
  const clock = new ManualClock();
  const batches: ActivityEntry[][] = [];
  let accept = true;
  const rec = new ActivityRecorder({
    clock,
    push: async (entries) => {
      batches.push([...entries]);
      return accept;
    },
    mirrorEnabled: () => mirror,
  });
  return { clock, rec, batches, refuse: () => void (accept = false) };
}

describe("splitUrl", () => {
  // A query can carry a token or a search term, and this feed is the most
  // shoulder-surfable thing in the system.
  it("keeps the origin and the path and drops the query", () => {
    expect(splitUrl("https://example.com/login?token=secret&next=/x")).toEqual({
      origin: "https://example.com",
      path: "/login",
    });
  });

  it("gives nothing for something that is not a URL", () => {
    expect(splitUrl("not a url")).toEqual({});
  });
});

describe("truncateTitle", () => {
  it("leaves a short title alone", () => {
    expect(truncateTitle("Sign in")).toBe("Sign in");
  });

  it("cuts a long one to 120 characters with an ellipsis", () => {
    const out = truncateTitle("x".repeat(400));
    expect(out).toHaveLength(MAX_TITLE_CHARS);
    expect(out.endsWith("…")).toBe(true);
  });
});

describe("ActivityRecorder", () => {
  it("numbers entries monotonically and keeps the number across a restart", async () => {
    const first = recorder();
    await first.rec.load();
    await first.rec.record({ kind: "stop" });
    await first.rec.record({ kind: "resume" });

    const second = recorder();
    await second.rec.load();
    const entry = await second.rec.record({ kind: "stop" });
    expect(entry.seq).toBe(3);
  });

  it("shows the newest first, which is the order the popup wants", async () => {
    const r = recorder();
    await r.rec.load();
    await r.rec.record({ kind: "stop" });
    await r.rec.record({ kind: "resume" });
    expect(r.rec.recent(10).map((entry) => entry.kind)).toEqual(["resume", "stop"]);
  });

  it("stays a 200 entry ring", async () => {
    const r = recorder(false);
    await r.rec.load();
    for (let i = 0; i < ACTIVITY_RING_SIZE + 50; i++) {
      await r.rec.record({ kind: "action", type: "ctl.ping" });
    }
    expect(r.rec.size()).toBe(ACTIVITY_RING_SIZE);
    const stored = fake.store[STORAGE_KEYS.activity] as unknown[];
    expect(stored).toHaveLength(ACTIVITY_RING_SIZE);
  });

  it("truncates a long title on the way in", async () => {
    const r = recorder(false);
    await r.rec.load();
    const entry = await r.rec.record({ kind: "action", title: "y".repeat(400) });
    expect(entry.title).toHaveLength(MAX_TITLE_CHARS);
  });

  it("sends the first entry after an idle period at once", async () => {
    const r = recorder();
    await r.rec.load();
    await r.rec.record({ kind: "stop" });
    r.clock.advance(0);
    await flush();
    expect(r.batches).toHaveLength(1);
  });

  it("batches what follows into one push", async () => {
    const r = recorder();
    await r.rec.load();
    await r.rec.record({ kind: "stop" });
    r.clock.advance(0);
    await flush();

    await r.rec.record({ kind: "resume" });
    await r.rec.record({ kind: "attach" });
    r.clock.advance(MIRROR_BATCH_MS);
    await flush();

    expect(r.batches).toHaveLength(2);
    expect(r.batches[1]?.map((entry) => entry.kind)).toEqual(["resume", "attach"]);
  });

  it("keeps the feed local when the mirror is off", async () => {
    const r = recorder(false);
    await r.rec.load();
    await r.rec.record({ kind: "stop" });
    r.clock.advance(MIRROR_BATCH_MS * 2);
    await flush();
    expect(r.batches).toHaveLength(0);
    // Still written locally, because the popup reads it with no network call.
    expect(r.rec.size()).toBe(1);
  });

  it("drops a batch the server refused rather than retrying it forever", async () => {
    const r = recorder();
    await r.rec.load();
    r.refuse();
    await r.rec.record({ kind: "stop" });
    r.clock.advance(0);
    await flush();
    r.clock.advance(MIRROR_BATCH_MS * 5);
    await flush();
    expect(r.batches).toHaveLength(1);
  });

  it("updates a running entry in place, once, on completion", async () => {
    const r = recorder(false);
    await r.rec.load();
    const entry = await r.rec.record({ kind: "action", type: "input.click", outcome: "running" });
    await r.rec.settle(entry.seq, "ok", 312);

    const [settled] = r.rec.recent(1);
    expect(settled?.outcome).toBe("ok");
    expect(settled?.durationMs).toBe(312);
    expect(r.rec.size()).toBe(1);
  });

  it("ignores a stored entry that is not shaped like one", async () => {
    fake.store[STORAGE_KEYS.activity] = [{ seq: 1, at: 1, kind: "stop" }, "junk", { nope: true }];
    const r = recorder(false);
    await r.rec.load();
    expect(r.rec.size()).toBe(1);
  });
});
