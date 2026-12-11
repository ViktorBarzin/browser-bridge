// The pairing page's model: what connect.html shows for a pasted link, and
// what its one button sends.
//
// The page exists so a person sees exactly which server gets this browser
// before anything is sent, so the tests are mostly about what is shown
// before the click and that nothing goes out until then.

import { describe, expect, it } from "vitest";
import { ConnectController, GRANT_SENTENCE, planPairing, type ConnectView } from "../src/connectmodel.js";
import type { SpineRequest, SpineResponse, SpineStatus } from "../src/messages.js";
import { DEFAULT_SETTINGS } from "../src/protocol.js";

const OURS = "https://browser-bridge.viktorbarzin.me";

function status(over: Partial<SpineStatus> = {}): SpineStatus {
  return {
    version: "0.2.0",
    enrolled: false,
    streamState: "idle",
    stopped: false,
    stopEpoch: 0,
    actionCount: 0,
    queueDepth: 0,
    offQueueCount: 0,
    attachedTabs: 0,
    lastFrameAt: 0,
    settings: DEFAULT_SETTINGS,
    serverUrl: OURS,
    ...over,
  };
}

describe("planPairing", () => {
  const unpaired = { serverUrl: OURS, enrolled: false };

  it("waits quietly for input", () => {
    expect(planPairing("", unpaired)).toEqual({ kind: "empty" });
    expect(planPairing("  ", unpaired)).toEqual({ kind: "empty" });
  });

  it("names the origin, punycode, and the path apart from it", () => {
    const plan = planPairing("https://bücher.example/bb#k7m2qx", unpaired);
    expect(plan).toMatchObject({
      kind: "ready",
      server: "https://xn--bcher-kva.example/bb",
      origin: "https://xn--bcher-kva.example",
      path: "/bb",
      code: "K7M2QX",
      warning: "",
    });
  });

  it("shows the parser's reason for a link it refuses", () => {
    const plan = planPairing("http://192.168.1.5:8080#K7M2QX", unpaired);
    expect(plan.kind).toBe("invalid");
    expect(plan.kind === "invalid" && plan.error).toMatch(/localhost/);
  });

  it("pairs a bare code with the server already in use", () => {
    const plan = planPairing("K7M2QX", { serverUrl: "https://bb.example.com/", enrolled: false });
    expect(plan).toMatchObject({ kind: "ready", server: "https://bb.example.com", origin: "https://bb.example.com" });
  });

  it("cannot place a bare code before the worker has said which server it uses", () => {
    expect(planPairing("K7M2QX", undefined).kind).toBe("invalid");
  });

  it("warns that pairing replaces a connection to another server, and names that origin", () => {
    const plan = planPairing("https://bb.example.com#K7M2QX", { serverUrl: OURS, enrolled: true });
    expect(plan.kind === "ready" && plan.warning).toBe(
      "This Chrome is connected to https://browser-bridge.viktorbarzin.me. Pairing replaces that connection.",
    );
  });

  it("names the old path too, when only the path differs", () => {
    const plan = planPairing("https://example.com/new#K7M2QX", {
      serverUrl: "https://example.com/old",
      enrolled: true,
    });
    expect(plan.kind === "ready" && plan.warning).toContain("https://example.com/old.");
  });

  it("warns that pairing again with the same server replaces the enrolment", () => {
    const plan = planPairing("https://bb.example.com#K7M2QX", {
      serverUrl: "https://bb.example.com",
      enrolled: true,
    });
    expect(plan.kind === "ready" && plan.warning).toMatch(/already enrolled with this server/);
  });

  it("states what the server will be able to do", () => {
    expect(GRANT_SENTENCE).toBe(
      "This server will be able to see and drive every tab in this Chrome without asking.",
    );
  });
});

