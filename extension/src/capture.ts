// What the page said and what it fetched, kept per tab while the debugger
// is attached.
//
// `console` and `network` cannot be answered on demand: by the time an agent
// asks, the console line has been printed and the request has finished. So
// the three domains that carry events are enabled the moment a tab is
// attached, and everything they emit lands here.
//
// That is also why the protocol says network capture starts at the attach
// and not at the start of time. The alternative is an extension that keeps
// a request log for every tab in the browser, permanently, which is a lot
// of memory and a lot of somebody's browsing history for a feature nobody
// asked for.
//
// A dialog is kept here too, for the opposite reason: a JavaScript dialog
// blocks the renderer, so once one is open the page cannot be evaluated at
// all and the only way to know a dialog is there is to have been listening.

import { logger } from "./log.js";
import type { Clock } from "./clock.js";

const log = logger("capture");

/** Console lines kept per tab. The oldest go first. */
export const CONSOLE_RING = 500;

/** Requests kept per tab. */
export const NETWORK_RING = 300;

export type ConsoleLevel = "log" | "info" | "warn" | "error" | "debug";

export interface CapturedConsole {
  at: number;
  level: ConsoleLevel;
  text: string;
  source?: string;
  line?: number;
}

export interface CapturedRequest {
  /** A small integer, so an agent can name one request without a CDP id. */
  id: number;
  cdpId: string;
  method: string;
  url: string;
  status: number;
  type: string;
  bytes: number;
  ms: number;
  mimeType: string;
  requestHeaders: Record<string, string>;
  responseHeaders: Record<string, string>;
  hasPostData: boolean;
  /** Set when the request failed, naming what Chrome said. */
  failed?: string;
  /**
   * Which document this request belongs to. It climbs on every top-level
   * navigation, which is what lets diag.network answer with the current
   * page's requests rather than everything since the attach.
   */
  epoch: number;
  /** CDP monotonic seconds at the start, for the duration. */
  startedAt: number;
}

export interface OpenDialog {
  type: string;
  message: string;
  defaultPrompt: string;
  at: number;
}

/** One tab's captured state. */
export class TabCapture {
  readonly console: CapturedConsole[] = [];
  readonly requests: CapturedRequest[] = [];
  private readonly byCdpId = new Map<string, CapturedRequest>();
  private nextId = 1;
  epoch = 1;
  dialog: OpenDialog | undefined;

  record(entry: CapturedConsole): void {
    this.console.push(entry);
    if (this.console.length > CONSOLE_RING) {
      this.console.splice(0, this.console.length - CONSOLE_RING);
    }
  }

  clearConsole(): void {
    this.console.length = 0;
  }

  startRequest(cdpId: string, request: Omit<CapturedRequest, "id">): CapturedRequest {
    const entry: CapturedRequest = { ...request, id: this.nextId++ };
    this.requests.push(entry);
    this.byCdpId.set(cdpId, entry);
    if (this.requests.length > NETWORK_RING) {
      const dropped = this.requests.splice(0, this.requests.length - NETWORK_RING);
      for (const old of dropped) {
        this.byCdpId.delete(old.cdpId);
      }
    }
    return entry;
  }

  request(cdpId: string): CapturedRequest | undefined {
    return this.byCdpId.get(cdpId);
  }

  byId(id: number): CapturedRequest | undefined {
    return this.requests.find((entry) => entry.id === id);
  }
}

export interface CaptureDeps {
  clock: Clock;
}

/**
 * Every attached tab's capture, and the one entry point the CDP event feed
 * calls.
 */
export class CaptureStore {
  private readonly tabs = new Map<number, TabCapture>();

  constructor(private readonly deps: CaptureDeps) {}

  /** The capture for a tab, created on first use. */
  forTab(tabId: number): TabCapture {
    let capture = this.tabs.get(tabId);
    if (!capture) {
      capture = new TabCapture();
      this.tabs.set(tabId, capture);
    }
    return capture;
  }

  /** Whether anything has been captured for this tab yet. */
  has(tabId: number): boolean {
    return this.tabs.has(tabId);
  }

