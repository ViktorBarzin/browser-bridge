// The page scan behind wait-for, and the one thing in this extension that
// looks at a page without the debugger.
//
// wait-for routinely runs for minutes: an agent waits for a build to
// finish, a spinner to clear, a redirect to land. The protocol puts it off
// queue for exactly that reason, and off-queue only works if it touches
// nothing the serialised lane owns. So this goes through
// chrome.scripting, which needs no attachment, raises no banner and cannot
// collide with a CDP call in flight on the same tab.
//
// It also means wait-for works on a tab nobody has attached, which is what
// an agent wants when it is waiting for a page the human is loading.

import { logger } from "./log.js";
import type { Located } from "./page.js";

const log = logger("scan");

/** What the page is being asked about. */
export interface ScanProbe {
  /** Any of these appearing in the page's text counts as a match. */
  texts: string[];
  /** A locator (CSS, text= or role=), or the empty string for no selector condition. */
  selector: string;
  /** Inverts both conditions: wait for the text or element to go away. */
  gone: boolean;
}

/** Which condition matched, and the text or selector that did it. */
export interface ScanHit {
  what: "text" | "selector";
  detail: string;
}

export interface PageScanner {
  scan(tabId: number, probe: ScanProbe): Promise<ScanHit | null>;
  /** Layout-free readiness, for deciding a page has loaded. See readinessScript. */
  readiness(tabId: number): Promise<PageReadiness | null>;
}

/** What a page can say about itself without being laid out. */
export interface PageReadiness {
  readyState: string;
  /** Element children of body. Zero means nothing has been parsed yet. */
  kids: number;
  /** Characters of text content. Layout-free, unlike innerText. */
  chars: number;
}

/** Where locate.js leaves the locator engine in the extension's isolated world. */
export const LOCATE_GLOBAL = "__bbLocateAll";

/** The file build.mjs emits for that, injected before every scan. */
export const LOCATE_FILE = "locate.js";

/**
 * What runs in the page. It closes over nothing, because
 * chrome.scripting serialises the function and evaluates its source there.
 *
 * The locator engine cannot travel as an argument here the way inPage
 * sends it over CDP: chrome.scripting takes JSON arguments only. So the
 * scanner first injects locate.js, a bundled file in the package, which
 * leaves locateAll on the isolated world's global, and this function reads
 * it from there. Nothing is built from a string.
 */
export function scanScript(probe: ScanProbe): ScanHit | null {
  if (probe.selector !== "") {
    const holder = globalThis as unknown as Record<string, ((selector: string) => Located) | undefined>;
    const locate = holder["__bbLocateAll"];
    if (typeof locate === "function") {
      const located = locate(probe.selector);
      if (!located.invalid) {
        const present = located.first !== null && located.visible;
        if (probe.gone ? !present : present) {
          return { what: "selector", detail: probe.selector };
        }
      }
    }
  }
  if (probe.texts.length > 0) {
    const body = document.body;
    const haystack = (body ? body.innerText || body.textContent || "" : "") as string;
    for (const text of probe.texts) {
      const hit = haystack.indexOf(text) >= 0;
      if (probe.gone ? !hit : hit) {
        return { what: "text", detail: text };
      }
    }
  }
  return null;
}

/**
 * What a page can report about its own progress WITHOUT being laid out.
 *
 * The selector scan cannot answer this. It gates on getBoundingClientRect
 * and getComputedStyle, and Chrome does not lay out a background tab, so
 * every element measures zero by zero and nothing ever matches. nav.open
 * creates its tab unfocused, so a load probe built on the selector scan can
 * never fire there. That is the third way this load wait went wrong.
 *
 * textContent rather than innerText on purpose: innerText is defined in
 * terms of rendered text and forces layout, textContent does not.
 */
export function readinessScript(): PageReadiness {
  const body = document.body as HTMLElement | null;
  return {
    readyState: document.readyState,
    kids: body ? body.childElementCount : 0,
    chars: body ? (body.textContent ?? "").length : 0,
  };
}

/**
 * The real scanner.
 *
 * Every failure is a miss rather than an error. A page mid-navigation, a
 * chrome:// tab and a page that blocks injection all refuse the script, and
 * none of them is a reason to fail a wait that has forty more seconds to
 * run: the caller polls again and gives up on its own timeout.
 */
export const chromeScanner: PageScanner = {
  scan: async (tabId, probe) => {
    try {
      if (probe.selector !== "") {
        // The isolated world keeps the global for the document's life, but
        // a navigation starts a new one, so this is injected every poll. It
        // is a small bundled file and the poll runs four times a second.
        await chrome.scripting.executeScript({ target: { tabId }, files: [LOCATE_FILE] });
      }
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        func: scanScript,
        args: [probe],
      });
      const first = results[0];
      const hit = first?.result as ScanHit | null | undefined;
      return hit ?? null;
    } catch (err) {
      log.debug(`the scan on tab ${tabId} did not run`, err);
      return null;
    }
  },
  readiness: async (tabId) => {
    // chrome.scripting is deliberately NOT used here, even though it is what
    // the selector scan uses and needs no attachment. An injection queues
    // until document_idle, and a page that never finishes loading never
    // reaches it, so the call hangs forever rather than failing. Measured:
    // the load poll ran exactly once, called this, and never came back.
    //
    // That is fatal here, because this probe exists precisely FOR pages that
    // never finish loading. CDP evaluates against the live context instead,
    // and is proven on this exact page: read.text works on it.
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        func: readinessScript,
      });
      return (results[0]?.result as PageReadiness | undefined) ?? null;
    } catch (err) {
      log.debug(`the readiness probe on tab ${tabId} did not run`, err);
      return null;
    }
  },
};
