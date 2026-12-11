// Everything that runs INSIDE the page, and the single call that gets it
// there.
//
// Runtime.evaluate carries most of the weight in this extension: reading
// text, finding an element to click, filling a form, matching an option.
// Each of those is a function in this file, sent to the page as source and
// evaluated there.
//
// Two rules make that safe, and breaking either produces a bug that only
// shows up in the minified build:
//
//   A page function closes over NOTHING. Chrome gets the function's source
//   and nothing else, so a reference to an import, a module constant or
//   another function in this file is a ReferenceError in the page. Every
//   value a page function needs arrives in its one argument.
//
//   A page function never throws for an ordinary miss. A selector that
//   matches nothing is an answer, not an exception, so it comes back as
//   `found: false` and the handler decides what that means. Only a real
//   page-side error becomes a js_error.
//
// The argument is JSON, serialised at the call site, so it can hold strings,
// numbers, booleans, arrays and plain objects and nothing else.
//
// Every expression this file builds is bundled function source plus JSON
// data, and nothing else. No caller-supplied string is ever evaluated: the
// Chrome Web Store forbids running code that is not in the package, and
// read.eval, which did, was removed in 0.2.0. A page function that needs to
// find elements receives locateAll as its second argument, composed in by
// inPage, so the locator grammar is one function shipped once.

import { ActionFailure } from "./errors.js";
import type { CdpController } from "./cdp.js";

/** An element's viewport rectangle, in CSS pixels. */
export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** What Runtime.evaluate answers with. */
interface EvaluateReply {
  result?: { type?: string; value?: unknown; description?: string; subtype?: string };
  exceptionDetails?: {
    text?: string;
    exception?: { description?: string; value?: unknown };
    lineNumber?: number;
    columnNumber?: number;
  };
}

/**
 * Finds elements for a locator. Passed to every page function as its second
 * argument, which is how a page function that closes over nothing can still
 * share one locator grammar.
 */
export type Locate = (selector: string) => Located;

/**
 * Runs one self-contained function in the page and hands back what it
 * returned.
 *
 * The function is serialised with toString(), so it must close over
 * nothing. See the rules at the top of this file. locateAll travels as the
 * second argument, as source, because it is bundled code too.
 *
 * awaitPromise is for a page function that returns a promise, which is
 * read.fetch and nothing else.
 */
export async function inPage<A, R>(
  cdp: CdpController,
  tabId: number,
  fn: (arg: A, locate: Locate) => R | Promise<R>,
  arg: A,
  options: { awaitPromise?: boolean } = {},
): Promise<R> {
  const expression = composePageCall(fn.toString(), JSON.stringify(arg));
  return evaluate<R>(cdp, tabId, expression, options.awaitPromise === true);
}

/**
 * The one expression shape: `(FN)(ARG, LOCATE)`. Exported so the tests can
 * take a call apart the same way it was put together.
 */
export function composePageCall(fnSource: string, argJson: string): string {
  return `(${fnSource})(${argJson}, ${LOCATE_SOURCE})`;
}

/** The locator engine, as the source a page receives. */
export const LOCATE_SOURCE: string = locateAllSource();

function locateAllSource(): string {
  return `(${locateAll.toString()})`;
}

/**
 * Evaluates one expression this file composed. A page-side throw is a
 * js_error naming what the page said, because "the expression threw" with no
 * text is the least useful thing this could report.
 */
async function evaluate<R>(
  cdp: CdpController,
  tabId: number,
  expression: string,
  awaitPromise: boolean,
): Promise<R> {
  const reply = await cdp.send<EvaluateReply>(tabId, "Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise,
  });
  const thrown = reply.exceptionDetails;
  if (thrown) {
    throw new ActionFailure("js_error", describeException(thrown));
  }
  return reply.result?.value as R;
}

function describeException(details: NonNullable<EvaluateReply["exceptionDetails"]>): string {
  const described = details.exception?.description;
  if (typeof described === "string" && described !== "") {
    return described.split("\n")[0] ?? described;
  }
  const value = details.exception?.value;
  if (typeof value === "string" && value !== "") {
    return value;
  }
  return details.text ?? "the expression threw and the page said nothing about it";
}

// ------------------------------------------------------------------ locators

/** What locateAll found. `first` is the element a one-element command acts on. */
export interface Located {
  invalid: boolean;
  /** Why the locator was refused, when invalid. */
  reason?: string;
  /** Every match, in document order. */
  elements: Element[];
  /** The first visible match, or the first match when none is visible. */
  first: Element | null;
  /** Whether `first` is visible, by the same rule that chose it. */
  visible: boolean;
}

/** The grammar, for every message that refuses a locator. */
export const LOCATOR_SYNTAX =
  'use CSS, text=<words> or text=/regex/flags, or role=<role> with an optional [name="<name>"] or [name=/regex/]';

