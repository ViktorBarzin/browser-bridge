// The executor: the sink that actually runs actions.
//
// Two things are on trial here. One is the tab access model, which is the reason this tool is worth having: an
// agent can drive a tab the human already had open, and a borrowed tab must
// come back looking borrowed rather than taken. The other is that every
// action, including one that failed and one a closing tab killed, produces
// exactly one activity entry and exactly one result.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ActivityRecorder } from "../src/activity.js";
import { Executor } from "../src/executor.js";
import { NavigationWatch } from "../src/navwatch.js";
import { DEFAULT_SETTINGS, type ActionFrame, type ActivityEntry, type Settings } from "../src/protocol.js";
import {
  FakeDebugger,
  FakeTabs,
  ManualClock,
  flush,
  installChrome,
  quiet,
  uninstallChrome,
  type FakeChrome,
} from "./harness.js";
import type { ApiConfig } from "../src/api.js";

const config: ApiConfig = {
  baseUrl: "https://browser-bridge.viktorbarzin.me",
  credential: { browserId: "b_one", browserKey: "k".repeat(43) },
  extensionVersion: "0.1.0",
};

interface Posted {
  url: string;
  body: Record<string, unknown>;
}

function frame(over: Partial<ActionFrame> & { type: ActionFrame["type"] }): ActionFrame {
  return {
    v: 1,
    seq: 1,
    actionId: `a_${Math.random().toString(36).slice(2, 10)}`,
    sessionId: "s_one",
    createdAt: 1_700_000_000_000,
    timeoutMs: 60000,
    expiresAt: 1_700_000_090_000,
    lane: "serial",
    replay: false,
    agentLabel: "wizard@devvm",
    ...over,
  };
}

