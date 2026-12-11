// Frame validation. Every frame type the protocol defines, plus the
// malformed inputs a long-lived connection eventually produces.
//
// The rule under test throughout: a bad frame is DROPPED, never thrown. An
// exception here would tear down a stream that is otherwise healthy, and
// would do it inside a read loop with no caller to catch it.

import { describe, expect, it } from "vitest";
import { parseFrame } from "../src/frames.js";
import type { SSEEvent } from "../src/sse.js";

function raw(event: string, data: unknown): SSEEvent {
  return { event, data: typeof data === "string" ? data : JSON.stringify(data), id: "" };
}

describe("parseFrame, one case per frame type", () => {
  it("reads a ready frame", () => {
    const outcome = parseFrame(
      raw("ready", {
        v: 1,
        seq: 1,
        browserId: "b_abc",
        serverTime: 1758380000000,
        serverVersion: "0.1.0",
        heartbeatMs: 15000,
        stopEpoch: 7,
        replayCount: 2,
        enrolmentExpiresAt: 1760972000000,
      }),
    );
    expect(outcome).toEqual({
      kind: "frame",
      frame: {
        event: "ready",
        data: {
          v: 1,
          seq: 1,
          browserId: "b_abc",
          serverTime: 1758380000000,
          serverVersion: "0.1.0",
          heartbeatMs: 15000,
          stopEpoch: 7,
          replayCount: 2,
          enrolmentExpiresAt: 1760972000000,
        },
      },
    });
  });

  it("reads a heartbeat frame", () => {
    const outcome = parseFrame(raw("heartbeat", { v: 1, seq: 42, serverTime: 5, queueDepth: 3 }));
    expect(outcome.kind).toBe("frame");
    if (outcome.kind === "frame" && outcome.frame.event === "heartbeat") {
      expect(outcome.frame.data.queueDepth).toBe(3);
    }
  });

  it("reads an action frame and keeps params unparsed", () => {
    const outcome = parseFrame(
      raw("action", {
        v: 1,
        seq: 43,
        actionId: "a_1",
        sessionId: "s_1",
        type: "input.click",
        params: { selector: "#submit" },
        tab: "t_4k2p9xqa",
        createdAt: 1000,
        timeoutMs: 60000,
        expiresAt: 91000,
        lane: "serial",
        replay: false,
        agentLabel: "wizard@devvm",
      }),
    );
    expect(outcome.kind).toBe("frame");
    if (outcome.kind === "frame" && outcome.frame.event === "action") {
      expect(outcome.frame.data.type).toBe("input.click");
      expect(outcome.frame.data.params).toEqual({ selector: "#submit" });
      expect(outcome.frame.data.tab).toBe("t_4k2p9xqa");
      expect(outcome.frame.data.agentLabel).toBe("wizard@devvm");
    }
  });

  it("reads a cancel frame", () => {
    const outcome = parseFrame(raw("cancel", { v: 1, seq: 44, actionId: "a_1", reason: "expired" }));
    expect(outcome).toMatchObject({
      kind: "frame",
      frame: { event: "cancel", data: { actionId: "a_1", reason: "expired" } },
    });
  });

  it("reads a control frame", () => {
    const outcome = parseFrame(raw("control", { v: 1, seq: 45, op: "stop", stopEpoch: 8 }));
    expect(outcome).toMatchObject({
      kind: "frame",
      frame: { event: "control", data: { op: "stop", stopEpoch: 8 } },
    });
  });

  it("reads a settings frame and fills a missing field from the default", () => {
    const outcome = parseFrame(
      raw("settings", {
        v: 1,
        seq: 2,
        settings: { cursorOverlay: false, groupColor: "pink" },
        label: "wizard-mbp Chrome",
        version: 12,
      }),
    );
    expect(outcome.kind).toBe("frame");
    if (outcome.kind === "frame" && outcome.frame.event === "settings") {
      expect(outcome.frame.data.settings.cursorOverlay).toBe(false);
      expect(outcome.frame.data.settings.groupColor).toBe("pink");
      expect(outcome.frame.data.settings.idleDetachMs).toBe(600000);
      expect(outcome.frame.data.version).toBe(12);
    }
  });

  it("reads an error frame", () => {
    const outcome = parseFrame(
      raw("error", { v: 1, seq: 46, code: "store_unavailable", message: "redis is down" }),
    );
    expect(outcome).toMatchObject({
      kind: "frame",
      frame: { event: "error", data: { code: "store_unavailable" } },
    });
  });
});