/** The refusal for a locator the page could not parse, naming the grammar. */
export function invalidLocator(selector: string, reason: string | undefined): ActionFailure {
  return new ActionFailure(
    "selector_not_found",
    reason !== undefined && reason !== "" ? reason : `${selector} is not a valid locator; ${LOCATOR_SYNTAX}`,
  );
}

/**
 * The locator engine. Three forms, chosen by prefix:
 *
 *   plain CSS            document.querySelectorAll, unchanged
 *   text=<words>         elements whose text contains the words, case and
 *                        whitespace ignored; text=/re/flags for a regex.
 *                        Only the INNERMOST matching elements are kept, so
 *                        text=Save is the button, not every ancestor of it.
 *   role=<role>[name=..] elements with that ARIA role, explicit or implicit,
 *                        and that accessible name: name="Save" or name=Save
 *                        is an exact match, case and whitespace ignored;
 *                        name=/re/flags is a regex.
 *
 * Implicit roles covered: link (a or area with href), button (button,
 * summary, input button, submit, reset and image), textbox (textarea, input
 * text, email, tel, url, password and no type), searchbox, checkbox, radio,
 * slider, spinbutton, combobox and listbox (select), option, heading (h1 to
 * h6), img (img with non-empty alt), list, listitem, navigation, main,
 * form, table, row, cell, columnheader, dialog, article, progressbar,
 * separator. Anything else needs an explicit role attribute.
 *
 * Accessible name, first hit wins: aria-labelledby, aria-label, a <label>
 * for a form control, alt, the value of an input button, the element's own
 * text, title, placeholder.
 *
 * Like every page function this closes over nothing; every helper is
 * defined inside it.
 */
