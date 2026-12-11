// The three diagnostic commands: what the page said, what it fetched, and
// what conditions it is being shown.
//
// console and network answer from the capture in capture.ts rather than by
// asking the page, because by the time an agent asks, the console line has
// already printed and the request has already finished. That is why the
// Runtime, Network and Page domains are enabled at attach, and it is why
// the protocol says network capture starts at the attach and not at the
// start of time.
//
// emulate is the opposite: it only writes. Everything it sets is bound to
// the debugger session and dies with it, on a detach, a stop or the idle
// detach, so it can never outlive the attachment and be found later by a
// confused human whose tab is suddenly 390 pixels wide.

import { ActionFailure } from "./errors.js";
import {
  boolParam,
  numberParam,
  objectParam,
  params,
  stringArrayParam,
  stringMapParam,
  stringParam,
  type CommandContext,
} from "./commands.js";
import { decodeBase64 } from "./readcommands.js";
import type { CapturedConsole, CapturedRequest, ConsoleLevel } from "./capture.js";

/** diag.console's default when neither --tail nor --head is given. */
export const DEFAULT_CONSOLE_TAIL = 20;

/** diag.network's default list length. */
export const DEFAULT_NETWORK_LIMIT = 50;

/** The override families a detach reports as cleared, per section 11.5. */
export const EMULATION_FAMILY = "emulation";
export const NETWORK_FAMILY = "network";

export interface ConsoleResult {
  count: number;
  entries?: CapturedConsole[];
}

export async function consoleCommand(ctx: CommandContext): Promise<ConsoleResult> {
  const bag = params(ctx.frame);
  const level = stringParam(bag, "level");
  const head = numberParam(bag, "head");
  const tail = numberParam(bag, "tail");
  const target = await ctx.target({ attach: true });
  const capture = ctx.capture.forTab(target.live.id);

  const matching = level === undefined
    ? [...capture.console]
    : capture.console.filter((entry) => entry.level === (level as ConsoleLevel));
  const count = matching.length;

  if (boolParam(bag, "countOnly")) {
    if (boolParam(bag, "clear")) {
      capture.clearConsole();
    }
    return { count };
  }
  const entries =
    head !== undefined && head > 0
      ? matching.slice(0, head)
      : matching.slice(-(tail !== undefined && tail > 0 ? tail : DEFAULT_CONSOLE_TAIL));
  if (boolParam(bag, "clear")) {
    capture.clearConsole();
  }
  return { count, entries };
}

export interface NetworkListResult {
  count: number;
  requests: Array<{
    id: number;
    method: string;
    url: string;
    status: number;
    type: string;
    bytes: number;
    ms: number;
  }>;
}

export interface NetworkOneResult {
  request: {
    id: number;
    method: string;
    url: string;
    status: number;
    type: string;
    bytes: number;
    ms: number;
    requestHeaders?: Record<string, string>;
    responseHeaders?: Record<string, string>;
    postData?: string;
    mimeType?: string;
  };
  responseBlobId?: string;
}

export async function networkCommand(
  ctx: CommandContext,
): Promise<NetworkListResult | NetworkOneResult> {
  const bag = params(ctx.frame);
  const requestId = numberParam(bag, "requestId");
  const target = await ctx.target({ attach: true });
  const tabId = target.live.id;
  const capture = ctx.capture.forTab(tabId);

  if (requestId !== undefined && requestId > 0) {
    return one(ctx, tabId, requestId, boolParam(bag, "wantBody"));
  }

  const types = stringArrayParam(bag, "types").map((type) => type.toLowerCase());
  const limit = numberParam(bag, "limit");
  const includePreNav = boolParam(bag, "includePreNav");
  let entries = capture.requests;
  if (!includePreNav) {
    // Only the current document's requests, which is what an agent asking
    // "what did this page fetch" means.
    entries = entries.filter((entry) => entry.epoch === capture.epoch);
  }
  if (types.length > 0) {
    entries = entries.filter((entry) => types.includes(entry.type.toLowerCase()));
  }
  const count = entries.length;
  const wanted = limit !== undefined && limit > 0 ? limit : DEFAULT_NETWORK_LIMIT;
  return {
    count,
    requests: entries.slice(-wanted).map(summarise),
  };
}

