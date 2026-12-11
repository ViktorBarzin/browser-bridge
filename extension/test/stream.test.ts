// The transport. Everything here runs on a manual clock and a fake stream,
// so the 45 second dead-stream deadline and the 30 second backoff cap are
// tested in milliseconds of wall time.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StreamClient, backoffDelay, type HaltReason, type StreamState } from "../src/stream.js";
import type { ServerFrame } from "../src/protocol.js";
import {
  FakeStreamServer,
  ManualClock,
  flush,
  installChrome,
  quiet,
  uninstallChrome,
} from "./harness.js";

const CREDENTIAL = { browserId: "b_abc", browserKey: "k".repeat(43) };

interface Rig {
  clock: ManualClock;
  server: FakeStreamServer;
  client: StreamClient;
  frames: ServerFrame[];
  dropped: string[];
  states: Array<[StreamState, HaltReason | undefined]>;
  touches: () => number;
}

function rig(random = () => 0.5, requireErrorEnvelope = false): Rig {
  const clock = new ManualClock();
  const server = new FakeStreamServer();
  const frames: ServerFrame[] = [];
  const dropped: string[] = [];
  const states: Array<[StreamState, HaltReason | undefined]> = [];
  let touches = 0;

  const client = new StreamClient(
    {
      url: "https://browser-bridge.example/v1/stream",
      credential: CREDENTIAL,
      extensionVersion: "0.1.0",
      requireErrorEnvelope,
    },
    {
      onFrame: (frame) => void frames.push(frame),
      onDropped: (outcome) => void dropped.push(outcome.kind),
      onStateChange: (state, halt) => void states.push([state, halt]),
    },
    {
      clock,
      fetchImpl: server.fetch,
      touchAlive: () => {
        touches += 1;
      },
      random,
    },
  );
  return { clock, server, client, frames, dropped, states, touches: () => touches };
}

describe("backoffDelay", () => {
  it("doubles to the cap: 1s, 2s, 4s, 8s, 16s, 30s, 30s", () => {
    const full = (attempt: number) => backoffDelay(attempt, () => 1);
    expect([0, 1, 2, 3, 4, 5, 6, 10].map(full)).toEqual([
      1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000,
    ]);
  });

  it("applies full jitter, so the delay is anywhere from zero to the cap", () => {
    expect(backoffDelay(3, () => 0)).toBe(0);
    expect(backoffDelay(3, () => 0.5)).toBe(4000);
    expect(backoffDelay(3, () => 0.999)).toBe(7992);
  });

  it("treats a negative attempt as the first one rather than dividing the base", () => {
    expect(backoffDelay(-5, () => 1)).toBe(1000);
  });
});

