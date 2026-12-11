// One Chrome tab group per agent session, for the tabs the agent creates.
//
// The group is how a human tells at a glance which tabs in the strip are
// not theirs, and closing the group is a valid way to end a session: it
// closes its tabs, chrome.tabs.onRemoved fires for each one, and the
// handles go to closed.
//
// A borrowed tab never comes near this file. Moving a tab in the strip is a
// change a person notices and cannot undo, so a tab the human opened stays
// exactly where they left it, in whatever group they had it in.
//
// Nothing here can fail an action. A browser that refuses to group tabs
// (a tab being dragged, a window closing) costs the agent its colour coding
// and nothing else.

import { STORAGE_KEYS } from "./config.js";
import { logger } from "./log.js";
import { readKey, writeKey } from "./storage.js";
import type { Clock } from "./clock.js";

const log = logger("groups");

/**
 * The colours Chrome accepts, in the order sessions take them. The
 * browser's configured colour goes first, so a single agent sees the colour
 * the settings promised.
 */
export const GROUP_COLORS = [
  "cyan",
  "blue",
  "green",
  "yellow",
  "orange",
  "pink",
  "purple",
  "red",
  "grey",
] as const;

export type GroupColor = (typeof GROUP_COLORS)[number];

/** chrome.tabs.group and chrome.tabGroups.update, as this file uses them. */
export interface Grouping {
  group(opts: { tabIds: number[]; groupId?: number }): Promise<number>;
  updateGroup(groupId: number, opts: { title?: string; color?: string }): Promise<void>;
}

export const chromeGrouping: Grouping = {
  group: async (opts) =>
    opts.groupId === undefined
      ? chrome.tabs.group({ tabIds: opts.tabIds })
      : chrome.tabs.group({ tabIds: opts.tabIds, groupId: opts.groupId }),
  updateGroup: async (groupId, opts) => {
    await chrome.tabGroups.update(groupId, opts as chrome.tabGroups.UpdateProperties);
  },
};

export interface GroupDeps {
  grouping: Grouping;
  clock: Clock;
  /** The browser's groupAgentTabs setting. */
  enabled(): boolean;
  /** The browser's configured colour, taken first. */
  defaultColor(): string;
}

interface SessionGroup {
  groupId: number;
  color: string;
  at: number;
}

type StoredGroups = Record<string, SessionGroup>;

export class SessionGroups {
  private sessions: StoredGroups = {};
  private loaded = false;

  constructor(private readonly deps: GroupDeps) {}

  async load(): Promise<void> {
    this.sessions = (await readKey<StoredGroups>(STORAGE_KEYS.groups)) ?? {};
    this.loaded = true;
  }

  isLoaded(): boolean {
    return this.loaded;
  }

  /** The group id this session is using, if it has one. */
  groupFor(sessionId: string): number | undefined {
    return this.sessions[sessionId]?.groupId;
  }

  /**
   * Puts a tab the agent created into its session's group, making the group
   * on first use. Returns the group id, or undefined when grouping is off
   * or Chrome refused.
   */
  async place(sessionId: string, label: string, chromeTabId: number): Promise<number | undefined> {
    if (!this.deps.enabled()) {
      return undefined;
    }
    const existing = this.sessions[sessionId];
    if (existing) {
      try {
        const groupId = await this.deps.grouping.group({
          tabIds: [chromeTabId],
          groupId: existing.groupId,
        });
        return groupId;
      } catch (err) {
        // The human closed the group, which closes its tabs and is a valid
        // way to end a session. A later tab starts a fresh one.
        log.debug(`group ${existing.groupId} is gone, making a new one`, err);
        delete this.sessions[sessionId];
      }
    }
    return this.create(sessionId, label, chromeTabId);
  }

  /** Drops a session's group, on expiry or when its tabs are all gone. */
  async forget(sessionId: string): Promise<void> {
    if (this.sessions[sessionId] === undefined) {
      return;
    }
    delete this.sessions[sessionId];
    await this.save();
  }

  private async create(
    sessionId: string,
    label: string,
    chromeTabId: number,
  ): Promise<number | undefined> {
    const color = this.nextColor();
    try {
      const groupId = await this.deps.grouping.group({ tabIds: [chromeTabId] });
      this.sessions[sessionId] = { groupId, color, at: this.deps.clock.now() };
      await this.save();
      try {
        await this.deps.grouping.updateGroup(groupId, { title: `agent ${label}`, color });
      } catch (err) {
        // The tabs are grouped, which is most of the value. A title that did
        // not stick is not worth failing an action over.
        log.debug(`naming group ${groupId} failed`, err);
      }
      return groupId;
    } catch (err) {
      log.warn("this browser would not group the tab, carrying on ungrouped", err);
      return undefined;
    }
  }

  /**
   * The configured colour first, then the rest in order, so two sessions
   * sharing a browser are never the same colour until there are more
   * sessions than Chrome has colours.
   */
  private nextColor(): string {
    const configured = this.deps.defaultColor();
    const taken = new Set(Object.values(this.sessions).map((session) => session.color));
    const order = [configured, ...GROUP_COLORS.filter((color) => color !== configured)];
    for (const color of order) {
      if (!taken.has(color)) {
        return color;
      }
    }
    return configured;
  }

  private async save(): Promise<void> {
    await writeKey(STORAGE_KEYS.groups, this.sessions);
  }
}