  /** Starts a tab's capture over, on a fresh attach. */
  reset(tabId: number): void {
    this.tabs.set(tabId, new TabCapture());
  }

  /** Drops a tab's capture, on a detach or a close. */
  forget(tabId: number): void {
    this.tabs.delete(tabId);
  }

  forgetAll(): void {
    this.tabs.clear();
  }

  /** One CDP event. Anything this does not recognise is ignored. */
  handle(tabId: number, method: string, params: unknown): void {
    const bag = asBag(params);
    if (!bag) {
      return;
    }
    switch (method) {
      case "Runtime.consoleAPICalled":
        this.onConsole(tabId, bag);
        return;
      case "Network.requestWillBeSent":
        this.onRequest(tabId, bag);
        return;
      case "Network.responseReceived":
        this.onResponse(tabId, bag);
        return;
      case "Network.loadingFinished":
        this.onFinished(tabId, bag);
        return;
      case "Network.loadingFailed":
        this.onFailed(tabId, bag);
        return;
      case "Page.javascriptDialogOpening":
        this.onDialogOpening(tabId, bag);
        return;
      case "Page.javascriptDialogClosed":
        this.forTab(tabId).dialog = undefined;
        return;
      default:
        return;
    }
  }

  private onConsole(tabId: number, bag: Bag): void {
    const at = numberOf(bag["timestamp"]);
    this.forTab(tabId).record({
      at: at !== undefined && at > 0 ? Math.round(at) : this.deps.clock.now(),
      level: levelOf(stringOf(bag["type"]) ?? "log"),
      text: renderArgs(bag["args"]),
      ...sourceOf(bag["stackTrace"]),
    });
  }

  private onRequest(tabId: number, bag: Bag): void {
    const cdpId = stringOf(bag["requestId"]);
    if (cdpId === undefined) {
      return;
    }
    const capture = this.forTab(tabId);
    const request = asBag(bag["request"]);
    const type = stringOf(bag["type"]) ?? "Other";
    const redirect = asBag(bag["redirectResponse"]);
    // A top-level document request that is not a redirect is a new page, so
    // everything captured before it belongs to the previous one.
    if (type === "Document" && !redirect && stringOf(bag["frameId"]) !== undefined) {
      const loaderId = stringOf(bag["loaderId"]);
      const parent = stringOf(bag["documentURL"]);
      if (loaderId !== undefined || parent !== undefined) {
        capture.epoch += 1;
      }
    }
    const existing = capture.request(cdpId);
    if (existing && redirect) {
      // A redirect reuses the request id. The first hop keeps its own entry
      // with the redirect status, and the new hop gets a fresh one.
      existing.status = numberOf(redirect["status"]) ?? existing.status;
    }
    capture.startRequest(cdpId, {
      cdpId,
      method: stringOf(request?.["method"]) ?? "GET",
      url: stringOf(request?.["url"]) ?? "",
      status: 0,
      type,
      bytes: 0,
      ms: 0,
      mimeType: "",
      requestHeaders: headersOf(request?.["headers"]),
      responseHeaders: {},
      hasPostData: request?.["hasPostData"] === true,
      epoch: capture.epoch,
      startedAt: numberOf(bag["timestamp"]) ?? 0,
    });
  }

  private onResponse(tabId: number, bag: Bag): void {
    const cdpId = stringOf(bag["requestId"]);
    const entry = cdpId === undefined ? undefined : this.forTab(tabId).request(cdpId);
    if (!entry) {
      return;
    }
    const response = asBag(bag["response"]);
    entry.status = numberOf(response?.["status"]) ?? entry.status;
    entry.mimeType = stringOf(response?.["mimeType"]) ?? entry.mimeType;
    entry.responseHeaders = headersOf(response?.["headers"]);
    const encoded = numberOf(response?.["encodedDataLength"]);
    if (encoded !== undefined && encoded > entry.bytes) {
      entry.bytes = Math.round(encoded);
    }
  }

  private onFinished(tabId: number, bag: Bag): void {
    const cdpId = stringOf(bag["requestId"]);
    const entry = cdpId === undefined ? undefined : this.forTab(tabId).request(cdpId);
    if (!entry) {
      return;
    }
    const encoded = numberOf(bag["encodedDataLength"]);
    if (encoded !== undefined && encoded > entry.bytes) {
      entry.bytes = Math.round(encoded);
    }
    entry.ms = durationMs(entry.startedAt, numberOf(bag["timestamp"]));
  }

