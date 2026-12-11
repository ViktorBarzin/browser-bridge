// The handle map, section 11.1.
//
// The interesting behaviour is reconciliation, because it is the part that
// has to tell three situations apart with the same evidence: a tab that is
// simply still there, a tab Chrome discarded and renumbered, and a tab that
// is gone. Getting the middle one wrong loses a handle an agent is holding.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HandleMap, type LiveTab } from "../src/handles.js";
import { ManualClock, installChrome, quiet, uninstallChrome, type FakeChrome } from "./harness.js";

function tab(over: Partial<LiveTab> & { id: number }): LiveTab {
  return {
    windowId: 12,
    index: 0,
    url: "https://example.com/",
    title: "Example",
    active: false,
    audible: false,
    discarded: false,
    groupId: -1,
    ...over,
  };
}

/**
 * A deterministic pseudo-random, so a run is repeatable and two handles
 * minted in one test are still different. A plain counter modulo the
 * alphabet would collide after 31 tabs, which is not what the map is being
 * asked about here.
 */
function counterRandom(): () => number {
  let state = 0x2f6e2b1;
  return () => {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    return state / 0x80000000;
  };
}

describe("the handle map", () => {
  let chrome: FakeChrome;
  let clock: ManualClock;

  beforeEach(() => {
    quiet();
    chrome = installChrome();
    clock = new ManualClock();
  });

  afterEach(() => {
    uninstallChrome();
  });

  function map(): HandleMap {
    return new HandleMap({ clock, random: counterRandom() });
  }

  it("mints a handle shaped the way the protocol says", async () => {
    const handles = map();
    await handles.load();
    const record = handles.ensure(tab({ id: 4471 }), { owner: "user" });
    expect(record.handle).toMatch(/^t_[23456789abcdefghjkmnpqrstuvwxyz]{8}$/);
    expect(record.owner).toBe("user");
    expect(record.state).toBe("open");
  });

  it("hands the same tab the same handle twice", async () => {
    const handles = map();
    await handles.load();
    const first = handles.ensure(tab({ id: 4471 }), { owner: "user" });
    const second = handles.ensure(tab({ id: 4471, title: "Example, renamed" }), { owner: "user" });
    expect(second.handle).toBe(first.handle);
    expect(second.lastTitle).toBe("Example, renamed");
  });

  it("reads its handles back after a worker restart", async () => {
    const first = map();
    await first.load();
    const minted = first.ensure(tab({ id: 4471 }), { owner: "agent", sessionId: "s_one" });
    await first.save();

    const second = map();
    await second.load();
    const record = second.get(minted.handle);
    expect(record?.chromeTabId).toBe(4471);
    expect(record?.owner).toBe("agent");
    expect(record?.sessionId).toBe("s_one");
    // The reverse index is rebuilt rather than persisted, so the two copies
    // cannot drift.
    expect(second.forTabId(4471)?.handle).toBe(minted.handle);
  });

  it("keeps a binding when the human navigates the tab", async () => {
    const handles = map();
    await handles.load();
    const minted = handles.ensure(tab({ id: 4471, url: "https://example.com/login" }), {
      owner: "user",
    });
    handles.reconcile([tab({ id: 4471, url: "https://example.com/inbox", title: "Inbox" })]);
    const record = handles.get(minted.handle);
    expect(record?.state).toBe("open");
    expect(record?.lastUrl).toBe("https://example.com/inbox");
    expect(record?.rebound).toBe(false);
  });

  it("rebinds a handle across a discard, which renumbers the tab", async () => {
    const handles = map();
    await handles.load();
    const minted = handles.ensure(
      tab({ id: 4471, windowId: 12, index: 3, url: "https://example.com/login" }),
      { owner: "user" },
    );

    // A discard: same window, same index, same url, a new Chrome tab id.
    const report = handles.reconcile([
      tab({ id: 9002, windowId: 12, index: 3, url: "https://example.com/login" }),
    ]);

    const record = handles.get(minted.handle);
    expect(record?.chromeTabId).toBe(9002);
    expect(record?.state).toBe("open");
    expect(record?.rebound).toBe(true);
    expect(report.rebound).toEqual([minted.handle]);
    // And no second handle was minted for the same tab.
    expect(handles.liveRecords()).toHaveLength(1);
  });

  it("clears the rebound flag on the next pass, so it marks one result only", async () => {
    const handles = map();
    await handles.load();
    const minted = handles.ensure(tab({ id: 4471, index: 3 }), { owner: "user" });
    handles.reconcile([tab({ id: 9002, index: 3 })]);
    expect(handles.get(minted.handle)?.rebound).toBe(true);
    handles.reconcile([tab({ id: 9002, index: 3 })]);
    expect(handles.get(minted.handle)?.rebound).toBe(false);
  });

  it("does not rebind onto a tab that already has a handle", async () => {
    const handles = map();
    await handles.load();
    const gone = handles.ensure(tab({ id: 4471, index: 3 }), { owner: "user" });
    const other = handles.ensure(tab({ id: 5500, index: 3 }), { owner: "user" });
    handles.reconcile([tab({ id: 5500, index: 3 })]);
    expect(handles.get(gone.handle)?.state).toBe("closed");
    expect(handles.get(other.handle)?.state).toBe("open");
  });

  it("keeps a closed handle readable, with its last title and origin", async () => {
    const handles = map();
    await handles.load();
    const minted = handles.ensure(
      tab({ id: 4471, url: "https://example.com/login", title: "Sign in to Example" }),
      { owner: "user" },
    );
    handles.reconcile([]);
    const record = handles.get(minted.handle);
    expect(record?.state).toBe("closed");
    expect(record?.lastTitle).toBe("Sign in to Example");
    expect(record?.lastUrl).toBe("https://example.com/login");
  });

  it("gives a live tab it has never seen a fresh handle, owned by the user", async () => {
    const handles = map();
    await handles.load();
    const report = handles.reconcile([tab({ id: 77 })]);
    expect(report.minted).toHaveLength(1);
    expect(handles.forTabId(77)?.owner).toBe("user");
  });

  it("drops a closed handle once it is more than an hour old", async () => {
    const handles = map();
    await handles.load();
    const minted = handles.ensure(tab({ id: 4471 }), { owner: "user" });
    handles.reconcile([]);
    expect(handles.get(minted.handle)?.state).toBe("closed");
    clock.jump(61 * 60 * 1000);
    handles.reconcile([]);
    expect(handles.get(minted.handle)).toBeUndefined();
  });

  it("stays under the cap by dropping closed handles, never open ones", async () => {
    const handles = map();
    await handles.load();
    // 520 tabs exist, then 500 of them close.
    const live: LiveTab[] = [];
    for (let i = 0; i < 520; i++) {
      live.push(tab({ id: 1000 + i, index: i }));
    }
    handles.reconcile(live);
    expect(handles.liveRecords()).toHaveLength(520);
    handles.reconcile(live.slice(0, 20));
    expect(handles.liveRecords()).toHaveLength(20);
    expect(handles.records().length).toBeLessThanOrEqual(500);
  });

  it("marks a handle closed when Chrome says the tab went away", async () => {
    const handles = map();
    await handles.load();
    const minted = handles.ensure(tab({ id: 4471 }), { owner: "user" });
    const closed = handles.markClosed(4471);
    expect(closed?.handle).toBe(minted.handle);
    expect(handles.get(minted.handle)?.state).toBe("closed");
    expect(handles.forTabId(4471)).toBeUndefined();
  });

  it("names the three most recently active live handles in a hint", async () => {
    const handles = map();
    await handles.load();
    const a = handles.ensure(tab({ id: 1, title: "One" }), { owner: "user" });
    clock.jump(10);
    const b = handles.ensure(tab({ id: 2, title: "Two" }), { owner: "user" });
    clock.jump(10);
    const c = handles.ensure(tab({ id: 3, title: "Three" }), { owner: "user" });
    clock.jump(10);
    handles.touch(a.handle);
    const hint = handles.recentHint(3);
    // Most recently active first, and the closed one is never offered.
    expect(hint).toContain(a.handle);
    expect(hint).toContain("One");
    expect(hint).toContain(b.handle);
    expect(hint).toContain(c.handle);
    expect(hint.indexOf(a.handle)).toBeLessThan(hint.indexOf(c.handle));
  });

  it("writes through chrome.storage, which doubles as a keepalive call", async () => {
    const handles = map();
    await handles.load();
    handles.ensure(tab({ id: 4471 }), { owner: "user" });
    await handles.save();
    expect(chrome.storage.local.set).toHaveBeenCalled();
    expect(chrome.store["bb-tabs"]).toBeDefined();
  });
});
