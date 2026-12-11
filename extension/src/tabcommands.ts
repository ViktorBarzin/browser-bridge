// The five tab-access commands, plus ping.
//
// This is the part of browser-bridge that has no equivalent in the tool it
// was modelled on, which only ever drove tabs it had opened itself. The
// agent here can enumerate and drive every tab in the browser, including
// the human's, and that is the feature: a half-filled form, a page reached
// by a POST, a session that cannot be recreated by opening a URL.
//
// The rule that keeps it honest is in tab.attach. A borrowed tab is not
// moved, not regrouped, not focused and not reloaded. It comes back where
// the human left it, carrying whatever the agent was asked to change and
// nothing else.

import { MAX_TABS_LISTED, type TabRecord } from "./handles.js";
import { boolParam, numberParam, params, stringParam, type CommandContext } from "./commands.js";
import { splitUrl } from "./activity.js";
import type { LiveTab } from "./handles.js";
import type { WindowInfo } from "./browserapi.js";

/** One tab, in the shape wire.TabInfo decodes. */
interface TabInfo {
  tab: string;
  chromeTabId: number;
  title: string;
  url: string;
  origin: string;
  windowId: number;
  index: number;
  active: boolean;
  audible: boolean;
  discarded: boolean;
  group?: { groupId: number; title?: string; color?: string };
  owner: "agent" | "user";
  sessionId?: string;
  attached: boolean;
  attachedBy?: string;
  attachedAt?: number;
  rebound: boolean;
  state: "open" | "closed";
}

interface TabListResult {
  browserId: string;
  at: number;
  windows: WindowInfo[];
  tabs: TabInfo[];
  truncated: boolean;
}

/**
 * tab.list. Runs on chrome.tabs.query, needs no debugger and leaves no
 * trace in the page, which is exactly why it is still written to the
 * activity feed: enumerating every tab a human has open is the kind of
 * thing they should be able to see happened.
 */
export async function listTabs(ctx: CommandContext): Promise<TabListResult> {
  const bag = params(ctx.frame);
  const onlyWindow = numberParam(bag, "windowId");
  const onlyAgent = boolParam(bag, "onlyAgent");

  const live = await ctx.tabs.query();
  ctx.handles.reconcile(live);
  const windows = await ctx.tabs.windows();
  const liveById = new Map<number, LiveTab>(live.map((tab) => [tab.id, tab]));

  let records = ctx.handles.records();
  if (onlyWindow !== undefined) {
    records = records.filter((record) => record.windowId === onlyWindow);
  }
  if (onlyAgent) {
    records = records.filter((record) => record.owner === "agent");
  }

  const truncated = records.length > MAX_TABS_LISTED;
  if (truncated) {
    // The 300 most recently active, because a browser with 400 tabs open
    // still has a handful the agent is actually working with.
    records = records
      .slice()
      .sort(
        (a, b) => (b.lastActionAt ?? b.firstSeenAt) - (a.lastActionAt ?? a.firstSeenAt),
      )
      .slice(0, MAX_TABS_LISTED);
  }
  records.sort((a, b) => a.windowId - b.windowId || a.index - b.index);

  const tabs = records.map((record) => toTabInfo(record, liveById.get(record.chromeTabId)));
  const windowCount = new Set(tabs.map((tab) => tab.windowId)).size;
  // The feed's entry shape has no free-text field, so the summary rides on
  // the title, which is what the popup renders for a line.
  ctx.summarise(`${tabs.length} tabs in ${windowCount} window${windowCount === 1 ? "" : "s"}`);

  return {
    browserId: ctx.browserId,
    at: ctx.clock.now(),
    windows: onlyWindow === undefined ? windows : windows.filter((w) => w.windowId === onlyWindow),
    tabs,
    truncated,
  };
}

function toTabInfo(record: TabRecord, live: LiveTab | undefined): TabInfo {
  const { origin } = splitUrl(record.lastUrl);
  const info: TabInfo = {
    tab: record.handle,
    chromeTabId: record.chromeTabId,
    title: record.lastTitle,
    url: record.lastUrl,
    origin: origin ?? "",
    windowId: record.windowId,
    index: record.index,
    active: live?.active ?? false,
    audible: live?.audible ?? false,
    discarded: live?.discarded ?? false,
    owner: record.owner,
    attached: record.attachedBy !== undefined,
    rebound: record.rebound,
    state: record.state,
  };
  if (live && live.groupId >= 0) {
    info.group = { groupId: live.groupId };
  }
  if (record.sessionId !== undefined) {
    info.sessionId = record.sessionId;
  }
  if (record.attachedBy !== undefined) {
    info.attachedBy = record.attachedBy;
  }
  if (record.attachedAt !== undefined) {
    info.attachedAt = record.attachedAt;
  }
  return info;
}

