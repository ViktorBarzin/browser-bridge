// The popup's model.
//
// Under auto-approve this panel is the safety story, so the tests that
// matter are about Stop: it has to land before any request goes out, and
// it has to stay landed when the request never comes back. Everything else
// here is about the feed, which is the other half of the same job.

import { describe, expect, it, vi } from "vitest";
import {
  PopupController,
  RECENT_WINDOW_MS,
  ago,
  buildView,
  countRecent,
  type PopupView,
} from "../src/popupmodel.js";
import type { ActivityEntry } from "../src/protocol.js";
import type { SpineRequest, SpineResponse, SpineStatus } from "../src/messages.js";
import { DEFAULT_SETTINGS } from "../src/protocol.js";

const NOW = 1_700_000_000_000;

function status(over: Partial<SpineStatus> = {}): SpineStatus {
  return {
    version: "0.1.0",
    enrolled: true,
    browserId: "b_abc123",
    owner: "wizard",
    streamState: "open",
    stopped: false,
    stopEpoch: 0,
    actionCount: 4,
    queueDepth: 0,
    offQueueCount: 0,
    attachedTabs: 0,
    lastFrameAt: NOW - 1000,
    settings: DEFAULT_SETTINGS,
    serverUrl: "https://browser-bridge.viktorbarzin.me",
    ...over,
  };
}

function entry(over: Partial<ActivityEntry> = {}): ActivityEntry {
  return { seq: 1, at: NOW - 2000, kind: "action", type: "input.click", ...over };
}

/** An entry with no action type, which is what every non-action kind is. */
function kindEntry(kind: ActivityEntry["kind"], seq = 1): ActivityEntry {
  return { seq, at: NOW - 2000, kind };
}

describe("the popup view", () => {
  it("names the identity this chrome is enrolled as", () => {
    const view = buildView(status(), [], NOW);
    expect(view.identity).toBe("wizard");
    expect(view.browserId).toBe("b_abc123");
    expect(view.connection).toBe("connected");
    expect(view.tone).toBe("live");
  });

  it("says so, and says what to do, when the browser is not enrolled", () => {
    const view = buildView(status({ enrolled: false }), [], NOW);
    // The connection label carries "not enrolled"; identity stays empty so
    // the header does not say it twice.
    expect(view.connection).toBe("not enrolled");
    expect(view.identity).toBe("");
    expect(view.tone).toBe("warn");
    // It names the control to press rather than a page to go and find: the
    // page no longer reopens on its own, so the popup's Connect is the way.
    expect(view.note).toContain("Connect");
  });

  it("counts the actions of the last minute and nothing older", () => {
    const entries = [
      entry({ seq: 1, at: NOW - 1000 }),
      entry({ seq: 2, at: NOW - 30000, kind: "enumeration", type: "tab.list" }),
      entry({ seq: 3, at: NOW - RECENT_WINDOW_MS - 1 }),
    ];
    expect(countRecent(entries, NOW)).toBe(2);
    expect(buildView(status(), entries, NOW).recentCount).toBe(2);
  });

  it("leaves attaches and detaches out of that count", () => {
    const entries = [kindEntry("attach", 1), kindEntry("detach", 2), kindEntry("stop", 3)];
    expect(countRecent(entries, NOW)).toBe(0);
  });

  it("names what is running, with the tab it is running on", () => {
    const view = buildView(
      status(),
      [entry({ outcome: "running", title: "Sign in to Example" })],
      NOW,
    );
    expect(view.current).toBe("input.click on Sign in to Example");
  });

  it("falls back to the action id when the feed has nothing running", () => {
    const view = buildView(status({ currentAction: "a_9xk" }), [], NOW);
    expect(view.current).toBe("running a_9xk");
  });

  // The feed is what replaces approval, so this is the load-bearing test.
  it("names the tab each entry touched, by title and origin", () => {
    const view = buildView(
      status(),
      [
        entry({
          seq: 7,
          at: NOW - 12000,
          type: "input.click",
          title: "Sign in to Example",
          origin: "https://example.com",
          path: "/login",
          owner: "user",
          outcome: "ok",
        }),
      ],
      NOW,
    );
    expect(view.feed[0]).toMatchObject({
      what: "input.click",
      title: "Sign in to Example",
      where: "https://example.com/login",
      owner: "user",
      outcome: "ok",
      when: "12s",
    });
  });

  it("shows an enumeration as its own line, because it read every tab", () => {
    const view = buildView(
      status(),
      [entry({ kind: "enumeration", type: "tab.list", title: "9 tabs in 2 windows" })],
      NOW,
    );
    expect(view.feed[0]).toMatchObject({ what: "tab.list", title: "9 tabs in 2 windows" });
  });

  it("puts the borrowing and the giving back into plain words", () => {
    const kinds: Array<[ActivityEntry["kind"], string]> = [
      ["attach", "took the tab"],
      ["detach", "gave the tab back"],
      ["autoDetach", "released an idle tab"],
      ["tabClosed", "the tab closed"],
      ["stop", "stopped"],
      ["resume", "resumed"],
    ];
    for (const [kind, expected] of kinds) {
      const view = buildView(status(), [kindEntry(kind)], NOW);
      expect(view.feed[0]?.what).toBe(expected);
    }
  });

  it("counts held tabs, which is what the detach-all button acts on", () => {
    expect(buildView(status({ attachedTabs: 3 }), [], NOW).attachedTabs).toBe(3);
  });

  it("shortens the times the way a small panel needs", () => {
    expect(ago(NOW, NOW)).toBe("now");
    expect(ago(NOW - 12000, NOW)).toBe("12s");
    expect(ago(NOW - 240000, NOW)).toBe("4m");
    expect(ago(NOW - 7200000, NOW)).toBe("2h");
  });

  it("renders something sensible before the worker has answered at all", () => {
    const view = buildView(undefined, [], NOW);
    expect(view.identity).toBe("not enrolled");
    expect(view.feed).toEqual([]);
    expect(view.primary).toBe("Stop");
  });
});

