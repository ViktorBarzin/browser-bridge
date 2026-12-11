// The spine, driven end to end against the fake chrome and a fake server.
//
// These are the tests that would catch a regression in the parts nobody
// exercises by hand: a kill switch the wake alarm quietly undoes, a stop
// issued while a laptop was shut that evaporates when it wakes, a soft reset
// that reconnects before releasing the browser.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SERVER_URL, STORAGE_KEYS } from "../src/config.js";
import { Spine, type SpineDeps } from "../src/spine.js";
import type { ActionFrame, CancelReason, Settings } from "../src/protocol.js";
import type { ActionSink, ClearReason, QueueSnapshot } from "../src/sink.js";
import {
  FakeStreamServer,
  ManualClock,
  flush,
  installChrome,
  quiet,
  uninstallChrome,
  type FakeChrome,
} from "./harness.js";

const NOW = 1_700_000_000_000;
const SERVER = "https://bb.test";
const CREDENTIAL = {
  browserId: "b_abc",
  browserKey: "k".repeat(43),
  expiresAt: NOW + 2592000000,
  storedAt: NOW,
};

/** A sink that records what it was asked to do and runs nothing. */
class RecordingSink implements ActionSink {
  readonly submitted: ActionFrame[] = [];
  readonly cancelled: Array<[string, CancelReason]> = [];
  readonly cleared: ClearReason[] = [];
  detaches = 0;
  settings: Settings | undefined;
  private depth = 0;
  private attached = 0;

  submit(frame: ActionFrame): void {
    this.submitted.push(frame);
  }
  cancel(actionId: string, reason: CancelReason): void {
    this.cancelled.push([actionId, reason]);
  }
  applySettings(settings: Settings): void {
    this.settings = settings;
  }
  async clear(reason: ClearReason): Promise<void> {
    this.cleared.push(reason);
    this.depth = 0;
  }
  async detachAll(): Promise<void> {
    this.detaches += 1;
    this.attached = 0;
  }
  snapshot(): QueueSnapshot {
    return { queueDepth: this.depth, offQueueCount: 0, attachedTabs: this.attached };
  }
  setBusy(depth: number, attached: number): void {
    this.depth = depth;
    this.attached = attached;
  }
}

interface Rig {
  clock: ManualClock;
  server: FakeStreamServer;
  spine: Spine;
  sink: RecordingSink;
  chrome: FakeChrome;
  opened: string[];
  badges: string[];
  reloads: () => number;
}

function rig(
  seed: Record<string, unknown> = {},
  extensionId = "hleocpbgnegeofflmfijfanenkmcndai",
): Rig {
  const chrome = installChrome({ [STORAGE_KEYS.server]: SERVER, ...seed });
  const clock = new ManualClock(NOW);
  const server = new FakeStreamServer();
  const opened: string[] = [];
  const badges: string[] = [];
  let reloads = 0;

  const deps: SpineDeps = {
    clock,
    fetchImpl: server.fetch,
    random: () => 0,
    openTab: async (url) => void opened.push(url),
    extensionId: () => extensionId,
    pageUrl: (path) => `chrome-extension://${extensionId}/${path}`,
    version: () => "0.1.0",
    setBadge: async (text) => void badges.push(text),
    reload: () => {
      reloads += 1;
    },
  };
  const spine = new Spine(deps);
  const sink = new RecordingSink();
  spine.useSink(sink);
  return { clock, server, spine, sink, chrome, opened, badges, reloads: () => reloads };
}

/**
 * A raw action frame as it goes down the wire. The overrides are loose on
 * purpose: several tests send a field the typed frame does not allow, which
 * is exactly what a newer server would do.
 */
function actionFrame(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1,
    seq: 3,
    actionId: "a_1",
    sessionId: "s_1",
    type: "input.click",
    params: { selector: "#go" },
    tab: "t_4k2p9xqa",
    createdAt: NOW,
    timeoutMs: 60000,
    expiresAt: NOW + 90000,
    lane: "serial",
    replay: false,
    ...overrides,
  };
}

beforeEach(() => {
  quiet();
});
afterEach(() => {
  uninstallChrome();
  vi.restoreAllMocks();
});