describe("StreamClient", () => {
  beforeEach(() => {
    installChrome();
    quiet();
  });
  afterEach(() => {
    uninstallChrome();
    vi.restoreAllMocks();
  });

  it("sends the credential in headers, never in the query string", async () => {
    const r = rig();
    r.client.start();
    await flush();

    const conn = r.server.latest();
    expect(conn.url).toBe("https://browser-bridge.example/v1/stream");
    expect(conn.url).not.toContain("browserKey");
    expect(conn.headers.get("X-BB-Browser")).toBe("b_abc");
    expect(conn.headers.get("X-BB-Key")).toBe("k".repeat(43));
    expect(conn.headers.get("X-BB-Extension-Version")).toBe("0.1.0");
    expect(conn.headers.get("Accept")).toBe("text/event-stream");
    r.client.stop("stopped");
  });

  it("hands every frame type upward, in arrival order", async () => {
    const r = rig();
    r.client.start();
    await flush();
    const conn = r.server.latest();

    conn.send("ready", { v: 1, seq: 1, browserId: "b_abc", stopEpoch: 0, replayCount: 0 });
    conn.send("settings", { v: 1, seq: 2, settings: {}, version: 3 });
    conn.send("action", {
      v: 1,
      seq: 3,
      actionId: "a_1",
      sessionId: "s_1",
      type: "ctl.ping",
      createdAt: 1,
      timeoutMs: 1000,
      expiresAt: 31001,
      lane: "offQueue",
    });
    conn.send("heartbeat", { v: 1, seq: 4, serverTime: 5, queueDepth: 0 });
    await flush();

    expect(r.frames.map((f) => f.event)).toEqual(["ready", "settings", "action", "heartbeat"]);
    r.client.stop("stopped");
  });

  // Survival mechanism 2. There is no result to assert, only the call.
  it("fires the keepalive on every received chunk, including a partial frame", async () => {
    const r = rig();
    r.client.start();
    await flush();
    const conn = r.server.latest();

    expect(r.touches()).toBe(0);

    conn.write("event: hear");
    await flush();
    expect(r.touches()).toBe(1);
    expect(r.frames).toHaveLength(0);

    conn.write('tbeat\ndata: {"v":1,"seq":1}\n\n');
    await flush();
    expect(r.touches()).toBe(2);
    expect(r.frames).toHaveLength(1);

    // A chunk carrying only a comment still counts: bytes arrived, and bytes
    // are exactly what does not reset Chrome's idle timer.
    conn.write(": ping\n\n");
    await flush();
    expect(r.touches()).toBe(3);

    r.client.stop("stopped");
  });

  it("drops a malformed frame and keeps the stream open", async () => {
    const r = rig();
    r.client.start();
    await flush();
    const conn = r.server.latest();

    conn.write("event: ready\ndata: {not json\n\n");
    conn.send("heartbeat", { v: 1, seq: 2, serverTime: 1, queueDepth: 0 });
    await flush();

    expect(r.dropped).toEqual(["ignored"]);
    expect(r.frames.map((f) => f.event)).toEqual(["heartbeat"]);
    expect(r.client.currentState()).toBe("open");
    r.client.stop("stopped");
  });

  it("reconnects with backoff after the server closes the stream", async () => {
    const r = rig(() => 1);
    r.client.start();
    await flush();
    expect(r.server.connections).toHaveLength(1);

    r.server.latest().close();
    await flush();
    expect(r.client.currentState()).toBe("backoff");

    r.clock.advance(1000);
    await flush();
    expect(r.server.connections).toHaveLength(2);

    r.server.latest().close();
    await flush();
    r.clock.advance(1999);
    await flush();
    expect(r.server.connections).toHaveLength(2);
    r.clock.advance(1);
    await flush();
    expect(r.server.connections).toHaveLength(3);

    r.client.stop("stopped");
  });

  it("resets the backoff after the stream has stayed open for ten seconds", async () => {
    const r = rig(() => 1);
    r.client.start();
    await flush();

    // Two quick failures, so the next delay would be 4 s.
    r.server.latest().close();
    await flush();
    r.clock.advance(1000);
    await flush();
    r.server.latest().close();
    await flush();
    r.clock.advance(2000);
    await flush();
    expect(r.server.connections).toHaveLength(3);

    // This one stays up past the reset window.
    r.clock.advance(10000);
    await flush();
    r.server.latest().close();
    await flush();
    r.clock.advance(1000);
    await flush();
    expect(r.server.connections).toHaveLength(4);

    r.client.stop("stopped");
  });

  it("gives up on a stream that sends nothing for 45 seconds", async () => {
    const r = rig(() => 0);
    r.client.start();
    await flush();
    const first = r.server.latest();
    first.send("ready", { v: 1, seq: 1, browserId: "b_abc" });
    await flush();

    r.clock.advance(44999);
    await flush();
    expect(first.closed).toBe(false);

    r.clock.advance(1);
    await flush();
    expect(first.closed).toBe(true);

    // And it comes back.
    r.clock.advance(1);
    await flush();
    expect(r.server.connections.length).toBeGreaterThan(1);
    r.client.stop("stopped");
  });

  it("does not give up while heartbeats keep arriving", async () => {
    const r = rig();
    r.client.start();
    await flush();
    const conn = r.server.latest();

    for (let i = 0; i < 6; i++) {
      r.clock.advance(15000);
      conn.send("heartbeat", { v: 1, seq: i, serverTime: r.clock.now(), queueDepth: 0 });
      await flush();
    }
    expect(conn.closed).toBe(false);
    expect(r.server.connections).toHaveLength(1);
    r.client.stop("stopped");
  });

  it("sends the last event id back on the next connection", async () => {
    const r = rig(() => 0);
    r.client.start();
    await flush();
    const conn = r.server.latest();
    conn.send("ready", { v: 1, seq: 1, browserId: "b_abc" }, "4.118");
    await flush();
    expect(r.client.lastEventId()).toBe("4.118");

    conn.close();
    await flush();
    r.clock.advance(1);
    await flush();

    expect(r.server.latest().headers.get("Last-Event-ID")).toBe("4.118");
    r.client.stop("stopped");
  });

  describe("halts, which never reconnect on their own", () => {
    const refusals: Array<[string, number, string, HaltReason]> = [
      ["a revoked enrolment", 403, "revoked", "revoked"],
      ["an unknown browser", 404, "no_browser", "noBrowser"],
      ["a rejected key", 401, "bad_credential", "credentialRejected"],
    ];

    for (const [name, status, code, expected] of refusals) {
      it(`halts on ${name}`, async () => {
        const r = rig();
        r.server.refuseNext(status, { error: { code, message: "no" } });
        r.client.start();
        await r.client.finished();
        expect(r.client.currentState()).toBe("halted");
        expect(r.client.haltReason()).toBe(expected);
        r.clock.advance(60000);
        await flush();
        expect(r.server.connections).toHaveLength(1);
      });
    }

    // Our own server, and every credential stored before servers were per
    // credential: a bare status still halts, as it always has.
    for (const status of [401, 403, 404]) {
      it(`halts on a bare ${status} from the default server`, async () => {
        const r = rig();
        r.server.refuseNext(status, "<html>no</html>");
        r.client.start();
        await r.client.finished();
        expect(r.client.currentState()).toBe("halted");
      });
    }

    describe("on a server that is not ours", () => {
      for (const [name, status, code, expected] of [
        ...refusals,
        ["a missing credential", 401, "no_credential", "credentialRejected"],
      ] as Array<[string, number, string, HaltReason]>) {
        it(`still halts on ${name}, because the body says so in the protocol's words`, async () => {
          const r = rig(() => 0.5, true);
          r.server.refuseNext(status, { error: { code, message: "no" } });
          r.client.start();
          await r.client.finished();
          expect(r.client.haltReason()).toBe(expected);
        });
      }

      // A reverse proxy's sign-in page, or a link pasted with the wrong path,
      // answers 401, 403 or 404 with no protocol envelope. Halting on that
      // would drop a working credential over a proxy's bad minute.
      const transient: Array<[string, number, unknown]> = [
        ["a proxy's 401 sign-in page", 401, "<html>sign in</html>"],
        ["a proxy's 403", 403, "<html>forbidden</html>"],
        ["a wrong path's 404", 404, "<html>not found</html>"],
        ["a 404 with JSON that is not the envelope", 404, { message: "no route" }],
        ["a 403 whose code means something else", 403, { error: { code: "forbidden", message: "no" } }],
        ["a 401 whose error is not an object", 401, { error: "bad_credential" }],
      ];
      for (const [name, status, body] of transient) {
        it(`retries ${name} with backoff`, async () => {
          const r = rig(() => 0, true);
          r.server.refuseNext(status, body);
          r.client.start();
          await flush();
          r.clock.advance(1);
          await flush();
          expect(r.server.connections).toHaveLength(2);
          expect(r.client.haltReason()).toBeUndefined();
          r.client.stop("stopped");
        });
      }
    });

    it("retries a 503, because Redis being down is not a reason to stay down", async () => {
      const r = rig(() => 0);
      r.server.refuseNext(503, { error: { code: "store_unavailable", message: "down" } });
      r.client.start();
      await flush();
      r.clock.advance(1);
      await flush();
      expect(r.server.connections).toHaveLength(2);
      expect(r.client.haltReason()).toBeUndefined();
      r.client.stop("stopped");
    });

    it("halts on a control stop and stays halted", async () => {
      const r = rig();
      r.client.start();
      await flush();
      r.server.latest().send("control", { v: 1, seq: 1, op: "stop", stopEpoch: 8 });
      await r.client.finished();

      expect(r.client.haltReason()).toBe("stopped");
      // The frame still reaches the spine, which owns the rest of the
      // teardown, but the transport has already stopped reading.
      expect(r.frames.map((f) => f.event)).toEqual(["control"]);
      r.clock.advance(120000);
      await flush();
      expect(r.server.connections).toHaveLength(1);
    });

    it("halts on superseded, because two live streams double-deliver everything", async () => {
      const r = rig();
      r.client.start();
      await flush();
      r.server.latest().send("control", { v: 1, seq: 1, op: "superseded" });
      await r.client.finished();
      expect(r.client.haltReason()).toBe("superseded");
    });

    it("halts on a protocol version it does not know", async () => {
      const r = rig();
      r.client.start();
      await flush();
      r.server.latest().send("ready", { v: 2, seq: 1, browserId: "b_abc" });
      await r.client.finished();
      expect(r.client.haltReason()).toBe("protocolMismatch");
      expect(r.dropped).toEqual(["mismatch"]);
    });

    it("comes back when a human resumes", async () => {
      const r = rig(() => 0);
      r.client.start();
      await flush();
      r.client.stop("stopped");
      await r.client.finished();
      expect(r.client.currentState()).toBe("halted");

      r.client.resume();
      await flush();
      expect(r.client.haltReason()).toBeUndefined();
      expect(r.server.connections).toHaveLength(2);
      r.client.stop("stopped");
    });
  });

  it("reconnects at once when asked, with no backoff", async () => {
    const r = rig(() => 1);
    r.client.start();
    await flush();
    expect(r.server.connections).toHaveLength(1);

    r.client.reconnectNow();
    await flush();
    r.clock.advance(1000);
    await flush();
    expect(r.server.connections).toHaveLength(2);
    r.client.stop("stopped");
  });
});
