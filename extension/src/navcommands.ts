// nav.open and nav.reload, the two commands in the split lane.
//
// The split is the reason these two are not ordinary serial commands. A
// page load takes as long as it takes, and a cold dev server can take
// thirty seconds. Serialising the whole command would put every other
// action in the browser behind that load. So only the part that touches the
// shared debugger is serialised, through the gate, and the load wait runs
// off-queue where it blocks nothing.

import { ActionFailure } from "./errors.js";
import { boolParam, params, stringParam, type CommandContext, type ResolvedTab } from "./commands.js";
import { logger } from "./log.js";

const log = logger("nav");
import { inPage, pageState } from "./page.js";
import { readinessScript, type PageReadiness } from "./scan.js";

/** How often the load wait asks Chrome whether the tab finished. */
export const LOAD_POLL_MS = 250;

/**
 * How long the document must sit at "interactive" before a load is called
 * done without the load event.
 *
 * Proxmox holds a long-poll open from first paint, so chrome.tabs.status
 * never leaves "loading" and webNavigation.onCompleted never fires. The page
 * is fully usable the whole time. Measured live on 2026-09-21: `open
 * https://proxmox.viktorbarzin.me` timed out at 60s on a tab that had
 * already rendered, title and all. Any app holding a socket open from load
 * does this.
 */
export const INTERACTIVE_SETTLE_MS = 2_000;

/** A readiness probe that has not answered in this long is not going to. */
export const PROBE_TIMEOUT_MS = 1_500;

/** The default wait for a load when the action carries no timeout. */
export const DEFAULT_LOAD_TIMEOUT_MS = 60000;

interface LoadOutcome {
  ok: boolean;
  error?: string;
  timedOut?: boolean;
  /** Set when the load finished on something other than the load event. */
  note?: string;
}

/**
 * nav.open. With newTab it creates a tab owned by this session, in the
 * session's group. Without it, the session's current tab is navigated.
 */
export async function openUrl(ctx: CommandContext): Promise<{
  tab: string;
  url: string;
  title: string;
  statusCode: number;
  loadMs: number;
}> {
  const bag = params(ctx.frame);
  const url = stringParam(bag, "url");
  if (url === undefined) {
    throw new ActionFailure("internal", "nav.open was sent with no url");
  }
  const startedAt = ctx.clock.now();
  let resolved: ResolvedTab;

  // Without --new-tab, open reuses the session's current tab. A session
  // that has not driven one has nothing to reuse, and refusing the first
  // command an agent ever runs helps nobody, so it gets a tab. A session
  // whose current tab is one it BORROWED also gets a new tab: navigating
  // the human's half-filled form away is not what "look this up" meant, and
  // an agent that did mean that tab says so with --tab.
  if (boolParam(bag, "newTab") || !ctx.navigableTarget()) {
    // Creating the tab needs no debugger, so it happens off-queue. Chrome
    // starts the navigation itself, which is why there is no Page.navigate
    // on this path.
    resolved = await ctx.createTab(url, boolParam(bag, "focus"), stringParam(bag, "group"));
    await ctx.gate.hold(async () => {
      await ctx.resolve(resolved.record.handle, { attach: true });
    });
  } else {
    resolved = await ctx.gate.hold(async () => {
      const target = await ctx.target({ attach: true });
      const outcome = await ctx.cdp.send<{ errorText?: string }>(
        target.live.id,
        "Page.navigate",
        { url },
      );
      if (outcome?.errorText !== undefined && outcome.errorText !== "") {
        throw new ActionFailure("navigation_failed", `${url} did not load: ${outcome.errorText}`);
      }
      return target;
    });
  }
  const load = await waitForLoad(ctx, resolved.live.id, loadTimeout(ctx));
  if (!load.ok && load.error !== undefined && !load.timedOut) {
    throw new ActionFailure("navigation_failed", `${url} did not load: ${load.error}`);
  }
  const loadMs = ctx.clock.now() - startedAt;
  const statusCode = await readStatus(ctx, resolved.live.id);
  const final = await refresh(ctx, resolved);
  if (load.timedOut) {
    throw new ActionFailure(
      "timeout",
      `${url} was still loading after ${loadMs} ms`,
      "wait-for with no arguments waits for the load; re-running open would make a second tab",
    );
  }
  return {
    tab: resolved.record.handle,
    url: final.url,
    title: final.title,
    statusCode,
    loadMs,
    // Present when the load event never fired and the page was judged ready
    // another way. Worth surfacing: it tells whoever reads the result that
    // the page is usable but still has work in flight.
    ...(load.note === undefined ? {} : { note: load.note }),
  };
}