export function locateAll(selector: string): Located {
  const BLOCK = new Set([
    "ADDRESS", "ARTICLE", "ASIDE", "BLOCKQUOTE", "BR", "DD", "DIV", "DL", "DT", "FIELDSET",
    "FIGCAPTION", "FIGURE", "FOOTER", "FORM", "H1", "H2", "H3", "H4", "H5", "H6", "HEADER",
    "HR", "LI", "MAIN", "NAV", "OL", "P", "PRE", "SECTION", "TABLE", "TBODY", "TD", "TH",
    "THEAD", "TR", "UL", "BUTTON", "OPTION",
  ]);
  const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"]);
  const syntax =
    'use CSS, text=<words> or text=/regex/flags, or role=<role> with an optional [name="<name>"] or [name=/regex/]';

  const normalise = (text: string): string => text.replace(/\s+/g, " ").trim();

  /** A literal or a regex, as written after text= or name=. */
  const matcher = (
    raw: string,
    exact: boolean,
  ): { test: (value: string) => boolean } | { error: string } => {
    const regex = /^\/(.*)\/([a-z]*)$/s.exec(raw);
    if (regex) {
      try {
        const compiled = new RegExp(regex[1] ?? "", regex[2] ?? "");
        return { test: (value: string) => compiled.test(value) };
      } catch {
        return { error: `${raw} is not a valid regex` };
      }
    }
    let literal = raw;
    if (literal.length >= 2 && literal.startsWith('"') && literal.endsWith('"')) {
      literal = literal.slice(1, -1).replace(/\\"/g, '"');
    }
    const wanted = normalise(literal).toLowerCase();
    if (wanted === "") {
      return { error: "the text to match is empty" };
    }
    return exact
      ? { test: (value: string) => normalise(value).toLowerCase() === wanted }
      : { test: (value: string) => normalise(value).toLowerCase().includes(wanted) };
  };

  const styled = (element: Element): boolean => {
    const style = window.getComputedStyle(element);
    return !(
      style.display === "none" ||
      style.visibility === "hidden" ||
      (style.opacity !== "" && Number(style.opacity) === 0)
    );
  };

  const sized = (element: Element): boolean => {
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };

  const finish = (elements: Element[]): Located => {
    // When no candidate has a size the page is not laid out (a background
    // tab, or a test DOM), every rectangle is zero by zero, and only style
    // can tell a hidden element from a shown one.
    const measured = elements.some(sized);
    const shown = elements.find((element) => {
      if (!styled(element)) {
        return false;
      }
      if (!measured) {
        return true;
      }
      const probe = element as Element & { checkVisibility?: () => boolean };
      if (typeof probe.checkVisibility === "function" && !probe.checkVisibility()) {
        return false;
      }
      return sized(element);
    });
    return { invalid: false, elements, first: shown ?? elements[0] ?? null, visible: shown !== undefined };
  };

  const refuse = (reason: string): Located => ({
    invalid: true,
    reason: `${reason}; ${syntax}`,
    elements: [],
    first: null,
    visible: false,
  });

  /** Every element's text, children first, script and style left out. */
  const textOf = (root: Element): Map<Element, string> => {
    const memo = new Map<Element, string>();
    const all = Array.prototype.slice.call(root.querySelectorAll("*")) as Element[];
    for (let i = all.length - 1; i >= 0; i--) {
      const element = all[i] as Element;
      if (SKIP.has(element.tagName)) {
        memo.set(element, "");
        continue;
      }
      let text = "";
      for (const child of Array.prototype.slice.call(element.childNodes) as Node[]) {
        if (child.nodeType === 3) {
          text += child.nodeValue ?? "";
        } else if (child.nodeType === 1) {
          const piece = memo.get(child as Element) ?? "";
          text += BLOCK.has((child as Element).tagName) ? ` ${piece} ` : piece;
        }
      }
      memo.set(element, text);
    }
    return memo;
  };

  const implicitRole = (element: Element): string => {
    const tag = element.tagName.toLowerCase();
    switch (tag) {
      case "a":
      case "area":
        return element.hasAttribute("href") ? "link" : "";
      case "button":
      case "summary":
        return "button";
      case "textarea":
        return "textbox";
      case "select": {
        const menu = element as HTMLSelectElement;
        return menu.multiple || menu.size > 1 ? "listbox" : "combobox";
      }
      case "option":
        return "option";
      case "img":
        return (element.getAttribute("alt") ?? "") === "" ? "" : "img";
      case "ul":
      case "ol":
        return "list";
      case "li":
        return "listitem";
      case "nav":
        return "navigation";
      case "main":
        return "main";
      case "form":
        return "form";
      case "table":
        return "table";
      case "tr":
        return "row";
      case "td":
        return "cell";
      case "th":
        return "columnheader";
      case "dialog":
        return "dialog";
      case "article":
        return "article";
      case "progress":
        return "progressbar";
      case "hr":
        return "separator";
      case "input": {
        const type = (element.getAttribute("type") ?? "text").toLowerCase();
        if (type === "button" || type === "submit" || type === "reset" || type === "image") {
          return "button";
        }
        if (type === "checkbox" || type === "radio") {
          return type;
        }
        if (type === "search") {
          return "searchbox";
        }
        if (type === "range") {
          return "slider";
        }
        if (type === "number") {
          return "spinbutton";
        }
        if (type === "hidden") {
          return "";
        }
        return element.hasAttribute("list") ? "combobox" : "textbox";
      }
      default:
        return /^h[1-6]$/.test(tag) ? "heading" : "";
    }
  };

  const roleOf = (element: Element): string => {
    const explicit = (element.getAttribute("role") ?? "").trim().split(/\s+/)[0] ?? "";
    return explicit !== "" ? explicit.toLowerCase() : implicitRole(element);
  };

  const nameOf = (element: Element, texts: Map<Element, string>): string => {
    const labelledBy = element.getAttribute("aria-labelledby");
    if (labelledBy) {
      const parts = labelledBy
        .split(/\s+/)
        .map((id) => document.getElementById(id))
        .filter((node): node is HTMLElement => node !== null)
        .map((node) => node.textContent ?? "");
      const joined = normalise(parts.join(" "));
      if (joined !== "") {
        return joined;
      }
    }
    const aria = normalise(element.getAttribute("aria-label") ?? "");
    if (aria !== "") {
      return aria;
    }
    const tag = element.tagName.toLowerCase();
    const control = tag === "input" || tag === "textarea" || tag === "select";
    if (control) {
      const labels: Element[] = [];
      const id = element.getAttribute("id");
      if (id) {
        for (const label of Array.prototype.slice.call(document.querySelectorAll("label")) as Element[]) {
          if (label.getAttribute("for") === id) {
            labels.push(label);
          }
        }
      }
      const wrapping = element.closest("label");
      if (wrapping) {
        labels.push(wrapping);
      }
      const labelled = normalise(labels.map((label) => label.textContent ?? "").join(" "));
      if (labelled !== "") {
        return labelled;
      }
    }
    const alt = normalise(element.getAttribute("alt") ?? "");
    if (alt !== "") {
      return alt;
    }
    if (tag === "input") {
      const type = (element.getAttribute("type") ?? "").toLowerCase();
      if (type === "button" || type === "submit" || type === "reset") {
        const value = normalise((element as HTMLInputElement).value ?? "");
        if (value !== "") {
          return value;
        }
      }
    }
    if (!control) {
      const own = normalise(texts.get(element) ?? element.textContent ?? "");
      if (own !== "") {
        return own;
      }
    }
    const title = normalise(element.getAttribute("title") ?? "");
    if (title !== "") {
      return title;
    }
    return normalise(element.getAttribute("placeholder") ?? "");
  };

  const wanted = selector.trim();
  if (wanted === "") {
    return refuse("the locator is empty");
  }

  if (wanted.startsWith("text=")) {
    const test = matcher(wanted.slice(5).trim(), false);
    if ("error" in test) {
      return refuse(test.error);
    }
    const root = document.body ?? document.documentElement;
    const texts = textOf(root);
    const hits = new Set<Element>();
    for (const [element, text] of texts) {
      if (!SKIP.has(element.tagName) && test.test(text)) {
        hits.add(element);
      }
    }
    const innermost: Element[] = [];
    for (const element of Array.prototype.slice.call(root.querySelectorAll("*")) as Element[]) {
      if (!hits.has(element)) {
        continue;
      }
      let childHit = false;
      for (const child of Array.prototype.slice.call(element.children) as Element[]) {
        if (hits.has(child)) {
          childHit = true;
          break;
        }
      }
      if (!childHit) {
        innermost.push(element);
      }
    }
    return finish(innermost);
  }

  if (wanted.startsWith("role=")) {
    const parsed = /^role=([a-zA-Z]+)\s*(?:\[\s*name\s*=\s*(.+)\s*\])?$/s.exec(wanted);
    if (!parsed) {
      return refuse(`${wanted} is not a role= locator this understands`);
    }
    const role = (parsed[1] ?? "").toLowerCase();
    const rawName = parsed[2];
    let nameTest: { test: (value: string) => boolean } | undefined;
    if (rawName !== undefined) {
      const built = matcher(rawName.trim(), true);
      if ("error" in built) {
        return refuse(built.error);
      }
      nameTest = built;
    }
    const root = document.body ?? document.documentElement;
    const texts = textOf(root);
    const found: Element[] = [];
    for (const element of Array.prototype.slice.call(root.querySelectorAll("*")) as Element[]) {
      if (roleOf(element) !== role) {
        continue;
      }
      if (nameTest && !nameTest.test(nameOf(element, texts))) {
        continue;
      }
      found.push(element);
    }
    return finish(found);
  }

  try {
    return finish(Array.prototype.slice.call(document.querySelectorAll(wanted)) as Element[]);
  } catch {
    return refuse(`${wanted} is not valid css`);
  }
}

// --------------------------------------------------------- what an element is

export interface ElementProbe {
  found: boolean;
  /** True when the locator could not be parsed, which is a different fix. */
  invalid?: boolean;
  /** Why it could not be parsed. */
  reason?: string;
  tag?: string;
  visible?: boolean;
  box?: Rect;
  /** Where an input event should land, in viewport coordinates. */
  point?: { x: number; y: number };
}

/**
 * Finds one element, scrolls it into view when asked, and reports where it
 * ended up. Every input command starts here, because a click needs a point
 * and a point is only meaningful after the scroll.
 */
export function probeElement(arg: { selector: string; scroll: boolean }, locate: Locate): ElementProbe {
  const located = locate(arg.selector);
  if (located.invalid) {
    return { found: false, invalid: true, reason: located.reason ?? "" };
  }
  const element = located.first;
  if (!element) {
    return { found: false };
  }
  if (arg.scroll) {
    element.scrollIntoView({ block: "center", inline: "center" });
  }
  const rect = element.getBoundingClientRect();
  const style = window.getComputedStyle(element);
  const visible =
    rect.width > 0 &&
    rect.height > 0 &&
    style.visibility !== "hidden" &&
    style.display !== "none" &&
    Number(style.opacity) !== 0;
  return {
    found: true,
    tag: element.tagName.toLowerCase(),
    visible,
    box: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
    point: {
      x: Math.round(rect.x + Math.min(rect.width / 2, 200)),
      y: Math.round(rect.y + Math.min(rect.height / 2, 200)),
    },
  };
}

// ------------------------------------------------------------------- reading

export interface TextRead {
  found: boolean;
  invalid?: boolean;
  reason?: string;
  text: string;
  /** The full length before truncation, so the handler can say how much it cut. */
  total: number;
  /**
   * Everything past the cut, up to restChars. It travels in the same
   * evaluation as the head, because a second read of a page that is still
   * changing would not line up with the first.
   */
  rest: string;
}

export function readText(
  arg: {
    selector: string;
    maxChars: number;
    restChars: number;
  },
  locate: Locate,
): TextRead {
  let node: Element | null = null;
  if (arg.selector === "") {
    node = document.body ?? document.documentElement;
  } else {
    const located = locate(arg.selector);
    if (located.invalid) {
      return { found: false, invalid: true, reason: located.reason ?? "", text: "", total: 0, rest: "" };
    }
    node = located.first;
  }
  if (!node) {
    return { found: false, text: "", total: 0, rest: "" };
  }
  const full = (node as HTMLElement).innerText ?? node.textContent ?? "";
  return {
    found: true,
    text: full.slice(0, arg.maxChars),
    total: full.length,
    rest: full.length > arg.maxChars ? full.slice(arg.maxChars, arg.maxChars + arg.restChars) : "",
  };
}

export interface HtmlRead {
  found: boolean;
  invalid?: boolean;
  reason?: string;
  html: string;
  total: number;
  rest: string;
}

export function readHtml(
  arg: {
    selector: string;
    inner: boolean;
    maxChars: number;
    restChars: number;
  },
  locate: Locate,
): HtmlRead {
  let node: Element | null = null;
  if (arg.selector === "") {
    node = document.documentElement;
  } else {
    const located = locate(arg.selector);
    if (located.invalid) {
      return { found: false, invalid: true, reason: located.reason ?? "", html: "", total: 0, rest: "" };
    }
    node = located.first;
  }
  if (!node) {
    return { found: false, html: "", total: 0, rest: "" };
  }
  const full = arg.inner ? node.innerHTML : node.outerHTML;
  return {
    found: true,
    html: full.slice(0, arg.maxChars),
    total: full.length,
    rest: full.length > arg.maxChars ? full.slice(arg.maxChars, arg.maxChars + arg.restChars) : "",
  };
}

export interface QueryMatch {
  index: number;
  tag: string;
  text: string;
  attrs?: Record<string, string>;
  visible: boolean;
  box?: Rect;
}

export interface QueryRead {
  invalid?: boolean;
  reason?: string;
  /** How many elements passed every filter, which can exceed matches.length. */
  count: number;
  matches: QueryMatch[];
}

/**
 * Lists what a locator matches. text narrows by the element's text
 * (substring, case ignored, or /regex/flags), visibleOnly drops what the
 * human cannot see, and attrNames returns only those attributes, which is
 * what an agent listing buttons by aria-label actually wants.
 */
export function queryAll(
  arg: {
    selector: string;
    max: number;
    attrs: boolean;
    text: string;
    visibleOnly: boolean;
    attrNames: string[];
  },
  locate: Locate,
): QueryRead {
  const located = locate(arg.selector);
  if (located.invalid) {
    return { invalid: true, reason: located.reason ?? "", count: 0, matches: [] };
  }
  let textTest: ((value: string) => boolean) | undefined;
  if (arg.text !== "") {
    const regex = /^\/(.*)\/([a-z]*)$/s.exec(arg.text);
    if (regex) {
      let compiled: RegExp;
      try {
        compiled = new RegExp(regex[1] ?? "", regex[2] ?? "");
      } catch {
        return { invalid: true, reason: `${arg.text} is not a valid regex`, count: 0, matches: [] };
      }
      textTest = (value: string) => compiled.test(value);
    } else {
      const wanted = arg.text.replace(/\s+/g, " ").trim().toLowerCase();
      textTest = (value: string) => value.replace(/\s+/g, " ").toLowerCase().includes(wanted);
    }
  }
  // As in locateAll: when nothing matched has a size, the page is not laid
  // out and only style can say what is visible.
  const laidOut = located.elements.some((node) => {
    const rect = node.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  });
  const matches: QueryMatch[] = [];
  let count = 0;
  located.elements.forEach((node, index) => {
    const rect = node.getBoundingClientRect();
    const style = window.getComputedStyle(node);
    const styled = style.visibility !== "hidden" && style.display !== "none";
    const visible = styled && (!laidOut || (rect.width > 0 && rect.height > 0));
    if (arg.visibleOnly && !visible) {
      return;
    }
    const text = ((node as HTMLElement).innerText ?? node.textContent ?? "").trim();
    if (textTest && !textTest(text)) {
      return;
    }
    count += 1;
    if (matches.length >= arg.max) {
      return;
    }
    const match: QueryMatch = {
      index,
      tag: node.tagName.toLowerCase(),
      text: text.length > 300 ? `${text.slice(0, 299)}…` : text,
      visible,
      box: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
    };
    if (arg.attrNames.length > 0) {
      const bag: Record<string, string> = {};
      for (const name of arg.attrNames) {
        const value = node.getAttribute(name);
        if (value !== null) {
          bag[name] = value;
        }
      }
      match.attrs = bag;
    } else if (arg.attrs) {
      const bag: Record<string, string> = {};
      for (const attribute of Array.prototype.slice.call(node.attributes) as Attr[]) {
        bag[attribute.name] = attribute.value;
      }
      match.attrs = bag;
    }
    matches.push(match);
  });
  return { count, matches };
}

export interface ClipRead {
  found: boolean;
  invalid?: boolean;
  reason?: string;
  /** Page coordinates, which is what Page.captureScreenshot's clip wants. */
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * An element's rectangle in PAGE coordinates, for a clipped screenshot.
 *
 * getBoundingClientRect is relative to the viewport and the screenshot clip
 * is relative to the document, so the scroll offset has to be added here,
 * inside the page, where both numbers are true at the same instant.
 */
export function elementClip(arg: { selector: string }, locate: Locate): ClipRead {
  const located = locate(arg.selector);
  if (located.invalid) {
    return { found: false, invalid: true, reason: located.reason ?? "", x: 0, y: 0, width: 0, height: 0 };
  }
  const element = located.first;
  if (!element) {
    return { found: false, x: 0, y: 0, width: 0, height: 0 };
  }
  element.scrollIntoView({ block: "center", inline: "center" });
  const rect = element.getBoundingClientRect();
  return {
    found: true,
    x: rect.x + window.scrollX,
    y: rect.y + window.scrollY,
    width: rect.width,
    height: rect.height,
  };
}

/** url, title and readyState in one round trip, for nav.url. */
export function pageState(_arg: Record<string, never>, _locate: Locate): {
  url: string;
  title: string;
  origin: string;
  readyState: string;
} {
  return {
    url: String(location.href),
    title: String(document.title),
    origin: String(location.origin),
    readyState: String(document.readyState),
  };
}

/** What read.state reports: the facts an agent used to write eval for. */
export interface PageSnapshot {
  url: string;
  title: string;
  origin: string;
  readyState: string;
  visibilityState: string;
  hasFocus: boolean;
  viewport: { width: number; height: number; devicePixelRatio: number };
  scroll: { x: number; y: number };
  frames: Array<{ src: string; visible: boolean; box: Rect }>;
}

export function pageSnapshot(arg: { maxFrames: number }, _locate?: Locate): PageSnapshot {
  const frames: PageSnapshot["frames"] = [];
  const all = Array.prototype.slice.call(document.querySelectorAll("iframe, frame")) as Element[];
  for (const frame of all.slice(0, arg.maxFrames)) {
    const rect = frame.getBoundingClientRect();
    const style = window.getComputedStyle(frame);
    frames.push({
      src: String((frame as HTMLIFrameElement).src || frame.getAttribute("src") || ""),
      visible: style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0,
      box: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
    });
  }
  return {
    url: String(location.href),
    title: String(document.title),
    origin: String(location.origin),
    readyState: String(document.readyState),
    visibilityState: String(document.visibilityState),
    hasFocus: typeof document.hasFocus === "function" ? document.hasFocus() : false,
    viewport: {
      width: Number(window.innerWidth),
      height: Number(window.innerHeight),
      devicePixelRatio: Number(window.devicePixelRatio),
    },
    scroll: { x: Math.round(window.scrollX), y: Math.round(window.scrollY) },
    frames,
  };
}

/** What read.storage reports. */
export interface StorageRead {
  /** Keys under the prefix, which can exceed items.length. */
  count: number;
  items: Array<{ key: string; value: string; truncated: boolean }>;
  /** Set when the page refused access, for instance a sandboxed frame. */
  error?: string;
}

export function readStorage(
  arg: {
    session: boolean;
    prefix: string;
    max: number;
    maxValueChars: number;
  },
  _locate?: Locate,
): StorageRead {
  let store: Storage;
  try {
    store = arg.session ? window.sessionStorage : window.localStorage;
  } catch (err) {
    return { count: 0, items: [], error: String(err) };
  }
  const keys: string[] = [];
  for (let i = 0; i < store.length; i++) {
    const key = store.key(i);
    if (key !== null && key.startsWith(arg.prefix)) {
      keys.push(key);
    }
  }
  keys.sort();
  const items = keys.slice(0, arg.max).map((key) => {
    const value = store.getItem(key) ?? "";
    return {
      key,
      value: value.slice(0, arg.maxValueChars),
      truncated: value.length > arg.maxValueChars,
    };
  });
  return { count: keys.length, items };
}

/** What read.fetch reports. */
export interface FetchRead {
  ok: boolean;
  /** Set when the request never produced a response. */
  error?: string;
  status: number;
  statusText: string;
  url: string;
  redirected: boolean;
  headers: Record<string, string>;
  body: string;
  total: number;
  rest: string;
}

/**
 * fetch() from inside the page, so the request carries the page's own
 * cookies and origin. Only http and https; a relative url resolves against
 * the page.
 */
export async function pageFetch(
  arg: {
    url: string;
    method: string;
    headers: Record<string, string>;
    body: string;
    hasBody: boolean;
    maxChars: number;
    restChars: number;
  },
  _locate?: Locate,
): Promise<FetchRead> {
  const empty: FetchRead = {
    ok: false,
    status: 0,
    statusText: "",
    url: "",
    redirected: false,
    headers: {},
    body: "",
    total: 0,
    rest: "",
  };
  let target: URL;
  try {
    target = new URL(arg.url, location.href);
  } catch {
    return { ...empty, error: `${arg.url} is not a url` };
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    return { ...empty, error: `only http and https urls can be fetched, not ${target.protocol}` };
  }
  let response: Response;
  try {
    response = await fetch(target.href, {
      method: arg.method,
      headers: arg.headers,
      credentials: "include",
      ...(arg.hasBody ? { body: arg.body } : {}),
    });
  } catch (err) {
    return { ...empty, url: target.href, error: String(err) };
  }
  const headers: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    headers[name] = value;
  });
  const text = await response.text();
  return {
    ok: true,
    status: response.status,
    statusText: response.statusText,
    url: response.url || target.href,
    redirected: response.redirected,
    headers,
    body: text.slice(0, arg.maxChars),
    total: text.length,
    rest: text.length > arg.maxChars ? text.slice(arg.maxChars, arg.maxChars + arg.restChars) : "",
  };
}

