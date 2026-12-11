// The seven reading commands. They take the page apart and send nothing
// back into it.
//
// All seven are serial, because they share the debugger attachment with
// everything else, and all of them but screenshot go through
// Runtime.evaluate with a page function from page.ts. None of them runs a
// string the caller wrote: read.eval did, and was removed in 0.2.0 because
// the Chrome Web Store forbids running code that is not in the package.
// read.state, read.storage and read.fetch cover what agents used it for.
//
// Two of them can produce more data than a result body should carry, and
// both answer that the same way: the head comes back inline, the rest goes
// to POST /v1/blobs and the result names the blob. Bytes never travel
// through the stream.

import { ActionFailure } from "./errors.js";
import {
  boolParam,
  numberParam,
  params,
  stringArrayParam,
  stringMapParam,
  stringParam,
  type CommandContext,
} from "./commands.js";
import {
  elementClip,
  invalidLocator,
  inPage,
  pageFetch,
  pageSnapshot,
  queryAll,
  readHtml,
  readStorage,
  readText,
  type ClipRead,
  type FetchRead,
  type HtmlRead,
  type PageSnapshot,
  type QueryRead,
  type Rect,
  type StorageRead,
  type TextRead,
} from "./page.js";

/** Where read-text and read-html cut, per section 14.3. */
export const DEFAULT_MAX_CHARS = 200000;

/**
 * How much of the tail a truncated read carries into its blob. The blob cap
 * is 16 MB and a character can be four bytes, so this stays a long way
 * under it rather than failing an upload at the far end of a slow read.
 */
export const MAX_BLOB_CHARS = 2_000_000;

/** read.query's default, matching the CLI's `--max`. */
export const DEFAULT_QUERY_MAX = 10;

/** read.storage's defaults: how many keys, and how much of each value. */
export const DEFAULT_STORAGE_MAX = 50;
export const STORAGE_VALUE_CHARS = 2000;

/** How many iframes read.state lists. */
export const STATE_MAX_FRAMES = 20;

/** A screenshot taller than this is clipped, because Chrome refuses beyond it. */
export const MAX_SCREENSHOT_PX = 16384;

export async function readTextCommand(ctx: CommandContext): Promise<{
  text: string;
  truncated: boolean;
}> {
  const bag = params(ctx.frame);
  const selector = stringParam(bag, "selector") ?? "";
  const asked = numberParam(bag, "maxChars");
  const maxChars = asked !== undefined && asked > 0 ? Math.min(asked, DEFAULT_MAX_CHARS) : DEFAULT_MAX_CHARS;
  const target = await ctx.target({ attach: true });

  const read = await inPage<{ selector: string; maxChars: number; restChars: number }, TextRead>(
    ctx.cdp,
    target.live.id,
    readText,
    { selector, maxChars, restChars: MAX_BLOB_CHARS },
  );
  requireFound(read.found, read.invalid === true, selector, "read-text", read.reason);
  const truncated = read.total > maxChars;
  if (truncated && read.rest !== "") {
    await spill(ctx, read.rest, "text/plain; charset=utf-8");
  }
  return { text: read.text, truncated };
}

export async function readHtmlCommand(ctx: CommandContext): Promise<{
  html: string;
  truncated: boolean;
}> {
  const bag = params(ctx.frame);
  const selector = stringParam(bag, "selector") ?? "";
  const inner = boolParam(bag, "inner");
  const target = await ctx.target({ attach: true });

  const read = await inPage<
    { selector: string; inner: boolean; maxChars: number; restChars: number },
    HtmlRead
  >(ctx.cdp, target.live.id, readHtml, {
    selector,
    inner,
    maxChars: DEFAULT_MAX_CHARS,
    restChars: MAX_BLOB_CHARS,
  });
  requireFound(read.found, read.invalid === true, selector, "read-html", read.reason);
  const truncated = read.total > DEFAULT_MAX_CHARS;
  if (truncated && read.rest !== "") {
    await spill(ctx, read.rest, "text/html; charset=utf-8");
  }
  return { html: read.html, truncated };
}