describe("the executor", () => {
  let chrome: FakeChrome;
  let clock: ManualClock;
  let tabs: FakeTabs;
  let transport: FakeDebugger;
  let activity: ActivityRecorder;
  let mirrored: ActivityEntry[];
  let posts: Posted[];
  let accepted: string[];
  let settings: Settings;
  let executor: Executor;
  let injections: Array<{ tabId: number; payload: unknown }>;
  let injectFails: Error | undefined;
  let groupCalls: Array<{ tabIds: number[]; groupId?: number }>;
  /** serverTime minus this machine's clock, for the skew tests. */
  let skewMs: number;

  beforeEach(async () => {
    quiet();
    chrome = installChrome();
    clock = new ManualClock();
    tabs = new FakeTabs();
    transport = new FakeDebugger();
    mirrored = [];
    posts = [];
    accepted = [];
    injections = [];
    injectFails = undefined;
    groupCalls = [];
    skewMs = 0;
    settings = { ...DEFAULT_SETTINGS };

    activity = new ActivityRecorder({
      clock,
      push: async (entries) => {
        mirrored.push(...entries);
        return true;
      },
      mirrorEnabled: () => true,
    });
    await activity.load();

    executor = buildExecutor();
    await executor.prepare();
  });

  /**
   * A fresh Executor over the same fake chrome and the same fake tabs. Two
   * of these in one test is what an MV3 worker restart looks like from the
   * outside: everything in memory is gone, chrome.storage.local is not.
   */
  function buildExecutor(): Executor {
    return new Executor(
      {
        apiConfig: () => config,
        activity,
        onResultAccepted: async (actionId) => {
          accepted.push(actionId);
        },
        navigation: new NavigationWatch(),
        settings: () => settings,
        serverSkewMs: () => skewMs,
      },
      {
        clock,
        random: () => 0.5,
        version: () => "0.1.0",
        tabs,
        transport,
        injector: {
          execute: async (tabId, _func, args) => {
            injections.push({ tabId, payload: args[0] });
            if (injectFails) {
              throw injectFails;
            }
            return true;
          },
        },
        grouping: {
          group: async (opts) => {
            groupCalls.push(opts);
            return opts.groupId ?? 100;
          },
          updateGroup: async () => undefined,
        },
        scanner: { scan: async () => null, readiness: async () => ({ readyState: "complete", kids: 3, chars: 40 }) },
        fetchImpl: async (input, init) => {
          const url = typeof input === "string" ? input : String(input);
          let body: Record<string, unknown> = {};
          if (typeof init?.body === "string") {
            body = JSON.parse(init.body) as Record<string, unknown>;
          }
          posts.push({ url, body });
          return new Response(JSON.stringify({ ok: true, accepted: 1 }), { status: 200 });
        },
      },
    );
  }

  afterEach(() => {
    uninstallChrome();
  });

  /** Waits for the action to have posted its result. */
  async function settled(): Promise<void> {
    for (let i = 0; i < 12; i++) {
      await flush(2);
      if (results().length > 0) {
        return;
      }
      // Time passes, so a load that finished before anything subscribed is
      // still noticed by the poll backstop.
      clock.advance(400);
    }
  }

  function results(): Array<Record<string, unknown>> {
    return posts.filter((post) => post.url.endsWith("/v1/results")).map((post) => post.body);
  }

  function lastResult(): Record<string, unknown> {
    const all = results();
    const last = all[all.length - 1];
    if (!last) {
      throw new Error("no result was posted");
    }
    return last;
  }

  function entriesOfKind(kind: string): ActivityEntry[] {
    return activity.recent(100).filter((entry) => entry.kind === kind);
  }

  // ------------------------------------------------------------ enumeration

  it("lists every tab in every window, and says which are the agent's", async () => {
    tabs.seed([
      { id: 1, windowId: 12, index: 0, url: "https://example.com/login", title: "Sign in" },
      { id: 2, windowId: 12, index: 1, url: "https://news.example/", title: "News" },
      { id: 3, windowId: 13, index: 0, url: "https://other.example/", title: "Other" },
    ]);
    executor.submit(frame({ type: "tab.list", params: {} }));
    await settled();

    const result = lastResult()["result"] as {
      browserId: string;
      tabs: Array<{ title: string; owner: string; url: string }>;
      windows: unknown[];
    };
    expect(result.browserId).toBe("b_one");
    expect(result.tabs).toHaveLength(3);
    expect(result.windows).toHaveLength(2);
    expect(result.tabs.every((tab) => tab.owner === "user")).toBe(true);
    // The full url is in the enumeration, because an agent needs it to pick.
    expect(result.tabs[0]?.url).toBe("https://example.com/login");
  });

  it("records an enumeration, because nothing else would", async () => {
    tabs.seed([{ id: 1 }, { id: 2 }]);
    executor.submit(frame({ type: "tab.list", params: {} }));
    await settled();
    const entries = entriesOfKind("enumeration");
    expect(entries).toHaveLength(1);
    expect(entries[0]?.type).toBe("tab.list");
    expect(entries[0]?.title).toContain("2 tabs");
  });

  it("attaches nothing and touches no debugger to enumerate", async () => {
    tabs.seed([{ id: 1 }]);
    executor.submit(frame({ type: "tab.list", params: {} }));
    await settled();
    expect(transport.attachCalls).toHaveLength(0);
  });

  // ---------------------------------------------------------------- borrowing

  it("takes a tab the human already had open, and leaves it where it was", async () => {
    tabs.seed([{ id: 4471, windowId: 12, index: 3, url: "https://example.com/x", title: "X" }]);
    const handle = await executor.handleFor(4471);

    executor.submit(frame({ type: "tab.attach", params: { tab: handle } }));
    await settled();

    const body = lastResult();
    expect(body["ok"]).toBe(true);
    expect(body["result"]).toMatchObject({ tab: handle, owner: "user", bannerShown: true });
    expect(transport.attachCalls).toEqual([{ tabId: 4471, version: "1.3" }]);
    // Not moved, not grouped, not focused, not reloaded.
    expect(groupCalls).toHaveLength(0);
    expect(tabs.updates).toHaveLength(0);
    expect(tabs.reloads).toHaveLength(0);
    expect(tabs.focusedWindows).toHaveLength(0);
  });

  it("marks a borrowed tab visibly, on the page and on the toolbar", async () => {
    tabs.seed([{ id: 4471 }]);
    const handle = await executor.handleFor(4471);
    executor.submit(frame({ type: "tab.attach", params: { tab: handle } }));
    await settled();
    expect(injections[0]).toMatchObject({
      tabId: 4471,
      payload: { mode: "paint", borrowed: true, label: "wizard@devvm" },
    });
    expect(tabs.badges.filter((badge) => badge.tabId === 4471)).not.toHaveLength(0);
  });

  it("writes an attach entry of its own", async () => {
    tabs.seed([{ id: 4471, title: "Sign in" }]);
    const handle = await executor.handleFor(4471);
    executor.submit(frame({ type: "tab.attach", params: { tab: handle } }));
    await settled();
    const entries = entriesOfKind("attach");
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ tab: handle, owner: "user", title: "Sign in" });
  });

  it("refuses a tab another session is holding, and says who has it", async () => {
    tabs.seed([{ id: 4471 }]);
    const handle = await executor.handleFor(4471);
    executor.submit(frame({ type: "tab.attach", params: { tab: handle }, sessionId: "s_one" }));
    await settled();
    posts.length = 0;

    executor.submit(frame({ type: "tab.attach", params: { tab: handle }, sessionId: "s_two" }));
    await settled();
    const error = lastResult()["error"] as { code: string; message: string };
    expect(error.code).toBe("tab_held");
    expect(error.message).toContain("s_one");
  });

  it("auto-attaches a tab an action names but nobody took, and records it", async () => {
    tabs.seed([{ id: 4471 }]);
    const handle = await executor.handleFor(4471);
    // An implicit borrow is never quieter than an explicit one.
    executor.submit(frame({ type: "tab.activate", params: { tab: handle } }));
    await settled();
    // activate needs no debugger, so it must NOT attach.
    expect(transport.attachCalls).toHaveLength(0);

    posts.length = 0;
    executor.submit(frame({ type: "nav.reload", params: {}, tab: handle, lane: "split" }));
    await settled();
    expect(transport.attachCalls).toEqual([{ tabId: 4471, version: "1.3" }]);
    expect(entriesOfKind("attach")).toHaveLength(1);
  });

  // --------------------------------------------------------------- releasing

  it("gives a borrowed tab back: no overlay, no badge, no debugger", async () => {
    tabs.seed([{ id: 4471 }]);
    const handle = await executor.handleFor(4471);
    executor.submit(frame({ type: "tab.attach", params: { tab: handle } }));
    await settled();
    posts.length = 0;
    injections.length = 0;

    executor.submit(frame({ type: "tab.detach", params: { tab: handle } }));
    await settled();
    expect(lastResult()["result"]).toMatchObject({ tab: handle, wasAttached: true });
    expect(injections[0]?.payload).toMatchObject({ mode: "clear" });
    expect(tabs.badges.filter((badge) => badge.tabId === 4471).pop()?.text).toBe("");
    expect(executor.snapshot().attachedTabs).toBe(0);
    expect(entriesOfKind("detach")).toHaveLength(1);
  });

  it("detaches a tab nobody has driven for the idle window", async () => {
    tabs.seed([{ id: 4471 }]);
    const handle = await executor.handleFor(4471);
    executor.submit(frame({ type: "tab.attach", params: { tab: handle } }));
    await settled();

    clock.jump(settings.idleDetachMs + 1000);
    await executor.sweep();
    expect(executor.snapshot().attachedTabs).toBe(0);
    expect(entriesOfKind("autoDetach")).toHaveLength(1);
  });

  it("drops every attachment on a stop", async () => {
    tabs.seed([{ id: 1 }, { id: 2 }]);
    const first = await executor.handleFor(1);
    const second = await executor.handleFor(2);
    executor.submit(frame({ type: "tab.attach", params: { tab: first } }));
    await settled();
    posts.length = 0;
    executor.submit(frame({ type: "tab.attach", params: { tab: second } }));
    await settled();
    expect(executor.snapshot().attachedTabs).toBe(2);

    await executor.clear("stopped");
    await executor.detachAll();
    expect(executor.snapshot().attachedTabs).toBe(0);
    expect(transport.attached.size).toBe(0);
  });

  // ------------------------------------------------------ the tab disappears

  it("fails the action when the human closes the tab under it", async () => {
    tabs.seed([{ id: 4471, title: "Sign in" }]);
    const handle = await executor.handleFor(4471);
    executor.submit(frame({ type: "tab.attach", params: { tab: handle } }));
    await settled();
    posts.length = 0;

    // A long action, then the human closes the tab.
    transport.hangOn.add("Page.reload");
    executor.submit(frame({ type: "nav.reload", params: {}, tab: handle, lane: "split" }));
    await flush();
    tabs.fireRemoved(4471);
    await settled();

    const error = lastResult()["error"] as { code: string; message: string };
    expect(error.code).toBe("tab_closed");
    expect(error.message).toContain("Sign in");
    expect(entriesOfKind("tabClosed")).toHaveLength(1);
  });

  it("cancels queued actions for a tab that has gone, one result each", async () => {
    tabs.seed([{ id: 4471 }]);
    const handle = await executor.handleFor(4471);
    executor.submit(frame({ type: "tab.attach", params: { tab: handle } }));
    await settled();
    posts.length = 0;

    transport.hangOn.add("Page.reload");
    executor.submit(frame({ type: "nav.reload", actionId: "a_running", params: {}, tab: handle, lane: "split" }));
    // The split has to reach its critical section before the next action
    // can be behind it: its prologue is off-queue by design.
    await flush();
    executor.submit(frame({ type: "tab.attach", actionId: "a_queued", params: { tab: handle } }));
    await flush();
    expect(executor.snapshot().queueDepth).toBe(1);
    tabs.fireRemoved(4471);
    await settled();
    await flush(4);

    const codes = results().map((body) => (body["error"] as { code: string } | undefined)?.code);
    expect(codes.filter((code) => code === "tab_closed").length).toBeGreaterThanOrEqual(2);
    const ids = results().map((body) => body["actionId"]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("tells an unknown handle apart from a closed one", async () => {
    tabs.seed([{ id: 4471, title: "Still here" }]);
    await executor.handleFor(4471);

    executor.submit(frame({ type: "tab.activate", params: { tab: "t_zzzzzzzz" } }));
    await settled();
    let error = lastResult()["error"] as { code: string; hint?: string };
    expect(error.code).toBe("tab_unknown");
    expect(error.hint).toContain("t_");

    posts.length = 0;
    tabs.seed([{ id: 9000 }]);
    const gone = await executor.handleFor(4471);
    tabs.remove_(4471);
    executor.submit(frame({ type: "tab.activate", params: { tab: gone } }));
    await settled();
    error = lastResult()["error"] as { code: string; hint?: string };
    expect(error.code).toBe("tab_closed");
  });

  // ------------------------------------------------------------- other verbs

  it("activates a tab and raises its window", async () => {
    tabs.seed([{ id: 4471, windowId: 13 }]);
    const handle = await executor.handleFor(4471);
    executor.submit(frame({ type: "tab.activate", params: { tab: handle } }));
    await settled();
    expect(lastResult()["result"]).toMatchObject({ tab: handle, windowId: 13, focused: true });
    expect(tabs.focusedWindows).toEqual([13]);
  });

  it("closes a tab and says whose it was", async () => {
    tabs.seed([{ id: 4471, title: "The human's tab" }]);
    const handle = await executor.handleFor(4471);
    executor.submit(frame({ type: "tab.close", params: { tab: handle } }));
    await settled();
    expect(lastResult()["result"]).toMatchObject({ tab: handle, closed: true, owner: "user" });
    expect(tabs.removed).toEqual([4471]);
  });

  it("answers a ping while the queue is stuck", async () => {
    tabs.seed([{ id: 4471 }]);
    const handle = await executor.handleFor(4471);
    executor.submit(frame({ type: "tab.attach", params: { tab: handle } }));
    await settled();
    posts.length = 0;

    transport.hangOn.add("Page.reload");
    executor.submit(frame({ type: "nav.reload", params: {}, tab: handle, lane: "split" }));
    await flush();
    executor.submit(frame({ type: "ctl.ping", params: {} }));
    await settled();
    expect(lastResult()["result"]).toMatchObject({ extensionVersion: "0.1.0", attachedTabs: 1 });
  });

  // --------------------------------------------------------- creating a tab

  it("puts a tab it opened in the session's group, owned by the agent", async () => {
    executor.submit(
      frame({
        type: "nav.open",
        lane: "split",
        params: { url: "https://example.com/", newTab: true },
      }),
    );
    await flush(4);
    // The page finishes loading.
    const created = tabs.created[0];
    expect(created).toBeDefined();
    chrome.webNavigation.onCompleted.emit({
      tabId: created?.id ?? 0,
      frameId: 0,
      url: "https://example.com/",
    });
    await settled();

    expect(lastResult()["ok"]).toBe(true);
    expect(groupCalls[0]?.tabIds).toEqual([created?.id]);
    const handle = await executor.handleFor(created?.id ?? 0);
    expect(executor.ownerOf(handle)).toBe("agent");
    // An agent-created tab gets the cursor, without the borrowed marker.
    expect(injections.some((call) => (call.payload as { borrowed: boolean }).borrowed === false)).toBe(
      true,
    );
  });

  it("gives open a tab when the session has none to reuse", async () => {
    tabs.seed([{ id: 4471 }]);
    // No --tab, no --new-tab, and this session has never driven anything.
    // Refusing the first command an agent runs would help nobody.
    executor.submit(frame({ type: "nav.open", lane: "split", params: { url: "https://example.com/" } }));
    await settled();
    expect(tabs.created).toHaveLength(1);
    expect(lastResult()["ok"]).toBe(true);
  });

  it("reuses the tab the session opened for itself", async () => {
    executor.submit(
      frame({ type: "nav.open", lane: "split", params: { url: "https://example.com/", newTab: true } }),
    );
    await settled();
    expect(tabs.created).toHaveLength(1);
    posts.length = 0;
    transport.calls.length = 0;

    executor.submit(frame({ type: "nav.open", lane: "split", params: { url: "https://example.com/next" } }));
    await settled();
    expect(tabs.created).toHaveLength(1);
    expect(transport.calls.some((call) => call.method === "Page.navigate")).toBe(true);
  });

  it("opens a new tab rather than navigating one it borrowed", async () => {
    // The half-filled form case. attach borrows the human's tab, then open
    // with no --tab used to fire Page.navigate on it and take the form with
    // it, which is the one thing an agent cannot recreate by opening a URL.
    tabs.seed([{ id: 4471, url: "https://claims.example/form", title: "Half filled form" }]);
    const handle = await executor.handleFor(4471);
    executor.submit(frame({ type: "tab.attach", params: { tab: handle } }));
    await settled();
    transport.calls.length = 0;
    posts.length = 0;

    executor.submit(frame({ type: "nav.open", lane: "split", params: { url: "https://docs.example/" } }));
    await settled();

    expect(tabs.created).toHaveLength(1);
    expect(transport.calls.some((call) => call.method === "Page.navigate")).toBe(false);
  });

  it("navigates a borrowed tab when the action names it", async () => {
    // Naming the tab is the explicit intent the branch above is careful not
    // to assume.
    tabs.seed([{ id: 4471, url: "https://claims.example/form", title: "Half filled form" }]);
    const handle = await executor.handleFor(4471);
    executor.submit(
      frame({ type: "nav.open", lane: "split", tab: handle, params: { url: "https://docs.example/" } }),
    );
    await settled();

    expect(tabs.created).toHaveLength(0);
    expect(transport.calls.some((call) => call.method === "Page.navigate")).toBe(true);
  });

  it("leaves the session's tab alone when a command only manages tabs", async () => {
    // close-tab resolved its target first and that resolve moved the
    // session onto the tab it was about to close, so the next command with
    // no --tab failed on a handle that no longer existed.
    tabs.seed([
      { id: 4471, url: "https://claims.example/form", title: "Half filled form" },
      { id: 4472, url: "https://docs.example/", title: "Docs" },
    ]);
    const form = await executor.handleFor(4471);
    const docs = await executor.handleFor(4472);

    executor.submit(frame({ type: "tab.attach", params: { tab: form } }));
    await settled();
    executor.submit(frame({ type: "tab.close", params: { tab: docs } }));
    await settled();
    posts.length = 0;

    executor.submit(frame({ type: "diag.console" }));
    await settled();
    const result = lastResult();
    expect(result["error"] ?? null).toBeNull();
    expect((result["tab"] as { handle: string }).handle).toBe(form);
  });

  it("does not let an off-queue command retarget an action already queued", async () => {
    // Two commands from one session in flight at once. The activate is
    // off-queue and starts immediately; the read waits behind the serial
    // lane. Reading the session's tab when the read RAN let the activate
    // move it, and the read then drove a tab nobody had named.
    tabs.seed([
      { id: 4471, url: "https://claims.example/form", title: "Half filled form" },
      { id: 4472, url: "https://docs.example/", title: "Docs" },
    ]);
    const form = await executor.handleFor(4471);

    executor.submit(frame({ type: "tab.attach", params: { tab: form } }));
    await settled();
    posts.length = 0;

    // Hold the serial lane with an action whose CDP call never answers, so
    // the one behind it is genuinely waiting when the off-queue command
    // runs. That ordering is the bug; without a held lane the queued action
    // resolves its target before anything can move it.
    transport.hangOn.add("Runtime.evaluate");
    const holder = `a_${Math.random().toString(36).slice(2, 10)}`;
    executor.submit(frame({ type: "read.state", actionId: holder, params: {} }));
    await flush(4);

    const readId = `a_${Math.random().toString(36).slice(2, 10)}`;
    executor.submit(frame({ type: "diag.console", actionId: readId }));
    // nav.open is the split lane: the tab it creates happens off-queue, so
    // this starts while the diag.console is still waiting.
    executor.submit(
      frame({
        type: "nav.open",
        lane: "split",
        params: { url: "https://docs.example/next", newTab: true },
      }),
    );
    await flush(4);

    // The open has made its tab and the queued action has not run. Release
    // the lane.
    transport.hangOn.delete("Runtime.evaluate");
    executor.cancel(holder, "cancelled");
    await settled();

    const read = results().find((body) => body["actionId"] === readId);
    expect(read).toBeDefined();
    expect((read?.["tab"] as { handle: string }).handle).toBe(form);
  });

  it("opens in the background unless the agent asked for focus", async () => {
    executor.submit(
      frame({ type: "nav.open", lane: "split", params: { url: "https://example.com/", newTab: true } }),
    );
    await flush(4);
    expect(tabs.created[0]?.active).toBe(false);
  });

  // ------------------------------------------------------------- bookkeeping

  it("posts exactly one result and writes exactly one action entry", async () => {
    tabs.seed([{ id: 4471 }]);
    const handle = await executor.handleFor(4471);
    executor.submit(frame({ type: "tab.activate", actionId: "a_solo", params: { tab: handle } }));
    await settled();
    await flush(4);
    expect(results().filter((body) => body["actionId"] === "a_solo")).toHaveLength(1);
    const actions = entriesOfKind("action").filter((entry) => entry.actionId === "a_solo");
    expect(actions).toHaveLength(1);
    expect(actions[0]?.outcome).toBe("ok");
  });

  it("records a failed action too, with the tab it was aimed at", async () => {
    tabs.seed([{ id: 4471, url: "https://example.com/inbox", title: "Inbox" }]);
    const handle = await executor.handleFor(4471);
    tabs.failGet.set(4471, "No tab with id: 4471");
    executor.submit(frame({ type: "tab.activate", params: { tab: handle } }));
    await settled();
    const entry = entriesOfKind("action")[0];
    expect(entry?.outcome).toBe("error");
    expect(entry?.tab).toBe(handle);
    // The feed keeps origin and path, never the query string.
    expect(entry?.origin).toBe("https://example.com");
    expect(entry?.path).toBe("/inbox");
  });

  it("tells the ledger when the server took a result", async () => {
    tabs.seed([{ id: 4471 }]);
    const handle = await executor.handleFor(4471);
    executor.submit(frame({ type: "tab.activate", actionId: "a_led", params: { tab: handle } }));
    await settled();
    await flush(4);
    expect(accepted).toContain("a_led");
  });

  it("fails an action that outruns its own timeout", async () => {
    tabs.seed([{ id: 4471 }]);
    const handle = await executor.handleFor(4471);
    executor.submit(frame({ type: "tab.attach", params: { tab: handle } }));
    await settled();
    posts.length = 0;

    transport.hangOn.add("Page.reload");
    executor.submit(
      frame({ type: "nav.reload", params: {}, tab: handle, lane: "split", timeoutMs: 5000 }),
    );
    await flush();
    clock.advance(6000);
    await settled();
    expect((lastResult()["error"] as { code: string }).code).toBe("timeout");
  });

  it("answers a cancelled action with the code the reason names", async () => {
    tabs.seed([{ id: 4471 }]);
    const handle = await executor.handleFor(4471);
    executor.submit(frame({ type: "tab.attach", params: { tab: handle } }));
    await settled();
    posts.length = 0;

    transport.hangOn.add("Page.reload");
    executor.submit(
      frame({ type: "nav.reload", actionId: "a_doomed", params: {}, tab: handle, lane: "split" }),
    );
    await flush();
    executor.cancel("a_doomed", "stopped");
    await settled();
    expect((lastResult()["error"] as { code: string }).code).toBe("stopped");
  });

  it("does not run an action a cancel caught in the queue", async () => {
    tabs.seed([{ id: 1 }, { id: 2 }]);
    const first = await executor.handleFor(1);
    const second = await executor.handleFor(2);
    executor.submit(frame({ type: "tab.attach", actionId: "a_first", params: { tab: first } }));
    executor.submit(frame({ type: "tab.attach", actionId: "a_second", params: { tab: second } }));
    executor.cancel("a_second", "cancelled");
    await settled();
    await flush(6);
    expect(transport.attachCalls.map((call) => call.tabId)).toEqual([1]);
    // It still shows in the feed, because every action produces one entry.
    const entry = activity.recent(100).find((line) => line.actionId === "a_second");
    expect(entry?.outcome).toBe("error");
  });

  it("does not fail an action because the overlay would not paint", async () => {
    tabs.seed([{ id: 4471 }]);
    const handle = await executor.handleFor(4471);
    injectFails = new Error("Cannot access contents of the page");
    executor.submit(frame({ type: "tab.attach", params: { tab: handle } }));
    await settled();
    expect(lastResult()["ok"]).toBe(true);
  });

  it("adopts what Chrome retained when the worker comes back", async () => {
    tabs.seed([{ id: 4471 }]);
    transport.retained.add(4471);
    const fresh = executor;
    await fresh.prepare();
    await fresh.adopt();
    expect(fresh.snapshot().attachedTabs).toBe(1);
  });
});

describe("the executor across a worker restart", () => {
  // Chrome idle-kills the MV3 service worker about 30 seconds after the last
  // chrome.* call, and received network bytes do not reset that timer. These
  // are the things that have to survive it.
  let clock: ManualClock;
  let tabs: FakeTabs;
  let transport: FakeDebugger;
  let activity: ActivityRecorder;
  let posts: Posted[];
  let settings: Settings;
  let injections: Array<{ tabId: number; payload: unknown }>;
  const skewMs = 0;

  function build(): Executor {
    return new Executor(
      {
        apiConfig: () => config,
        activity,
        onResultAccepted: async () => undefined,
        navigation: new NavigationWatch(),
        settings: () => settings,
        serverSkewMs: () => skewMs,
      },
      {
        clock,
        random: () => 0.5,
        version: () => "0.1.0",
        tabs,
        transport,
        injector: {
          execute: async (tabId, _func, args) => {
            injections.push({ tabId, payload: args[0] });
            return true;
          },
        },
        grouping: { group: async (opts) => opts.groupId ?? 100, updateGroup: async () => undefined },
        scanner: { scan: async () => null, readiness: async () => ({ readyState: "complete", kids: 3, chars: 40 }) },
        fetchImpl: async (input, init) => {
          const url = typeof input === "string" ? input : String(input);
          let body: Record<string, unknown> = {};
          if (typeof init?.body === "string") {
            body = JSON.parse(init.body) as Record<string, unknown>;
          }
          posts.push({ url, body });
          return new Response(JSON.stringify({ ok: true, accepted: 1 }), { status: 200 });
        },
      },
    );
  }

  beforeEach(async () => {
    quiet();
    installChrome();
    clock = new ManualClock();
    tabs = new FakeTabs();
    transport = new FakeDebugger();
    posts = [];
    injections = [];
    settings = { ...DEFAULT_SETTINGS };
    activity = new ActivityRecorder({
      clock,
      push: async () => true,
      mirrorEnabled: () => false,
    });
    await activity.load();
  });

  afterEach(() => {
    uninstallChrome();
  });

  async function settle(): Promise<void> {
    for (let i = 0; i < 12; i += 1) {
      await flush(6);
      clock.advance(400);
    }
  }

  it("still knows which tab the session was driving", async () => {
    tabs.seed([{ id: 4471, url: "https://claims.example/form", title: "Half filled form" }]);
    const first = build();
    await first.prepare();
    const handle = await first.handleFor(4471);
    first.submit(frame({ type: "tab.attach", params: { tab: handle } }));
    await settle();

    // The worker dies. chrome.storage.local is what carries over.
    const second = build();
    await second.prepare();
    posts.length = 0;
    second.submit(frame({ type: "diag.console" }));
    await settle();

    const result = posts.filter((p) => p.url.endsWith("/v1/results")).pop()?.body;
    expect(result?.["error"] ?? null).toBeNull();
    expect((result?.["tab"] as { handle: string }).handle).toBe(handle);
  });

  it("does not open a second tab for an open with no --tab", async () => {
    const first = build();
    await first.prepare();
    first.submit(
      frame({ type: "nav.open", lane: "split", params: { url: "https://app.example/", newTab: true } }),
    );
    await settle();
    expect(tabs.created).toHaveLength(1);

    const second = build();
    await second.prepare();
    second.submit(
      frame({ type: "nav.open", lane: "split", params: { url: "https://app.example/page2" } }),
    );
    await settle();

    expect(tabs.created).toHaveLength(1);
    expect(transport.calls.some((call) => call.method === "Page.navigate")).toBe(true);
  });

  it("sweeps a forgotten attach even though no action ever arrives", async () => {
    // The whole point of the idle detach. A fresh worker has prepared
    // nothing, and bailing on that left Chrome's debugging banner up on a
    // page the human is using until they restarted the browser.
    tabs.seed([{ id: 4471, url: "https://claims.example/form", title: "Half filled form" }]);
    const first = build();
    await first.prepare();
    const handle = await first.handleFor(4471);
    first.submit(frame({ type: "tab.attach", params: { tab: handle } }));
    await settle();
    expect(transport.attached.has(4471)).toBe(true);

    const second = build();
    clock.advance(settings.idleDetachMs + 1000);
    await second.sweep();
    await flush(4);

    expect(transport.attached.has(4471)).toBe(false);
  });
});

describe("the borrowed-tab marker", () => {
  it("is repainted after the page navigates", async () => {
    // A navigation destroys the injected DOM with the old document while
    // the debugger attachment survives, so a read-only agent went on
    // driving a tab whose marker had quietly gone.
    const rig = await borrowRig();
    rig.injections.length = 0;

    rig.tabs.fireNavigated(4471);
    await flush(6);

    const painted = rig.injections.filter(
      (entry) => entry.tabId === 4471 && (entry.payload as { mode: string }).mode === "paint",
    );
    expect(painted).toHaveLength(1);
    expect((painted[0]?.payload as { borrowed: boolean }).borrowed).toBe(true);
  });

  it("is not repainted on a tab this extension does not hold", async () => {
    const rig = await borrowRig();
    rig.injections.length = 0;

    rig.tabs.fireNavigated(9999);
    await flush(4);

    expect(rig.injections).toHaveLength(0);
  });
});

interface BorrowRig {
  tabs: FakeTabs;
  transport: FakeDebugger;
  injections: Array<{ tabId: number; payload: unknown }>;
  executor: Executor;
}

/** An executor holding one borrowed tab, with the marker already painted. */
async function borrowRig(): Promise<BorrowRig> {
  quiet();
  installChrome();
  const clock = new ManualClock();
  const tabs = new FakeTabs();
  const transport = new FakeDebugger();
  const injections: Array<{ tabId: number; payload: unknown }> = [];
  const activity = new ActivityRecorder({
    clock,
    push: async () => true,
    mirrorEnabled: () => false,
  });
  await activity.load();
  const executor = new Executor(
    {
      apiConfig: () => config,
      activity,
      onResultAccepted: async () => undefined,
      navigation: new NavigationWatch(),
      settings: () => ({ ...DEFAULT_SETTINGS }),
      serverSkewMs: () => 0,
    },
    {
      clock,
      random: () => 0.5,
      version: () => "0.1.0",
      tabs,
      transport,
      injector: {
        execute: async (tabId, _func, args) => {
          injections.push({ tabId, payload: args[0] });
          return true;
        },
      },
      grouping: { group: async (opts) => opts.groupId ?? 100, updateGroup: async () => undefined },
      scanner: { scan: async () => null, readiness: async () => ({ readyState: "complete", kids: 3, chars: 40 }) },
      fetchImpl: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    },
  );
  await executor.prepare();
  tabs.seed([{ id: 4471, url: "https://claims.example/form", title: "Half filled form" }]);
  const handle = await executor.handleFor(4471);
  executor.submit(frame({ type: "tab.attach", params: { tab: handle } }));
  for (let i = 0; i < 12; i += 1) {
    await flush(6);
    clock.advance(400);
  }
  return { tabs, transport, injections, executor };
}

describe("tabs chrome blocks the debugger on", () => {
  // close-tab and activate use chrome.tabs.remove and chrome.tabs.update,
  // neither of which the chrome:// restriction touches. tab.list already
  // lists those tabs, so refusing to act on one was an inconsistency rather
  // than a safeguard, and it broke the command whose job is showing a human
  // what the agent is looking at.
  it("can still be activated and closed", async () => {
    const rig = await borrowRig();
    rig.tabs.seed([
      { id: 4471, url: "https://claims.example/form", title: "Half filled form" },
      { id: 5500, url: "chrome://settings/", title: "Settings" },
    ]);
    const settings = await rig.executor.handleFor(5500);

    rig.executor.submit(frame({ type: "tab.activate", params: { tab: settings } }));
    await flush(8);
    expect(rig.tabs.updates.some((update) => update.tabId === 5500)).toBe(true);

    rig.executor.submit(frame({ type: "tab.close", params: { tab: settings } }));
    await flush(8);
    expect(rig.tabs.removed).toContain(5500);
  });

  it("are still refused for anything that needs the debugger", async () => {
    const rig = await borrowRig();
    rig.tabs.seed([
      { id: 4471, url: "https://claims.example/form", title: "Half filled form" },
      { id: 5500, url: "chrome://settings/", title: "Settings" },
    ]);
    const settings = await rig.executor.handleFor(5500);

    rig.executor.submit(frame({ type: "read.text", tab: settings }));
    await flush(8);
    expect(rig.transport.attached.has(5500)).toBe(false);
  });
});