// -------------------------------------------------------------------- input

export interface FocusOutcome {
  found: boolean;
  invalid?: boolean;
  reason?: string;
  /** True when the element takes typed text at all. */
  editable: boolean;
  point?: { x: number; y: number };
}

/**
 * Focuses a field and optionally empties it, before anything is typed.
 *
 * Clearing goes through the native value setter and then fires input and
 * change, because a React or Vue field ignores a plain `value = ""`: the
 * framework holds the value and only a dispatched event tells it to look
 * again.
 */
export function focusField(arg: { selector: string; clear: boolean }, locate: Locate): FocusOutcome {
  const located = locate(arg.selector);
  if (located.invalid) {
    return { found: false, invalid: true, reason: located.reason ?? "", editable: false };
  }
  const element = located.first;
  if (!element) {
    return { found: false, editable: false };
  }
  const node = element as HTMLElement;
  node.scrollIntoView({ block: "center", inline: "center" });
  node.focus();
  const tag = node.tagName.toLowerCase();
  const editable =
    tag === "input" || tag === "textarea" || tag === "select" || node.isContentEditable;
  if (arg.clear && editable) {
    if (tag === "input" || tag === "textarea") {
      const field = node as HTMLInputElement;
      const prototype = tag === "input" ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
      if (setter) {
        setter.call(field, "");
      } else {
        field.value = "";
      }
      field.dispatchEvent(new Event("input", { bubbles: true }));
      field.dispatchEvent(new Event("change", { bubbles: true }));
    } else if (node.isContentEditable) {
      node.textContent = "";
      node.dispatchEvent(new Event("input", { bubbles: true }));
    }
  }
  const rect = node.getBoundingClientRect();
  return {
    found: true,
    editable,
    point: { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) },
  };
}