describe("activation", () => {
  // Only onInstalled with reason "install" may open a tab on its own. An
  // activation with no credential used to open the enrolment page too,
  // throttled to one every ten minutes, so an unlinked browser grew a new
  // tab six times an hour forever. Viktor, 2026-09-27: open it on initial
  // install only. The amber "!" badge and the popup's Connect button carry
  // it from there.
  it("paints the unlinked badge and opens nothing when there is no credential", async () => {
    const r = rig();
    await r.spine.activate();
    await flush();

    expect(r.opened).toHaveLength(0);
    expect(r.badges).toContain("!");
    expect(r.server.connections).toHaveLength(0);
    // Survival mechanism 3 goes up even with nothing to connect to.
    expect(r.chrome.alarms.create).toHaveBeenCalled();
  });

  it("never opens a tab on its own however long it stays unlinked", async () => {
    // Three hours of 30 second wakes. The old reopen window would have
    // opened eighteen tabs here.
    const r = rig();
    await r.spine.activate();
    for (let i = 0; i < 360; i++) {
      r.clock.advance(30_000);
      await r.spine.onWake();
    }
    await flush();
    expect(r.opened).toHaveLength(0);
  });

  it("connects with the stored credential", async () => {
    const r = rig({ [STORAGE_KEYS.credential]: CREDENTIAL });
    await r.spine.activate();
    await flush();

    expect(r.server.connections).toHaveLength(1);
    const conn = r.server.latest();
    expect(conn.url).toBe(`${SERVER}/v1/stream`);
    expect(conn.headers.get("X-BB-Browser")).toBe("b_abc");
    expect(r.spine.status().enrolled).toBe(true);
  });

  it("does not connect while the kill switch is on", async () => {
    const r = rig({
      [STORAGE_KEYS.credential]: CREDENTIAL,
      [STORAGE_KEYS.stop]: { stopped: true, epoch: 3, at: NOW - 1000 },
    });
    await r.spine.activate();
    await flush();

    expect(r.server.connections).toHaveLength(0);
    expect(r.badges).toContain("STOP");
  });

  it("is safe to call twice at once", async () => {
    const r = rig({ [STORAGE_KEYS.credential]: CREDENTIAL });
    await Promise.all([r.spine.activate(), r.spine.activate()]);
    await flush();
    expect(r.server.connections).toHaveLength(1);
  });
});

describe("frames", () => {
  it("applies settings once and ignores a replayed frame with an older version", async () => {
    const r = rig({ [STORAGE_KEYS.credential]: CREDENTIAL });
    await r.spine.activate();
    await flush();
    const conn = r.server.latest();

    conn.send("settings", { v: 1, seq: 2, settings: { groupColor: "pink" }, version: 12 });
    await flush();
    expect(r.sink.settings?.groupColor).toBe("pink");

    conn.send("settings", { v: 1, seq: 9, settings: { groupColor: "blue" }, version: 11 });
    await flush();
    expect(r.sink.settings?.groupColor).toBe("pink");

    conn.send("settings", { v: 1, seq: 10, settings: { groupColor: "blue" }, version: 13 });
    await flush();
    expect(r.sink.settings?.groupColor).toBe("blue");
  });

  it("hands an action to the sink and drops the five second resend", async () => {
    const r = rig({ [STORAGE_KEYS.credential]: CREDENTIAL });
    await r.spine.activate();
    await flush();
    const conn = r.server.latest();

    conn.send("action", actionFrame());
    await flush();
    expect(r.sink.submitted).toHaveLength(1);
    expect(r.sink.submitted[0]?.tab).toBe("t_4k2p9xqa");

    conn.send("action", actionFrame({ seq: 4, replay: true }));
    await flush();
    expect(r.sink.submitted).toHaveLength(1);
  });

  it("refuses an action that arrived past its zombie cutoff", async () => {
    const r = rig({ [STORAGE_KEYS.credential]: CREDENTIAL });
    await r.spine.activate();
    await flush();

    // A replay of something the server queued two minutes ago. Running it
    // now is how an extension reload turns into a navigation the human did
    // not ask for.
    r.server.latest().send(
      "action",
      actionFrame({ createdAt: NOW - 120000, expiresAt: NOW - 30000, replay: true }),
    );
    await flush();
    expect(r.sink.submitted).toHaveLength(0);
  });

  it("refuses a replayed action whose createdAt is missing, however fresh it looks", async () => {
    const r = rig({ [STORAGE_KEYS.credential]: CREDENTIAL });
    await r.spine.activate();
    await flush();

    r.server.latest().send(
      "action",
      actionFrame({ createdAt: 0, expiresAt: 0, type: "nav.open", replay: true }),
    );
    await flush();
    expect(r.sink.submitted).toHaveLength(0);
  });

  it("answers an action type it cannot run rather than letting the CLI time out", async () => {
    const r = rig({ [STORAGE_KEYS.credential]: CREDENTIAL });
    await r.spine.activate();
    await flush();

    r.server.latest().send("action", actionFrame({ actionId: "a_9", type: "screencast.start" }));
    await flush();

    const results = r.server.postsTo("/v1/results");
    expect(results).toHaveLength(1);
    expect(results[0]?.body).toMatchObject({
      actionId: "a_9",
      ok: false,
      error: { code: "internal" },
    });
    expect(results[0]?.headers.get("X-BB-Browser")).toBe("b_abc");
  });

  it("forgets a cancelled action and tells the sink", async () => {
    const r = rig({ [STORAGE_KEYS.credential]: CREDENTIAL });
    await r.spine.activate();
    await flush();
    const conn = r.server.latest();

    conn.send("action", actionFrame());
    await flush();
    conn.send("cancel", { v: 1, seq: 5, actionId: "a_1", reason: "expired" });
    await flush();

    expect(r.sink.cancelled).toEqual([["a_1", "expired"]]);
    // Forgotten, so the server changing its mind gets a real run.
    conn.send("action", actionFrame({ seq: 6 }));
    await flush();
    expect(r.sink.submitted).toHaveLength(2);
  });

  it("detaches everything on a detachAll control frame but keeps the stream", async () => {
    const r = rig({ [STORAGE_KEYS.credential]: CREDENTIAL });
    await r.spine.activate();
    await flush();

    r.server.latest().send("control", { v: 1, seq: 7, op: "detachAll" });
    await flush();

    expect(r.sink.detaches).toBe(1);
    expect(r.spine.status().streamState).toBe("open");
  });
});

