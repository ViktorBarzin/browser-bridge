// chrome.tabs, chrome.windows and the per-tab badge, behind one interface.
//
// Every other file in the executor takes this rather than reaching for the
// global, which keeps the Chrome surface this extension depends on in one
// readable list and lets the tests drive the whole executor without a
// browser.
//
// The badge is here rather than with the overlay because it is the marker
// that works when injection does not: Chrome blocks scripting on the Web
// Store, on chrome:// pages and inside a PDF viewer, and a borrowed tab
// still has to look borrowed there.

import { logger } from "./log.js";
import type { LiveTab } from "./handles.js";

const log = logger("browserapi");

/** One Chrome window, as tab.list reports it. */
export interface WindowInfo {
  windowId: number;
  focused: boolean;
  tabCount: number;
  state: string;
}

export interface TabsApi {
  query(): Promise<LiveTab[]>;
  get(tabId: number): Promise<LiveTab>;
  create(opts: { url: string; active: boolean }): Promise<LiveTab>;
  update(tabId: number, opts: { url?: string; active?: boolean }): Promise<LiveTab>;
  reload(tabId: number, opts: { bypassCache: boolean }): Promise<void>;
  remove(tabId: number): Promise<void>;
  windows(): Promise<WindowInfo[]>;
  focusWindow(windowId: number): Promise<void>;
  /**
   * Tells the executor a tab has gone. Registered while the executor holds
   * an attachment and released when it holds none: a tab listener is an MV3
   * wake source, and an install driving nothing has no reason to be woken
   * every time a human closes a tab.
   */
  onRemoved(fn: (tabId: number) => void): () => void;
  /**
   * Fires when a tab finishes loading a new document. Registered lazily and
   * only while this extension holds an attachment, because a listener at
   * module top level would wake the service worker on every page load in
   * the browser.
   */
  onNavigated(fn: (tabId: number) => void): () => void;
  setTabBadge(tabId: number, text: string, colour: string): Promise<void>;
}

function toLiveTab(tab: chrome.tabs.Tab): LiveTab {
  return {
    id: tab.id ?? -1,
    windowId: tab.windowId ?? -1,
    index: tab.index ?? -1,
    url: tab.url ?? tab.pendingUrl ?? "",
    title: tab.title ?? "",
    active: tab.active ?? false,
    audible: tab.audible ?? false,
    discarded: tab.discarded ?? false,
    groupId: tab.groupId ?? -1,
    status: tab.status,
  };
}

export const chromeTabsApi: TabsApi = {
  query: async () => (await chrome.tabs.query({})).map(toLiveTab),
  get: async (tabId) => toLiveTab(await chrome.tabs.get(tabId)),
  create: async (opts) => toLiveTab(await chrome.tabs.create({ url: opts.url, active: opts.active })),
  update: async (tabId, opts) => {
    const updated = await chrome.tabs.update(tabId, {
      ...(opts.url !== undefined ? { url: opts.url } : {}),
      ...(opts.active !== undefined ? { active: opts.active } : {}),
    });
    if (!updated) {
      throw new Error(`No tab with id: ${tabId}`);
    }
    return toLiveTab(updated);
  },
  reload: async (tabId, opts) => {
    await chrome.tabs.reload(tabId, { bypassCache: opts.bypassCache });
  },
  remove: async (tabId) => {
    await chrome.tabs.remove(tabId);
  },
  windows: async () => {
    const windows = await chrome.windows.getAll({ populate: true });
    return windows.map((window) => ({
      windowId: window.id ?? -1,
      focused: window.focused ?? false,
      tabCount: window.tabs?.length ?? 0,
      state: window.state ?? "normal",
    }));
  },
  focusWindow: async (windowId) => {
    await chrome.windows.update(windowId, { focused: true });
  },
  onRemoved: (fn) => {
    const wrapper = (tabId: number): void => fn(tabId);
    chrome.tabs.onRemoved.addListener(wrapper);
    return () => chrome.tabs.onRemoved.removeListener(wrapper);
  },
  onNavigated: (fn) => {
    const wrapper = (tabId: number, changeInfo: chrome.tabs.TabChangeInfo): void => {
      // "complete" rather than "loading", because the marker is DOM and
      // there is no document.body to attach it to until the load finishes.
      if (changeInfo.status === "complete") {
        fn(tabId);
      }
    };
    chrome.tabs.onUpdated.addListener(wrapper);
    return () => chrome.tabs.onUpdated.removeListener(wrapper);
  },
  setTabBadge: async (tabId, text, colour) => {
    try {
      await chrome.action.setBadgeText({ tabId, text });
      if (text !== "") {
        await chrome.action.setBadgeBackgroundColor({ tabId, color: colour });
      }
    } catch (err) {
      // A badge on a tab that has just closed is not worth an error, and a
      // profile with no action surface is not either.
      log.debug(`the badge on tab ${tabId} did not paint`, err);
    }
  },
};