/**
 * tab.attach. Takes control of a tab the human already had open, or takes
 * one the agent created earlier back.
 *
 * Chrome raises its own "started debugging this browser" banner here. We
 * never try to suppress, hide or work around it: it is the one signal the
 * human gets that is not under our control, which is exactly what makes it
 * worth having.
 */
export async function attachTab(ctx: CommandContext): Promise<{
  tab: string;
  title: string;
  origin: string;
  owner: "agent" | "user";
  bannerShown: boolean;
}> {
  const handle = stringParam(params(ctx.frame), "tab");
  const resolved = handle === undefined
    ? await ctx.target({ attach: true })
    : await ctx.resolve(handle, { attach: true });
  const { origin } = splitUrl(resolved.live.url);
  return {
    tab: resolved.record.handle,
    title: resolved.live.title,
    origin: origin ?? "",
    owner: resolved.record.owner,
    bannerShown: true,
  };
}

/**
 * tab.detach. Everything the debugger session was holding dies with it:
 * every Emulation override, network throttling, extra headers and request
 * interception. What it does not restore is anything the page itself owns,
 * which is the honest consequence of driving a human's tab and belongs in
 * the enrolment wording rather than in a footnote.
 */
export async function detachTab(ctx: CommandContext): Promise<{
  tab: string;
  wasAttached: boolean;
  clearedOverrides?: string[];
}> {
  const bag = params(ctx.frame);
  if (boolParam(bag, "all")) {
    const held = ctx.handles
      .liveRecords()
      .filter((record) => record.attachedBy === ctx.frame.sessionId);
    let any = false;
    for (const record of held) {
      any = (await ctx.release(record, "detach")).wasAttached || any;
    }
    return { tab: "", wasAttached: any };
  }
  const handle = stringParam(bag, "tab");
  const resolved = handle === undefined
    ? await ctx.target({ requireLive: false, allowForbidden: true })
    : await ctx.resolve(handle, { requireLive: false, allowForbidden: true });
  const released = await ctx.release(resolved.record, "detach");
  return released.clearedOverrides.length === 0
    ? { tab: resolved.record.handle, wasAttached: released.wasAttached }
    : {
        tab: resolved.record.handle,
        wasAttached: released.wasAttached,
        clearedOverrides: released.clearedOverrides,
      };
}

/** tab.activate. How an agent shows a human what it is looking at. */
export async function activateTab(ctx: CommandContext): Promise<{
  tab: string;
  windowId: number;
  focused: boolean;
}> {
  const handle = stringParam(params(ctx.frame), "tab");
  // chrome.tabs.update works on a chrome:// tab; only the debugger and
  // script injection do not, and this command uses neither. Refusing one
  // broke the command whose whole job is showing a human what the agent is
  // looking at.
  const resolved =
    handle === undefined
      ? await ctx.target({ allowForbidden: true })
      : await ctx.resolve(handle, { allowForbidden: true });
  await ctx.tabs.update(resolved.live.id, { active: true });
  await ctx.tabs.focusWindow(resolved.live.windowId);
  return { tab: resolved.record.handle, windowId: resolved.live.windowId, focused: true };
}

/**
 * tab.close. Closing a tab the human opened is allowed, because the agent
 * drives every tab and there is no approval gate. It is recorded with the
 * owner, and the CLI prints a warning naming what it closed.
 */
export async function closeTab(ctx: CommandContext): Promise<{
  tab: string;
  closed: boolean;
  owner: "agent" | "user";
}> {
  const handle = stringParam(params(ctx.frame), "tab");
  // chrome.tabs.remove closes a chrome:// tab happily, and tab.list already
  // showed it, so refusing to close one was an inconsistency and not a
  // safeguard.
  const resolved =
    handle === undefined
      ? await ctx.target({ allowForbidden: true })
      : await ctx.resolve(handle, { allowForbidden: true });
  const owner = resolved.record.owner;
  await ctx.release(resolved.record, "detach");
  await ctx.tabs.remove(resolved.live.id);
  ctx.handles.markClosed(resolved.live.id);
  return { tab: resolved.record.handle, closed: true, owner };
}

/**
 * ctl.ping. Off-queue on purpose: its whole diagnostic value is answering
 * while the queue is stuck.
 */
export async function ping(ctx: CommandContext): Promise<{
  roundTripMs: number;
  extensionVersion: string;
  queueDepth: number;
  attachedTabs: number;
}> {
  const stats = ctx.stats();
  const sent = ctx.frame.createdAt;
  const roundTripMs = sent > 0 ? Math.max(0, ctx.clock.now() - sent) : 0;
  return {
    roundTripMs,
    extensionVersion: ctx.version,
    queueDepth: stats.queueDepth,
    attachedTabs: stats.attachedTabs,
  };
}

export const tabHandlers = {
  "tab.list": listTabs,
  "tab.attach": attachTab,
  "tab.detach": detachTab,
  "tab.activate": activateTab,
  "tab.close": closeTab,
  "ctl.ping": ping,
} as const;
