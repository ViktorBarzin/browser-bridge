// wait-for, the one command that is allowed to take minutes.
//
// It is off-queue and it touches no debugger, which are the same decision
// seen from two sides. An agent waiting for a build to finish, a spinner to
// clear or a redirect to land holds nothing while it waits, so the human's
// other tabs stay drivable and a second agent session is not stuck behind
// a wait that has four more minutes to run.
//
// It also works on a tab nobody has attached, because chrome.tabs and
// chrome.scripting need no attachment. Waiting for a page the human is
// loading raises no debugging banner.

import { ActionFailure } from "./errors.js";
import {
  boolParam,
  numberParam,
  params,
  stringArrayParam,
  stringParam,
  type CommandContext,
} from "./commands.js";
import { waitForLoad } from "./navcommands.js";
import type { ScanProbe } from "./scan.js";

/** How often the page is asked. */
export const WAIT_POLL_MS = 250;

/** With no condition, wait for the tab's in-flight load. */
export const DEFAULT_LOAD_WAIT_MS = 60000;

/** With a condition, poll for it this long. */
export const DEFAULT_CONDITION_WAIT_MS = 30000;

/**
 * Kept back from the action's own deadline so this handler reports what it
 * was waiting for, rather than the executor reporting that something timed
 * out.
 */
export const DEADLINE_MARGIN_MS = 250;

/** How far short of the deadline a capped --ms sleep stops. */
export const SLEEP_HEADROOM_MS = 1000;

export interface WaitResult {
  matched: boolean;
  what: string;
  waitedMs: number;
}

export async function waitForCommand(ctx: CommandContext): Promise<WaitResult> {
  const bag = params(ctx.frame);
  const texts = stringArrayParam(bag, "texts");
  const selector = stringParam(bag, "selector") ?? "";
  const urlContains = stringParam(bag, "urlContains") ?? "";
  const gone = boolParam(bag, "gone");
  const hasCondition = texts.length > 0 || selector !== "" || urlContains !== "";
  const ms = numberParam(bag, "ms") ?? 0;
  if (ms > 0 && hasCondition) {
    throw new ActionFailure(
      "internal",
      "--ms is a plain sleep and cannot be combined with text, --selector or --url",
      "run wait-for --ms on its own, or drop it and let the condition decide",
    );
  }

  // No attach: a wait needs chrome.tabs and chrome.scripting, and taking
  // the debugger to sit and poll would raise Chrome's banner for nothing.
  const target = await ctx.target();
  const tabId = target.live.id;
  const startedAt = ctx.clock.now();
  const budget = waitBudget(ctx, hasCondition);

  if (ms > 0) {
    // A sleep, which agents used to write as eval of a setTimeout promise.
    // Capped a second short of the action's own deadline, so it reports
    // rather than timing out: the executor armed that deadline a little
    // before this handler started counting.
    await sleep(ctx, ms <= budget - SLEEP_HEADROOM_MS ? ms : Math.max(0, budget - SLEEP_HEADROOM_MS));
    if (ctx.signal.aborted) {
      throw new ActionFailure("stopped", "the wait was cancelled");
    }
    return { matched: true, what: "ms", waitedMs: ctx.clock.now() - startedAt };
  }

  if (!hasCondition) {
    const load = await waitForLoad(ctx, tabId, budget);
    const waitedMs = ctx.clock.now() - startedAt;
    if (load.timedOut === true) {
      throw new ActionFailure(
        "timeout",
        `the tab was still loading after ${waitedMs} ms`,
        "raise --timeout, or read the page as it stands with read-text",
      );
    }
    if (!load.ok && load.error !== undefined) {
      throw new ActionFailure("navigation_failed", `the load failed: ${load.error}`);
    }
    return { matched: true, what: "load", waitedMs };
  }

  const probe: ScanProbe = { texts, selector, gone };
  const deadline = startedAt + budget;
  for (;;) {
    // chrome.tabs.get is both the liveness check and the url read, and it
    // is a chrome.* call on every poll, which keeps the worker alive for
    // as long as the wait runs.
    let url = "";
    try {
      url = (await ctx.tabs.get(tabId)).url;
    } catch {
      throw new ActionFailure(
        "tab_closed",
        `the tab "${target.record.lastTitle}" closed while wait-for was watching it`,
      );
    }
    if (urlContains !== "") {
      const hit = url.includes(urlContains);
      if (gone ? !hit : hit) {
        return { matched: true, what: "url", waitedMs: ctx.clock.now() - startedAt };
      }
    }
    if (texts.length > 0 || selector !== "") {
      const hit = await ctx.scan(tabId, probe);
      if (hit) {
        return { matched: true, what: hit.what, waitedMs: ctx.clock.now() - startedAt };
      }
    }
    if (ctx.signal.aborted) {
      throw new ActionFailure("stopped", "the wait was cancelled");
    }
    if (ctx.clock.now() >= deadline) {
      const waitedMs = ctx.clock.now() - startedAt;
      throw new ActionFailure(
        "timeout",
        `${describe(texts, selector, urlContains, gone)} after ${waitedMs} ms`,
        "run `read-text` to see what the page says instead, or raise --timeout",
      );
    }
    await sleep(ctx, WAIT_POLL_MS);
  }
}

export const waitHandlers = { "wait.for": waitForCommand } as const;

/**
 * The window this wait gets. It stops short of the action's own deadline so
 * the failure names the condition: "no element matching .done appeared" is
 * a better answer than "the action ran past its 30000 ms timeout".
 */
function waitBudget(ctx: CommandContext, hasCondition: boolean): number {
  const asked = ctx.frame.timeoutMs;
  const fallback = hasCondition ? DEFAULT_CONDITION_WAIT_MS : DEFAULT_LOAD_WAIT_MS;
  const budget = Number.isFinite(asked) && asked > 0 ? asked : fallback;
  return Math.max(WAIT_POLL_MS, budget - DEADLINE_MARGIN_MS);
}

function describe(
  texts: readonly string[],
  selector: string,
  urlContains: string,
  gone: boolean,
): string {
  const parts: string[] = [];
  if (selector !== "") {
    parts.push(`an element matching ${selector}`);
  }
  if (texts.length > 0) {
    parts.push(texts.map((text) => `"${text}"`).join(" or "));
  }
  if (urlContains !== "") {
    parts.push(`a url containing "${urlContains}"`);
  }
  const what = parts.join(", or ");
  return gone ? `${what} was still there` : `${what} never appeared`;
}

function sleep(ctx: CommandContext, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    ctx.clock.setTimeout(resolve, ms);
  });
}