describe("the stop button", () => {
  function controller(send: (request: SpineRequest) => Promise<SpineResponse>) {
    const views: PopupView[] = [];
    const ctl = new PopupController({ send, now: () => NOW, onView: (view) => views.push(view) });
    return { ctl, views, last: () => views[views.length - 1] };
  }

  it("shows stopped before the request is even sent", async () => {
    let sent = false;
    const { ctl, views } = controller(async () => {
      sent = true;
      return { type: "status", status: status({ stopped: true }) };
    });
    const running = ctl.stop();
    // The first view is emitted synchronously, on the click.
    expect(views[0]?.stopped).toBe(true);
    expect(views[0]?.primary).toBe("Resume");
    expect(sent).toBe(true);
    await running;
  });

  // The case the kill switch exists for: the network is the problem.
  it("stays stopped when the request never comes back", async () => {
    const { ctl, last } = controller(() => new Promise<SpineResponse>(() => undefined));
    void ctl.stop();
    await Promise.resolve();
    expect(last()?.stopped).toBe(true);
    expect(last()?.primary).toBe("Resume");
  });

  it("stays stopped when the request fails outright, and says what it did", async () => {
    const { ctl, last } = controller(async () => {
      throw new Error("Could not establish connection");
    });
    await ctl.stop();
    expect(last()?.stopped).toBe(true);
    expect(last()?.note).toContain("Stopped here");
  });

  it("adopts the worker's answer once it arrives", async () => {
    const { ctl, last } = controller(async () => ({
      type: "status",
      status: status({ stopped: true, streamState: "halted", attachedTabs: 0 }),
    }));
    await ctl.stop();
    expect(last()?.stopped).toBe(true);
    expect(last()?.note).toContain("Stopped locally");
  });

  it("disables the button while the request is in flight and re-enables it after", async () => {
    let resolve: ((answer: SpineResponse) => void) | undefined;
    const { ctl, last } = controller(
      () => new Promise<SpineResponse>((done) => {
        resolve = done;
      }),
    );
    const running = ctl.stop();
    await Promise.resolve();
    expect(last()?.busy).toBe(true);
    resolve?.({ type: "status", status: status({ stopped: true }) });
    await running;
    expect(last()?.busy).toBe(false);
  });

  it("resumes, and the optimistic state does not stick", async () => {
    const send = vi.fn(async (request: SpineRequest): Promise<SpineResponse> => {
      if (request.type === "bb/resume") {
        return { type: "status", status: status({ stopped: false }) };
      }
      return { type: "status", status: status({ stopped: false }) };
    });
    const { ctl, last } = controller(send);
    await ctl.resume();
    expect(send).toHaveBeenCalledWith({ type: "bb/resume" });
    expect(last()?.stopped).toBe(false);
    expect(last()?.primary).toBe("Stop");
  });
});

