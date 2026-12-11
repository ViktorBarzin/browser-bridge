// The eight input commands.
//
// What matters here is the CDP calls, because that is the whole difference
// between a click a site believes and a synthetic event it ignores. Each
// test asserts the Input domain calls that went out and the result that
// came back.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { keyDescriptor, modifierMask } from "../src/inputcommands.js";
import { CommandRig, pageFunctionArg } from "./commandrig.js";
import type { CdpCall } from "./commandrig.js";

/** The element every probe in this file reports. */
const BOX = { x: 100, y: 200, width: 40, height: 20 };
const POINT = { x: 120, y: 210 };

describe("the input commands", () => {
  let rig: CommandRig;
  let handle: string;

  beforeEach(async () => {
    rig = new CommandRig();
    await rig.start([{ id: 4471, url: "https://example.com/form", title: "Form" }]);
    handle = await rig.handleFor(4471);
    rig.page("probeElement", () => ({ found: true, tag: "button", visible: true, box: BOX, point: POINT }));
    rig.page("focusField", () => ({ found: true, editable: true, point: POINT }));
  });

  afterEach(() => {
    rig.stop();
  });

  function mouse(): CdpCall[] {
    return rig.cdpCalls("Input.dispatchMouseEvent");
  }

  function keys(): CdpCall[] {
    return rig.cdpCalls("Input.dispatchKeyEvent");
  }

  // ------------------------------------------------------------ input.click

  it("clicks where the element is, after finding it", async () => {
    const result = await rig.ok("input.click", { selector: "#go" }, { tab: handle });
    expect(result).toEqual({ clicked: true, selector: "#go", box: BOX });
    expect(mouse().map((call) => (call.params as { type: string }).type)).toEqual([
      "mouseMoved",
      "mousePressed",
      "mouseReleased",
    ]);
    expect(mouse()[1]?.params).toMatchObject({
      x: POINT.x,
      y: POINT.y,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
  });

  it("scrolls the element into view before measuring it", async () => {
    await rig.ok("input.click", { selector: "#go" }, { tab: handle });
    const call = rig.cdpCalls("Runtime.evaluate")[0];
    const arg = pageFunctionArg(String((call?.params as { expression: string }).expression));
    expect(arg["scroll"]).toBe(true);
  });

  it("moves the cursor overlay to the click, so the human sees where it landed", async () => {
    await rig.ok("input.click", { selector: "#go" }, { tab: handle });
    const painted = rig.injections.filter((injection) => injection.payload.mode === "paint");
    expect(painted.pop()?.payload).toMatchObject({ x: POINT.x, y: POINT.y });
  });

  it("takes explicit coordinates for a canvas, with no selector at all", async () => {
    const result = await rig.ok("input.click", { at: { x: 640, y: 480 } }, { tab: handle });
    expect(result).toEqual({ clicked: true });
    expect(rig.pageCalls()).not.toContain("probeElement");
    expect(mouse()[1]?.params).toMatchObject({ x: 640, y: 480 });
  });

  it("sends a second press with clickCount two for a double click", async () => {
    await rig.ok("input.click", { selector: "#go", double: true }, { tab: handle });
    const counts = mouse()
      .filter((call) => (call.params as { type: string }).type === "mousePressed")
      .map((call) => (call.params as { clickCount: number }).clickCount);
    expect(counts).toEqual([1, 2]);
  });

  it("dispatches the right button with the right bit", async () => {
    await rig.ok("input.click", { selector: "#go", button: "right" }, { tab: handle });
    expect(mouse()[1]?.params).toMatchObject({ button: "right", buttons: 2 });
  });

  it("names the selector when nothing matches", async () => {
    rig.page("probeElement", () => ({ found: false }));
    const error = await rig.fails("input.click", { selector: "#gone" }, { tab: handle });
    expect(error.code).toBe("selector_not_found");
    expect(error.message).toContain("#gone");
    expect(mouse()).toHaveLength(0);
  });

  // ------------------------------------------------------------- input.type

  it("focuses the field and inserts the text in one call", async () => {
    const result = await rig.ok(
      "input.type",
      { selector: "#who", text: "viktor" },
      { tab: handle },
    );
    expect(result).toEqual({ typed: true, chars: 6 });
    expect(rig.pageCalls()).toContain("focusField");
    expect(rig.cdpCalls("Input.insertText")[0]?.params).toEqual({ text: "viktor" });
  });

  it("empties the field first when asked", async () => {
    await rig.ok("input.type", { selector: "#who", text: "x", clear: true }, { tab: handle });
    const call = rig.cdpCalls("Runtime.evaluate")[0];
    expect(pageFunctionArg(String((call?.params as { expression: string }).expression))["clear"]).toBe(true);
  });

  it("types character by character when a delay is asked for", async () => {
    await rig.ok("input.type", { selector: "#who", text: "abc", delayMs: 10 }, { tab: handle });
    expect(rig.cdpCalls("Input.insertText")).toHaveLength(0);
    const typed = keys()
      .filter((call) => (call.params as { type: string }).type === "keyDown")
      .map((call) => (call.params as { text?: string }).text);
    expect(typed).toEqual(["a", "b", "c"]);
  });

  it("presses Enter after the text when submitKey is set", async () => {
    await rig.ok("input.type", { selector: "#who", text: "hi", submitKey: true }, { tab: handle });
    expect(keys()[0]?.params).toMatchObject({ key: "Enter", windowsVirtualKeyCode: 13 });
  });

  it("says typed is false for an element that takes no text", async () => {
    rig.page("focusField", () => ({ found: true, editable: false, point: POINT }));
    const result = await rig.ok("input.type", { selector: "div", text: "x" }, { tab: handle });
    expect(result).toEqual({ typed: false, chars: 1 });
  });

  it("counts characters, not code units", async () => {
    const result = await rig.ok("input.type", { selector: "#who", text: "ab\u{1F600}" }, { tab: handle });
    expect(result["chars"]).toBe(3);
  });

  // ------------------------------------------------------------- input.fill

  it("fills a whole form in one evaluation", async () => {
    rig.page("fillFields", (arg) => ({
      filled: (arg["fields"] as unknown[]).length,
      failed: [],
    }));
    const result = await rig.ok(
      "input.fill",
      {
        fields: [
          { selector: "#a", value: "1" },
          { selector: "#b", value: "2" },
        ],
      },
      { tab: handle },
    );
    expect(result).toEqual({ filled: 2, failed: [] });
    expect(rig.cdpCalls("Runtime.evaluate")).toHaveLength(1);
  });

  it("reports which field failed and why", async () => {
    rig.page("fillFields", () => ({
      filled: 1,
      failed: [{ selector: "#b", code: "selector_not_found", message: "nothing matches" }],
    }));
    const result = await rig.ok(
      "input.fill",
      { fields: [{ selector: "#a", value: "1" }, { selector: "#b", value: "2" }] },
      { tab: handle },
    );
    expect(result["filled"]).toBe(1);
    expect((result["failed"] as Array<{ selector: string }>)[0]?.selector).toBe("#b");
  });

  it("refuses a fill with no fields rather than reporting a success", async () => {
    const error = await rig.fails("input.fill", { fields: [] }, { tab: handle });
    expect(error.message).toContain("no fields");
  });

  // ----------------------------------------------------------- input.select

  it("selects an option and reports what the select offered", async () => {
    rig.page("selectOption", () => ({
      found: true,
      isSelect: true,
      matched: true,
      selected: "uk",
      options: ["United Kingdom", "Bulgaria"],
    }));
    const result = await rig.ok(
      "input.select",
      { selector: "#country", value: "uk" },
      { tab: handle },
    );
    expect(result).toEqual({ selected: "uk", options: ["United Kingdom", "Bulgaria"] });
  });

  it("passes the match mode through", async () => {
    rig.page("selectOption", () => ({ found: true, isSelect: true, matched: true, selected: "2", options: [] }));
    await rig.ok("input.select", { selector: "#c", value: "2", by: "index" }, { tab: handle });
    const call = rig.cdpCalls("Runtime.evaluate")[0];
    expect(pageFunctionArg(String((call?.params as { expression: string }).expression))["by"]).toBe("index");
  });

  it("lists the options in the hint when the value matches none of them", async () => {
    rig.page("selectOption", () => ({
      found: true,
      isSelect: true,
      matched: false,
      selected: "",
      options: ["One", "Two"],
    }));
    const error = await rig.fails("input.select", { selector: "#c", value: "Three" }, { tab: handle });
    expect(error.code).toBe("selector_not_found");
    expect(error.hint).toContain("One, Two");
  });

  it("says so when the selector matched something that is not a select", async () => {
    rig.page("selectOption", () => ({ found: true, isSelect: false, matched: false, selected: "", options: [] }));
    const error = await rig.fails("input.select", { selector: "div", value: "x" }, { tab: handle });
    expect(error.message).toContain("not a <select>");
  });

  // ------------------------------------------------------------ input.press

  it("presses a named key as a rawKeyDown and a keyUp", async () => {
    const result = await rig.ok("input.press", { key: "Escape" }, { tab: handle });
    expect(result).toEqual({ pressed: true });
    expect(keys().map((call) => (call.params as { type: string }).type)).toEqual([
      "rawKeyDown",
      "keyUp",
    ]);
    expect(keys()[0]?.params).toMatchObject({ key: "Escape", windowsVirtualKeyCode: 27 });
  });

  it("carries the modifiers as the bitmask chrome wants", async () => {
    await rig.ok("input.press", { key: "a", modifiers: ["ctrl", "shift"] }, { tab: handle });
    expect(keys()[0]?.params).toMatchObject({ modifiers: 10 });
  });

  it("suppresses the text when a modifier other than shift is held", async () => {
    await rig.ok("input.press", { key: "a", modifiers: ["ctrl"] }, { tab: handle });
    expect((keys()[0]?.params as { type: string }).type).toBe("rawKeyDown");
    expect((keys()[0]?.params as { text?: string }).text).toBeUndefined();
  });

  it("keeps the text for a plain letter, so the page receives it", async () => {
    await rig.ok("input.press", { key: "a" }, { tab: handle });
    expect(keys()[0]?.params).toMatchObject({ type: "keyDown", text: "a", code: "KeyA" });
  });

  // ------------------------------------------------------------ input.hover

  it("moves the pointer without pressing anything", async () => {
    const result = await rig.ok("input.hover", { selector: "#menu" }, { tab: handle });
    expect(result).toEqual({ hovered: true, box: BOX });
    expect(mouse()).toHaveLength(1);
    expect(mouse()[0]?.params).toMatchObject({ type: "mouseMoved", x: POINT.x, y: POINT.y });
  });

  // ----------------------------------------------------------- input.scroll

  it("scrolls by a delta and reports where the page ended up", async () => {
    rig.page("scrollPage", (arg) => ({
      found: true,
      scrollX: 0,
      scrollY: Number(arg["dy"] ?? 0),
      atBottom: false,
    }));
    const result = await rig.ok("input.scroll", { dy: 500 }, { tab: handle });
    expect(result).toEqual({ scrollX: 0, scrollY: 500, atBottom: false });
  });

  it("scrolls an element into view when given a selector", async () => {
    rig.page("scrollPage", () => ({ found: true, scrollX: 0, scrollY: 1200, atBottom: true }));
    const result = await rig.ok("input.scroll", { selector: "#footer" }, { tab: handle });
    expect(result["atBottom"]).toBe(true);
    const call = rig.cdpCalls("Runtime.evaluate")[0];
    expect(pageFunctionArg(String((call?.params as { expression: string }).expression))["selector"]).toBe(
      "#footer",
    );
  });

  it("scrolls inside a container and reports where the container ended up", async () => {
    rig.page("scrollPage", () => ({
      found: true,
      scrollX: 0,
      scrollY: 0,
      atBottom: false,
      container: { scrollTop: 550, scrollLeft: 0, scrollHeight: 4000, clientHeight: 600, atBottom: false },
    }));
    const result = await rig.ok("input.scroll", { container: ".kix-appview-editor", dy: 550 }, { tab: handle });
    expect(result["container"]).toEqual({
      scrollTop: 550,
      scrollLeft: 0,
      scrollHeight: 4000,
      clientHeight: 600,
      atBottom: false,
    });
    const call = rig.cdpCalls("Runtime.evaluate")[0];
    const arg = pageFunctionArg(String((call?.params as { expression: string }).expression));
    expect(arg).toMatchObject({ container: ".kix-appview-editor", dy: 550, selector: "" });
  });

  it("names a container that matches nothing", async () => {
    rig.page("scrollPage", () => ({ found: false, scrollX: 0, scrollY: 0, atBottom: false }));
    const error = await rig.fails("input.scroll", { container: "text=no pane" }, { tab: handle });
    expect(error.code).toBe("selector_not_found");
    expect(error.message).toContain("text=no pane");
  });

  it("fails a scroll to a selector that matches nothing", async () => {
    rig.page("scrollPage", () => ({ found: false, scrollX: 0, scrollY: 0, atBottom: false }));
    const error = await rig.fails("input.scroll", { selector: "#nope" }, { tab: handle });
    expect(error.code).toBe("selector_not_found");
  });

  // ----------------------------------------------------------- input.dialog

  it("says dialog_absent when no dialog is open", async () => {
    const error = await rig.fails("input.dialog", { accept: true }, { tab: handle });
    expect(error.code).toBe("dialog_absent");
  });

  it("handles the dialog it saw open, and names it", async () => {
    // Attach first, because the dialog event only arrives while attached.
    await rig.ok("tab.attach", { tab: handle });
    rig.fireEvent(4471, "Page.javascriptDialogOpening", {
      type: "confirm",
      message: "Delete everything?",
      defaultPrompt: "",
    });
    const result = await rig.ok(
      "input.dialog",
      { accept: true, promptText: "yes" },
      { tab: handle },
    );
    expect(result).toEqual({ handled: true, dialogType: "confirm", message: "Delete everything?" });
    expect(rig.cdpCalls("Page.handleJavaScriptDialog")[0]?.params).toEqual({
      accept: true,
      promptText: "yes",
    });
  });

  it("does not evaluate anything first, because the renderer is blocked", async () => {
    await rig.ok("tab.attach", { tab: handle });
    rig.fireEvent(4471, "Page.javascriptDialogOpening", { type: "alert", message: "hi" });
    await rig.ok("input.dialog", { accept: false }, { tab: handle });
    expect(rig.cdpCalls("Runtime.evaluate")).toHaveLength(0);
  });

  it("forgets the dialog once it is handled", async () => {
    await rig.ok("tab.attach", { tab: handle });
    rig.fireEvent(4471, "Page.javascriptDialogOpening", { type: "alert", message: "hi" });
    await rig.ok("input.dialog", { accept: true }, { tab: handle });
    const error = await rig.fails("input.dialog", { accept: true }, { tab: handle });
    expect(error.code).toBe("dialog_absent");
  });
});

describe("the key table", () => {
  it("maps the named keys chrome needs a virtual code for", () => {
    expect(keyDescriptor("Enter")).toEqual({ key: "Enter", code: "Enter", keyCode: 13, text: "\r" });
    expect(keyDescriptor("ArrowDown")).toEqual({ key: "ArrowDown", code: "ArrowDown", keyCode: 40 });
    expect(keyDescriptor("Space")).toMatchObject({ key: " ", keyCode: 32, text: " " });
  });

  it("accepts the lowercase spelling a human types", () => {
    expect(keyDescriptor("enter").keyCode).toBe(13);
    expect(keyDescriptor("escape").keyCode).toBe(27);
  });

  it("handles the function keys", () => {
    expect(keyDescriptor("F5")).toEqual({ key: "F5", code: "F5", keyCode: 116 });
    expect(keyDescriptor("f12")).toEqual({ key: "F12", code: "F12", keyCode: 123 });
  });

  it("takes a single character literally, which is what a shortcut key is", () => {
    expect(keyDescriptor("/")).toMatchObject({ key: "/", text: "/" });
    expect(keyDescriptor("7")).toMatchObject({ code: "Digit7", text: "7" });
  });

  it("dispatches an unknown name rather than dropping it", () => {
    expect(keyDescriptor("MediaPlayPause")).toEqual({
      key: "MediaPlayPause",
      code: "MediaPlayPause",
      keyCode: 0,
    });
  });

  it("adds the modifier bits together", () => {
    expect(modifierMask(["ctrl"])).toBe(2);
    expect(modifierMask(["alt", "shift"])).toBe(9);
    expect(modifierMask(["meta", "cmd"])).toBe(4);
    expect(modifierMask(["nonsense"])).toBe(0);
  });
});
