// Tab groups, one per agent session.
//
// A tab the agent CREATES goes in a coloured group titled with the session,
// which is how a human tells at a glance which tabs are not theirs, and
// closing the group is a valid way to end a session. A tab the agent
// BORROWS is never moved into it: moving a tab in the strip is a change a
// person notices and cannot undo.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionGroups } from "../src/groups.js";
import { ManualClock, installChrome, quiet, uninstallChrome, type FakeChrome } from "./harness.js";

class FakeGrouping {
  readonly groups = new Map<number, { title?: string; color: string; tabs: number[] }>();
  private nextId = 100;
  failCreate: Error | undefined;

  group = async (opts: { tabIds: number[]; groupId?: number }): Promise<number> => {
    if (this.failCreate) {
      throw this.failCreate;
    }
    if (opts.groupId !== undefined) {
      const existing = this.groups.get(opts.groupId);
      if (!existing) {
        throw new Error(`No group with id: ${opts.groupId}`);
      }
      existing.tabs.push(...opts.tabIds);
      return opts.groupId;
    }
    const id = this.nextId++;
    this.groups.set(id, { color: "grey", tabs: [...opts.tabIds] });
    return id;
  };

  updateGroup = async (groupId: number, opts: { title?: string; color?: string }): Promise<void> => {
    const group = this.groups.get(groupId);
    if (!group) {
      throw new Error(`No group with id: ${groupId}`);
    }
    if (opts.title !== undefined) {
      group.title = opts.title;
    }
    if (opts.color !== undefined) {
      group.color = opts.color;
    }
  };
}

describe("session tab groups", () => {
  let chrome: FakeChrome;
  let clock: ManualClock;
  let grouping: FakeGrouping;
  let enabled: boolean;

  beforeEach(() => {
    quiet();
    chrome = installChrome();
    clock = new ManualClock();
    grouping = new FakeGrouping();
    enabled = true;
  });

  afterEach(() => {
    uninstallChrome();
  });

  function groups(): SessionGroups {
    return new SessionGroups({
      grouping,
      clock,
      enabled: () => enabled,
      defaultColor: () => "cyan",
    });
  }

  it("puts the first tab of a session in a new coloured group named for it", async () => {
    const sessions = groups();
    await sessions.load();
    const groupId = await sessions.place("s_one", "wizard@devvm", 4471);
    expect(groupId).toBe(100);
    expect(grouping.groups.get(100)).toMatchObject({
      title: "agent wizard@devvm",
      color: "cyan",
      tabs: [4471],
    });
  });

  it("puts the session's next tab in the same group", async () => {
    const sessions = groups();
    await sessions.load();
    await sessions.place("s_one", "wizard@devvm", 4471);
    await sessions.place("s_one", "wizard@devvm", 4472);
    expect(grouping.groups.size).toBe(1);
    expect(grouping.groups.get(100)?.tabs).toEqual([4471, 4472]);
  });

  it("gives a second session its own group and its own colour", async () => {
    const sessions = groups();
    await sessions.load();
    await sessions.place("s_one", "one", 1);
    await sessions.place("s_two", "two", 2);
    expect(grouping.groups.size).toBe(2);
    const colours = [...grouping.groups.values()].map((group) => group.color);
    expect(new Set(colours).size).toBe(2);
  });

  it("makes a new group when the human closed the old one", async () => {
    const sessions = groups();
    await sessions.load();
    await sessions.place("s_one", "one", 1);
    // Closing the group closes its tabs, which is a valid way to end a
    // session. A later tab from the same session starts a fresh group.
    grouping.groups.delete(100);
    const groupId = await sessions.place("s_one", "one", 2);
    expect(groupId).toBe(101);
  });

  it("does not group anything when the browser turned grouping off", async () => {
    enabled = false;
    const sessions = groups();
    await sessions.load();
    expect(await sessions.place("s_one", "one", 1)).toBeUndefined();
    expect(grouping.groups.size).toBe(0);
  });

  it("does not fail an action because grouping failed", async () => {
    grouping.failCreate = new Error("Tabs cannot be edited right now");
    const sessions = groups();
    await sessions.load();
    expect(await sessions.place("s_one", "one", 1)).toBeUndefined();
  });

  it("remembers a session's group across a worker restart", async () => {
    const first = groups();
    await first.load();
    await first.place("s_one", "one", 1);

    const second = groups();
    await second.load();
    await second.place("s_one", "one", 2);
    expect(grouping.groups.size).toBe(1);
    expect(grouping.groups.get(100)?.tabs).toEqual([1, 2]);
    expect(chrome.store["bb-groups"]).toBeDefined();
  });

  it("forgets a session when it ends", async () => {
    const sessions = groups();
    await sessions.load();
    await sessions.place("s_one", "one", 1);
    await sessions.forget("s_one");
    await sessions.place("s_one", "one", 2);
    expect(grouping.groups.size).toBe(2);
  });
});
