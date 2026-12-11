// The capture store on its own: what it keeps, what it drops, and what it
// does with the shapes Chrome actually sends.

import { beforeEach, describe, expect, it } from "vitest";
import { CONSOLE_RING, CaptureStore, NETWORK_RING, levelOf, renderArgs } from "../src/capture.js";
import { ManualClock } from "./harness.js";

describe("the capture store", () => {
  let clock: ManualClock;
  let store: CaptureStore;

  beforeEach(() => {
    clock = new ManualClock();
    store = new CaptureStore({ clock });
  });

  it("keeps the console ring bounded, oldest first", () => {
    for (let i = 0; i < CONSOLE_RING + 20; i++) {
      store.handle(1, "Runtime.consoleAPICalled", {
        type: "log",
        timestamp: 1000 + i,
        args: [{ type: "string", value: `line ${i}` }],
      });
    }
    const captured = store.forTab(1).console;
    expect(captured).toHaveLength(CONSOLE_RING);
    expect(captured[0]?.text).toBe("line 20");
  });

  it("keeps the request ring bounded too", () => {
    for (let i = 0; i < NETWORK_RING + 5; i++) {
      store.handle(1, "Network.requestWillBeSent", {
        requestId: `r${i}`,
        request: { url: `https://example.com/${i}`, method: "GET", headers: {} },
        type: "XHR",
        timestamp: i,
      });
    }
    expect(store.forTab(1).requests).toHaveLength(NETWORK_RING);
    // The evicted ones are gone from the index as well, so a late response
    // for one of them does not resurrect it.
    expect(store.forTab(1).request("r0")).toBeUndefined();
  });

  it("falls back to the clock when the event carries no timestamp", () => {
    store.handle(1, "Runtime.consoleAPICalled", { type: "log", args: [] });
    expect(store.forTab(1).console[0]?.at).toBe(clock.now());
  });

  it("records a failed request with what chrome said", () => {
    store.handle(1, "Network.requestWillBeSent", {
      requestId: "r1",
      request: { url: "https://example.com/x", method: "GET", headers: {} },
      type: "XHR",
      timestamp: 10,
    });
    store.handle(1, "Network.loadingFailed", {
      requestId: "r1",
      errorText: "net::ERR_NAME_NOT_RESOLVED",
      timestamp: 10.5,
    });
    const entry = store.forTab(1).request("r1");
    expect(entry?.failed).toBe("net::ERR_NAME_NOT_RESOLVED");
    expect(entry?.ms).toBe(500);
  });

  it("numbers requests per tab from one", () => {
    for (const tabId of [1, 2]) {
      store.handle(tabId, "Network.requestWillBeSent", {
        requestId: "r1",
        request: { url: "https://example.com/", method: "GET", headers: {} },
        type: "Document",
        timestamp: 1,
      });
    }
    expect(store.forTab(1).requests[0]?.id).toBe(1);
    expect(store.forTab(2).requests[0]?.id).toBe(1);
  });

  it("clears a dialog when it closes on its own", () => {
    store.handle(1, "Page.javascriptDialogOpening", { type: "alert", message: "hi" });
    expect(store.forTab(1).dialog?.message).toBe("hi");
    store.handle(1, "Page.javascriptDialogClosed", { result: true });
    expect(store.forTab(1).dialog).toBeUndefined();
  });

  it("starts over on a reset and forgets a tab entirely on a detach", () => {
    store.handle(1, "Runtime.consoleAPICalled", { type: "log", args: [] });
    store.reset(1);
    expect(store.forTab(1).console).toHaveLength(0);
    store.forget(1);
    expect(store.has(1)).toBe(false);
  });

  it("ignores an event whose params are not an object", () => {
    store.handle(1, "Runtime.consoleAPICalled", "nonsense");
    expect(store.has(1)).toBe(false);
  });

  it("ignores a response for a request it never saw start", () => {
    store.handle(1, "Network.responseReceived", { requestId: "ghost", response: { status: 200 } });
    expect(store.forTab(1).requests).toHaveLength(0);
  });
});

describe("reading what the console said", () => {
  it("maps chrome's level names onto the five the protocol has", () => {
    expect(levelOf("warning")).toBe("warn");
    expect(levelOf("assert")).toBe("error");
    expect(levelOf("trace")).toBe("debug");
    expect(levelOf("table")).toBe("log");
  });

  it("renders primitives, objects and functions as one line", () => {
    expect(renderArgs([{ type: "string", value: "hello" }, { type: "number", value: 42 }])).toBe(
      "hello 42",
    );
    expect(renderArgs([{ type: "object", description: "Error: boom" }])).toBe("Error: boom");
    expect(renderArgs([{ type: "object", subtype: "null" }])).toBe("[object null]");
    expect(renderArgs([{ type: "object", value: { a: 1 } }])).toBe('{"a":1}');
  });

  it("answers with nothing for a console call with no arguments", () => {
    expect(renderArgs(undefined)).toBe("");
    expect(renderArgs([])).toBe("");
  });
});