export interface FillOutcome {
  filled: number;
  failed: Array<{ selector: string; code: string; message: string }>;
}

/**
 * Fills a whole form in one evaluation, which is one queue slot and one
 * activity entry instead of six.
 */
export function fillFields(
  arg: {
    fields: Array<{ selector: string; value: string }>;
  },
  locate: Locate,
): FillOutcome {
  const failed: Array<{ selector: string; code: string; message: string }> = [];
  let filled = 0;
  for (const field of arg.fields) {
    const located = locate(field.selector);
    if (located.invalid) {
      failed.push({
        selector: field.selector,
        code: "selector_not_found",
        message: located.reason ?? "that is not a locator this understands",
      });
      continue;
    }
    const element = located.first;
    if (!element) {
      failed.push({
        selector: field.selector,
        code: "selector_not_found",
        message: "nothing on the page matches that selector",
      });
      continue;
    }
    const tag = element.tagName.toLowerCase();
    if (tag === "select") {
      const menu = element as HTMLSelectElement;
      const options = Array.prototype.slice.call(menu.options) as HTMLOptionElement[];
      const wanted = options.find(
        (option) => option.value === field.value || option.text === field.value,
      );
      if (!wanted) {
        failed.push({
          selector: field.selector,
          code: "selector_not_found",
          message: `the select has no option matching "${field.value}"`,
        });
        continue;
      }
      menu.value = wanted.value;
      menu.dispatchEvent(new Event("input", { bubbles: true }));
      menu.dispatchEvent(new Event("change", { bubbles: true }));
      filled += 1;
      continue;
    }
    if (tag === "input" || tag === "textarea") {
      const input = element as HTMLInputElement;
      if (input.type === "checkbox" || input.type === "radio") {
        input.checked = field.value !== "" && field.value !== "false" && field.value !== "0";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
        filled += 1;
        continue;
      }
      const prototype = tag === "input" ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
      if (setter) {
        setter.call(input, field.value);
      } else {
        input.value = field.value;
      }
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
      filled += 1;
      continue;
    }
    const editable = element as HTMLElement;
    if (editable.isContentEditable) {
      editable.textContent = field.value;
      editable.dispatchEvent(new Event("input", { bubbles: true }));
      filled += 1;
      continue;
    }
    failed.push({
      selector: field.selector,
      code: "internal",
      message: `a <${tag}> is not a field this can fill`,
    });
  }
  return { filled, failed };
}