describe("parseFrame drops malformed input rather than throwing", () => {
  const cases: Array<[string, SSEEvent]> = [
    ["an unknown event name", raw("whatever", { v: 1 })],
    ["an unnamed message event, which the protocol never sends", raw("message", { v: 1 })],
    ["data that is not JSON", { event: "ready", data: "{not json", id: "" }],
    ["data that is an array", raw("ready", [1, 2, 3])],
    ["data that is a bare number", raw("ready", 7)],
    ["data that is null", raw("ready", null)],
    ["a frame with no v", raw("ready", { seq: 1, browserId: "b_1" })],
    ["a v that is not a number", raw("ready", { v: "1", browserId: "b_1" })],
    ["a ready frame with no browserId", raw("ready", { v: 1, seq: 1 })],
    ["an action with no actionId", raw("action", { v: 1, type: "nav.url", sessionId: "s_1" })],
    ["an action with no type", raw("action", { v: 1, actionId: "a_1", sessionId: "s_1" })],
    ["an action with no sessionId", raw("action", { v: 1, actionId: "a_1", type: "nav.url" })],
    ["a cancel with no actionId", raw("cancel", { v: 1, reason: "expired" })],
    ["a control with no op", raw("control", { v: 1, seq: 1 })],
    ["a control naming an op we do not know", raw("control", { v: 1, op: "selfDestruct" })],
    ["a settings frame with no version", raw("settings", { v: 1, settings: {} })],
    ["an error frame with no code", raw("error", { v: 1, message: "something" })],
  ];

  for (const [name, event] of cases) {
    it(`drops ${name}`, () => {
      const outcome = parseFrame(event);
      expect(outcome.kind).toBe("ignored");
    });
  }

  it("never throws, whatever it is handed", () => {
    const nasty: SSEEvent[] = [
      { event: "", data: "", id: "" },
      { event: "action", data: "null", id: "" },
      { event: "action", data: '{"v":1,"actionId":{},"type":[]}', id: "" },
      { event: "settings", data: '{"v":1,"version":3,"settings":"not an object"}', id: "" },
    ];
    for (const event of nasty) {
      expect(() => parseFrame(event)).not.toThrow();
    }
  });
});

describe("parseFrame, the rules that are not simple validation", () => {
  it("reports a protocol version it does not know instead of guessing", () => {
    const outcome = parseFrame(raw("action", { v: 2, actionId: "a_1", type: "nav.url" }));
    expect(outcome).toEqual({ kind: "mismatch", version: 2 });
  });

  it("names an action type it cannot run, so the caller can answer the agent", () => {
    const outcome = parseFrame(
      raw("action", {
        v: 1,
        actionId: "a_1",
        sessionId: "s_1",
        type: "screencast.start",
        createdAt: 1,
        timeoutMs: 1000,
        expiresAt: 2,
      }),
    );
    expect(outcome).toEqual({
      kind: "unsupportedAction",
      actionId: "a_1",
      type: "screencast.start",
    });
  });

  it("treats read.eval as unsupported, because 0.2.0 removed it", () => {
    // The Chrome Web Store forbids running code that is not in the package,
    // and read.eval ran whatever JavaScript the agent sent.
    const outcome = parseFrame(
      raw("action", {
        v: 1,
        actionId: "a_2",
        sessionId: "s_1",
        type: "read.eval",
        createdAt: 1,
        timeoutMs: 1000,
        expiresAt: 2,
      }),
    );
    expect(outcome).toEqual({ kind: "unsupportedAction", actionId: "a_2", type: "read.eval" });
  });

  it("falls back to the serial lane when the server names one it does not know", () => {
    const outcome = parseFrame(
      raw("action", {
        v: 1,
        actionId: "a_1",
        sessionId: "s_1",
        type: "input.click",
        lane: "turbo",
        createdAt: 1,
        timeoutMs: 1000,
        expiresAt: 2,
      }),
    );
    expect(outcome.kind).toBe("frame");
    if (outcome.kind === "frame" && outcome.frame.event === "action") {
      expect(outcome.frame.data.lane).toBe("serial");
    }
  });

  it("still cancels when the reason is unreadable, rather than dropping the frame", () => {
    const outcome = parseFrame(raw("cancel", { v: 1, actionId: "a_1", reason: "because" }));
    expect(outcome).toMatchObject({
      kind: "frame",
      frame: { event: "cancel", data: { actionId: "a_1", reason: "cancelled" } },
    });
  });

  it("leaves an absent optional field absent rather than writing undefined", () => {
    const outcome = parseFrame(
      raw("action", {
        v: 1,
        actionId: "a_1",
        sessionId: "s_1",
        type: "ctl.ping",
        createdAt: 1,
        timeoutMs: 1000,
        expiresAt: 2,
        lane: "offQueue",
      }),
    );
    if (outcome.kind !== "frame" || outcome.frame.event !== "action") {
      throw new Error("expected an action frame");
    }
    expect("tab" in outcome.frame.data).toBe(false);
    expect("params" in outcome.frame.data).toBe(false);
    expect("agentLabel" in outcome.frame.data).toBe(false);
  });
});