describe("the panel's other two buttons", () => {
  it("asks the worker to give every borrowed tab back", async () => {
    const asked: SpineRequest[] = [];
    const ctl = new PopupController({
      send: async (request) => {
        asked.push(request);
        if (request.type === "bb/activity") {
          return { type: "activity", entries: [] };
        }
        return { type: "status", status: status({ attachedTabs: 0 }) };
      },
      now: () => NOW,
      onView: () => undefined,
    });
    await ctl.detachAll();
    expect(asked.map((request) => request.type)).toContain("bb/detach-all");
    expect(ctl.view().attachedTabs).toBe(0);
  });

  it("reads the status and the feed on a refresh", async () => {
    const asked: SpineRequest[] = [];
    const ctl = new PopupController({
      send: async (request) => {
        asked.push(request);
        return request.type === "bb/activity"
          ? { type: "activity", entries: [entry({ title: "A tab" })] }
          : { type: "status", status: status() };
      },
      now: () => NOW,
      onView: () => undefined,
    });
    await ctl.refresh();
    expect(asked.map((request) => request.type)).toEqual(["bb/status", "bb/activity"]);
    expect(ctl.view().feed[0]?.title).toBe("A tab");
  });

  it("says the worker is not answering rather than showing a frozen panel", async () => {
    const ctl = new PopupController({
      send: async () => {
        throw new Error("no receiving end");
      },
      now: () => NOW,
      onView: () => undefined,
    });
    await ctl.refresh();
    expect(ctl.view().note).toContain("did not answer");
  });
});

// Nothing opens the enrolment page on its own any more, except a first
// install. So an unlinked browser needs a way back from the popup, and
// before this the popup only said "open the enrolment page" with no button.
describe("the connect button", () => {
  function controller(send: (request: SpineRequest) => Promise<SpineResponse>) {
    const views: PopupView[] = [];
    const ctl = new PopupController({ send, now: () => NOW, onView: (view) => views.push(view) });
    return { ctl, views, last: () => views[views.length - 1] };
  }

  it("asks the worker to open the enrolment page", async () => {
    const sent: string[] = [];
    const { ctl } = controller(async (request) => {
      sent.push(request.type);
      return request.type === "bb/status"
        ? { type: "status", status: status({ enrolled: false }) }
        : { type: "ok" };
    });
    await ctl.connect();
    expect(sent).toContain("bb/enrol");
  });

  it("says a worker that did not answer, rather than failing quietly", async () => {
    const { ctl, last } = controller(async (request) => {
      if (request.type === "bb/enrol") {
        throw new Error("no receiver");
      }
      return { type: "status", status: status({ enrolled: false }) };
    });
    await ctl.connect();
    expect(last()?.note).toMatch(/did not answer/i);
  });

  it("tells an unlinked browser to press Connect", () => {
    const view = buildView(status({ enrolled: false }), [], NOW);
    expect(view.note).toMatch(/Connect/);
    expect(view.enrolled).toBe(false);
  });
});

// One build serves our server and any server a person runs. Our Connect
// opens our Authentik page, which means nothing to somebody else's users, so
// it shows only for our server; pairing with a code works everywhere.
describe("a browser on a server that is not ours", () => {
  const OTHER = "https://bb.other.example:8443/bb";

  it("offers Connect only while the extension uses our server", () => {
    expect(buildView(status({ enrolled: false }), [], NOW).canEnrol).toBe(true);
    expect(buildView(status({ enrolled: false, serverUrl: OTHER }), [], NOW).canEnrol).toBe(false);
    expect(buildView(status({ enrolled: false, serverUrl: "http://localhost:8080" }), [], NOW).canEnrol).toBe(false);
  });

  it("does not offer Connect before the worker has said which server it uses", () => {
    expect(buildView(undefined, [], NOW).canEnrol).toBe(false);
  });

  it("tells an unlinked browser on another server to pair with a code", () => {
    const view = buildView(status({ enrolled: false, serverUrl: OTHER }), [], NOW);
    expect(view.note).toMatch(/Pair with a code/);
    expect(view.note).not.toMatch(/Connect/);
  });

  it("names the server's host beside the identity, so a person sees where this Chrome is connected", () => {
    const view = buildView(status({ serverUrl: OTHER, owner: "alice" }), [], NOW);
    expect(view.identity).toBe("alice on bb.other.example:8443");
    expect(view.serverHost).toBe("bb.other.example:8443");
  });

  it("names no host for our server, which is where every existing browser is", () => {
    const view = buildView(status(), [], NOW);
    expect(view.identity).toBe("wizard");
    expect(view.serverHost).toBe("");
  });

  it("asks the worker to open the pairing page", async () => {
    const sent: string[] = [];
    const ctl = new PopupController({
      send: async (request) => {
        sent.push(request.type);
        return request.type === "bb/status"
          ? { type: "status", status: status({ enrolled: false }) }
          : { type: "ok" };
      },
      now: () => NOW,
      onView: () => undefined,
    });
    await ctl.pairWithCode();
    expect(sent).toContain("bb/pair-page");
  });
});