describe("the kill switch", () => {
  it("tears down locally, in order, and tells the server last", async () => {
    const r = rig({ [STORAGE_KEYS.credential]: CREDENTIAL });
    await r.spine.activate();
    await flush();
    const conn = r.server.latest();

    await r.spine.localStop();
    await flush();

    expect(conn.closed).toBe(true);
    expect(r.sink.detaches).toBe(1);
    expect(r.sink.cleared).toEqual(["stopped"]);
    expect(r.chrome.store[STORAGE_KEYS.stop]).toMatchObject({ stopped: true });
    expect(r.badges).toContain("STOP");

    const feed = r.chrome.store[STORAGE_KEYS.activity] as Array<{ kind: string }>;
    expect(feed.map((entry) => entry.kind)).toContain("stop");

    // Best effort, and last.
    expect(r.server.postsTo("/v1/control/stop")).toHaveLength(1);
  });

  it("still stops when the server cannot be reached", async () => {
    const r = rig({ [STORAGE_KEYS.credential]: CREDENTIAL });
    await r.spine.activate();
    await flush();

    const failing: typeof fetch = async (input, init) => {
      if ((init?.method ?? "GET") !== "GET") {
        throw new Error("the network is the problem");
      }
      return r.server.fetch(input, init);
    };
    (r.spine as unknown as { deps: SpineDeps }).deps.fetchImpl = failing;

    await r.spine.localStop();
    await flush();
    expect(r.chrome.store[STORAGE_KEYS.stop]).toMatchObject({ stopped: true });
    expect(r.spine.status().stopped).toBe(true);
  });

  // This is the line that makes the kill switch real. Without the stopped
  // check in the watchdog, the 30 second wake alarm reconnects and the stop
  // has meant nothing.
  it("is not undone by the wake alarm", async () => {
    const r = rig({ [STORAGE_KEYS.credential]: CREDENTIAL });
    await r.spine.activate();
    await flush();
    await r.spine.localStop();
    await flush();
    const before = r.server.connections.length;

    for (let i = 0; i < 20; i++) {
      await r.spine.onWake();
      r.clock.advance(30000);
      await flush();
    }
    expect(r.server.connections).toHaveLength(before);
    expect(r.spine.status().stopped).toBe(true);
  });

  it("comes back when a human resumes, and says so in the feed", async () => {
    const r = rig({ [STORAGE_KEYS.credential]: CREDENTIAL });
    await r.spine.activate();
    await flush();
    await r.spine.localStop();
    await flush();

    await r.spine.resume();
    await flush();

    expect(r.spine.status().stopped).toBe(false);
    expect(r.server.connections.length).toBeGreaterThan(1);
    const feed = r.chrome.store[STORAGE_KEYS.activity] as Array<{ kind: string }>;
    expect(feed.map((entry) => entry.kind)).toContain("resume");
  });

  it("honours a stop that landed while the laptop was shut, before running anything", async () => {
    const r = rig({
      [STORAGE_KEYS.credential]: CREDENTIAL,
      [STORAGE_KEYS.stop]: { stopped: false, epoch: 3, at: NOW - 100000 },
    });
    await r.spine.activate();
    await flush();
    const conn = r.server.latest();

    // The server's epoch has moved on while this browser was offline, and
    // the replay follows the ready frame in the same burst.
    conn.send("ready", {
      v: 1,
      seq: 1,
      browserId: "b_abc",
      stopEpoch: 5,
      replayCount: 1,
      serverTime: NOW,
      serverVersion: "0.1.0",
      heartbeatMs: 15000,
      enrolmentExpiresAt: NOW + 2592000000,
    });
    conn.send("action", actionFrame({ seq: 2 }));
    await flush();

    expect(r.spine.status().stopped).toBe(true);
    expect(r.spine.status().stopEpoch).toBe(5);
    expect(r.sink.submitted).toHaveLength(0);
    expect(r.sink.detaches).toBe(1);
  });

  it("does not re-stop for an epoch it has already honoured", async () => {
    const r = rig({
      [STORAGE_KEYS.credential]: CREDENTIAL,
      [STORAGE_KEYS.stop]: { stopped: false, epoch: 5, at: NOW - 100000 },
    });
    await r.spine.activate();
    await flush();

    r.server.latest().send("ready", { v: 1, seq: 1, browserId: "b_abc", stopEpoch: 5 });
    await flush();

    expect(r.spine.status().stopped).toBe(false);
    expect(r.sink.detaches).toBe(0);
  });

  it("stops on a control frame from the server", async () => {
    const r = rig({ [STORAGE_KEYS.credential]: CREDENTIAL });
    await r.spine.activate();
    await flush();

    r.server.latest().send("control", { v: 1, seq: 4, op: "stop", stopEpoch: 8 });
    await flush();

    expect(r.spine.status().stopped).toBe(true);
    expect(r.sink.detaches).toBe(1);
    expect(r.sink.cleared).toEqual(["stopped"]);
  });
});

