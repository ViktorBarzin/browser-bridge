// The five reading commands.
//
// Each one is checked for the same three things: the CDP calls it makes,
// the result shape the protocol names, and what it says when the selector
// matches nothing. The page's own answer is stubbed, because what the page
// would return is page behaviour and what the handler does with it is this
// extension's.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_MAX_CHARS, decodeBase64 } from "../src/readcommands.js";
import { CommandRig, pageFunctionArg } from "./commandrig.js";

describe("the reading commands", () => {
  let rig: CommandRig;
  let handle: string;

  beforeEach(async () => {
    rig = new CommandRig();
    await rig.start([{ id: 4471, url: "https://example.com/a", title: "A page" }]);
    handle = await rig.handleFor(4471);
  });

  afterEach(() => {
    rig.stop();
  });

  // ------------------------------------------------------------- read.text

  it("reads the document when no selector is given", async () => {
    rig.page("readText", () => ({ found: true, text: "hello world", total: 11, rest: "" }));
    const result = await rig.ok("read.text", {}, { tab: handle });
    expect(result).toEqual({ text: "hello world", truncated: false });
    expect(rig.pageCalls()).toContain("readText");
  });

  it("passes the selector and the cap into the page", async () => {
    rig.page("readText", () => ({ found: true, text: "x", total: 1, rest: "" }));
    await rig.ok("read.text", { selector: "#main", maxChars: 50 }, { tab: handle });
    const call = rig.cdpCalls("Runtime.evaluate")[0];
    const arg = pageFunctionArg(String((call?.params as { expression: string }).expression));
    expect(arg["selector"]).toBe("#main");
    expect(arg["maxChars"]).toBe(50);
  });

  it("caps maxChars at the protocol's limit", async () => {
    rig.page("readText", () => ({ found: true, text: "x", total: 1, rest: "" }));
    await rig.ok("read.text", { maxChars: 10_000_000 }, { tab: handle });
    const call = rig.cdpCalls("Runtime.evaluate")[0];
    const arg = pageFunctionArg(String((call?.params as { expression: string }).expression));
    expect(arg["maxChars"]).toBe(DEFAULT_MAX_CHARS);
  });

  it("spills the tail into a blob and says the read was truncated", async () => {
    rig.page("readText", () => ({
      found: true,
      text: "head",
      total: DEFAULT_MAX_CHARS + 20,
      rest: "the rest of it",
    }));
    const result = await rig.ok("read.text", {}, { tab: handle });
    expect(result).toEqual({ text: "head", truncated: true });
    const uploads = rig.blobs();
    expect(uploads).toHaveLength(1);
    expect(uploads[0]?.contentType).toContain("text/plain");
    const body = rig.results()[0];
    expect(body?.["blobId"]).toBe("bl_one");
  });

  it("names the selector that matched nothing", async () => {
    rig.page("readText", () => ({ found: false, text: "", total: 0, rest: "" }));
    const error = await rig.fails("read.text", { selector: ".missing" }, { tab: handle });
    expect(error.code).toBe("selector_not_found");
    expect(error.message).toContain(".missing");
  });

  it("tells an invalid selector apart from one that matched nothing", async () => {
    rig.page("readText", () => ({ found: false, invalid: true, text: "", total: 0, rest: "" }));
    const error = await rig.fails("read.text", { selector: "!!" }, { tab: handle });
    expect(error.message).toContain("not a valid locator");
  });

  // ------------------------------------------------------------- read.html

  it("reads outerHTML by default and innerHTML when asked", async () => {
    rig.page("readHtml", (arg) => ({
      found: true,
      html: arg["inner"] === true ? "<b>in</b>" : "<div><b>in</b></div>",
      total: 4,
      rest: "",
    }));
    const outer = await rig.ok("read.html", { selector: "div" }, { tab: handle });
    expect(outer["html"]).toBe("<div><b>in</b></div>");
    const inner = await rig.ok("read.html", { selector: "div", inner: true }, { tab: handle });
    expect(inner["html"]).toBe("<b>in</b>");
  });

  // ------------------------------------------------------------ read.query

  it("returns the matches with their boxes", async () => {
    rig.page("queryAll", () => ({
      count: 2,
      matches: [
        { index: 0, tag: "a", text: "One", visible: true, box: { x: 1, y: 2, width: 3, height: 4 } },
        { index: 1, tag: "a", text: "Two", visible: false },
      ],
    }));
    const result = await rig.ok("read.query", { selector: "a" }, { tab: handle });
    expect(result["count"]).toBe(2);
    expect((result["matches"] as unknown[])[0]).toMatchObject({ tag: "a", text: "One" });
  });

  it("passes the default max of ten and the attrs flag", async () => {
    rig.page("queryAll", () => ({ count: 0, matches: [] }));
    await rig.ok("read.query", { selector: "a", attrs: true }, { tab: handle });
    const call = rig.cdpCalls("Runtime.evaluate")[0];
    const arg = pageFunctionArg(String((call?.params as { expression: string }).expression));
    expect(arg["max"]).toBe(10);
    expect(arg["attrs"]).toBe(true);
  });

  it("treats zero matches as an answer, not a failure", async () => {
    rig.page("queryAll", () => ({ count: 0, matches: [] }));
    const result = await rig.ok("read.query", { selector: ".nope" }, { tab: handle });
    expect(result).toEqual({ count: 0, matches: [] });
  });

  it("passes the text, visibility and attribute filters into the page", async () => {
    rig.page("queryAll", () => ({ count: 0, matches: [] }));
    await rig.ok(
      "read.query",
      { selector: "button", text: "/save/i", visibleOnly: true, attrNames: ["aria-label", "data-value"] },
      { tab: handle },
    );
    const call = rig.cdpCalls("Runtime.evaluate")[0];
    const arg = pageFunctionArg(String((call?.params as { expression: string }).expression));
    expect(arg["text"]).toBe("/save/i");
    expect(arg["visibleOnly"]).toBe(true);
    expect(arg["attrNames"]).toEqual(["aria-label", "data-value"]);
  });

  it("names the locator syntax when the page could not parse one", async () => {
    rig.page("queryAll", () => ({ invalid: true, reason: "role=x[ is not a role= locator this understands", count: 0, matches: [] }));
    const error = await rig.fails("read.query", { selector: "role=x[" }, { tab: handle });
    expect(error.code).toBe("selector_not_found");
    expect(error.message).toContain("role= locator");
  });

  it("composes every page call from bundled source and JSON, with the locator engine last", async () => {
    rig.page("queryAll", () => ({ count: 0, matches: [] }));
    await rig.ok("read.query", { selector: "text=Save" }, { tab: handle });
    const expression = String((rig.cdpCalls("Runtime.evaluate")[0]?.params as { expression: string }).expression);
    expect(expression.startsWith("(function queryAll")).toBe(true);
    expect(expression).toContain("function locateAll");
  });

  // ------------------------------------------------------------- read.state

  it("reports the page state the page measured", async () => {
    const snapshot = {
      url: "https://example.com/a",
      title: "A page",
      origin: "https://example.com",
      readyState: "complete",
      visibilityState: "visible",
      hasFocus: true,
      viewport: { width: 1280, height: 720, devicePixelRatio: 2 },
      scroll: { x: 0, y: 40 },
      frames: [],
    };
    rig.page("pageSnapshot", () => snapshot);
    const result = await rig.ok("read.state", {}, { tab: handle });
    expect(result).toEqual(snapshot);
  });

  // ----------------------------------------------------------- read.storage

  it("reads localStorage under a prefix, with the defaults the protocol names", async () => {
    rig.page("readStorage", () => ({ count: 1, items: [{ key: "tl:a", value: "grid", truncated: false }] }));
    const result = await rig.ok("read.storage", { prefix: "tl:" }, { tab: handle });
    expect(result).toEqual({ count: 1, items: [{ key: "tl:a", value: "grid", truncated: false }] });
    const arg = pageFunctionArg(String((rig.cdpCalls("Runtime.evaluate")[0]?.params as { expression: string }).expression));
    expect(arg).toMatchObject({ session: false, prefix: "tl:", max: 50, maxValueChars: 2000 });
  });

  it("reads sessionStorage when asked", async () => {
    rig.page("readStorage", () => ({ count: 0, items: [] }));
    await rig.ok("read.storage", { session: true }, { tab: handle });
    const arg = pageFunctionArg(String((rig.cdpCalls("Runtime.evaluate")[0]?.params as { expression: string }).expression));
    expect(arg["session"]).toBe(true);
  });

  it("fails a storage read the page refused", async () => {
    rig.page("readStorage", () => ({ count: 0, items: [], error: "SecurityError: access denied" }));
    const error = await rig.fails("read.storage", {}, { tab: handle });
    expect(error.code).toBe("js_error");
    expect(error.message).toContain("SecurityError");
  });

  // ------------------------------------------------------------- read.fetch

  it("fetches inside the page, awaiting the promise, and returns the response", async () => {
    rig.page("pageFetch", () => ({
      ok: true,
      status: 200,
      statusText: "OK",
      url: "https://example.com/api/x",
      redirected: false,
      headers: { "content-type": "application/json" },
      body: '{"ok":true}',
      total: 11,
      rest: "",
    }));
    const result = await rig.ok(
      "read.fetch",
      { url: "/api/x", method: "post", headers: { "x-a": "1" }, body: "{}" },
      { tab: handle },
    );
    expect(result).toEqual({
      status: 200,
      statusText: "OK",
      url: "https://example.com/api/x",
      redirected: false,
      headers: { "content-type": "application/json" },
      body: '{"ok":true}',
      truncated: false,
    });
    const call = rig.cdpCalls("Runtime.evaluate")[0];
    expect((call?.params as { awaitPromise: boolean }).awaitPromise).toBe(true);
    const arg = pageFunctionArg(String((call?.params as { expression: string }).expression));
    expect(arg).toMatchObject({ url: "/api/x", method: "POST", headers: { "x-a": "1" }, body: "{}", hasBody: true });
  });

  it("spills a long response body into a blob", async () => {
    rig.page("pageFetch", () => ({
      ok: true,
      status: 200,
      statusText: "OK",
      url: "https://example.com/big",
      redirected: false,
      headers: {},
      body: "head",
      total: 999999,
      rest: "the rest",
    }));
    const result = await rig.ok("read.fetch", { url: "https://example.com/big", maxChars: 4 }, { tab: handle });
    expect(result["truncated"]).toBe(true);
    expect(rig.blobs()).toHaveLength(1);
  });

  it("refuses a fetch with no url, and reports a request that never got a response", async () => {
    const missing = await rig.fails("read.fetch", {}, { tab: handle });
    expect(missing.code).toBe("internal");
    rig.page("pageFetch", () => ({
      ok: false,
      error: "TypeError: Failed to fetch",
      status: 0,
      statusText: "",
      url: "https://example.com/x",
      redirected: false,
      headers: {},
      body: "",
      total: 0,
      rest: "",
    }));
    const failed = await rig.fails("read.fetch", { url: "https://example.com/x" }, { tab: handle });
    expect(failed.code).toBe("navigation_failed");
    expect(failed.message).toContain("Failed to fetch");
  });

  // ------------------------------------------------------- read.screenshot

  it("captures the viewport and uploads the bytes as a blob", async () => {
    rig.reply("Page.captureScreenshot", { data: btoa("PNGDATA") });
    rig.reply("Page.getLayoutMetrics", { cssLayoutViewport: { clientWidth: 800, clientHeight: 600 } });
    const result = await rig.ok("read.screenshot", {}, { tab: handle });
    expect(result).toEqual({ blobId: "bl_one", width: 800, height: 600, bytes: 7 });
    expect(rig.blobs()[0]?.contentType).toBe("image/png");
    const shot = rig.cdpCalls("Page.captureScreenshot")[0];
    expect((shot?.params as { format: string }).format).toBe("png");
    expect((shot?.params as { clip?: unknown }).clip).toBeUndefined();
  });

  it("clips a full-page capture to the content size", async () => {
    rig.reply("Page.captureScreenshot", { data: btoa("X") });
    rig.reply("Page.getLayoutMetrics", { cssContentSize: { width: 1200, height: 4000 } });
    const result = await rig.ok("read.screenshot", { fullPage: true }, { tab: handle });
    expect(result).toMatchObject({ width: 1200, height: 4000 });
    const shot = rig.cdpCalls("Page.captureScreenshot")[0];
    expect((shot?.params as { clip: unknown; captureBeyondViewport: boolean })).toMatchObject({
      clip: { x: 0, y: 0, width: 1200, height: 4000, scale: 1 },
      captureBeyondViewport: true,
    });
  });

  it("clips to an element, in page coordinates", async () => {
    rig.page("elementClip", () => ({ found: true, x: 10, y: 420, width: 300, height: 90 }));
    rig.reply("Page.captureScreenshot", { data: btoa("Y") });
    const result = await rig.ok("read.screenshot", { selector: "#card" }, { tab: handle });
    expect(result).toMatchObject({ width: 300, height: 90 });
    const shot = rig.cdpCalls("Page.captureScreenshot")[0];
    expect((shot?.params as { clip: unknown }).clip).toEqual({
      x: 10,
      y: 420,
      width: 300,
      height: 90,
      scale: 1,
    });
  });

  it("refuses an element with no size rather than capturing nothing", async () => {
    rig.page("elementClip", () => ({ found: true, x: 0, y: 0, width: 0, height: 0 }));
    const error = await rig.fails("read.screenshot", { selector: "#hidden" }, { tab: handle });
    expect(error.code).toBe("selector_not_found");
    expect(error.message).toContain("no size");
  });

  it("sends jpeg quality only for a jpeg", async () => {
    rig.reply("Page.captureScreenshot", { data: btoa("J") });
    rig.reply("Page.getLayoutMetrics", { cssLayoutViewport: { clientWidth: 1, clientHeight: 1 } });
    await rig.ok("read.screenshot", { format: "jpeg", quality: 60 }, { tab: handle });
    expect(rig.cdpCalls("Page.captureScreenshot")[0]?.params).toMatchObject({
      format: "jpeg",
      quality: 60,
    });
    expect(rig.blobs()[0]?.contentType).toBe("image/jpeg");
  });

  it("fails the action when the blob will not upload, rather than reporting a blob nobody can fetch", async () => {
    rig.reply("Page.captureScreenshot", { data: btoa("Z") });
    rig.reply("Page.getLayoutMetrics", { cssLayoutViewport: { clientWidth: 1, clientHeight: 1 } });
    rig.blobId = "";
    const error = await rig.fails("read.screenshot", {}, { tab: handle });
    expect(error.code).toBe("internal");
    expect(error.message).toContain("could not be uploaded");
  });

  it("decodes base64 without a dependency", () => {
    expect([...decodeBase64(btoa("hi"))]).toEqual([104, 105]);
  });
});