/** nav.reload. The same split, without a url. */
export async function reloadTab(ctx: CommandContext): Promise<{
  url: string;
  title: string;
  loadMs: number;
}> {
  const bag = params(ctx.frame);
  const ignoreCache = boolParam(bag, "ignoreCache");
  const startedAt = ctx.clock.now();

  const resolved = await ctx.gate.hold(async () => {
    const target = await ctx.target({ attach: true });
    await ctx.cdp.send(target.live.id, "Page.reload", { ignoreCache });
    return target;
  });

  const load = await waitForLoad(ctx, resolved.live.id, loadTimeout(ctx));
  const loadMs = ctx.clock.now() - startedAt;
  const final = await refresh(ctx, resolved);
  if (load.timedOut) {
    throw new ActionFailure("timeout", `the page was still loading after ${loadMs} ms`);
  }
  if (!load.ok && load.error !== undefined) {
    throw new ActionFailure("navigation_failed", `the reload failed: ${load.error}`);
  }
  return { url: final.url, title: final.title, loadMs };
}

/**
 * nav.back and nav.forward, over the page's own history.
 *
 * Page.getNavigationHistory plus navigateToHistoryEntry rather than
 * evaluating history.back(): the history call says whether there is
 * anywhere to go before anything moves, so "there is nothing to go back to"
 * is an answer instead of a command that silently did nothing.
 */
async function step(ctx: CommandContext, delta: -1 | 1): Promise<{ url: string; title: string }> {
  const target = await ctx.target({ attach: true });
  const tabId = target.live.id;
  const history = await ctx.cdp.send<{
    currentIndex?: number;
    entries?: Array<{ id?: number; url?: string; title?: string }>;
  }>(tabId, "Page.getNavigationHistory");
  const entries = history.entries ?? [];
  const index = (history.currentIndex ?? 0) + delta;
  const entry = entries[index];
  const direction = delta === -1 ? "back to" : "forward to";
  if (!entry || entry.id === undefined) {
    throw new ActionFailure(
      "navigation_failed",
      `this tab has nothing to go ${direction}`,
      `its history holds ${entries.length} entr${entries.length === 1 ? "y" : "ies"}`,
    );
  }
  await ctx.cdp.send(tabId, "Page.navigateToHistoryEntry", { entryId: entry.id });
  const load = await waitForLoad(ctx, tabId, loadTimeout(ctx));
  const final = await refresh(ctx, target);
  if (load.timedOut === true) {
    throw new ActionFailure("timeout", `going ${direction} ${entry.url ?? "the previous page"} did not finish loading`);
  }
  if (!load.ok && load.error !== undefined) {
    throw new ActionFailure("navigation_failed", `going ${direction} that page failed: ${load.error}`);
  }
  return { url: final.url, title: final.title };
}

export function backCommand(ctx: CommandContext): Promise<{ url: string; title: string }> {
  return step(ctx, -1);
}

export function forwardCommand(ctx: CommandContext): Promise<{ url: string; title: string }> {
  return step(ctx, 1);
}

/**
 * nav.url. Where the tab is, and whether it has finished getting there.
 *
 * The url and the title come from chrome.tabs, which answers for any tab.
 * Only readyState needs the page, and a page that cannot answer reports
 * "unknown" rather than failing a command whose whole job is to say where
 * the tab is.
 */