describe("the watchdog, driven by the wake alarm", () => {
  it("reconnects a stream that died while the worker was asleep", async () => {
    const r = rig({ [STORAGE_KEYS.credential]: CREDENTIAL });
    await r.spine.activate();
    await flush();
    r.server.latest().close();
    await flush();

    // The backoff timer is a timer in a worker Chrome may have killed, so
    // the alarm has to be able to bring it back on its own.
    await r.spine.onWake();
    await flush();
    r.clock.advance(1000);
    await flush();
    expect(r.server.connections.length).toBeGreaterThan(1);
  });

  it("soft resets a stream that says open but has gone quiet", async () => {
    const r = rig({ [STORAGE_KEYS.credential]: CREDENTIAL });
    await r.spine.activate();
    await flush();
    const first = r.server.latest();
    first.send("heartbeat", { v: 1, seq: 1, serverTime: NOW, queueDepth: 0 });
    await flush();
    r.sink.setBusy(2, 1);

    // The laptop suspends for two minutes. No timer fires while it is
    // asleep, so the stream's own 45 second deadline never runs and the
    // extension wakes still believing the stream is open. The alarm is the
    // only thing that notices.
    r.clock.jump(120000);
    await r.spine.onWake();
    await flush();

    expect(r.sink.cleared).toEqual(["reset"]);
    expect(r.sink.detaches).toBe(1);

    // The reconnect goes through the backoff with the attempt counter reset,
    // so it is the first delay rather than whatever the last failure left.
    r.clock.advance(1000);
    await flush();
    expect(r.server.connections.length).toBeGreaterThan(1);
  });

  // A revoke is a deliberate act in the settings page. Answering it by
  // opening an enrolment tab would undo the revoke in spirit and nag the
  // person who just did it. The credential goes, the badge says so, and the
  // popup offers Connect for whoever wants it back.
  it("drops a revoked credential and opens nothing", async () => {
    const r = rig({ [STORAGE_KEYS.credential]: CREDENTIAL });
    r.server.refuseNext(403, { error: { code: "revoked", message: "gone" } });
    await r.spine.activate();
    await flush();
    expect(r.spine.status().halt).toBe("revoked");

    await r.spine.onWake();
    await flush();

    expect(r.chrome.store[STORAGE_KEYS.credential]).toBeUndefined();
    expect(r.opened).toHaveLength(0);
    expect(r.badges[r.badges.length - 1]).toBe("!");
  });
});

describe("onInstalled", () => {
  it("opens the enrolment page once on a first install", async () => {
    const r = rig();
    await r.spine.onInstalled("install");
    await flush();
    expect(r.opened).toHaveLength(1);
    expect(r.opened[0]).toContain("/enrol?ext=");
  });

  // Every release from our own update URL fires onInstalled with "update",
  // and so does every Chrome upgrade with "chrome_update". None of them is
  // a new install, and treating them as one reopened the page on the
  // cluster browser each time a build shipped.
  it.each(["update", "chrome_update", "shared_module_update"])(
    "opens nothing on %s",
    async (reason) => {
      const r = rig();
      await r.spine.onInstalled(reason);
      await flush();
      expect(r.opened).toHaveLength(0);
      expect(r.badges).toContain("!");
    },
  );

  it("does not open the page on install when a credential survived", async () => {
    const r = rig({ [STORAGE_KEYS.credential]: CREDENTIAL });
    await r.spine.onInstalled("install");
    await flush();
    expect(r.opened).toHaveLength(0);
  });
});

describe("the popup's Connect", () => {
  // The recovery path once nothing opens on its own. Before this the popup
  // said "open the enrolment page" and offered no way to do it.
  it("opens the enrolment page when a human asks", async () => {
    const r = rig();
    await r.spine.activate();
    await r.spine.onMessage({ type: "bb/enrol" });
    await flush();
    expect(r.opened).toHaveLength(1);
    expect(r.opened[0]).toContain("/enrol?ext=");
  });
});