async function one(
  ctx: CommandContext,
  tabId: number,
  requestId: number,
  wantBody: boolean,
): Promise<NetworkOneResult> {
  const capture = ctx.capture.forTab(tabId);
  const entry = capture.byId(requestId);
  if (!entry) {
    const ids = capture.requests.map((candidate) => candidate.id);
    const range = ids.length === 0 ? "none are captured yet" : `ids run ${ids[0]} to ${ids[ids.length - 1]}`;
    throw new ActionFailure(
      "internal",
      `this tab has no captured request ${requestId}`,
      `capture starts when the tab is attached, and ${range}`,
    );
  }
  const detail: NetworkOneResult["request"] = {
    ...summarise(entry),
    requestHeaders: entry.requestHeaders,
    responseHeaders: entry.responseHeaders,
    ...(entry.mimeType !== "" ? { mimeType: entry.mimeType } : {}),
  };
  if (entry.hasPostData) {
    try {
      const post = await ctx.cdp.send<{ postData?: string }>(tabId, "Network.getRequestPostData", {
        requestId: entry.cdpId,
      });
      if (typeof post.postData === "string") {
        detail.postData = post.postData;
      }
    } catch {
      // The body is gone from Chrome's buffer, which happens on a request
      // that finished a while ago. The rest of the detail is still worth
      // returning.
    }
  }
  if (!wantBody) {
    return { request: detail };
  }
  try {
    const body = await ctx.cdp.send<{ body?: string; base64Encoded?: boolean }>(
      tabId,
      "Network.getResponseBody",
      { requestId: entry.cdpId },
    );
    const text = body.body ?? "";
    const bytes =
      body.base64Encoded === true ? decodeBase64(text) : new TextEncoder().encode(text);
    const blobId = await ctx.upload(bytes, entry.mimeType === "" ? "application/octet-stream" : entry.mimeType);
    if (blobId !== undefined) {
      ctx.setBlob(blobId);
      return { request: detail, responseBlobId: blobId };
    }
  } catch {
    throw new ActionFailure(
      "internal",
      `chrome no longer holds the body of request ${requestId}`,
      "a response body is only kept for a while after the request finishes; re-run the request and ask again",
    );
  }
  return { request: detail };
}

export interface EmulateResult {
  applied: string[];
  cleared: string[];
}

export async function emulateCommand(ctx: CommandContext): Promise<EmulateResult> {
  const bag = params(ctx.frame);
  const target = await ctx.target({ attach: true });
  const tabId = target.live.id;
  const applied: string[] = [];
  const cleared: string[] = [];

  if (boolParam(bag, "reset")) {
    await resetAll(ctx, tabId);
    cleared.push("colorScheme", "cpu", "network", "geolocation", "userAgent", "viewport", "headers");
    ctx.unmarkOverrides(tabId, [EMULATION_FAMILY, NETWORK_FAMILY]);
    return { applied, cleared };
  }

  const colorScheme = stringParam(bag, "colorScheme");
  if (colorScheme !== undefined) {
    if (colorScheme === "auto") {
      await ctx.cdp.send(tabId, "Emulation.setEmulatedMedia", { features: [] });
      cleared.push("colorScheme");
    } else {
      await ctx.cdp.send(tabId, "Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-color-scheme", value: colorScheme }],
      });
      applied.push("colorScheme");
    }
  }

  const cpu = numberParam(bag, "cpuThrottle");
  if (cpu !== undefined && cpu > 0) {
    await ctx.cdp.send(tabId, "Emulation.setCPUThrottlingRate", { rate: cpu });
    if (cpu <= 1) {
      cleared.push("cpu");
    } else {
      applied.push("cpu");
    }
  }

  const profile = stringParam(bag, "network");
  if (profile !== undefined) {
    await ctx.cdp.send(tabId, "Network.emulateNetworkConditions", conditionsFor(profile));
    if (profile === "none") {
      cleared.push("network");
    } else {
      applied.push("network");
    }
  }

  const geo = objectParam(bag, "geolocation");
  if (geo !== undefined) {
    const lat = typeof geo["lat"] === "number" ? geo["lat"] : undefined;
    const lon = typeof geo["lon"] === "number" ? geo["lon"] : undefined;
    if (lat === undefined || lon === undefined) {
      throw new ActionFailure("internal", "diag.emulate was sent a geolocation with no lat or lon");
    }
    await ctx.cdp.send(tabId, "Emulation.setGeolocationOverride", {
      latitude: lat,
      longitude: lon,
      accuracy: 10,
    });
    applied.push("geolocation");
  }

  const userAgent = stringParam(bag, "userAgent");
  if (userAgent !== undefined) {
    await ctx.cdp.send(tabId, "Emulation.setUserAgentOverride", { userAgent });
    applied.push("userAgent");
  }

  const viewport = objectParam(bag, "viewport");
  if (viewport !== undefined) {
    const width = typeof viewport["width"] === "number" ? viewport["width"] : 0;
    const height = typeof viewport["height"] === "number" ? viewport["height"] : 0;
    if (width <= 0 || height <= 0) {
      throw new ActionFailure("internal", "diag.emulate was sent a viewport with no size");
    }
    const dpr = typeof viewport["dpr"] === "number" && viewport["dpr"] > 0 ? viewport["dpr"] : 1;
    const mobile = viewport["mobile"] === true;
    const touch = viewport["touch"] === true;
    await ctx.cdp.send(tabId, "Emulation.setDeviceMetricsOverride", {
      width: Math.round(width),
      height: Math.round(height),
      deviceScaleFactor: dpr,
      mobile,
    });
    await ctx.cdp.send(tabId, "Emulation.setTouchEmulationEnabled", {
      enabled: touch,
      maxTouchPoints: touch ? 5 : 1,
    });
    applied.push("viewport");
  }

  const headers = stringMapParam(bag, "extraHeaders");
  if (headers !== undefined) {
    await ctx.cdp.send(tabId, "Network.setExtraHTTPHeaders", { headers });
    if (Object.keys(headers).length === 0) {
      cleared.push("headers");
    } else {
      applied.push("headers");
    }
  }

  if (applied.length === 0 && cleared.length === 0) {
    throw new ActionFailure(
      "internal",
      "diag.emulate was sent with nothing to change",
      "pass one of --color-scheme, --cpu, --network, --geo, --user-agent, --viewport, --headers or --reset",
    );
  }
  // What the detach will say it cleared. The coarse family names are the
  // ones section 11.5 shows, and they are what a human reads on a detach:
  // the precise list is in this result.
  const on = familiesFor(applied);
  ctx.markOverrides(tabId, on);
  ctx.unmarkOverrides(tabId, familiesFor(cleared).filter((family) => !on.includes(family)));
  return { applied, cleared };
}