export async function urlCommand(ctx: CommandContext): Promise<{
  url: string;
  title: string;
  origin: string;
  readyState: string;
}> {
  const target = await ctx.target({ attach: true });
  const live = await refresh(ctx, target);
  let readyState = "unknown";
  try {
    const state = await inPage<Record<string, never>, {
      url: string;
      title: string;
      origin: string;
      readyState: string;
    }>(ctx.cdp, target.live.id, pageState, {});
    readyState = state.readyState;
    return { url: state.url, title: state.title, origin: state.origin, readyState };
  } catch {
    return { url: live.url, title: live.title, origin: originOf(live.url), readyState };
  }
}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}

export const navHandlers = {
  "nav.open": openUrl,
  "nav.reload": reloadTab,
  "nav.back": backCommand,
  "nav.forward": forwardCommand,
  "nav.url": urlCommand,
} as const;

function loadTimeout(ctx: CommandContext): number {
  const fromFrame = ctx.frame.timeoutMs;
  return Number.isFinite(fromFrame) && fromFrame > 0 ? fromFrame : DEFAULT_LOAD_TIMEOUT_MS;
}

/** The live url and title after the load, read without the debugger. */
async function refresh(
  ctx: CommandContext,
  resolved: ResolvedTab,
): Promise<{ url: string; title: string }> {
  try {
    const live = await ctx.tabs.get(resolved.live.id);
    ctx.handles.ensure(live, { owner: resolved.record.owner });
    return { url: live.url, title: live.title };
  } catch {
    // The tab went away between the load and the read. The caller still has
    // a result worth posting, and the handle map learns about the close
    // from chrome.tabs.onRemoved.
    return { url: resolved.live.url, title: resolved.live.title };
  }
}

/**
 * The HTTP status of the navigation, read from the page's own timing entry.
 * It takes the gate because it is a debugger call and the queue discipline
 * says a debugger call is serialised; it is one evaluate, so the lane is
 * held for about as long as the attach was.
 */
async function readStatus(ctx: CommandContext, tabId: number): Promise<number> {
  try {
    return await ctx.gate.hold(async () => {
      const out = await ctx.cdp.send<{ result?: { value?: unknown } }>(tabId, "Runtime.evaluate", {
        expression:
          "(() => { const e = performance.getEntriesByType('navigation')[0]; return e && typeof e.responseStatus === 'number' ? e.responseStatus : 0; })()",
        returnByValue: true,
      });
      const value = out?.result?.value;
      return typeof value === "number" ? value : 0;
    });
  } catch {
    // A status nobody could read is reported as 0, which the protocol
    // already defines as "this navigation produced no HTTP status".
    return 0;
  }
}

/**
 * Waits for a tab to finish loading, off-queue.
 *
 * Two sources, because neither alone is enough. chrome.webNavigation is the
 * precise one and is subscribed before the navigation is dispatched, so no
 * event can be missed. The poll is the backstop for a load that finished
 * before anything was listening, and for a same-document navigation that
 * never fires onCompleted at all.
 */
/**
 * Has the page rendered anything yet, asked without the debugger AND
 * without layout.
 *
 * Two earlier attempts at this failed for different reasons and both are
 * worth remembering. The first read document.readyState over CDP, but the
 * load wait runs off-queue before the debugger attaches, so every probe
 * threw. The second used the selector scan, which gates on
 * getBoundingClientRect and getComputedStyle; Chrome does not lay out a
 * background tab, and nav.open creates its tab unfocused, so every element
 * measured zero by zero and nothing matched.
 *
 * readyState alone is not enough either: Proxmox holds a connection open
 * from first paint and sat at "loading" with a fully painted page. So the
 * test is content, not state, and it reads textContent rather than
 * innerText because innerText forces layout.
 */