// Chrome downloads an update and then waits for the extension to go idle
// before swapping it in. This one never goes idle on purpose: the per-chunk
// keepalive exists to stop Chrome killing the worker. So a connected browser
// held a staged update indefinitely. Measured 2026-09-27 on the cluster
// browser: 0.1.4 staged on disk for fifteen minutes while the running worker
// stayed on 0.1.3, with nothing to apply it short of restarting Chrome.
describe("applying an update", () => {
  it("reloads straight away when nothing is running", async () => {
    const r = rig({ [STORAGE_KEYS.credential]: CREDENTIAL });
    await r.spine.activate();
    await flush();
    await r.spine.onUpdateAvailable();
    expect(r.reloads()).toBe(1);
  });

  it("waits for a running action to finish before reloading", async () => {
    // A reload kills the worker, so it must never land mid-action.
    const r = rig({ [STORAGE_KEYS.credential]: CREDENTIAL });
    await r.spine.activate();
    await flush();
    r.sink.setBusy(1, 0);
    await r.spine.onUpdateAvailable();
    expect(r.reloads()).toBe(0);

    r.sink.setBusy(0, 0);
    await r.spine.onWake();
    expect(r.reloads()).toBe(1);
  });

  it("reloads once, not on every wake after", async () => {
    const r = rig({ [STORAGE_KEYS.credential]: CREDENTIAL });
    await r.spine.activate();
    await flush();
    await r.spine.onUpdateAvailable();
    for (let i = 0; i < 5; i++) {
      r.clock.advance(30_000);
      await r.spine.onWake();
    }
    expect(r.reloads()).toBe(1);
  });

  it("never reloads when no update is pending", async () => {
    const r = rig({ [STORAGE_KEYS.credential]: CREDENTIAL });
    await r.spine.activate();
    for (let i = 0; i < 10; i++) {
      r.clock.advance(30_000);
      await r.spine.onWake();
    }
    expect(r.reloads()).toBe(0);
  });
});

describe("reporting", () => {
  it("reports queue state while busy and once on the way back to empty", async () => {
    const r = rig({ [STORAGE_KEYS.credential]: CREDENTIAL });
    await r.spine.activate();
    await flush();

    r.sink.setBusy(3, 2);
    r.clock.advance(10000);
    await flush();
    expect(r.server.postsTo("/v1/queue-state")).toHaveLength(1);
    expect(r.server.postsTo("/v1/queue-state")[0]?.body).toMatchObject({
      queueDepth: 3,
      attachedTabs: 2,
    });

    r.sink.setBusy(0, 0);
    r.clock.advance(10000);
    await flush();
    expect(r.server.postsTo("/v1/queue-state")).toHaveLength(2);

    // And then nothing, because the record's 25 second TTL clears itself.
    r.clock.advance(60000);
    await flush();
    expect(r.server.postsTo("/v1/queue-state")).toHaveLength(2);
  });

  it("mirrors activity to the server in batches", async () => {
    const r = rig({ [STORAGE_KEYS.credential]: CREDENTIAL });
    await r.spine.activate();
    await flush();

    await r.spine.localStop();
    await flush();

    const pushes = r.server.postsTo("/v1/activity");
    expect(pushes.length).toBeGreaterThanOrEqual(1);
    const body = pushes[0]?.body as { entries: Array<{ kind: string }> };
    expect(body.entries[0]?.kind).toBe("stop");
  });
});

describe("the handoff", () => {
  it("connects the moment a credential arrives from the enrolment page", async () => {
    // Starts from a first install, which is what opens the enrolment page
    // and mints the nonce the page hands back. Activation used to do that
    // too, and no longer opens anything.
    const r = rig();
    await r.spine.onInstalled("install");
    await flush();
    expect(r.server.connections).toHaveLength(0);

    const nonce = (r.chrome.store[STORAGE_KEYS.nonce] as { nonce: string }).nonce;
    const reply = await r.spine.onHandoff(
      {
        type: "browser-bridge/enrolled",
        nonce,
        browserId: "b_new",
        browserKey: "k".repeat(43),
        expiresAt: NOW + 2592000000,
        isDefault: true,
      },
      { origin: "https://browser-bridge.viktorbarzin.me" },
    );
    await flush();

    expect(reply).toEqual({ ok: true });
    expect(r.server.connections).toHaveLength(1);
    expect(r.server.latest().headers.get("X-BB-Browser")).toBe("b_new");
  });
});

describe("the popup message API", () => {
  it("answers status, stop, resume and activity", async () => {
    const r = rig({ [STORAGE_KEYS.credential]: CREDENTIAL });
    await r.spine.activate();
    await flush();

    const status = await r.spine.onMessage({ type: "bb/status" });
    expect(status.type).toBe("status");

    const stopped = await r.spine.onMessage({ type: "bb/stop" });
    expect(stopped.type === "status" && stopped.status.stopped).toBe(true);

    const resumed = await r.spine.onMessage({ type: "bb/resume" });
    expect(resumed.type === "status" && resumed.status.stopped).toBe(false);

    const feed = await r.spine.onMessage({ type: "bb/activity", limit: 5 });
    expect(feed.type).toBe("activity");
    if (feed.type === "activity") {
      // Newest first: the resume is on top of the stop.
      expect(feed.entries[0]?.kind).toBe("resume");
    }
  });
});

