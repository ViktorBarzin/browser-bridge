// Typed failures, and the translation from what Chrome says to the code the
// protocol names.
//
// Section 5.1 fixes thirteen action error codes, and a CLI branches on the
// code rather than on the message. So every path out of the executor that is
// not a result is one of these, and "something threw" is only ever
// `internal`.
//
// The translation table is string matching on Chrome's error text, which is
// not a stable API. That is unavoidable: chrome.debugger rejects with a
// message and nothing else. Everything here degrades to `internal` when a
// message changes, which loses precision and never loses the failure.

import type { ActionErrorCode, WireError } from "./protocol.js";

/** One failed action, carrying the code the CLI will branch on. */
export class ActionFailure extends Error {
  readonly code: ActionErrorCode;
  readonly hint: string | undefined;

  constructor(code: ActionErrorCode, message: string, hint?: string) {
    super(message);
    this.name = "ActionFailure";
    this.code = code;
    this.hint = hint;
  }

  /** The shape POST /v1/results carries. */
  toWire(): WireError {
    return this.hint === undefined
      ? { code: this.code, message: this.message, retryable: false }
      : { code: this.code, message: this.message, hint: this.hint, retryable: false };
  }
}

/** True when the value is one of ours rather than a stray throw. */
export function isActionFailure(value: unknown): value is ActionFailure {
  return value instanceof ActionFailure;
}

/** The text of whatever was thrown, without assuming it was an Error. */
export function errorText(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  if (typeof err === "string") {
    return err;
  }
  return String(err);
}

/**
 * Reads a chrome.debugger or chrome.tabs rejection and names the protocol
 * code for it. Undefined means the message said nothing we recognise, and
 * the caller decides what that means in its own context: the same "no tab
 * with id" text is `tab_closed` from an action and nothing at all from a
 * detach of a tab that has already gone.
 */
export function classifyChromeError(message: string): ActionErrorCode | undefined {
  const text = message.toLowerCase();
  if (text.includes("another debugger")) {
    return "attach_failed";
  }
  if (
    text.includes("cannot access") ||
    text.includes("chrome://") ||
    text.includes("chrome-extension://") ||
    text.includes("devtools://") ||
    text.includes("extension gallery") ||
    text.includes("chrome web store")
  ) {
    return "tab_forbidden";
  }
  if (
    text.includes("no tab with") ||
    text.includes("no target with") ||
    text.includes("target closed") ||
    text.includes("tab was closed") ||
    text.includes("no window with")
  ) {
    return "tab_closed";
  }
  if (text.includes("discarded")) {
    return "tab_discarded";
  }
  if (text.includes("not attached")) {
    return "attach_failed";
  }
  return undefined;
}

/**
 * Turns anything thrown into an ActionFailure. A failure that is already one
 * of ours passes through unchanged, so a specific code set deep in a handler
 * survives every layer above it.
 */
export function asFailure(err: unknown, fallback: ActionErrorCode = "internal"): ActionFailure {
  if (isActionFailure(err)) {
    return err;
  }
  const text = errorText(err);
  const classified = classifyChromeError(text);
  return new ActionFailure(classified ?? fallback, text);
}

/** A URL Chrome refuses to let an extension attach to or inject into. */
export function isForbiddenUrl(url: string): boolean {
  const lower = url.toLowerCase();
  return (
    lower.startsWith("chrome://") ||
    lower.startsWith("chrome-untrusted://") ||
    lower.startsWith("chrome-extension://") ||
    lower.startsWith("devtools://") ||
    lower.startsWith("chrome-search://") ||
    lower.startsWith("edge://") ||
    lower.startsWith("about:") ||
    lower.startsWith("view-source:") ||
    lower.startsWith("https://chromewebstore.google.com") ||
    lower.startsWith("https://chrome.google.com/webstore")
  );
}
