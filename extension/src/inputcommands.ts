// The eight input commands: everything that puts something INTO the page.
//
// Two decisions run through all of them.
//
// Input goes through the CDP Input domain rather than through synthetic
// DOM events, because a dispatched `new MouseEvent('click')` has
// isTrusted: false and a large number of real sites ignore it. An
// Input.dispatchMouseEvent is indistinguishable from a human's click, which
// is the entire point of driving a real browser.
//
// The coordinates come from the page. An element has to be found, scrolled
// into view and measured before anything can be aimed at it, and all three
// happen in one evaluation so the number the click uses is the number the
// element had at the moment it was measured.

import { ActionFailure } from "./errors.js";
import {
  boolParam,
  numberParam,
  objectParam,
  params,
  stringArrayParam,
  stringParam,
  type CommandContext,
} from "./commands.js";
import {
  fillFields,
  focusField,
  inPage,
  invalidLocator,
  probeElement,
  scrollPage,
  selectOption,
  type ElementProbe,
  type FillOutcome,
  type FocusOutcome,
  type Rect,
  type ScrollOutcome,
  type SelectOutcome,
} from "./page.js";

/** CDP's modifier bits. */
export const MODIFIER_BITS: Readonly<Record<string, number>> = {
  alt: 1,
  ctrl: 2,
  control: 2,
  meta: 4,
  command: 4,
  cmd: 4,
  shift: 8,
};

/** CDP's mouse button bits, for the buttons field on a press. */
const BUTTON_BITS: Readonly<Record<string, number>> = { left: 1, right: 2, middle: 4 };

/** How long one character waits when --delay was not asked for. */
export const DEFAULT_TYPE_DELAY_MS = 0;

export async function clickCommand(ctx: CommandContext): Promise<{
  clicked: boolean;
  selector?: string;
  box?: Rect;
}> {
  const bag = params(ctx.frame);
  const selector = stringParam(bag, "selector");
  const at = pointParam(bag, "at");
  const button = normaliseButton(stringParam(bag, "button"));
  const double = boolParam(bag, "double");
  if (selector === undefined && at === undefined) {
    throw new ActionFailure("internal", "input.click was sent with neither a selector nor a point");
  }
  const target = await ctx.target({ attach: true });
  const tabId = target.live.id;

  let point = at;
  let box: Rect | undefined;
  if (selector !== undefined) {
    const probe = await find(ctx, tabId, selector);
    box = probe.box;
    // An explicit --at wins over the element's centre, because that is the
    // only way to click one spot inside a canvas or a map.
    point = at ?? probe.point;
  }
  if (point === undefined) {
    throw new ActionFailure("internal", "the click had nowhere to land");
  }

  await ctx.movePointer(target, point);
  await dispatchClick(ctx, tabId, point, button, 1);
  if (double) {
    await dispatchClick(ctx, tabId, point, button, 2);
  }
  return {
    clicked: true,
    ...(selector !== undefined ? { selector } : {}),
    ...(box !== undefined ? { box } : {}),
  };
}

export async function typeCommand(ctx: CommandContext): Promise<{
  typed: boolean;
  chars: number;
}> {
  const bag = params(ctx.frame);
  const selector = stringParam(bag, "selector");
  if (selector === undefined) {
    throw new ActionFailure("internal", "input.type was sent with no selector");
  }
  const text = typeof bag["text"] === "string" ? (bag["text"] as string) : "";
  const delayMs = numberParam(bag, "delayMs") ?? DEFAULT_TYPE_DELAY_MS;
  const target = await ctx.target({ attach: true });
  const tabId = target.live.id;

  const focused = await inPage<{ selector: string; clear: boolean }, FocusOutcome>(
    ctx.cdp,
    tabId,
    focusField,
    { selector, clear: boolParam(bag, "clear") },
  );
  if (focused.invalid === true) {
    throw invalidLocator(selector, focused.reason);
  }
  if (!focused.found) {
    throw new ActionFailure(
      "selector_not_found",
      `nothing on the page matches ${selector}`,
      "run `query <selector>` to see what does match",
    );
  }
  if (focused.point) {
    await ctx.movePointer(target, focused.point);
  }

  if (text !== "") {
    if (delayMs > 0) {
      // Character by character, which is what a page watching keydown
      // needs. It is slower on purpose.
      for (const character of [...text]) {
        await pressKey(ctx, tabId, character, 0);
        await sleep(ctx, delayMs);
      }
    } else {
      await ctx.cdp.send(tabId, "Input.insertText", { text });
    }
  }
  if (boolParam(bag, "submitKey")) {
    await pressKey(ctx, tabId, "Enter", 0);
  }
  // `typed` is whether the element takes text at all. A <div> that is not
  // contenteditable swallows the keys, and saying so beats reporting a
  // success the page never saw.
  return { typed: focused.editable, chars: [...text].length };
}