describe("a stop that came down the stream", () => {
  it("records the epoch the frame carried, so one Resume is enough", async () => {
    // The bug this covers: onControl took only the op and dropped
    // stopEpoch, so the local copy stayed at 0. Resume reconnected, the
    // ready frame carried 1, the comparison read it as a stop that landed
    // while offline, and the browser tore itself down again. The first
    // press of Resume looked like a broken button, every time.
    const r = rig({ [STORAGE_KEYS.credential]: CREDENTIAL });
    await r.spine.activate();
    await flush();

    r.server.latest().send("control", { v: 1, seq: 4, op: "stop", stopEpoch: 1 });
    await flush();

    expect(r.spine.status().stopped).toBe(true);
    expect(r.spine.status().stopEpoch).toBe(1);

    await r.spine.resume();
    await flush();
    expect(r.spine.status().stopped).toBe(false);

    // The reconnect's ready frame carries the same epoch. It is one the
    // browser has already honoured, so nothing tears down.
    r.server.latest().send("ready", {
      v: 1,
      seq: 1,
      browserId: "b_abc",
      stopEpoch: 1,
      replayCount: 0,
      serverTime: NOW,
      serverVersion: "0.1.0",
      heartbeatMs: 15000,
      enrolmentExpiresAt: NOW + 2592000000,
    });
    await flush();

    expect(r.spine.status().stopped).toBe(false);
  });
});

describe("revocation", () => {
  it("gives the borrowed tabs back and does not reconnect", async () => {
    const r = rig({ [STORAGE_KEYS.credential]: CREDENTIAL });
    await r.spine.activate();
    await flush();
    const conn = r.server.latest();

    conn.send("control", { v: 1, seq: 4, op: "revoked", reason: "this enrolment was revoked" });
    await flush();

    expect(r.sink.detaches).toBe(1);
    expect(r.sink.cleared).toEqual(["stopped"]);
    expect(r.spine.status().streamState).toBe("halted");

    // The wake alarm must not put it back: the credential is dead, and a
    // stream that reconnected would go on driving the human's tabs.
    const before = r.server.connections.length;
    await r.spine.onWake();
    await flush();
    expect(r.server.connections).toHaveLength(before);
  });

  it("treats an in-stream revoked error the same way", async () => {
    // A server that wrote the error frame rather than closing the stream.
    // Before this the extension logged it and kept the stream up, so it
    // never detached and ran every action the resend timer handed it.
    const r = rig({ [STORAGE_KEYS.credential]: CREDENTIAL });
    await r.spine.activate();
    await flush();
    const conn = r.server.latest();

    conn.send("error", { v: 1, seq: 5, code: "revoked", message: "enrolment b_abc was revoked" });
    await flush();

    expect(r.sink.detaches).toBe(1);
    expect(r.spine.status().streamState).toBe("halted");
  });

  it("still rides out a store error, which a reconnect would not fix", async () => {
    const r = rig({ [STORAGE_KEYS.credential]: CREDENTIAL });
    await r.spine.activate();
    await flush();
    const conn = r.server.latest();

    conn.send("error", { v: 1, seq: 5, code: "store_unavailable", message: "redis is down" });
    await flush();

    expect(r.sink.detaches).toBe(0);
    expect(r.spine.status().streamState).toBe("open");
  });
});

describe("a browser whose clock disagrees with the server", () => {
  it("still runs an action that is nowhere near its cutoff", async () => {
    // A suspend and resume before NTP catches up leaves Chrome's clock
    // ahead of the server's. expiresAt is the SERVER's timestamp, and
    // comparing it against Date.now() read every action as already past
    // its cutoff: the extension dropped it without posting a result, so
    // each command took the server's full 90 second sweep to come back as
    // expired and the popup feed showed it arriving with no failure.
    const r = rig({ [STORAGE_KEYS.credential]: CREDENTIAL });
    await r.spine.activate();
    await flush();
    const conn = r.server.latest();

    // The machine is 91 seconds ahead of the server.
    r.clock.jump(91_000);
    conn.send("heartbeat", { v: 1, seq: 2, serverTime: NOW, queueDepth: 0 });
    await flush();

    conn.send("action", actionFrame({ seq: 3, createdAt: NOW, expiresAt: NOW + 90_000 }));
    await flush();

    expect(r.sink.submitted).toHaveLength(1);
  });

  it("still refuses one that really has expired", async () => {
    const r = rig({ [STORAGE_KEYS.credential]: CREDENTIAL });
    await r.spine.activate();
    await flush();
    const conn = r.server.latest();

    r.clock.jump(91_000);
    conn.send("heartbeat", { v: 1, seq: 2, serverTime: NOW + 91_000, queueDepth: 0 });
    await flush();

    conn.send("action", actionFrame({ seq: 3, createdAt: NOW, expiresAt: NOW + 90_000 }));
    await flush();

    expect(r.sink.submitted).toHaveLength(0);
  });
});

