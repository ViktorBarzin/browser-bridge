// The cursor overlay and the borrowed-tab marker.
//
// It is cosmetic and it is also the only thing on the page itself that says
// an agent is driving. Both facts matter: it must appear on every tab the
// agent touches, and it must never be able to stall or fail an action. A
// frozen tab that never answers an injection has to cost the action a
// bounded wait and nothing else.

import { beforeEach, describe, expect, it } from "vitest";
import { Overlay, OVERLAY_TIMEOUT_MS } from "../src/overlay.js";
import { ManualClock, flush, quiet } from "./harness.js";

class FakeInjector {
  readonly calls: Array<{ tabId: number; payload: unknown }> = [];
  failWith: Error | undefined;
  hang = false;
  /** What the injected function answers: false is a tab with no body yet. */
  drew = true;

  execute = async (
    tabId: number,
    _func: (payload: never) => boolean,
    args: [unknown],
  ): Promise<boolean> => {
    this.calls.push({ tabId, payload: args[0] });
    if (this.hang) {
      await new Promise<void>(() => undefined);
      return false;
    }
    if (this.failWith) {
      throw this.failWith;
    }
    return this.drew;
  };
}

describe("the cursor overlay", () => {
  let injector: FakeInjector;
  let clock: ManualClock;
  let enabled: boolean;

  beforeEach(() => {
    quiet();
    injector = new FakeInjector();
    clock = new ManualClock();
    enabled = true;
  });

  function overlay(): Overlay {
    return new Overlay({ injector, clock, enabled: () => enabled });
  }

  it("paints a tab it is driving, naming the session", async () => {
    const shown = await overlay().paint(4471, { label: "wizard@devvm", borrowed: false });
    expect(shown).toBe(true);
    expect(injector.calls).toHaveLength(1);
    expect(injector.calls[0]).toMatchObject({
      tabId: 4471,
      payload: { mode: "paint", label: "wizard@devvm", borrowed: false },
    });
  });

  it("marks a borrowed tab, which has no coloured group to signal with", async () => {
    await overlay().paint(4471, { label: "wizard@devvm", borrowed: true });
    expect(injector.calls[0]?.payload).toMatchObject({ borrowed: true });
  });

  it("carries a pointer position when one is given", async () => {
    await overlay().paint(4471, { label: "a", borrowed: false, at: { x: 12, y: 34 } });
    expect(injector.calls[0]?.payload).toMatchObject({ x: 12, y: 34 });
  });

  it("gives up on a frozen tab at the deadline instead of stalling the queue", async () => {
    injector.hang = true;
    const pending = overlay().paint(4471, { label: "a", borrowed: false });
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await flush();
    expect(settled).toBe(false);
    clock.advance(OVERLAY_TIMEOUT_MS + 1);
    await expect(pending).resolves.toBe(false);
  });

  it("fails silently where Chrome forbids injection", async () => {
    injector.failWith = new Error("Cannot access a chrome:// URL");
    await expect(overlay().paint(4471, { label: "a", borrowed: false })).resolves.toBe(false);
  });

  it("does nothing at all when the browser turned the overlay off", async () => {
    enabled = false;
    await expect(overlay().paint(4471, { label: "a", borrowed: false })).resolves.toBe(false);
    expect(injector.calls).toHaveLength(0);
  });

  it("clears what it painted, and only for tabs it painted", async () => {
    const surface = overlay();
    await surface.paint(4471, { label: "a", borrowed: true });
    injector.calls.length = 0;
    await surface.clear(4471);
    expect(injector.calls[0]?.payload).toMatchObject({ mode: "clear" });
    // A tab that was never painted costs no injection.
    injector.calls.length = 0;
    await surface.clear(9999);
    expect(injector.calls).toHaveLength(0);
  });

  it("clears every tab it painted in one call", async () => {
    const surface = overlay();
    await surface.paint(1, { label: "a", borrowed: false });
    await surface.paint(2, { label: "a", borrowed: true });
    injector.calls.length = 0;
    await surface.clearAll();
    expect(injector.calls.map((call) => call.tabId).sort()).toEqual([1, 2]);
    expect(surface.paintedTabs()).toEqual([]);
  });

  it("clears a tab even when the browser turned the overlay off mid-session", async () => {
    const surface = overlay();
    await surface.paint(4471, { label: "a", borrowed: true });
    enabled = false;
    injector.calls.length = 0;
    // Leaving a marker on a human's tab because a setting changed would be
    // worse than one extra injection.
    await surface.clear(4471);
    expect(injector.calls).toHaveLength(1);
  });
});