export async function fillCommand(ctx: CommandContext): Promise<FillOutcome> {
  const bag = params(ctx.frame);
  const fields = fieldsParam(bag);
  if (fields.length === 0) {
    throw new ActionFailure("internal", "input.fill was sent with no fields");
  }
  const target = await ctx.target({ attach: true });
  // One evaluation for the whole form, which is one queue slot and one
  // activity entry instead of six.
  const outcome = await inPage<
    { fields: Array<{ selector: string; value: string }> },
    FillOutcome
  >(ctx.cdp, target.live.id, fillFields, { fields });
  return { filled: outcome.filled, failed: outcome.failed };
}

export async function selectCommand(ctx: CommandContext): Promise<{
  selected: string;
  options?: string[];
}> {
  const bag = params(ctx.frame);
  const selector = stringParam(bag, "selector");
  if (selector === undefined) {
    throw new ActionFailure("internal", "input.select was sent with no selector");
  }
  const value = typeof bag["value"] === "string" ? (bag["value"] as string) : "";
  const by = stringParam(bag, "by") ?? "value";
  const target = await ctx.target({ attach: true });

  const outcome = await inPage<
    { selector: string; value: string; by: string },
    SelectOutcome
  >(ctx.cdp, target.live.id, selectOption, { selector, value, by });
  if (outcome.invalid === true) {
    throw invalidLocator(selector, outcome.reason);
  }
  if (!outcome.found) {
    throw new ActionFailure("selector_not_found", `nothing on the page matches ${selector}`);
  }
  if (!outcome.isSelect) {
    throw new ActionFailure(
      "selector_not_found",
      `${selector} matched an element that is not a <select>`,
    );
  }
  if (!outcome.matched) {
    // The options are the whole point of the message: a failed match with
    // no list of what was on offer sends the agent back for another read.
    throw new ActionFailure(
      "selector_not_found",
      `the select has no option matching "${value}" by ${by}`,
      `it offers: ${outcome.options.slice(0, 12).join(", ")}`,
    );
  }
  return { selected: outcome.selected, options: outcome.options };
}

export async function pressCommand(ctx: CommandContext): Promise<{ pressed: boolean }> {
  const bag = params(ctx.frame);
  const key = stringParam(bag, "key");
  if (key === undefined) {
    throw new ActionFailure("internal", "input.press was sent with no key");
  }
  const modifiers = modifierMask(stringArrayParam(bag, "modifiers"));
  const target = await ctx.target({ attach: true });
  await pressKey(ctx, target.live.id, key, modifiers);
  return { pressed: true };
}

export async function hoverCommand(ctx: CommandContext): Promise<{
  hovered: boolean;
  box?: Rect;
}> {
  const bag = params(ctx.frame);
  const selector = stringParam(bag, "selector");
  if (selector === undefined) {
    throw new ActionFailure("internal", "input.hover was sent with no selector");
  }
  const target = await ctx.target({ attach: true });
  const probe = await find(ctx, target.live.id, selector);
  const point = probe.point ?? { x: 0, y: 0 };
  await ctx.movePointer(target, point);
  await ctx.cdp.send(target.live.id, "Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: point.x,
    y: point.y,
    button: "none",
    buttons: 0,
    clickCount: 0,
  });
  return { hovered: true, ...(probe.box !== undefined ? { box: probe.box } : {}) };
}

export async function scrollCommand(ctx: CommandContext): Promise<{
  scrollX: number;
  scrollY: number;
  atBottom: boolean;
  container?: NonNullable<ScrollOutcome["container"]>;
}> {
  const bag = params(ctx.frame);
  const selector = stringParam(bag, "selector") ?? "";
  const container = stringParam(bag, "container") ?? "";
  const target = await ctx.target({ attach: true });
  const outcome = await inPage<
    { selector: string; container: string; dx: number; dy: number },
    ScrollOutcome
  >(ctx.cdp, target.live.id, scrollPage, {
    selector,
    container,
    dx: numberParam(bag, "dx") ?? 0,
    dy: numberParam(bag, "dy") ?? 0,
  });
  const named = selector !== "" ? selector : container;
  if (outcome.invalid === true) {
    throw invalidLocator(named, outcome.reason);
  }
  if (!outcome.found) {
    throw new ActionFailure("selector_not_found", `nothing on the page matches ${named}`);
  }
  return {
    scrollX: outcome.scrollX,
    scrollY: outcome.scrollY,
    atBottom: outcome.atBottom,
    ...(outcome.container ? { container: outcome.container } : {}),
  };
}