export interface SelectOutcome {
  found: boolean;
  invalid?: boolean;
  reason?: string;
  /** False when the element matched but is not a <select>. */
  isSelect: boolean;
  matched: boolean;
  selected: string;
  options: string[];
}

export function selectOption(
  arg: {
    selector: string;
    value: string;
    by: string;
  },
  locate: Locate,
): SelectOutcome {
  const located = locate(arg.selector);
  if (located.invalid) {
    return {
      found: false,
      invalid: true,
      reason: located.reason ?? "",
      isSelect: false,
      matched: false,
      selected: "",
      options: [],
    };
  }
  const element = located.first;
  if (!element) {
    return { found: false, isSelect: false, matched: false, selected: "", options: [] };
  }
  if (element.tagName.toLowerCase() !== "select") {
    return { found: true, isSelect: false, matched: false, selected: "", options: [] };
  }
  const menu = element as HTMLSelectElement;
  const options = Array.prototype.slice.call(menu.options) as HTMLOptionElement[];
  const labels = options.map((option) => option.text);
  let wanted: HTMLOptionElement | undefined;
  if (arg.by === "index") {
    const index = Number(arg.value);
    wanted = Number.isFinite(index) ? options[index] : undefined;
  } else if (arg.by === "label") {
    wanted = options.find((option) => option.text === arg.value);
  } else {
    wanted = options.find((option) => option.value === arg.value);
  }
  if (!wanted) {
    return { found: true, isSelect: true, matched: false, selected: menu.value, options: labels };
  }
  menu.value = wanted.value;
  menu.dispatchEvent(new Event("input", { bubbles: true }));
  menu.dispatchEvent(new Event("change", { bubbles: true }));
  return { found: true, isSelect: true, matched: true, selected: wanted.value, options: labels };
}

