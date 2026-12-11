// nav.back, nav.forward and nav.url, the three the split-lane batch left
// out. open and reload are covered in executor.test.ts.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CommandRig } from "./commandrig.js";

const HISTORY = {
  currentIndex: 1,
  entries: [
    { id: 11, url: "https://example.com/one", title: "One" },
    { id: 12, url: "https://example.com/two", title: "Two" },
    { id: 13, url: "https://example.com/three", title: "Three" },
  ],
};

describe("history and location", () => {
  let rig: CommandRig;
  let handle: string;

  beforeEach(async () => {
    rig = new CommandRig();
    await rig.start([{ id: 4471, url: "https://example.com/two", title: "Two" }]);
    handle = await rig.handleFor(4471);
  });

  afterEach(() => {
    rig.stop();
  });

  it("goes back to the entry before the current one", async () => {
    rig.reply("Page.getNavigationHistory", HISTORY);
    const result = await rig.ok("nav.back", {}, { tab: handle });
    expect(rig.cdpCalls("Page.navigateToHistoryEntry")[0]?.params).toEqual({ entryId: 11 });
    expect(result).toEqual({ url: "https://example.com/two", title: "Two" });
  });

  it("goes forward to the entry after it", async () => {
    rig.reply("Page.getNavigationHistory", HISTORY);
    await rig.ok("nav.forward", {}, { tab: handle });
    expect(rig.cdpCalls("Page.navigateToHistoryEntry")[0]?.params).toEqual({ entryId: 13 });
  });

  it("says there is nothing to go back to rather than doing nothing", async () => {
    rig.reply("Page.getNavigationHistory", { currentIndex: 0, entries: [HISTORY.entries[0]] });
    const error = await rig.fails("nav.back", {}, { tab: handle });
    expect(error.code).toBe("navigation_failed");
    expect(error.message).toContain("nothing to go back to");
    expect(rig.cdpCalls("Page.navigateToHistoryEntry")).toHaveLength(0);
  });

  it("says the same at the end of the history", async () => {
    rig.reply("Page.getNavigationHistory", { currentIndex: 2, entries: HISTORY.entries });
    const error = await rig.fails("nav.forward", {}, { tab: handle });
    expect(error.message).toContain("nothing to go forward to");
    expect(error.hint).toContain("3 entries");
  });

  it("reads the location and the readyState from the page", async () => {
    rig.page("pageState", () => ({
      url: "https://example.com/two?q=1",
      title: "Two",
      origin: "https://example.com",
      readyState: "complete",
    }));
    const result = await rig.ok("nav.url", {}, { tab: handle });
    expect(result).toEqual({
      url: "https://example.com/two?q=1",
      title: "Two",
      origin: "https://example.com",
      readyState: "complete",
    });
  });

  it("still answers where the tab is when the page cannot be evaluated", async () => {
    rig.page("pageState", () => {
      throw new Error("Cannot access contents of the page");
    });
    const result = await rig.ok("nav.url", {}, { tab: handle });
    expect(result).toEqual({
      url: "https://example.com/two",
      title: "Two",
      origin: "https://example.com",
      readyState: "unknown",
    });
  });

  it("takes the debugger, because reading the page needs one", async () => {
    rig.page("pageState", () => ({ url: "u", title: "t", origin: "o", readyState: "complete" }));
    await rig.ok("nav.url", {}, { tab: handle });
    expect(rig.transport.attachCalls).toEqual([{ tabId: 4471, version: "1.3" }]);
  });
});