// One build serves our server and any server a person runs. The server is
// stored with the credential it minted, so every browser enrolled before this
// keeps talking to ours with nothing to redo.
describe("the server each credential belongs to", () => {
  const OTHER = "https://bb.other.example/bb";
  const MINTED = {
    browserId: "b_other",
    browserKey: "o".repeat(43),
    owner: "alice",
    expiresAt: NOW + 2592000000,
  };

  function rigWithoutOverride(seed: Record<string, unknown> = {}, extensionId?: string): Rig {
    return rig({ [STORAGE_KEYS.server]: undefined, ...seed }, extensionId);
  }

  it("talks to the server stored with the credential, over the development override", async () => {
    const r = rig({ [STORAGE_KEYS.credential]: { ...CREDENTIAL, server: OTHER } });
    await r.spine.activate();
    await flush();
    expect(r.server.latest().url).toBe(`${OTHER}/v1/stream`);
    expect(r.spine.status().serverUrl).toBe(OTHER);
  });

  it("keeps a credential stored without a server on our server", async () => {
    const r = rigWithoutOverride({ [STORAGE_KEYS.credential]: CREDENTIAL });
    await r.spine.activate();
    await flush();
    expect(r.server.latest().url).toBe(`${DEFAULT_SERVER_URL}/v1/stream`);
  });

  it("stores our server with a credential the enrolment page hands over", async () => {
    const r = rig();
    await r.spine.onInstalled("install");
    const nonce = (r.chrome.store[STORAGE_KEYS.nonce] as { nonce: string }).nonce;
    await r.spine.onHandoff(
      { type: "browser-bridge/enrolled", nonce, browserId: "b_new", browserKey: "k".repeat(43), expiresAt: NOW + 1 },
      { origin: "https://browser-bridge.viktorbarzin.me" },
    );
    await flush();
    expect((r.chrome.store[STORAGE_KEYS.credential] as { server?: string }).server).toBe(DEFAULT_SERVER_URL);
    expect(r.server.latest().url).toBe(`${DEFAULT_SERVER_URL}/v1/stream`);
  });

  it("pairs with the server in the link and connects there", async () => {
    const r = rig();
    r.server.answerPosts("/v1/pair/redeem", 201, MINTED);
    await r.spine.activate();

    const answer = await r.spine.onMessage({ type: "bb/pair", code: "K7M2QX", server: OTHER });
    await flush();

    expect(answer.type).toBe("status");
    const redeem = r.server.postsTo("/v1/pair/redeem");
    expect(redeem.map((post) => post.url)).toEqual([`${OTHER}/v1/pair/redeem`]);
    expect(redeem[0]?.body).toMatchObject({ code: "K7M2QX", extensionId: "hleocpbgnegeofflmfijfanenkmcndai" });
    expect(r.chrome.store[STORAGE_KEYS.credential]).toMatchObject({ ...MINTED, server: OTHER });
    expect(r.server.latest().url).toBe(`${OTHER}/v1/stream`);
    expect(r.server.latest().headers.get("X-BB-Browser")).toBe("b_other");
    expect(r.spine.status()).toMatchObject({ serverUrl: OTHER, owner: "alice", enrolled: true });
  });

  // Pairing from the extension's own page needs no window for the external
  // /pair page. Opening one let that page overwrite the credential for ten
  // minutes afterwards.
  it("opens no pairing window for the external pair page", async () => {
    const r = rig();
    r.server.answerPosts("/v1/pair/redeem", 201, MINTED);
    await r.spine.activate();
    await r.spine.onMessage({ type: "bb/pair", code: "K7M2QX", server: OTHER });
    expect(r.chrome.store[STORAGE_KEYS.pairingUntil]).toBeUndefined();
  });

  it("pairs a bare code with the server it already uses, and stores that server", async () => {
    const r = rig();
    r.server.answerPosts("/v1/pair/redeem", 201, MINTED);
    await r.spine.activate();
    await r.spine.onMessage({ type: "bb/pair", code: "k7m 2qx" });
    await flush();
    expect(r.server.postsTo("/v1/pair/redeem")[0]?.url).toBe(`${SERVER}/v1/pair/redeem`);
    expect(r.server.postsTo("/v1/pair/redeem")[0]?.body).toMatchObject({ code: "K7M2QX" });
    expect((r.chrome.store[STORAGE_KEYS.credential] as { server?: string }).server).toBe(SERVER);
  });

  it("hands back the server's own words when it refuses the code, and keeps the old credential", async () => {
    const r = rig({ [STORAGE_KEYS.credential]: CREDENTIAL });
    r.server.answerPosts("/v1/pair/redeem", 401, {
      error: { code: "bad_code", message: "that code is wrong or has expired" },
    });
    await r.spine.activate();
    await flush();
    const answer = await r.spine.onMessage({ type: "bb/pair", code: "K7M2QX", server: OTHER });
    expect(answer).toEqual({ type: "error", message: "that code is wrong or has expired" });
    expect((r.chrome.store[STORAGE_KEYS.credential] as { browserId: string }).browserId).toBe("b_abc");
    expect(r.spine.status().serverUrl).toBe(SERVER);
  });

  it.each([
    ["plain http to a LAN address", "http://192.168.1.5:8080"],
    ["a user name in the address", "https://me@bb.other.example"],
    ["a query string", "https://bb.other.example?x=1"],
  ])("sends nothing to %s, however the message arrived", async (_name, server) => {
    const r = rig();
    await r.spine.activate();
    const answer = await r.spine.onMessage({ type: "bb/pair", code: "K7M2QX", server });
    expect(answer.type).toBe("error");
    expect(r.server.posts).toHaveLength(0);
  });

  it("sends nothing for a malformed code", async () => {
    const r = rig();
    await r.spine.activate();
    const answer = await r.spine.onMessage({ type: "bb/pair", code: "K7M2Q0", server: OTHER });
    expect(answer.type).toBe("error");
    expect(r.server.posts).toHaveLength(0);
  });

  // A stop epoch and a settings version are counters on one browser record.
  // A new record on a new server starts again from zero, and the old
  // record's higher numbers would hide its first stop and its settings.
  it("honours the new server's first stop after switching from a server with a higher epoch", async () => {
    const r = rig({
      [STORAGE_KEYS.credential]: CREDENTIAL,
      [STORAGE_KEYS.stop]: { stopped: false, epoch: 7, at: NOW - 1000 },
      [STORAGE_KEYS.settings]: { settings: { cursorOverlay: true }, version: 12 },
    });
    r.server.answerPosts("/v1/pair/redeem", 201, MINTED);
    await r.spine.activate();
    await flush();
    await r.spine.onMessage({ type: "bb/pair", code: "K7M2QX", server: OTHER });
    await flush();

    const conn = r.server.latest();
    expect(conn.url).toBe(`${OTHER}/v1/stream`);
    expect(conn.headers.get("Last-Event-ID")).toBeNull();
    conn.send("settings", { v: 1, seq: 2, settings: { cursorOverlay: false }, version: 1 });
    await flush();
    expect(r.sink.settings).toMatchObject({ cursorOverlay: false });

    conn.send("ready", { v: 1, seq: 3, browserId: "b_other", serverTime: NOW, stopEpoch: 1, replayCount: 0 });
    await flush();
    expect(r.spine.status().stopped).toBe(true);
  });

  it("falls back to the override, then our server, once the credential is dropped", async () => {
    const r = rig({ [STORAGE_KEYS.credential]: { ...CREDENTIAL, server: OTHER } });
    r.server.refuseNext(403, { error: { code: "revoked", message: "gone" } });
    await r.spine.activate();
    await flush();
    await r.spine.onWake();
    await flush();
    expect(r.chrome.store[STORAGE_KEYS.credential]).toBeUndefined();
    expect(r.spine.status().serverUrl).toBe(SERVER);

    const plain = rigWithoutOverride({ [STORAGE_KEYS.credential]: { ...CREDENTIAL, server: OTHER } });
    plain.server.refuseNext(403, { error: { code: "revoked", message: "gone" } });
    await plain.spine.activate();
    await flush();
    await plain.spine.onWake();
    await flush();
    expect(plain.spine.status().serverUrl).toBe(DEFAULT_SERVER_URL);
  });

  // A reverse proxy in front of somebody's own server answers a sign-in page
  // with 401. That is not the server disowning this browser.
  it("keeps a credential for another server through a bare 401", async () => {
    const r = rig({ [STORAGE_KEYS.credential]: { ...CREDENTIAL, server: OTHER } });
    r.server.refuseNext(401, "<html>sign in</html>");
    await r.spine.activate();
    await flush();
    r.clock.advance(60_000);
    await r.spine.onWake();
    await flush();
    expect(r.chrome.store[STORAGE_KEYS.credential]).toBeDefined();
    expect(r.server.connections.length).toBeGreaterThanOrEqual(2);
  });

  it("drops a credential for our server on a bare 401, as it always has", async () => {
    const r = rigWithoutOverride({ [STORAGE_KEYS.credential]: CREDENTIAL });
    r.server.refuseNext(401, "<html>no</html>");
    await r.spine.activate();
    await flush();
    await r.spine.onWake();
    await flush();
    expect(r.chrome.store[STORAGE_KEYS.credential]).toBeUndefined();
  });
});