export interface ScrollOutcome {
  found: boolean;
  invalid?: boolean;
  reason?: string;
  scrollX: number;
  scrollY: number;
  atBottom: boolean;
  /** Where the --in container ended up, when there was one. */
  container?: {
    scrollTop: number;
    scrollLeft: number;
    scrollHeight: number;
    clientHeight: number;
    atBottom: boolean;
  };
}

/**
 * input.scroll. With a selector, brings that element into view, which
 * scrolls every scrollable ancestor it sits in. With a container, the
 * offset moves that element's own scroll position instead of the window's:
 * a Google Docs pane or a chat list scrolls inside itself and the window
 * never moves.
 */
export function scrollPage(
  arg: {
    selector: string;
    container: string;
    dx: number;
    dy: number;
  },
  locate: Locate,
): ScrollOutcome {
  const page = (): Pick<ScrollOutcome, "scrollX" | "scrollY" | "atBottom"> => {
    const doc = document.documentElement;
    const height = Math.max(doc.scrollHeight, document.body?.scrollHeight ?? 0);
    return {
      scrollX: Math.round(window.scrollX),
      scrollY: Math.round(window.scrollY),
      // Two pixels of slack, because a fractional device pixel ratio leaves a
      // page that has visibly hit the bottom one sub-pixel short of it.
      atBottom: Math.ceil(window.scrollY + window.innerHeight) >= height - 2,
    };
  };
  let box: HTMLElement | null = null;
  if (arg.container !== "") {
    const located = locate(arg.container);
    if (located.invalid) {
      return { found: false, invalid: true, reason: located.reason ?? "", scrollX: 0, scrollY: 0, atBottom: false };
    }
    box = located.first as HTMLElement | null;
    if (!box) {
      return { found: false, ...page() };
    }
  }
  if (arg.selector !== "") {
    const located = locate(arg.selector);
    if (located.invalid) {
      return { found: false, invalid: true, reason: located.reason ?? "", scrollX: 0, scrollY: 0, atBottom: false };
    }
    const element = located.first;
    if (!element) {
      return { found: false, ...page() };
    }
    element.scrollIntoView({ block: "center", inline: "center" });
  } else if (box) {
    box.scrollLeft = box.scrollLeft + arg.dx;
    box.scrollTop = box.scrollTop + arg.dy;
  } else {
    window.scrollBy(arg.dx, arg.dy);
  }
  const outcome: ScrollOutcome = { found: true, ...page() };
  if (box) {
    outcome.container = {
      scrollTop: Math.round(box.scrollTop),
      scrollLeft: Math.round(box.scrollLeft),
      scrollHeight: Math.round(box.scrollHeight),
      clientHeight: Math.round(box.clientHeight),
      atBottom: Math.ceil(box.scrollTop + box.clientHeight) >= box.scrollHeight - 2,
    };
  }
  return outcome;
}