export async function queryCommand(ctx: CommandContext): Promise<QueryRead> {
  const bag = params(ctx.frame);
  const selector = stringParam(bag, "selector");
  if (selector === undefined) {
    throw new ActionFailure("internal", "read.query was sent with no selector");
  }
  const asked = numberParam(bag, "max");
  const max = asked !== undefined && asked > 0 ? Math.min(asked, 200) : DEFAULT_QUERY_MAX;
  const target = await ctx.target({ attach: true });

  const read = await inPage<
    { selector: string; max: number; attrs: boolean; text: string; visibleOnly: boolean; attrNames: string[] },
    QueryRead
  >(ctx.cdp, target.live.id, queryAll, {
    selector,
    max,
    attrs: boolParam(bag, "attrs"),
    text: stringParam(bag, "text") ?? "",
    visibleOnly: boolParam(bag, "visibleOnly"),
    attrNames: stringArrayParam(bag, "attrNames"),
  });
  if (read.invalid === true) {
    throw invalidLocator(selector, read.reason);
  }
  // A query that matched nothing is an answer, not a failure: "how many of
  // these are on the page" is a question whose answer can be zero.
  return { count: read.count, matches: read.matches };
}

export async function stateCommand(ctx: CommandContext): Promise<PageSnapshot> {
  const target = await ctx.target({ attach: true });
  return inPage<{ maxFrames: number }, PageSnapshot>(ctx.cdp, target.live.id, pageSnapshot, {
    maxFrames: STATE_MAX_FRAMES,
  });
}

export async function storageCommand(ctx: CommandContext): Promise<{
  count: number;
  items: StorageRead["items"];
}> {
  const bag = params(ctx.frame);
  const asked = numberParam(bag, "max");
  const max = asked !== undefined && asked > 0 ? Math.min(asked, 1000) : DEFAULT_STORAGE_MAX;
  const target = await ctx.target({ attach: true });
  const read = await inPage<
    { session: boolean; prefix: string; max: number; maxValueChars: number },
    StorageRead
  >(ctx.cdp, target.live.id, readStorage, {
    session: boolParam(bag, "session"),
    prefix: stringParam(bag, "prefix") ?? "",
    max,
    maxValueChars: STORAGE_VALUE_CHARS,
  });
  if (read.error !== undefined) {
    throw new ActionFailure("js_error", `the page refused to share its storage: ${read.error}`);
  }
  return { count: read.count, items: read.items };
}

export async function fetchCommand(ctx: CommandContext): Promise<{
  status: number;
  statusText: string;
  url: string;
  redirected: boolean;
  headers: Record<string, string>;
  body: string;
  truncated: boolean;
}> {
  const bag = params(ctx.frame);
  const url = stringParam(bag, "url");
  if (url === undefined || url === "") {
    throw new ActionFailure("internal", "read.fetch was sent with no url");
  }
  const body = stringParam(bag, "body");
  const asked = numberParam(bag, "maxChars");
  const maxChars = asked !== undefined && asked > 0 ? Math.min(asked, DEFAULT_MAX_CHARS) : DEFAULT_MAX_CHARS;
  const target = await ctx.target({ attach: true });
  const read = await inPage<
    {
      url: string;
      method: string;
      headers: Record<string, string>;
      body: string;
      hasBody: boolean;
      maxChars: number;
      restChars: number;
    },
    FetchRead
  >(
    ctx.cdp,
    target.live.id,
    pageFetch,
    {
      url,
      method: (stringParam(bag, "method") ?? "GET").toUpperCase(),
      headers: stringMapParam(bag, "headers") ?? {},
      body: body ?? "",
      hasBody: body !== undefined,
      maxChars,
      restChars: MAX_BLOB_CHARS,
    },
    { awaitPromise: true },
  );
  if (!read.ok) {
    throw new ActionFailure(
      "navigation_failed",
      `the request to ${read.url || url} got no response: ${read.error ?? "no reason given"}`,
      "check the url; a cross-origin url needs the server to allow this page's origin",
    );
  }
  const truncated = read.total > maxChars;
  if (truncated && read.rest !== "") {
    await spill(ctx, read.rest, read.headers["content-type"] ?? "text/plain; charset=utf-8");
  }
  return {
    status: read.status,
    statusText: read.statusText,
    url: read.url,
    redirected: read.redirected,
    headers: read.headers,
    body: read.body,
    truncated,
  };
}