/**
 * input.dialog. The one command that must not evaluate anything first: a
 * JavaScript dialog blocks the renderer, so the page cannot answer until
 * the dialog is gone, and the only reason the extension knows there is one
 * at all is that it was listening when it opened.
 */
export async function dialogCommand(ctx: CommandContext): Promise<{
  handled: boolean;
  dialogType?: string;
  message?: string;
}> {
  const bag = params(ctx.frame);
  const accept = boolParam(bag, "accept");
  const promptText = stringParam(bag, "promptText");
  const target = await ctx.target({ attach: true });
  const capture = ctx.capture.forTab(target.live.id);
  const open = capture.dialog;
  if (!open) {
    throw new ActionFailure(
      "dialog_absent",
      "no javascript dialog is open on that tab",
      "the extension only sees a dialog that opened while it was attached; attach first, then trigger it",
    );
  }
  await ctx.cdp.send(target.live.id, "Page.handleJavaScriptDialog", {
    accept,
    ...(promptText !== undefined ? { promptText } : {}),
  });
  capture.dialog = undefined;
  return { handled: true, dialogType: open.type, message: open.message };
}

export const inputHandlers = {
  "input.click": clickCommand,
  "input.type": typeCommand,
  "input.fill": fillCommand,
  "input.select": selectCommand,
  "input.press": pressCommand,
  "input.hover": hoverCommand,
  "input.scroll": scrollCommand,
  "input.dialog": dialogCommand,
} as const;

// ------------------------------------------------------------------ helpers

/** Finds an element and refuses in the same words everywhere. */
async function find(
  ctx: CommandContext,
  tabId: number,
  selector: string,
): Promise<ElementProbe> {
  const probe = await inPage<{ selector: string; scroll: boolean }, ElementProbe>(
    ctx.cdp,
    tabId,
    probeElement,
    { selector, scroll: true },
  );
  if (probe.invalid === true) {
    throw invalidLocator(selector, probe.reason);
  }
  if (!probe.found) {
    throw new ActionFailure(
      "selector_not_found",
      `nothing on the page matches ${selector}`,
      "run `query <selector>` to see what does match",
    );
  }
  return probe;
}

async function dispatchClick(
  ctx: CommandContext,
  tabId: number,
  point: { x: number; y: number },
  button: "left" | "right" | "middle",
  clickCount: number,
): Promise<void> {
  const buttons = BUTTON_BITS[button] ?? 1;
  // The move first, because a page that shows its target only on hover has
  // to see the pointer arrive before the press.
  await ctx.cdp.send(tabId, "Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: point.x,
    y: point.y,
    button: "none",
    buttons: 0,
    clickCount: 0,
  });
  await ctx.cdp.send(tabId, "Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: point.x,
    y: point.y,
    button,
    buttons,
    clickCount,
  });
  await ctx.cdp.send(tabId, "Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: point.x,
    y: point.y,
    button,
    buttons: 0,
    clickCount,
  });
}

/** One key down and up, with the text a printable key produces. */
export async function pressKey(
  ctx: CommandContext,
  tabId: number,
  key: string,
  modifiers: number,
): Promise<void> {
  const described = keyDescriptor(key);
  // A key that produces no text is a rawKeyDown: sending it as keyDown with
  // an empty text field makes Chrome synthesise a keypress for a key that
  // has none. Any modifier other than shift also suppresses the text, so
  // ctrl+a selects rather than typing an "a".
  const producesText = described.text !== undefined && (modifiers & ~MODIFIER_BITS["shift"]!) === 0;
  await ctx.cdp.send(tabId, "Input.dispatchKeyEvent", {
    type: producesText ? "keyDown" : "rawKeyDown",
    key: described.key,
    code: described.code,
    windowsVirtualKeyCode: described.keyCode,
    nativeVirtualKeyCode: described.keyCode,
    modifiers,
    ...(producesText ? { text: described.text, unmodifiedText: described.text } : {}),
  });
  await ctx.cdp.send(tabId, "Input.dispatchKeyEvent", {
    type: "keyUp",
    key: described.key,
    code: described.code,
    windowsVirtualKeyCode: described.keyCode,
    nativeVirtualKeyCode: described.keyCode,
    modifiers,
  });
}

export interface KeyDescriptor {
  key: string;
  code: string;
  keyCode: number;
  text?: string;
}