export const diagHandlers = {
  "diag.console": consoleCommand,
  "diag.network": networkCommand,
  "diag.emulate": emulateCommand,
} as const;

// ------------------------------------------------------------------ helpers

function summarise(entry: CapturedRequest): NetworkListResult["requests"][number] {
  return {
    id: entry.id,
    method: entry.method,
    url: entry.url,
    status: entry.status,
    type: entry.type,
    bytes: entry.bytes,
    ms: entry.ms,
  };
}

/** Which override families a list of applied names belongs to. */
export function familiesFor(names: readonly string[]): string[] {
  const families = new Set<string>();
  for (const name of names) {
    families.add(name === "network" || name === "headers" ? NETWORK_FAMILY : EMULATION_FAMILY);
  }
  return [...families];
}

/**
 * DevTools' own throttling presets, in the units CDP wants: bytes per
 * second and milliseconds of round-trip latency.
 */
export function conditionsFor(profile: string): {
  offline: boolean;
  latency: number;
  downloadThroughput: number;
  uploadThroughput: number;
} {
  switch (profile) {
    case "offline":
      return { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 };
    case "slow-3g":
      return { offline: false, latency: 2000, downloadThroughput: 50000, uploadThroughput: 50000 };
    case "fast-3g":
      return { offline: false, latency: 563, downloadThroughput: 180000, uploadThroughput: 84375 };
    case "slow-4g":
      return { offline: false, latency: 300, downloadThroughput: 393216, uploadThroughput: 131072 };
    case "fast-4g":
      return { offline: false, latency: 75, downloadThroughput: 1012500, uploadThroughput: 168750 };
    default:
      // "none" and anything unrecognised clear the throttling. -1 is CDP's
      // "no limit".
      return { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 };
  }
}

async function resetAll(ctx: CommandContext, tabId: number): Promise<void> {
  await ctx.cdp.send(tabId, "Emulation.setEmulatedMedia", { features: [] });
  await ctx.cdp.send(tabId, "Emulation.setCPUThrottlingRate", { rate: 1 });
  await ctx.cdp.send(tabId, "Network.emulateNetworkConditions", conditionsFor("none"));
  await ctx.cdp.send(tabId, "Emulation.clearGeolocationOverride");
  // An empty user agent is how CDP is told to go back to Chrome's own.
  await ctx.cdp.send(tabId, "Emulation.setUserAgentOverride", { userAgent: "" });
  await ctx.cdp.send(tabId, "Emulation.clearDeviceMetricsOverride");
  await ctx.cdp.send(tabId, "Emulation.setTouchEmulationEnabled", { enabled: false });
  await ctx.cdp.send(tabId, "Network.setExtraHTTPHeaders", { headers: {} });
}