export async function screenshotCommand(ctx: CommandContext): Promise<{
  blobId: string;
  width: number;
  height: number;
  bytes: number;
}> {
  const bag = params(ctx.frame);
  const selector = stringParam(bag, "selector");
  const fullPage = boolParam(bag, "fullPage");
  const format = normaliseFormat(stringParam(bag, "format"));
  const quality = numberParam(bag, "quality");
  const target = await ctx.target({ attach: true });
  const tabId = target.live.id;

  let clip: (Rect & { scale: number }) | undefined;
  if (selector !== undefined) {
    const found = await inPage<{ selector: string }, ClipRead>(ctx.cdp, tabId, elementClip, {
      selector,
    });
    requireFound(found.found, found.invalid === true, selector, "screenshot", found.reason);
    if (found.width < 1 || found.height < 1) {
      throw new ActionFailure(
        "selector_not_found",
        `${selector} matched an element with no size, so there is nothing to capture`,
      );
    }
    clip = { x: found.x, y: found.y, width: found.width, height: found.height, scale: 1 };
  } else if (fullPage) {
    const metrics = await ctx.cdp.send<{
      cssContentSize?: { width?: number; height?: number };
      contentSize?: { width?: number; height?: number };
    }>(tabId, "Page.getLayoutMetrics");
    const size = metrics.cssContentSize ?? metrics.contentSize;
    const width = Math.min(Math.ceil(size?.width ?? 0), MAX_SCREENSHOT_PX);
    const height = Math.min(Math.ceil(size?.height ?? 0), MAX_SCREENSHOT_PX);
    if (width > 0 && height > 0) {
      clip = { x: 0, y: 0, width, height, scale: 1 };
    }
  }

  const shot = await ctx.cdp.send<{ data?: string }>(tabId, "Page.captureScreenshot", {
    format,
    ...(format === "jpeg" && quality !== undefined ? { quality } : {}),
    ...(clip ? { clip, captureBeyondViewport: true } : {}),
  });
  const encoded = shot.data;
  if (typeof encoded !== "string" || encoded === "") {
    throw new ActionFailure("internal", "chrome captured the tab and returned no image data");
  }
  const bytes = decodeBase64(encoded);
  const blobId = await ctx.upload(bytes, format === "jpeg" ? "image/jpeg" : "image/png");
  if (blobId === undefined) {
    throw new ActionFailure(
      "internal",
      `the ${bytes.length} byte screenshot could not be uploaded, so there is nothing to fetch`,
      "the server refused the blob; check that browser-bridge is reachable and retry",
    );
  }
  ctx.setBlob(blobId);
  const size = clip ?? (await viewportSize(ctx, tabId));
  return {
    blobId,
    width: Math.round(size.width),
    height: Math.round(size.height),
    bytes: bytes.length,
  };
}

export const readHandlers = {
  "read.text": readTextCommand,
  "read.html": readHtmlCommand,
  "read.query": queryCommand,
  "read.screenshot": screenshotCommand,
  "read.state": stateCommand,
  "read.storage": storageCommand,
  "read.fetch": fetchCommand,
} as const;

/** The same refusal for every command that took a selector and missed. */
function requireFound(
  found: boolean,
  invalid: boolean,
  selector: string,
  what: string,
  reason?: string,
): void {
  if (invalid) {
    throw invalidLocator(selector, reason);
  }
  if (!found) {
    throw new ActionFailure(
      "selector_not_found",
      selector === ""
        ? `${what} found no document to read`
        : `nothing on the page matches ${selector}`,
      "run `query <selector>` to see what does match, or `read-text` with no selector",
    );
  }
}

/**
 * Sends the tail of a truncated read to the blob store. A tail that will
 * not upload is not worth failing the read over: the head is already a
 * useful answer and the result still says it was truncated.
 */
async function spill(ctx: CommandContext, rest: string, contentType: string): Promise<void> {
  const blobId = await ctx.upload(new TextEncoder().encode(rest), contentType);
  if (blobId !== undefined) {
    ctx.setBlob(blobId);
  }
}

function normaliseFormat(asked: string | undefined): "png" | "jpeg" {
  return asked === "jpeg" || asked === "jpg" ? "jpeg" : "png";
}

async function viewportSize(
  ctx: CommandContext,
  tabId: number,
): Promise<{ width: number; height: number }> {
  try {
    const metrics = await ctx.cdp.send<{
      cssLayoutViewport?: { clientWidth?: number; clientHeight?: number };
    }>(tabId, "Page.getLayoutMetrics");
    return {
      width: metrics.cssLayoutViewport?.clientWidth ?? 0,
      height: metrics.cssLayoutViewport?.clientHeight ?? 0,
    };
  } catch {
    // The size is a nicety on a screenshot that already uploaded. Zero says
    // "not measured" rather than failing an action that produced an image.
    return { width: 0, height: 0 };
  }
}

/** base64 to bytes, without pulling in a dependency for eleven lines. */
export function decodeBase64(encoded: string): Uint8Array {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}