/** Named keys, with the virtual key code Chrome expects for each. */
const NAMED_KEYS: Readonly<Record<string, { code: string; keyCode: number; text?: string }>> = {
  Enter: { code: "Enter", keyCode: 13, text: "\r" },
  Tab: { code: "Tab", keyCode: 9, text: "\t" },
  Escape: { code: "Escape", keyCode: 27 },
  Backspace: { code: "Backspace", keyCode: 8 },
  Delete: { code: "Delete", keyCode: 46 },
  ArrowUp: { code: "ArrowUp", keyCode: 38 },
  ArrowDown: { code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { code: "ArrowRight", keyCode: 39 },
  Home: { code: "Home", keyCode: 36 },
  End: { code: "End", keyCode: 35 },
  PageUp: { code: "PageUp", keyCode: 33 },
  PageDown: { code: "PageDown", keyCode: 34 },
  Insert: { code: "Insert", keyCode: 45 },
  Space: { code: "Space", keyCode: 32, text: " " },
};

/**
 * Turns a key name into what Input.dispatchKeyEvent wants.
 *
 * The names are the DOM's own: Enter, Escape, ArrowDown, a, 7. A single
 * character is taken literally, which is what makes `press /` work on a
 * page whose search shortcut is a slash.
 */
export function keyDescriptor(key: string): KeyDescriptor {
  const named = NAMED_KEYS[key] ?? NAMED_KEYS[capitalise(key)];
  if (named) {
    const canonical = NAMED_KEYS[key] ? key : capitalise(key);
    return {
      key: canonical === "Space" ? " " : canonical,
      code: named.code,
      keyCode: named.keyCode,
      ...(named.text !== undefined ? { text: named.text } : {}),
    };
  }
  const fKey = /^[fF]([1-9]|1[0-2])$/.exec(key);
  if (fKey?.[1]) {
    const index = Number(fKey[1]);
    return { key: `F${index}`, code: `F${index}`, keyCode: 111 + index };
  }
  if ([...key].length === 1) {
    const character = key;
    const upper = character.toUpperCase();
    if (character >= "a" && character <= "z") {
      return { key: character, code: `Key${upper}`, keyCode: upper.charCodeAt(0), text: character };
    }
    if (character >= "A" && character <= "Z") {
      return { key: character, code: `Key${character}`, keyCode: character.charCodeAt(0), text: character };
    }
    if (character >= "0" && character <= "9") {
      return { key: character, code: `Digit${character}`, keyCode: character.charCodeAt(0), text: character };
    }
    // Punctuation: the code is the one thing that cannot be derived without
    // a layout table, and no page this drives reads it for a symbol.
    return { key: character, code: "", keyCode: character.charCodeAt(0), text: character };
  }
  // An unrecognised name still gets dispatched, with the name as key. A
  // page listening for it sees exactly what was asked for.
  return { key, code: key, keyCode: 0 };
}

export function modifierMask(modifiers: readonly string[]): number {
  let mask = 0;
  for (const modifier of modifiers) {
    mask |= MODIFIER_BITS[modifier.toLowerCase()] ?? 0;
  }
  return mask;
}

function capitalise(word: string): string {
  return word.length === 0 ? word : word[0]!.toUpperCase() + word.slice(1);
}

function normaliseButton(asked: string | undefined): "left" | "right" | "middle" {
  return asked === "right" || asked === "middle" ? asked : "left";
}

function pointParam(
  bag: Record<string, unknown>,
  name: string,
): { x: number; y: number } | undefined {
  const nested = objectParam(bag, name);
  if (!nested) {
    return undefined;
  }
  const x = nested["x"];
  const y = nested["y"];
  if (typeof x !== "number" || typeof y !== "number") {
    return undefined;
  }
  return { x: Math.round(x), y: Math.round(y) };
}

function fieldsParam(
  bag: Record<string, unknown>,
): Array<{ selector: string; value: string }> {
  const list = bag["fields"];
  if (!Array.isArray(list)) {
    return [];
  }
  const out: Array<{ selector: string; value: string }> = [];
  for (const item of list) {
    if (typeof item !== "object" || item === null) {
      continue;
    }
    const field = item as Record<string, unknown>;
    const selector = field["selector"];
    const value = field["value"];
    if (typeof selector === "string" && selector !== "") {
      out.push({ selector, value: typeof value === "string" ? value : String(value ?? "") });
    }
  }
  return out;
}

function sleep(ctx: CommandContext, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    ctx.clock.setTimeout(resolve, ms);
  });
}
