// The CDP controller.
//
// The behaviour worth testing here is the one an MV3 extension gets wrong by
// default: Chrome can keep OUR debugger attachment alive across a
// service-worker restart while the controller that recorded it has been
// thrown away. The attach then fails with "Another debugger is already
// attached", and an implementation that reads that string and gives up
// leaves the tab permanently unusable.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CdpController, PROBE_TIMEOUT_MS } from "../src/cdp.js";
import { ActionFailure } from "../src/errors.js";
import { FakeDebugger, ManualClock, flush, quiet, uninstallChrome } from "./harness.js";

describe("the CDP controller", () => {
  let transport: FakeDebugger;
  let clock: ManualClock;

  beforeEach(() => {
    quiet();
    transport = new FakeDebugger();
    clock = new ManualClock();
  });

  afterEach(() => {
    uninstallChrome();
  });

  function controller(over: Partial<ConstructorParameters<typeof CdpController>[0]> = {}) {
    return new CdpController({ transport, clock, ...over });
  }

  it("attaches at protocol 1.3 and tracks the tab", async () => {
    const cdp = controller();
    const outcome = await cdp.attach(4471);
    expect(outcome).toMatchObject({ tabId: 4471, adopted: false });
    expect(transport.attachCalls).toEqual([{ tabId: 4471, version: "1.3" }]);
    expect(cdp.isAttached(4471)).toBe(true);
    expect(cdp.count()).toBe(1);
  });

  it("does not attach twice to a tab it already holds", async () => {
    const cdp = controller();
    await cdp.attach(4471);
    const second = await cdp.attach(4471);
    expect(second.alreadyHeld).toBe(true);
    expect(transport.attachCalls).toHaveLength(1);
  });

  it("adopts a retained attachment rather than giving up on it", async () => {
    // Chrome kept our attachment across a worker restart. The attach fails,
    // the probe answers, and the tab stays usable.
    transport.retained.add(4471);
    const cdp = controller();
    const outcome = await cdp.attach(4471);
    expect(outcome.adopted).toBe(true);
    expect(cdp.isAttached(4471)).toBe(true);
    const probe = transport.calls.find((call) => call.method === "Runtime.evaluate");
    expect(probe?.params).toMatchObject({ expression: "1+1" });
  });

  it("fails with attach_failed when the retained attachment is not ours", async () => {
    // Another debugger, DevTools or a second extension. The probe fails,
    // because we cannot send on someone else's session.
    transport.foreign.add(4471);
    const cdp = controller();
    await expect(cdp.attach(4471)).rejects.toMatchObject({ code: "attach_failed" });
    expect(cdp.isAttached(4471)).toBe(false);
  });

  it("does not wait forever on a probe a frozen renderer never answers", async () => {
    transport.retained.add(4471);
    transport.hangOn.add("Runtime.evaluate");
    const cdp = controller();
    const attaching = cdp.attach(4471);
    const settled = attaching.then(
      () => "resolved",
      (err: unknown) => err,
    );
    // The attach has to reject and the probe has to start before the
    // deadline exists to be advanced past.
    await flush();
    clock.advance(PROBE_TIMEOUT_MS + 1);
    const outcome = await settled;
    expect(outcome).toBeInstanceOf(ActionFailure);
    expect((outcome as ActionFailure).code).toBe("attach_failed");
  });

  it("names a forbidden page rather than reporting a generic failure", async () => {
    transport.failAttachWith.set(99, "Cannot access a chrome:// URL");
    const cdp = controller();
    await expect(cdp.attach(99)).rejects.toMatchObject({ code: "tab_forbidden" });
  });

  it("reports a closed tab as tab_closed", async () => {
    transport.failAttachWith.set(99, "No tab with given id: 99");
    const cdp = controller();
    await expect(cdp.attach(99)).rejects.toMatchObject({ code: "tab_closed" });
  });

  it("stops tracking a tab Chrome detached, and says why", async () => {
    const seen: Array<{ tabId: number; reason: string }> = [];
    const cdp = controller({ onDetach: (tabId, reason) => seen.push({ tabId, reason }) });
    await cdp.attach(4471);
    transport.fireDetach(4471, "target_closed");
    await flush();
    expect(cdp.isAttached(4471)).toBe(false);
    expect(seen).toEqual([{ tabId: 4471, reason: "target_closed" }]);
  });

  it("hands CDP events to its owner with the tab they came from", async () => {
    const seen: Array<{ tabId: number; method: string }> = [];
    const cdp = controller({ onEvent: (tabId, method) => seen.push({ tabId, method }) });
    await cdp.attach(4471);
    transport.fireEvent(4471, "Runtime.consoleAPICalled", { type: "log" });
    expect(seen).toEqual([{ tabId: 4471, method: "Runtime.consoleAPICalled" }]);
  });

  it("holds Chrome listeners only while something is attached", async () => {
    const cdp = controller();
    expect(transport.detachListeners).toBe(0);
    await cdp.attach(4471);
    expect(transport.detachListeners).toBe(1);
    expect(transport.eventListeners).toBe(1);
    await cdp.detach(4471);
    expect(transport.detachListeners).toBe(0);
    expect(transport.eventListeners).toBe(0);
  });

  it("swallows a detach for a tab that is already gone", async () => {
    const cdp = controller();
    await cdp.attach(4471);
    transport.failDetachWith.set(4471, "Debugger is not attached to the tab with id: 4471");
    await expect(cdp.detach(4471)).resolves.toBe(true);
    expect(cdp.isAttached(4471)).toBe(false);
  });

  it("detaches everything it holds in one call", async () => {
    const cdp = controller();
    await cdp.attach(1);
    await cdp.attach(2);
    await cdp.attach(3);
    expect(await cdp.detachAll()).toBe(3);
    expect(cdp.count()).toBe(0);
  });

  it("sends a command and gives back what the tab answered", async () => {
    transport.sendHandler = async () => ({ result: { value: "Sign in" } });
    const cdp = controller();
    await cdp.attach(4471);
    const out = await cdp.send<{ result: { value: string } }>(4471, "Runtime.evaluate", {
      expression: "document.title",
    });
    expect(out.result.value).toBe("Sign in");
  });

  it("turns a send against a closed tab into tab_closed", async () => {
    transport.sendHandler = async () => {
      throw new Error("No target with given id found: 4471");
    };
    const cdp = controller();
    await cdp.attach(4471);
    await expect(cdp.send(4471, "Page.reload")).rejects.toMatchObject({ code: "tab_closed" });
  });

  it("refuses to send on a tab it does not hold", async () => {
    const cdp = controller();
    await expect(cdp.send(4471, "Page.reload")).rejects.toMatchObject({ code: "attach_failed" });
  });

  it("adopts the attachments Chrome retained across a worker restart", async () => {
    // Two targets Chrome reports as attached: one of ours, one DevTools.
    transport.retained.add(4471);
    transport.foreign.add(8000);
    const cdp = controller();
    const adopted = await cdp.adoptRetained();
    expect(adopted).toEqual([4471]);
    expect(cdp.isAttached(4471)).toBe(true);
    expect(cdp.isAttached(8000)).toBe(false);
  });
});
