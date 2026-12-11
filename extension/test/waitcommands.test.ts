// wait-for.
//
// The thing that must stay true no matter what else changes: it takes no
// debugger. A wait that attached would raise Chrome's banner on a tab
// nobody is driving and would collide with the serialised lane it was
// deliberately kept out of.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CommandRig } from "./commandrig.js";

describe("wait-for", () => {
  let rig: CommandRig;
  let handle: string;

  beforeEach(async () => {
    rig = new CommandRig();
    await rig.start([{ id: 4471, url: "https://example.com/slow", title: "Slow" }]);
    handle = await rig.handleFor(4471);
  });

  afterEach(() => {
    rig.stop();
  });

  it("sleeps for ms and touches neither the page nor the debugger", async () => {
    const started = rig.clock.now();
    const result = await rig.ok("wait.for", { ms: 2000 }, { tab: handle, lane: "offQueue", timeoutMs: 10000 });
    expect(result).toMatchObject({ matched: true, what: "ms" });
    // The rig's clock moves in 300 ms steps, so the measured wait lands on
    // the step after the timer fires.
    expect(Number(result["waitedMs"])).toBeGreaterThanOrEqual(2000);
    expect(Number(result["waitedMs"])).toBeLessThan(2400);
    expect(rig.clock.now() - started).toBeGreaterThanOrEqual(2000);
    expect(rig.scans).toHaveLength(0);
    expect(rig.transport.attachCalls).toHaveLength(0);
  });

  it("caps the sleep at the action's own timeout", async () => {
    const result = await rig.ok("wait.for", { ms: 60000 }, { tab: handle, lane: "offQueue", timeoutMs: 5000 });
    expect(result["what"]).toBe("ms");
    expect(Number(result["waitedMs"])).toBeLessThan(5000);
  });

  it("refuses ms together with a condition, because it would be ambiguous", async () => {
    const error = await rig.fails("wait.for", { ms: 500, texts: ["Ready"] }, { tab: handle, lane: "offQueue" });
    expect(error.code).toBe("internal");
    expect(error.message).toContain("--ms");
  });

  it("waits for the load when it is given no condition", async () => {
    const result = await rig.ok("wait.for", {}, { tab: handle, lane: "offQueue" });
    expect(result["matched"]).toBe(true);
    expect(result["what"]).toBe("load");
  });

  it("attaches no debugger, which is the whole reason it is off queue", async () => {
    await rig.ok("wait.for", {}, { tab: handle, lane: "offQueue" });
    expect(rig.transport.attachCalls).toHaveLength(0);
  });

  it("polls the page for text and reports which one matched", async () => {
    let asked = 0;
    rig.scanAnswer = (probe) => {
      asked += 1;
      return asked >= 2 ? { what: "text", detail: probe.texts[0] ?? "" } : null;
    };
    const result = await rig.ok(
      "wait.for",
      { texts: ["Ready to ship"] },
      { tab: handle, lane: "offQueue" },
    );
    expect(result["matched"]).toBe(true);
    expect(result["what"]).toBe("text");
    expect(asked).toBeGreaterThan(1);
    expect(rig.scans[0]?.probe).toEqual({ texts: ["Ready to ship"], selector: "", gone: false });
  });

  it("matches on the url without touching the page at all", async () => {
    const result = await rig.ok(
      "wait.for",
      { urlContains: "/slow" },
      { tab: handle, lane: "offQueue" },
    );
    expect(result["what"]).toBe("url");
    expect(rig.scans).toHaveLength(0);
  });

  it("inverts every condition for --gone", async () => {
    const result = await rig.ok(
      "wait.for",
      { urlContains: "/never-here", gone: true },
      { tab: handle, lane: "offQueue" },
    );
    expect(result["what"]).toBe("url");
  });

  it("passes gone down to the page scan", async () => {
    rig.scanAnswer = (probe) => (probe.gone ? { what: "selector", detail: probe.selector } : null);
    const result = await rig.ok(
      "wait.for",
      { selector: ".spinner", gone: true },
      { tab: handle, lane: "offQueue" },
    );
    expect(result["what"]).toBe("selector");
    expect(rig.scans[0]?.probe.gone).toBe(true);
  });

  it("says what it was waiting for when it gives up", async () => {
    const error = await rig.fails(
      "wait.for",
      { selector: ".done" },
      { tab: handle, lane: "offQueue", timeoutMs: 2000 },
    );
    expect(error.code).toBe("timeout");
    expect(error.message).toContain(".done");
    expect(error.message).toContain("never appeared");
  });

  it("says the opposite thing when a --gone wait gives up", async () => {
    rig.scanAnswer = () => null;
    const error = await rig.fails(
      "wait.for",
      { texts: ["Loading"], gone: true },
      { tab: handle, lane: "offQueue", timeoutMs: 2000 },
    );
    expect(error.message).toContain("was still there");
  });

  it("reports the tab closing under it rather than waiting out the clock", async () => {
    rig.scanAnswer = () => null;
    const running = rig.run(
      "wait.for",
      { selector: ".done" },
      { tab: handle, lane: "offQueue", timeoutMs: 30000 },
    );
    rig.tabs.failGet.set(4471, "No tab with id: 4471");
    const body = await running;
    expect((body["error"] as { code: string }).code).toBe("tab_closed");
  });

  it("records one activity entry, like every other action", async () => {
    await rig.ok("wait.for", {}, { tab: handle, lane: "offQueue" });
    const entries = rig.entries("action").filter((entry) => entry.type === "wait.for");
    expect(entries).toHaveLength(1);
    expect(entries[0]?.outcome).toBe("ok");
  });
});
