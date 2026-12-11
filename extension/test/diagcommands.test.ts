// The three diagnostic commands, driven through real CDP events.
//
// Everything console and network report arrives as an event while the tab
// is attached, so these tests fire the events Chrome would fire and then
// ask the command what it makes of them.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { conditionsFor, familiesFor } from "../src/diagcommands.js";
import { CommandRig } from "./commandrig.js";

/** One Runtime.consoleAPICalled, in the shape Chrome sends. */
function consoleEvent(type: string, text: string, at = 1_700_000_000_000): Record<string, unknown> {
  return {
    type,
    timestamp: at,
    args: [{ type: "string", value: text }],
    stackTrace: { callFrames: [{ url: "https://example.com/app.js", lineNumber: 41 }] },
  };
}

describe("the diagnostic commands", () => {
  let rig: CommandRig;
  let handle: string;

  beforeEach(async () => {
    rig = new CommandRig();
    await rig.start([{ id: 4471, url: "https://example.com/app", title: "App" }]);
    handle = await rig.handleFor(4471);
    // Attaching is what turns the capture on, exactly as a real action does.
    await rig.ok("tab.attach", { tab: handle });
  });

  afterEach(() => {
    rig.stop();
  });

  // ---------------------------------------------------------- diag.console

  it("enables the three capture domains on the attach", async () => {
    const enabled = rig.cdpCalls().map((call) => call.method);
    expect(enabled).toEqual(expect.arrayContaining(["Page.enable", "Runtime.enable", "Network.enable"]));
  });

  it("reports the lines the page printed, with their source", async () => {
    rig.fireEvent(4471, "Runtime.consoleAPICalled", consoleEvent("log", "hello"));
    rig.fireEvent(4471, "Runtime.consoleAPICalled", consoleEvent("error", "boom"));
    const result = await rig.ok("diag.console", {}, { tab: handle });
    expect(result["count"]).toBe(2);
    const entries = result["entries"] as Array<Record<string, unknown>>;
    expect(entries).toHaveLength(2);
    expect(entries[1]).toMatchObject({
      level: "error",
      text: "boom",
      source: "https://example.com/app.js",
      line: 42,
    });
  });

  it("filters by level and counts only what matched", async () => {
    rig.fireEvent(4471, "Runtime.consoleAPICalled", consoleEvent("log", "one"));
    rig.fireEvent(4471, "Runtime.consoleAPICalled", consoleEvent("warning", "two"));
    rig.fireEvent(4471, "Runtime.consoleAPICalled", consoleEvent("error", "three"));
    const result = await rig.ok("diag.console", { level: "warn" }, { tab: handle });
    expect(result["count"]).toBe(1);
    expect((result["entries"] as Array<{ text: string }>)[0]?.text).toBe("two");
  });

  it("takes the tail by default and the head when asked", async () => {
    for (let i = 0; i < 5; i++) {
      rig.fireEvent(4471, "Runtime.consoleAPICalled", consoleEvent("log", `line ${i}`));
    }
    const tail = await rig.ok("diag.console", { tail: 2 }, { tab: handle });
    expect((tail["entries"] as Array<{ text: string }>).map((entry) => entry.text)).toEqual([
      "line 3",
      "line 4",
    ]);
    const head = await rig.ok("diag.console", { head: 2 }, { tab: handle });
    expect((head["entries"] as Array<{ text: string }>).map((entry) => entry.text)).toEqual([
      "line 0",
      "line 1",
    ]);
  });

  it("answers with a count alone when that is all that was asked", async () => {
    rig.fireEvent(4471, "Runtime.consoleAPICalled", consoleEvent("log", "one"));
    const result = await rig.ok("diag.console", { countOnly: true }, { tab: handle });
    expect(result).toEqual({ count: 1 });
  });

  it("empties the buffer when --clear is passed, after reporting it", async () => {
    rig.fireEvent(4471, "Runtime.consoleAPICalled", consoleEvent("log", "one"));
    const first = await rig.ok("diag.console", { clear: true }, { tab: handle });
    expect(first["count"]).toBe(1);
    const second = await rig.ok("diag.console", {}, { tab: handle });
    expect(second["count"]).toBe(0);
  });

  // ---------------------------------------------------------- diag.network

  function request(cdpId: string, url: string, type = "XHR", method = "GET"): void {
    rig.fireEvent(4471, "Network.requestWillBeSent", {
      requestId: cdpId,
      request: { url, method, headers: { accept: "*/*" } },
      type,
      timestamp: 100,
    });
  }

  function finish(cdpId: string, status: number, bytes: number, at = 100.25): void {
    rig.fireEvent(4471, "Network.responseReceived", {
      requestId: cdpId,
      response: { status, mimeType: "application/json", headers: { "content-type": "application/json" } },
    });
    rig.fireEvent(4471, "Network.loadingFinished", {
      requestId: cdpId,
      encodedDataLength: bytes,
      timestamp: at,
    });
  }

  it("lists what the page fetched, with status, size and duration", async () => {
    request("r1", "https://example.com/api/one");
    finish("r1", 200, 1024);
    const result = await rig.ok("diag.network", {}, { tab: handle });
    expect(result["count"]).toBe(1);
    expect((result["requests"] as Array<Record<string, unknown>>)[0]).toEqual({
      id: 1,
      method: "GET",
      url: "https://example.com/api/one",
      status: 200,
      type: "XHR",
      bytes: 1024,
      ms: 250,
    });
  });

  it("filters by resource type", async () => {
    request("r1", "https://example.com/a.js", "Script");
    request("r2", "https://example.com/api", "XHR");
    const result = await rig.ok("diag.network", { types: ["script"] }, { tab: handle });
    expect(result["count"]).toBe(1);
    expect((result["requests"] as Array<{ url: string }>)[0]?.url).toBe("https://example.com/a.js");
  });

  it("leaves the previous page's requests out unless they are asked for", async () => {
    request("r1", "https://example.com/old");
    // A new top-level document starts a new epoch.
    rig.fireEvent(4471, "Network.requestWillBeSent", {
      requestId: "r2",
      request: { url: "https://example.com/next", method: "GET", headers: {} },
      type: "Document",
      frameId: "F1",
      loaderId: "L2",
      timestamp: 200,
    });
    request("r3", "https://example.com/new");

    const current = await rig.ok("diag.network", {}, { tab: handle });
    expect((current["requests"] as Array<{ url: string }>).map((entry) => entry.url)).toEqual([
      "https://example.com/next",
      "https://example.com/new",
    ]);
    const everything = await rig.ok("diag.network", { includePreNav: true }, { tab: handle });
    expect(everything["count"]).toBe(3);
  });

  it("returns the single form with headers when one request is named", async () => {
    request("r1", "https://example.com/api/one", "XHR", "POST");
    finish("r1", 201, 12);
    const result = await rig.ok("diag.network", { requestId: 1 }, { tab: handle });
    expect(result["request"]).toMatchObject({
      id: 1,
      method: "POST",
      status: 201,
      mimeType: "application/json",
      requestHeaders: { accept: "*/*" },
      responseHeaders: { "content-type": "application/json" },
    });
  });

  it("uploads the response body as a blob when it is asked for", async () => {
    request("r1", "https://example.com/api/one");
    finish("r1", 200, 12);
    rig.reply("Network.getResponseBody", { body: '{"ok":true}', base64Encoded: false });
    const result = await rig.ok("diag.network", { requestId: 1, wantBody: true }, { tab: handle });
    expect(result["responseBlobId"]).toBe("bl_one");
    const uploaded = rig.blobs()[0];
    expect(uploaded?.contentType).toBe("application/json");
    // The bytes go up raw, not wrapped in a JSON envelope.
    expect(new TextDecoder().decode(uploaded?.raw as ArrayBuffer)).toBe('{"ok":true}');
  });

  it("names the id range when the request asked for was never captured", async () => {
    request("r1", "https://example.com/api/one");
    const error = await rig.fails("diag.network", { requestId: 9 }, { tab: handle });
    expect(error.message).toContain("no captured request 9");
    expect(error.hint).toContain("ids run 1 to 1");
  });

  it("carries the post data of a request that had one", async () => {
    rig.fireEvent(4471, "Network.requestWillBeSent", {
      requestId: "r1",
      request: { url: "https://example.com/form", method: "POST", headers: {}, hasPostData: true },
      type: "Document",
      timestamp: 1,
    });
    rig.reply("Network.getRequestPostData", { postData: "a=1&b=2" });
    const result = await rig.ok("diag.network", { requestId: 1 }, { tab: handle });
    expect((result["request"] as { postData: string }).postData).toBe("a=1&b=2");
  });

  // ---------------------------------------------------------- diag.emulate

  it("forces a colour scheme through the emulated media", async () => {
    const result = await rig.ok("diag.emulate", { colorScheme: "dark" }, { tab: handle });
    expect(result).toEqual({ applied: ["colorScheme"], cleared: [] });
    expect(rig.cdpCalls("Emulation.setEmulatedMedia")[0]?.params).toEqual({
      features: [{ name: "prefers-color-scheme", value: "dark" }],
    });
  });

  it("sets a viewport and its touch emulation together", async () => {
    const result = await rig.ok(
      "diag.emulate",
      { viewport: { width: 390, height: 844, dpr: 3, mobile: true, touch: true } },
      { tab: handle },
    );
    expect(result["applied"]).toEqual(["viewport"]);
    expect(rig.cdpCalls("Emulation.setDeviceMetricsOverride")[0]?.params).toEqual({
      width: 390,
      height: 844,
      deviceScaleFactor: 3,
      mobile: true,
    });
    expect(rig.cdpCalls("Emulation.setTouchEmulationEnabled")[0]?.params).toEqual({
      enabled: true,
      maxTouchPoints: 5,
    });
  });

  it("throttles the network with devtools' own numbers", async () => {
    await rig.ok("diag.emulate", { network: "slow-3g" }, { tab: handle });
    expect(rig.cdpCalls("Network.emulateNetworkConditions")[0]?.params).toEqual(
      conditionsFor("slow-3g"),
    );
  });

  it("clears rather than applies when the value is the neutral one", async () => {
    const result = await rig.ok(
      "diag.emulate",
      { network: "none", colorScheme: "auto", cpuThrottle: 1 },
      { tab: handle },
    );
    expect(result["applied"]).toEqual([]);
    expect(result["cleared"]).toEqual(expect.arrayContaining(["colorScheme", "cpu", "network"]));
  });

  it("applies geolocation, the user agent and extra headers", async () => {
    const result = await rig.ok(
      "diag.emulate",
      {
        geolocation: { lat: 51.5, lon: -0.12 },
        userAgent: "bb/1.0",
        extraHeaders: { "x-debug": "1" },
      },
      { tab: handle },
    );
    expect(result["applied"]).toEqual(["geolocation", "userAgent", "headers"]);
    expect(rig.cdpCalls("Emulation.setGeolocationOverride")[0]?.params).toEqual({
      latitude: 51.5,
      longitude: -0.12,
      accuracy: 10,
    });
    expect(rig.cdpCalls("Network.setExtraHTTPHeaders")[0]?.params).toEqual({
      headers: { "x-debug": "1" },
    });
  });

  it("puts everything back on --reset", async () => {
    await rig.ok("diag.emulate", { viewport: { width: 390, height: 844 } }, { tab: handle });
    const result = await rig.ok("diag.emulate", { reset: true }, { tab: handle });
    expect(result["applied"]).toEqual([]);
    expect(result["cleared"]).toContain("viewport");
    expect(rig.cdpCalls("Emulation.clearDeviceMetricsOverride")).toHaveLength(1);
    expect(rig.cdpCalls("Emulation.clearGeolocationOverride")).toHaveLength(1);
  });

  it("refuses an emulate that would change nothing", async () => {
    const error = await rig.fails("diag.emulate", {}, { tab: handle });
    expect(error.hint).toContain("--reset");
  });

  it("makes the detach report which override families died with the session", async () => {
    await rig.ok(
      "diag.emulate",
      { viewport: { width: 390, height: 844 }, network: "slow-3g" },
      { tab: handle },
    );
    const detached = await rig.ok("tab.detach", { tab: handle }, { lane: "offQueue" });
    expect(detached["clearedOverrides"]).toEqual(
      expect.arrayContaining(["emulation", "network"]),
    );
  });

  it("stops reporting an override family once it has been reset", async () => {
    await rig.ok("diag.emulate", { network: "slow-3g" }, { tab: handle });
    await rig.ok("diag.emulate", { reset: true }, { tab: handle });
    const detached = await rig.ok("tab.detach", { tab: handle }, { lane: "offQueue" });
    expect(detached["clearedOverrides"]).toBeUndefined();
  });

  it("sorts the applied names into the two families section 11.5 names", () => {
    expect(familiesFor(["viewport", "cpu"])).toEqual(["emulation"]);
    expect(familiesFor(["network", "headers"])).toEqual(["network"]);
    expect(familiesFor(["viewport", "headers"])).toEqual(["emulation", "network"]);
  });
});