describe("the first install, by which copy of the extension it is", () => {
  const STORE_ID = "ieemnanbkklejolafdipiagoldakinkb";

  it("opens the pairing page, never our sign-in page, for the store copy", async () => {
    const r = rig({}, STORE_ID);
    await r.spine.onInstalled("install");
    await flush();
    expect(r.opened).toEqual([`chrome-extension://${STORE_ID}/connect.html`]);
  });

  it("opens the pairing page for any other id, such as a fork", async () => {
    const r = rig({}, "abcdefghijklmnopabcdefghijklmnop");
    await r.spine.onInstalled("install");
    await flush();
    expect(r.opened).toEqual(["chrome-extension://abcdefghijklmnopabcdefghijklmnop/connect.html"]);
  });

  it("opens nothing on an update, whichever copy it is", async () => {
    const r = rig({}, STORE_ID);
    await r.spine.onInstalled("update");
    await flush();
    expect(r.opened).toHaveLength(0);
  });

  it("opens the pairing page when the popup asks", async () => {
    const r = rig();
    await r.spine.activate();
    expect(await r.spine.onMessage({ type: "bb/pair-page" })).toEqual({ type: "ok" });
    expect(r.opened).toEqual(["chrome-extension://hleocpbgnegeofflmfijfanenkmcndai/connect.html"]);
  });
});