describe("ConnectController", () => {
  function harness(answer: (request: SpineRequest) => Promise<SpineResponse>) {
    const sent: SpineRequest[] = [];
    const views: ConnectView[] = [];
    const ctl = new ConnectController({
      send: async (request) => {
        sent.push(request);
        return answer(request);
      },
      onView: (view) => views.push(view),
    });
    return { ctl, sent, last: () => views[views.length - 1] };
  }

  it("sends nothing but a status read until Pair is pressed", async () => {
    const { ctl, sent, last } = harness(async () => ({ type: "status", status: status() }));
    await ctl.load();
    ctl.setInput("https://bb.example.com#K7M2QX");
    expect(sent.map((request) => request.type)).toEqual(["bb/status"]);
    expect(last()?.canPair).toBe(true);
    expect(last()?.plan).toMatchObject({ kind: "ready", origin: "https://bb.example.com" });
  });

  it("sends the code and the server it showed, then says where it is connected", async () => {
    const { ctl, sent, last } = harness(async (request) =>
      request.type === "bb/pair"
        ? { type: "status", status: status({ enrolled: true, serverUrl: "https://bb.example.com" }) }
        : { type: "status", status: status() },
    );
    await ctl.load();
    ctl.setInput("https://bb.example.com#k7m2qx");
    await ctl.pair();
    expect(sent[1]).toEqual({ type: "bb/pair", code: "K7M2QX", server: "https://bb.example.com" });
    expect(last()?.phase).toBe("paired");
    expect(last()?.message).toBe("Paired. This Chrome is now connected to https://bb.example.com.");
    expect(last()?.canPair).toBe(false);
    // The connection it just made is not one the page should warn about.
    expect(last()?.plan).toMatchObject({ kind: "ready", warning: "" });
  });

  it("shows the server's own error message when the pairing fails, and allows another try", async () => {
    const { ctl, last } = harness(async (request) =>
      request.type === "bb/pair"
        ? { type: "error", message: "that code is wrong or has expired" }
        : { type: "status", status: status() },
    );
    await ctl.load();
    ctl.setInput("https://bb.example.com#K7M2QX");
    await ctl.pair();
    expect(last()?.phase).toBe("failed");
    expect(last()?.message).toBe("that code is wrong or has expired");
    expect(last()?.canPair).toBe(true);
  });

  it("says so when the worker does not answer", async () => {
    const { ctl, last } = harness(async (request) => {
      if (request.type === "bb/pair") {
        throw new Error("no receiver");
      }
      return { type: "status", status: status() };
    });
    await ctl.load();
    ctl.setInput("https://bb.example.com#K7M2QX");
    await ctl.pair();
    expect(last()?.phase).toBe("failed");
    expect(last()?.message).toMatch(/did not answer/);
  });

  it("refuses to pair a link it could not parse", async () => {
    const { ctl, sent, last } = harness(async () => ({ type: "status", status: status() }));
    await ctl.load();
    ctl.setInput("http://bb.example.com#K7M2QX");
    await ctl.pair();
    expect(sent.map((request) => request.type)).toEqual(["bb/status"]);
    expect(last()?.canPair).toBe(false);
  });

  it("does not offer Pair until it knows what the pairing would replace", async () => {
    const { ctl, last } = harness(async () => {
      throw new Error("no receiver");
    });
    await ctl.load();
    ctl.setInput("https://bb.example.com#K7M2QX");
    expect(last()?.canPair).toBe(false);
    expect(last()?.message).toMatch(/did not answer/);
  });

  it("sends one request for a double click", async () => {
    let release: () => void = () => undefined;
    const { ctl, sent } = harness(async (request) => {
      if (request.type === "bb/pair") {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return { type: "status", status: status() };
    });
    await ctl.load();
    ctl.setInput("https://bb.example.com#K7M2QX");
    const first = ctl.pair();
    const second = ctl.pair();
    release();
    await Promise.all([first, second]);
    expect(sent.filter((request) => request.type === "bb/pair")).toHaveLength(1);
  });

  it("goes back to editing when the link changes after a failure", async () => {
    const { ctl, last } = harness(async (request) =>
      request.type === "bb/pair" ? { type: "error", message: "no" } : { type: "status", status: status() },
    );
    await ctl.load();
    ctl.setInput("https://bb.example.com#K7M2QX");
    await ctl.pair();
    ctl.setInput("https://bb.example.com#K7M2QY");
    expect(last()?.phase).toBe("editing");
    expect(last()?.message).toBe("");
  });
});