async function hasRendered(ctx: CommandContext, tabId: number): Promise<boolean> {
  // CDP, not chrome.scripting. An executeScript injection queues until
  // document_idle, and a page that never finishes loading never gets there,
  // so the call hangs rather than failing: the poll ran once, called it, and
  // never came back. CDP evaluates against the live context and is proven on
  // exactly this kind of page, because read.text works on it.
  //
  // Raced against a deadline anyway. This runs inside a poll whose only
  // other exit is the load timeout, so a probe that never settles must not
  // be able to stall it, whatever the transport does next.
  let r: PageReadiness | null = null;
  try {
    r = await Promise.race([
      inPage<Record<string, never>, PageReadiness>(ctx.cdp, tabId, readinessScript, {}),
      new Promise<null>((resolve) => ctx.clock.setTimeout(() => resolve(null), PROBE_TIMEOUT_MS)),
    ]);
  } catch (err) {
    log.debug(`the readiness probe on tab ${tabId} failed`, err);
    return false;
  }
  return isRendered(r);
}

/**
 * Whether a readiness reading means the page is usable.
 *
 * Content, not readyState: Proxmox sits at "loading" with a fully painted
 * page because it holds a connection open from first paint. Split out from
 * the transport so the decision can be tested on its own; which transport
 * asks the page is the rig's business, and that is the half that went wrong
 * three times.
 */
export function isRendered(r: PageReadiness | null): boolean {
  if (r === null) {
    return false;
  }
  if (r.readyState === "complete") {
    return true;
  }
  return r.kids > 0 && r.chars > 0;
}

export function waitForLoad(
  ctx: CommandContext,
  tabId: number,
  timeoutMs: number,
): Promise<LoadOutcome> {
  return new Promise<LoadOutcome>((resolve) => {
    let done = false;
    let pollTimer: number | undefined;
    let interactiveSince = 0;
    const unsubscribe = ctx.navigation.subscribe((event) => {
      if (event.tabId !== tabId || event.frameId !== 0) {
        return;
      }
      if (event.kind === "completed") {
        finish({ ok: true });
      } else if (event.kind === "error") {
        finish({ ok: false, error: event.error ?? "the navigation failed" });
      }
    });
    const deadline = ctx.clock.setTimeout(() => finish({ ok: false, timedOut: true }), timeoutMs);
    const onAbort = (): void => finish({ ok: false, error: "the action was cancelled" });
    ctx.signal.addEventListener("abort", onAbort, { once: true });

    const poll = (): void => {
      void ctx.tabs
        .get(tabId)
        .then((tab) => {
          if (done) {
            return;
          }
          if (tab.status === undefined || tab.status === "complete") {
            finish({ ok: true });
            return;
          }
          // Still "loading". That is not the same as unusable: a page that
          // holds a connection open stays here forever. Accept an
          // interactive document that has held still long enough.
          void hasRendered(ctx, tabId).then((rendered) => {
            if (done) {
              return;
            }
            if (rendered) {
              if (interactiveSince === 0) {
                interactiveSince = ctx.clock.now();
              } else if (ctx.clock.now() - interactiveSince >= INTERACTIVE_SETTLE_MS) {
                finish({
                  ok: true,
                  note: "the page has rendered; its load event never fired, which is normal for an app that holds a connection open from first paint",
                });
                return;
              }
            } else {
              interactiveSince = 0;
            }
            pollTimer = ctx.clock.setTimeout(poll, LOAD_POLL_MS);
          })
          .catch(() => {
            // Belt and braces: whatever happens, the poll must reschedule.
            if (!done) {
              pollTimer = ctx.clock.setTimeout(poll, LOAD_POLL_MS);
            }
          });
          return;
        })
        .catch(() => {
          finish({ ok: false, error: "the tab closed while it was loading" });
        });
    };
    pollTimer = ctx.clock.setTimeout(poll, LOAD_POLL_MS);

    function finish(outcome: LoadOutcome): void {
      if (done) {
        return;
      }
      done = true;
      unsubscribe();
      ctx.clock.clearTimeout(deadline);
      if (pollTimer !== undefined) {
        ctx.clock.clearTimeout(pollTimer);
      }
      ctx.signal.removeEventListener("abort", onAbort);
      resolve(outcome);
    }
  });
}