  private onFailed(tabId: number, bag: Bag): void {
    const cdpId = stringOf(bag["requestId"]);
    const entry = cdpId === undefined ? undefined : this.forTab(tabId).request(cdpId);
    if (!entry) {
      return;
    }
    entry.failed = stringOf(bag["errorText"]) ?? "the request failed";
    entry.ms = durationMs(entry.startedAt, numberOf(bag["timestamp"]));
  }

  private onDialogOpening(tabId: number, bag: Bag): void {
    const dialog: OpenDialog = {
      type: stringOf(bag["type"]) ?? "alert",
      message: stringOf(bag["message"]) ?? "",
      defaultPrompt: stringOf(bag["defaultPrompt"]) ?? "",
      at: this.deps.clock.now(),
    };
    this.forTab(tabId).dialog = dialog;
    log.debug(`tab ${tabId} opened a ${dialog.type} dialog`);
  }
}

// ------------------------------------------------------------ reading params
//
// Every value here arrives from Chrome as an unknown, and a wrong shape is a
// dropped field rather than a thrown listener: an exception in an event
// listener would take the capture down for every later event on that tab.

type Bag = Record<string, unknown>;

function asBag(value: unknown): Bag | undefined {
  return typeof value === "object" && value !== null ? (value as Bag) : undefined;
}

function stringOf(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function numberOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function headersOf(value: unknown): Record<string, string> {
  const bag = asBag(value);
  if (!bag) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [name, header] of Object.entries(bag)) {
    if (typeof header === "string") {
      out[name] = header;
    }
  }
  return out;
}

/** CDP monotonic seconds to whole milliseconds, never negative. */
function durationMs(startedAt: number, finishedAt: number | undefined): number {
  if (finishedAt === undefined || startedAt <= 0) {
    return 0;
  }
  return Math.max(0, Math.round((finishedAt - startedAt) * 1000));
}

export function levelOf(type: string): ConsoleLevel {
  switch (type) {
    case "error":
    case "assert":
      return "error";
    case "warning":
    case "warn":
      return "warn";
    case "debug":
    case "trace":
      return "debug";
    case "info":
      return "info";
    default:
      return "log";
  }
}

/**
 * Turns the console call's arguments into one line.
 *
 * The arguments are RemoteObjects, not values: a primitive carries `value`,
 * everything else carries a `description` or nothing at all. An object
 * logged by the page comes through as "Object", which is not much, and is
 * still better than dropping the line.
 */
export function renderArgs(value: unknown): string {
  if (!Array.isArray(value)) {
    return "";
  }
  const parts: string[] = [];
  for (const arg of value) {
    const bag = asBag(arg);
    if (!bag) {
      parts.push(String(arg));
      continue;
    }
    if ("value" in bag) {
      const raw = bag["value"];
      parts.push(typeof raw === "string" ? raw : JSON.stringify(raw) ?? String(raw));
      continue;
    }
    const described = stringOf(bag["description"]);
    if (described !== undefined) {
      parts.push(described);
      continue;
    }
    const subtype = stringOf(bag["subtype"]);
    const type = stringOf(bag["type"]) ?? "value";
    parts.push(subtype === undefined ? `[${type}]` : `[${type} ${subtype}]`);
  }
  return parts.join(" ");
}

/** The first stack frame, which is where the page printed from. */
function sourceOf(value: unknown): { source?: string; line?: number } {
  const trace = asBag(value);
  const frames = trace?.["callFrames"];
  if (!Array.isArray(frames)) {
    return {};
  }
  const first = asBag(frames[0]);
  if (!first) {
    return {};
  }
  const url = stringOf(first["url"]);
  const line = numberOf(first["lineNumber"]);
  return {
    ...(url !== undefined && url !== "" ? { source: url } : {}),
    // CDP counts lines from zero and every editor counts from one.
    ...(line !== undefined ? { line: line + 1 } : {}),
  };
}
