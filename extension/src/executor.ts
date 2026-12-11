// The executor: the ActionSink that actually runs actions.
//
// The spine connects, survives and decides what MAY run. This file decides
// what happens next: which lane an action goes in, which tab it lands on,
// whether that tab has to be borrowed from the human first, what the page
// is told about it, and how the answer gets back to the server.
//
// Three things here are not incidental.
//
// Borrowing. The agent can drive a tab the human already had open. That is
// the feature, and it is also the risk, so a borrowed tab is marked three
// ways: Chrome's own debugging banner, which we never suppress; an overlay
// and a corner marker on the page; and the per-tab toolbar badge, which
// works where injection does not. It is never moved, regrouped, focused or
// reloaded, so it comes back where the human left it.
//
// Accounting. Approval was removed by an explicit decision, so the activity
// record is what replaces it. Every action and every enumeration produces
// exactly one entry, including the ones that failed and the ones a stop or
// a closing tab killed, because a feed with holes in it answers nothing.
//
// Recovery. Chrome retains debugger attachments across a service-worker
// restart, and a human can close a tab in the middle of an action. Both are
// normal, and both are handled here rather than being left to fail.

import { CaptureStore } from "./capture.js";
import { STORAGE_KEYS } from "./config.js";
import { readKey, writeKey } from "./storage.js";
import { CdpController, chromeDebuggerTransport, type DebuggerTransport } from "./cdp.js";
import { HandleMap, type LiveTab, type TabRecord } from "./handles.js";
import { Overlay, chromeInjector, type Injector } from "./overlay.js";
import { ResultUploader } from "./upload.js";
import { SessionGroups, chromeGrouping, type Grouping } from "./groups.js";
import { ActionFailure, asFailure, isForbiddenUrl } from "./errors.js";
import { ActionQueue } from "./queue.js";
import { chromeTabsApi, type TabsApi } from "./browserapi.js";
import { logger } from "./log.js";
import { chromeScanner, type PageScanner, type ScanHit, type ScanProbe } from "./scan.js";
import { diagHandlers } from "./diagcommands.js";
import { inputHandlers } from "./inputcommands.js";
import { navHandlers } from "./navcommands.js";
import { readHandlers } from "./readcommands.js";
import { waitHandlers } from "./waitcommands.js";
import { params, stringParam, type CommandContext, type CommandHandler, type HandlerTable, type ResolvedTab, type TargetOptions } from "./commands.js";
import { splitUrl } from "./activity.js";
import { systemClock, type Clock } from "./clock.js";
import { tabHandlers } from "./tabcommands.js";
import {
  ACTION_LANES,
  DEFAULT_SETTINGS,
  MAX_ACTION_TIMEOUT_MS,
  MIN_ACTION_TIMEOUT_MS,
  type ActionFrame,
  type CancelReason,
  type ResultRequest,
  type Settings,
} from "./protocol.js";
import type { ActionSink, ClearReason, QueueSnapshot, SinkHost } from "./sink.js";

const log = logger("executor");

/** The toolbar badge on a tab the agent is driving. */
export const DRIVING_BADGE = "•";
export const DRIVING_BADGE_COLOUR = "#3884ff";

/** How long a session may live before its tabs are released, per section 4. */
export const SESSION_LIFETIME_MS = 24 * 60 * 60 * 1000;

/**
 * What the executor needs from the spine. The interface lives in sink.ts,
 * which is the seam both sides already import, so neither file has to know
 * about the other.
 */
export type ExecutorHost = SinkHost;

export interface ExecutorDeps {
  clock: Clock;
  random(): number;
  fetchImpl: typeof fetch;
  version(): string;
  tabs: TabsApi;
  transport: DebuggerTransport;
  injector: Injector;
  grouping: Grouping;
  /** The debugger-free page scan wait-for polls with. */
  scanner: PageScanner;
}

export const chromeExecutorDeps: Omit<ExecutorDeps, "clock" | "random" | "fetchImpl" | "version"> = {
  tabs: chromeTabsApi,
  transport: chromeDebuggerTransport,
  injector: chromeInjector,
  grouping: chromeGrouping,
  scanner: chromeScanner,
};

/**
 * The domains enabled the moment a tab is attached.
 *
 * They are what makes `console` and `network` answerable: by the time an
 * agent asks, the line has printed and the request has finished, so the
 * events have to have been arriving all along. Page carries the dialog
 * events, which are the only way to know a dialog is open at all, since an
 * open dialog blocks the renderer and the page cannot be asked.
 */
export const CAPTURE_DOMAINS = ["Page.enable", "Runtime.enable", "Network.enable"] as const;

/**
 * How long the enables get before the attach carries on without them.
 *
 * A renderer blocked by a JavaScript dialog never answers Runtime.enable,
 * and an attach that waits forever for it would hold the serial lane for
 * the life of the worker. Losing the capture on that tab is a smaller
 * failure than losing the queue.
 */
export const ENABLE_TIMEOUT_MS = 2000;

/** Per-run state a handler fills in through its context. */
interface RunState {
  seq: number;
  tab?: TabRecord;
  blobId?: string;
  summary?: string;
}

export class Executor implements ActionSink {
  private readonly queue = new ActionQueue();
  private readonly handles: HandleMap;
  private readonly cdp: CdpController;
  private readonly overlay: Overlay;
  private readonly groups: SessionGroups;
  private readonly uploader: ResultUploader;
  private readonly capture: CaptureStore;
  /**
   * Every action type, so a type with no handler is a compile error rather
   * than a result an agent reads at runtime.
   */
  private readonly handlers: HandlerTable = {
    ...tabHandlers,
    ...navHandlers,
    ...readHandlers,
    ...inputHandlers,
    ...waitHandlers,
    ...diagHandlers,
  };

  private settings: Settings = DEFAULT_SETTINGS;
  private preparing: Promise<void> | undefined;
  private prepared = false;

  /** Frames in flight or queued, so a cancel can still describe them. */
  private readonly frames = new Map<string, ActionFrame>();
  /** The failure a cancel or a closing tab wants an action to report. */
  private readonly forced = new Map<string, ActionFailure>();
  /** Which handle each action is aimed at, so a closing tab can find it. */
  private readonly aimedAt = new Map<string, string>();
  /**
   * The tab each session last created or attached, used when an action
   * names none.
   *
   * It is persisted, because the MV3 worker dies every 30 idle seconds and
   * the handle map survives that while this did not. A restart mid-workflow
   * left `open` with no --tab taking the no-target branch, so it created a
   * SECOND tab rather than navigating the one the session was driving, and
   * every other command answered tab_unknown while `status` still printed a
   * current tab read from Redis.
   */
  private readonly sessionTabs = new Map<string, string>();
  /**
   * What each in-flight action resolves to when it names no tab,
   * snapshotted when the action was submitted.
   *
   * Reading sessionTabs at RUN time is a race, not a lookup. Off-queue
   * commands start immediately, so an `activate --tab t_docs` issued while
   * a serial action waits in the queue used to move the map out from under
   * it, and the queued action then drove a tab nobody had named. A value of
   * null means the session had no tab when the action was submitted.
   */
  private readonly tabAtSubmit = new Map<string, string | null>();
  /** When each session was first seen here, for the 24 hour release. */
  private readonly sessionSeen = new Map<string, number>();
  /**
   * Which override groups a tab is carrying. Everything in here dies with
   * the debugger session, which is what detach reports as cleared. The
   * emulate handler is a later batch; this is the seam it writes to.
   */
  private readonly overridesByTab = new Map<number, Set<string>>();
  private tabWatch: (() => void) | undefined;
  private navWatch: (() => void) | undefined;
  /** The label to repaint each attached tab's marker with. */
  private readonly labelByTab = new Map<number, string>();

  constructor(
    private readonly host: ExecutorHost,
    private readonly deps: ExecutorDeps,
  ) {
    this.settings = host.settings();
    this.handles = new HandleMap({ clock: deps.clock, random: deps.random });
    this.capture = new CaptureStore({ clock: deps.clock });
    this.cdp = new CdpController({
      transport: deps.transport,
      clock: deps.clock,
      onDetach: (tabId, reason) => {
        void this.onDebuggerDetached(tabId, reason);
      },
      // Every console line and every request on every attached tab lands
      // here. It is a pure write into a per-tab ring buffer, so a busy page
      // costs one array push per event.
      onEvent: (tabId, method, eventParams) => {
        this.capture.handle(tabId, method, eventParams);
      },
    });
    this.overlay = new Overlay({
      injector: deps.injector,
      clock: deps.clock,
      enabled: () => this.settings.cursorOverlay,
    });
    this.groups = new SessionGroups({
      grouping: deps.grouping,
      clock: deps.clock,
      enabled: () => this.settings.groupAgentTabs,
      defaultColor: () => this.settings.groupColor,
    });
    this.uploader = new ResultUploader({
      clock: deps.clock,
      random: deps.random,
      fetchImpl: deps.fetchImpl,
      config: () => host.apiConfig(),
    });
  }

  // ------------------------------------------------------------ lifecycle

  /**
   * Reads everything back and takes up what the last worker left behind.
   * Safe on every worker life, and every action waits for it.
   */
  async prepare(): Promise<void> {
    if (this.prepared) {
      return;
    }
    if (this.preparing) {
      await this.preparing;
      return;
    }
    this.preparing = this.doPrepare().finally(() => {
      this.preparing = undefined;
    });
    await this.preparing;
  }

  private async doPrepare(): Promise<void> {
    this.settings = this.host.settings();
    await this.handles.load();
    await this.groups.load();
    await this.loadSessionTabs();
    try {
      this.handles.reconcile(await this.deps.tabs.query());
      await this.handles.save();
    } catch (err) {
      log.warn("could not reconcile the handle map at startup", err);
    }
    this.prepared = true;
    await this.adopt();
  }

  /**
   * Takes back the debugger attachments Chrome kept across a worker
   * restart. Without this the controller starts empty, the tabs stay
   * attached as far as Chrome is concerned, and the next attach on one of
   * them fails with "Another debugger is already attached".
   */
  async adopt(): Promise<void> {
    const adopted = await this.cdp.adoptRetained();
    if (adopted.length === 0) {
      return;
    }
    this.watchTabRemovals();
    // Who was holding each one comes from the handle map, which persisted
    // it. An adopted attachment with no recorded holder is left without
    // one on purpose: naming a session that never claimed it would make
    // the tab answer tab_held to everybody, including the agent that was
    // using it a second ago.
    await this.handles.save();
  }

  // ------------------------------------------------------- the sink surface

  submit(frame: ActionFrame): void {
    const lane = ACTION_LANES[frame.type];
    this.frames.set(frame.actionId, frame);
    const aimed = frame.tab ?? stringParam(params(frame), "tab");
    if (aimed !== undefined) {
      this.aimedAt.set(frame.actionId, aimed);
    }
    if (!this.sessionSeen.has(frame.sessionId)) {
      this.sessionSeen.set(frame.sessionId, frame.createdAt || this.deps.clock.now());
    }
    this.tabAtSubmit.set(frame.actionId, this.sessionTabs.get(frame.sessionId) ?? null);
    // A new action means this extension is working again, so a retry the
    // last reset abandoned is no reason to drop this one's result.
    this.uploader.resume();
    this.queue.submit(frame.actionId, lane, async ({ signal, gate }) => {
      await this.prepare();
      await this.run(frame, signal, gate);
    });
  }

  cancel(actionId: string, reason: CancelReason): void {
    const failure = failureForReason(reason);
    if (failure) {
      this.forced.set(actionId, failure);
    }
    const outcome = this.queue.cancel(actionId);
    if (outcome === "dropped" || outcome === "unknown") {
      // It never ran, so nothing else will write its entry or its result.
      void this.reportUnrun(actionId, failure);
    }
  }

  applySettings(settings: Settings): void {
    this.settings = settings;
  }

  async clear(reason: ClearReason): Promise<void> {
    if (reason === "reset") {
      // The transport is being torn down and the server will resend, so a
      // result from an abandoned run is not worth retrying.
      this.uploader.abandon();
    }
    await this.queue.clear();
    this.frames.clear();
    this.aimedAt.clear();
    this.forced.clear();
    this.tabAtSubmit.clear();
  }

  async detachAll(): Promise<void> {
    const tabIds = this.cdp.attachedTabIds();
    await this.cdp.detachAll();
    await this.overlay.clearAll();
    for (const tabId of tabIds) {
      await this.deps.tabs.setTabBadge(tabId, "", DRIVING_BADGE_COLOUR);
      this.overridesByTab.delete(tabId);
      this.capture.forget(tabId);
      const record = this.handles.forTabId(tabId);
      if (record) {
        this.handles.clearAttached(record.handle);
      }
    }
    this.unwatchTabRemovals();
    await this.handles.save();
  }

  snapshot(): QueueSnapshot {
    const current = this.queue.currentAction();
    return {
      queueDepth: this.queue.depth(),
      offQueueCount: this.queue.offQueueCount(),
      attachedTabs: this.cdp.count(),
      ...(current !== undefined ? { currentAction: current } : {}),
    };
  }

  /**
   * The idle sweep. It runs on the wake alarm and after every action,
   * because a timer cannot be relied on in a worker Chrome keeps killing.
   *
   * Without it a forgotten attach leaves Chrome's debugging banner up and
   * an overlay on a page the human is using for as long as the browser
   * stays open, and the human learns that the banner means nothing.
   */
  async sweep(): Promise<void> {
    // Prepare rather than bail. Bailing made this a no-op in exactly the
    // case it exists for: Chrome idle-kills the worker about 30 seconds
    // after the last chrome.* call, KEEPS our debugger attachments, and the
    // new worker starts unprepared. A forgotten attach then held the human's
    // tab with the debugging banner up until they restarted the browser,
    // because the only path that prepared was an action arriving and the
    // whole point is that no further action arrives.
    await this.prepare();
    const now = this.deps.clock.now();
    const idleAfter = this.settings.idleDetachMs;
    for (const record of this.handles.liveRecords()) {
      if (record.attachedBy === undefined) {
        continue;
      }
      const last = record.lastActionAt ?? record.attachedAt ?? now;
      const sessionStarted = this.sessionSeen.get(record.attachedBy);
      const sessionOver =
        sessionStarted !== undefined && now - sessionStarted > SESSION_LIFETIME_MS;
      if (idleAfter > 0 && now - last > idleAfter) {
        await this.release(record, "autoDetach");
      } else if (sessionOver) {
        log.info(`session ${record.attachedBy} passed its 24 hours, releasing ${record.handle}`);
        await this.release(record, "autoDetach");
        // And give its group colour back. Nothing used to forget a session,
        // so the nine colours were all "taken" after nine sessions, which
        // is about a week and a half of daily use, and every session after
        // that got the same one.
        await this.groups.forget(record.attachedBy);
        this.sessionSeen.delete(record.attachedBy);
        this.sessionTabs.delete(record.attachedBy);
      }
    }
    await this.handles.save();
  }

  // ---------------------------------------------------------- test surface

  /** The handle for a Chrome tab id, minting one if the tab is new to us. */
  async handleFor(chromeTabId: number): Promise<string> {
    await this.prepare();
    const live = await this.deps.tabs.query();
    this.handles.reconcile(live);
    const bound = this.handles.forTabId(chromeTabId);
    if (bound) {
      return bound.handle;
    }
    const known = this.handles.records().find((record) => record.chromeTabId === chromeTabId);
    if (known) {
      return known.handle;
    }
    throw new Error(`no tab with chrome id ${chromeTabId}`);
  }

  /** Who owns a handle, for a test that wants to see the group assignment. */
  ownerOf(handle: string): string | undefined {
    return this.handles.get(handle)?.owner;
  }

  // ------------------------------------------------------------ running one

  private async run(frame: ActionFrame, signal: AbortSignal, gate: CommandContext["gate"]): Promise<void> {
    const startedAt = this.deps.clock.now();
    const entry = await this.host.activity.record({
      kind: frame.type === "tab.list" ? "enumeration" : "action",
      type: frame.type,
      actionId: frame.actionId,
      sessionId: frame.sessionId,
      ...(frame.agentLabel !== undefined ? { agentLabel: frame.agentLabel } : {}),
      outcome: "running",
    });
    const state: RunState = { seq: entry.seq };
    const ctx = this.context(frame, signal, gate, state);

    let result: unknown;
    let failure: ActionFailure | undefined;
    // The table covers every ActionType, so a missing handler is a compile
    // error rather than something an agent finds out at runtime. The guard
    // is for a frame that reached here with a type the validator does not
    // know, which would otherwise call undefined.
    const handler = this.handlers[frame.type] as CommandHandler | undefined;
    if (!handler) {
      failure = new ActionFailure(
        "internal",
        `${frame.type} is not an action this extension knows how to run`,
        "run `homelab browser bridge --help`, or update the extension",
      );
    } else {
      try {
        result = await this.withDeadline(frame, signal, () => handler(ctx));
      } catch (err) {
        failure = this.forced.get(frame.actionId) ?? asFailure(err);
      }
    }

    const finishedAt = this.deps.clock.now();
    await this.annotate(state);
    await this.post(frame, state, result, failure, startedAt, finishedAt);
    await this.host.activity.settle(
      entry.seq,
      failure ? "error" : "ok",
      Math.max(0, finishedAt - startedAt),
    );
    this.frames.delete(frame.actionId);
    this.forced.delete(frame.actionId);
    this.aimedAt.delete(frame.actionId);
    this.tabAtSubmit.delete(frame.actionId);
    await this.handles.save();
    await this.sweep();
  }

  /**
   * Races the handler against the action's own timeout and against a
   * cancel. Both matter: a CDP call on a hung renderer never returns, and
   * an action that cannot be abandoned would hold its lane for the life of
   * the worker.
   */
  private async withDeadline(
    frame: ActionFrame,
    signal: AbortSignal,
    work: () => Promise<unknown>,
  ): Promise<unknown> {
    // expiresAt is the SERVER's timestamp, so the comparison below has to
    // be on the server's clock. On a local clock 40 seconds fast a 60
    // second timeout became 20, and the action failed at a third of the
    // time the caller asked for.
    const now = this.deps.clock.now() + this.host.serverSkewMs();
    const asked = Number.isFinite(frame.timeoutMs) && frame.timeoutMs > 0
      ? frame.timeoutMs
      : MIN_ACTION_TIMEOUT_MS;
    let budget = Math.min(Math.max(asked, MIN_ACTION_TIMEOUT_MS), MAX_ACTION_TIMEOUT_MS);
    if (Number.isFinite(frame.expiresAt) && frame.expiresAt > 0) {
      budget = Math.min(budget, Math.max(0, frame.expiresAt - now));
    }
    let timer: number | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = this.deps.clock.setTimeout(() => {
        reject(new ActionFailure("timeout", `the action ran past its ${budget} ms timeout`));
      }, budget);
    });
    const cancelled = new Promise<never>((_resolve, reject) => {
      if (signal.aborted) {
        reject(this.forced.get(frame.actionId) ?? new ActionFailure("stopped", "the action was cancelled"));
        return;
      }
      signal.addEventListener(
        "abort",
        () => {
          reject(
            this.forced.get(frame.actionId) ??
              new ActionFailure("stopped", "the action was cancelled"),
          );
        },
        { once: true },
      );
    });
    try {
      return await Promise.race([work(), timeout, cancelled]);
    } finally {
      if (timer !== undefined) {
        this.deps.clock.clearTimeout(timer);
      }
    }
  }

  private context(
    frame: ActionFrame,
    signal: AbortSignal,
    gate: CommandContext["gate"],
    state: RunState,
  ): CommandContext {
    return {
      frame,
      signal,
      gate,
      clock: this.deps.clock,
      handles: this.handles,
      cdp: this.cdp,
      overlay: this.overlay,
      groups: this.groups,
      tabs: this.deps.tabs,
      navigation: this.host.navigation,
      capture: this.capture,
      settings: this.settings,
      version: this.deps.version(),
      browserId: this.host.apiConfig()?.credential.browserId ?? "",
      hasTarget: () => frame.tab !== undefined || this.defaultTab(frame) !== undefined,
      // Whether nav.open may reuse the session's tab rather than make one.
      // An agent that named a tab meant that tab. An agent that named none
      // gets a new tab unless the one it is driving is its own, because
      // Page.navigate on a borrowed tab destroys the half-filled form or
      // the page behind a POST that borrowing a tab exists to reach, and
      // that is the one thing an agent cannot recreate by opening a URL.
      navigableTarget: () => {
        if (frame.tab !== undefined) {
          return true;
        }
        const wanted = this.defaultTab(frame);
        if (wanted === undefined) {
          return false;
        }
        return this.handles.get(wanted)?.owner === "agent";
      },
      stats: () => ({
        queueDepth: this.queue.depth(),
        offQueueCount: this.queue.offQueueCount(),
        attachedTabs: this.cdp.count(),
      }),
      target: (options) => this.resolveTarget(frame, state, undefined, options),
      resolve: (handle, options) => this.resolveTarget(frame, state, handle, options),
      note: (record) => {
        state.tab = record;
      },
      summarise: (text) => {
        state.summary = text;
      },
      setBlob: (blobId) => {
        state.blobId = blobId;
      },
      upload: (bytes, contentType) =>
        this.uploader.uploadBytes(frame.actionId, bytes, contentType),
      record: async (draft) => {
        await this.host.activity.record(draft);
      },
      release: (record, kind) => this.release(record, kind),
      createTab: (url, focus, group) => this.createTab(frame, state, url, focus, group),
      movePointer: async (target, at) => {
        await this.overlay.paint(target.live.id, {
          label: frame.agentLabel ?? frame.sessionId,
          borrowed: target.record.owner === "user",
          at,
        });
      },
      scan: (tabId, probe) => this.scan(tabId, probe),
      readiness: async (tabId) => {
        try {
          return await this.deps.scanner.readiness(tabId);
        } catch (err) {
          log.debug(`the readiness probe on tab ${tabId} threw`, err);
          return null;
        }
      },
      markOverrides: (tabId, groups) => {
        const held = this.overridesByTab.get(tabId) ?? new Set<string>();
        for (const group of groups) {
          held.add(group);
        }
        this.overridesByTab.set(tabId, held);
      },
      unmarkOverrides: (tabId, groups) => {
        const held = this.overridesByTab.get(tabId);
        if (!held) {
          return;
        }
        for (const group of groups) {
          held.delete(group);
        }
        if (held.size === 0) {
          this.overridesByTab.delete(tabId);
        }
      },
    };
  }

  /**
   * The debugger-free page scan. It is here rather than straight on the
   * context so a scan on a tab that has gone answers "no match" instead of
   * throwing inside a poll loop that has four more minutes to run.
   */
  private async scan(tabId: number, probe: ScanProbe): Promise<ScanHit | null> {
    try {
      return await this.deps.scanner.scan(tabId, probe);
    } catch (err) {
      log.debug(`the scan on tab ${tabId} threw`, err);
      return null;
    }
  }

  // ------------------------------------------------------- the session tab

  /**
   * The tab an action with no --tab resolves to. It is the value the session
   * held when the action was SUBMITTED, so an off-queue command that jumps
   * the queue cannot retarget something already waiting in it.
   */
  private defaultTab(frame: ActionFrame): string | undefined {
    const snapshot = this.tabAtSubmit.get(frame.actionId);
    if (snapshot !== undefined) {
      return snapshot ?? undefined;
    }
    // No snapshot means this frame never went through submit, which is how
    // the tests drive a single action. Fall back to the live map.
    return this.sessionTabs.get(frame.sessionId);
  }

  private async rememberSessionTab(sessionId: string, handle: string): Promise<void> {
    if (this.sessionTabs.get(sessionId) === handle) {
      return;
    }
    this.sessionTabs.set(sessionId, handle);
    await this.saveSessionTabs();
  }

  /** Drops a handle from every session that was pointed at it. */
  private async forgetSessionTab(handle: string): Promise<void> {
    let changed = false;
    for (const [sessionId, held] of this.sessionTabs) {
      if (held === handle) {
        this.sessionTabs.delete(sessionId);
        changed = true;
      }
    }
    if (changed) {
      await this.saveSessionTabs();
    }
  }

  private async saveSessionTabs(): Promise<void> {
    await writeKey(STORAGE_KEYS.sessionTabs, Object.fromEntries(this.sessionTabs));
  }

  private async loadSessionTabs(): Promise<void> {
    const stored = await readKey<Record<string, string>>(STORAGE_KEYS.sessionTabs);
    if (!stored) {
      return;
    }
    for (const [sessionId, handle] of Object.entries(stored)) {
      if (typeof handle === "string" && handle !== "") {
        this.sessionTabs.set(sessionId, handle);
      }
    }
  }

  // ------------------------------------------------------- resolving a tab

  private async resolveTarget(
    frame: ActionFrame,
    state: RunState,
    handle: string | undefined,
    options: TargetOptions = {},
  ): Promise<ResolvedTab> {
    const wanted = handle ?? frame.tab ?? this.defaultTab(frame);
    const hint = `run tabs to list them, most recently active first: ${this.handles.recentHint()}`;
    if (wanted === undefined) {
      throw new ActionFailure(
        "tab_unknown",
        "this action named no tab and this session has not driven one yet",
        `pass --tab. ${hint}`,
      );
    }
    const record = this.handles.get(wanted);
    if (!record) {
      // Handles are per browser and carry no browser identity, so a handle
      // from another enrolled Chrome is unknown here rather than resolved
      // across browsers.
      throw new ActionFailure(
        "tab_unknown",
        `${wanted} is not a tab handle this browser knows, and handles are per browser`,
        hint,
      );
    }
    // Noted before anything else can fail, so a failed action still says
    // which tab it was aimed at, and written onto the feed entry NOW rather
    // than when the handler returns. A wait-for with a 30 second budget
    // showed as a bare `wait.for` with no title, origin or owner for its
    // whole run, which is the window in which someone opens the popup to
    // ask what the agent is doing and where.
    state.tab = record;
    this.aimedAt.set(frame.actionId, record.handle);
    await this.annotate(state);

    if (record.state === "closed") {
      if (options.requireLive === false) {
        return { record, live: asLiveTab(record) };
      }
      throw new ActionFailure(
        "tab_closed",
        `${wanted} was "${record.lastTitle}" at ${record.lastUrl} and the tab is gone`,
        hint,
      );
    }

    let live: LiveTab;
    try {
      live = await this.deps.tabs.get(record.chromeTabId);
    } catch (err) {
      this.handles.markClosed(record.chromeTabId);
      if (options.requireLive === false) {
        return { record, live: asLiveTab(record) };
      }
      log.debug(`tab ${record.chromeTabId} is gone`, err);
      throw new ActionFailure(
        "tab_closed",
        `${wanted} was "${record.lastTitle}" and the tab is gone`,
        hint,
      );
    }
    this.handles.ensure(live, { owner: record.owner });

    if (options.allowForbidden !== true && isForbiddenUrl(live.url)) {
      throw new ActionFailure(
        "tab_forbidden",
        `chrome blocks both the debugger and script injection on ${live.url}`,
        "open the page in an ordinary tab, or use another tab",
      );
    }
    if (live.discarded && options.attach === true) {
      throw new ActionFailure(
        "tab_discarded",
        `${wanted} was discarded by chrome and its page has not reloaded yet`,
        "activate the tab first, which makes chrome reload it",
      );
    }
    if (options.attach === true) {
      await this.attachTo(record, live, frame);
      // Only an attach moves the session's tab. detach, activate and
      // close-tab resolve a handle without driving it, and moving the
      // session onto one of those left `close-tab --tab t_docs` pointing
      // the session at the tab it had just closed.
      await this.rememberSessionTab(frame.sessionId, record.handle);
    }
    this.handles.touch(record.handle);
    return { record, live };
  }

  /**
   * Takes the debugger on a tab, with the full visible treatment. An
   * implicit borrow (an action naming a tab nobody attached) is never
   * quieter than an explicit one: same banner, same overlay, same badge,
   * same feed entry.
   */
  private async attachTo(record: TabRecord, live: LiveTab, frame: ActionFrame): Promise<void> {
    const holder = record.attachedBy;
    if (holder !== undefined && holder !== frame.sessionId && this.cdp.isAttached(live.id)) {
      const since = record.attachedAt === undefined ? "" : ` since ${new Date(record.attachedAt).toISOString()}`;
      throw new ActionFailure(
        "tab_held",
        `agent session ${holder} holds tab ${record.handle}${since}`,
        "that session detaches with `browser bridge detach`, or drive another tab",
      );
    }
    if (this.cdp.isAttached(live.id) && holder === frame.sessionId) {
      // Sticky: an attach persists across the actions that follow, because
      // re-attaching per action would raise and drop Chrome's banner twenty
      // times and train the human to ignore it.
      this.handles.touch(record.handle);
      return;
    }

    await this.cdp.attach(live.id);
    this.handles.setAttached(record.handle, frame.sessionId);
    this.capture.reset(live.id);
    await this.enableCapture(live.id);
    this.watchTabRemovals();
    const label = frame.agentLabel ?? frame.sessionId;
    this.labelByTab.set(live.id, label);
    await this.overlay.paint(live.id, { label, borrowed: record.owner === "user" });
    await this.deps.tabs.setTabBadge(live.id, DRIVING_BADGE, DRIVING_BADGE_COLOUR);
    await this.host.activity.record({
      kind: "attach",
      actionId: frame.actionId,
      sessionId: frame.sessionId,
      ...(frame.agentLabel !== undefined ? { agentLabel: frame.agentLabel } : {}),
      tab: record.handle,
      title: live.title,
      ...urlFields(live.url),
      owner: record.owner,
      outcome: "ok",
    });
  }

  /**
   * Turns on the three domains whose events the diag commands read back.
   *
   * Each is raced against its own deadline and a failure is logged rather
   * than thrown: an attach that cannot enable Runtime is still an attach
   * that can click, and a renderer blocked by a dialog never answers this
   * at all, which is exactly the case input.dialog exists for.
   */
  private async enableCapture(tabId: number): Promise<void> {
    for (const domain of CAPTURE_DOMAINS) {
      let timer: number | undefined;
      const deadline = new Promise<"timeout">((resolve) => {
        timer = this.deps.clock.setTimeout(() => resolve("timeout"), ENABLE_TIMEOUT_MS);
      });
      const call = this.cdp
        .send(tabId, domain)
        .then(() => "done" as const)
        .catch((err: unknown) => {
          log.debug(`${domain} on tab ${tabId} was refused`, err);
          return "failed" as const;
        });
      const outcome = await Promise.race([call, deadline]);
      if (timer !== undefined) {
        this.deps.clock.clearTimeout(timer);
      }
      if (outcome === "timeout") {
        log.warn(`${domain} on tab ${tabId} did not answer, carrying on without its events`);
      }
    }
  }

  /** Releases one tab and everything the attachment was carrying. */
  private async release(
    record: TabRecord,
    kind: "detach" | "autoDetach",
  ): Promise<{ wasAttached: boolean; clearedOverrides: string[] }> {
    const tabId = record.chromeTabId;
    const wasAttached = this.cdp.isAttached(tabId) || record.attachedBy !== undefined;
    const cleared = [...(this.overridesByTab.get(tabId) ?? [])];
    this.overridesByTab.delete(tabId);
    this.labelByTab.delete(tabId);
    this.capture.forget(tabId);
    await this.cdp.detach(tabId);
    await this.overlay.clear(tabId);
    await this.deps.tabs.setTabBadge(tabId, "", DRIVING_BADGE_COLOUR);
    const holder = record.attachedBy;
    this.handles.clearAttached(record.handle);
    if (this.cdp.count() === 0) {
      this.unwatchTabRemovals();
    }
    if (wasAttached) {
      await this.host.activity.record({
        kind,
        ...(holder !== undefined ? { sessionId: holder } : {}),
        tab: record.handle,
        title: record.lastTitle,
        ...urlFields(record.lastUrl),
        owner: record.owner,
        outcome: "ok",
      });
    }
    return { wasAttached, clearedOverrides: cleared };
  }

  /** Creates a tab for this session, grouped, marked and owned by the agent. */
  private async createTab(
    frame: ActionFrame,
    state: RunState,
    url: string,
    focus: boolean,
    group?: string,
  ): Promise<ResolvedTab> {
    const live = await this.deps.tabs.create({ url, active: focus });
    const record = this.handles.ensure(live, { owner: "agent", sessionId: frame.sessionId });
    this.handles.claimForSession(record.handle, frame.sessionId);
    state.tab = record;
    this.aimedAt.set(frame.actionId, record.handle);
    await this.rememberSessionTab(frame.sessionId, record.handle);
    await this.groups.place(frame.sessionId, group ?? frame.agentLabel ?? frame.sessionId, live.id);
    await this.handles.save();
    return { record, live };
  }

  // --------------------------------------------------------- tabs vanishing

  /**
   * chrome.tabs.onRemoved, registered while this extension holds an
   * attachment and released when it holds none.
   */
  private watchTabRemovals(): void {
    if (this.tabWatch) {
      return;
    }
    this.tabWatch = this.deps.tabs.onRemoved((tabId) => {
      void this.onTabRemoved(tabId);
    });
    // The same lifetime covers the repaint. A navigation destroys the
    // injected marker with the old document while the debugger attachment
    // and the agent's ability to drive the tab both survive, so without
    // this a read-only agent goes on driving a borrowed tab that no longer
    // says so. Only click, type and scroll repainted, through movePointer.
    this.navWatch = this.deps.tabs.onNavigated((tabId) => {
      void this.onTabNavigated(tabId);
    });
  }

  private async onTabNavigated(tabId: number): Promise<void> {
    if (!this.cdp.isAttached(tabId)) {
      return;
    }
    const record = this.handles.forTabId(tabId);
    if (!record) {
      return;
    }
    this.overlay.forget(tabId);
    await this.overlay.paint(tabId, {
      label: this.labelByTab.get(tabId) ?? record.attachedBy ?? "an agent",
      borrowed: record.owner === "user",
    });
  }

  private unwatchTabRemovals(): void {
    this.tabWatch?.();
    this.tabWatch = undefined;
    this.navWatch?.();
    this.navWatch = undefined;
    this.labelByTab.clear();
  }

  /**
   * The human closed a tab. Whatever was aimed at it fails with a message
   * that says so, rather than hanging until its timeout.
   */
  private async onTabRemoved(tabId: number): Promise<void> {
    const record = this.handles.markClosed(tabId);
    this.overlay.forget(tabId);
    this.overridesByTab.delete(tabId);
    this.capture.forget(tabId);
    if (!record) {
      return;
    }
    // No session can still be "driving" a tab that is gone. Leaving the
    // pointer there made the next command with no --tab fail on a handle
    // the human had closed, while the handle map already knew which tab the
    // session had actually been using.
    await this.forgetSessionTab(record.handle);
    await this.host.activity.record({
      kind: "tabClosed",
      tab: record.handle,
      title: record.lastTitle,
      ...urlFields(record.lastUrl),
      owner: record.owner,
      outcome: "error",
    });
    for (const [actionId, handle] of [...this.aimedAt]) {
      if (handle !== record.handle) {
        continue;
      }
      const failure = new ActionFailure(
        "tab_closed",
        `the tab "${record.lastTitle}" was closed while the action was running`,
        "run tabs to see what is open now",
      );
      this.forced.set(actionId, failure);
      const outcome = this.queue.cancel(actionId);
      if (outcome === "dropped" || outcome === "unknown") {
        await this.reportUnrun(actionId, failure);
      }
    }
    await this.handles.save();
  }

  /**
   * chrome.debugger.onDetach. A detach with reason target_closed is the
   * human closing a tab, which is expected: it must not trigger the soft
   * reset, which would tear down the stream and every other attachment for
   * a tab somebody simply closed.
   */
  private async onDebuggerDetached(tabId: number, reason: string): Promise<void> {
    const record = this.handles.forTabId(tabId);
    this.overlay.forget(tabId);
    this.overridesByTab.delete(tabId);
    this.capture.forget(tabId);
    if (record) {
      this.handles.clearAttached(record.handle);
      await this.handles.save();
    }
    if (this.cdp.count() === 0) {
      this.unwatchTabRemovals();
    }
    log.debug(`the debugger left tab ${tabId} (${reason})`);
  }

  // ------------------------------------------------------------- reporting

  private async annotate(state: RunState): Promise<void> {
    if (state.summary !== undefined) {
      await this.host.activity.annotate(state.seq, { title: state.summary });
      return;
    }
    if (!state.tab) {
      return;
    }
    await this.host.activity.annotate(state.seq, {
      tab: state.tab.handle,
      title: state.tab.lastTitle,
      ...urlFields(state.tab.lastUrl),
      owner: state.tab.owner,
    });
  }

  private async post(
    frame: ActionFrame,
    state: RunState,
    result: unknown,
    failure: ActionFailure | undefined,
    startedAt: number,
    finishedAt: number,
  ): Promise<void> {
    const tab = state.tab;
    const body: ResultRequest = {
      actionId: frame.actionId,
      ok: failure === undefined,
      startedAt,
      finishedAt,
      ...(failure === undefined ? { result } : { error: failure.toWire() }),
      ...(state.blobId !== undefined ? { blobId: state.blobId } : {}),
      ...(tab
        ? {
            tab: {
              handle: tab.handle,
              title: tab.lastTitle,
              ...(splitUrl(tab.lastUrl).origin !== undefined
                ? { origin: splitUrl(tab.lastUrl).origin as string }
                : {}),
            },
          }
        : {}),
    };
    const outcome = await this.uploader.post(body);
    if (outcome === "accepted" || outcome === "duplicate") {
      await this.host.onResultAccepted(frame.actionId);
    }
  }

  /**
   * An action that never ran: cancelled in the queue, or aimed at a tab
   * that closed before it started. It still owes the feed one entry, and
   * owes the server a result when the reason has a code.
   */
  private async reportUnrun(actionId: string, failure: ActionFailure | undefined): Promise<void> {
    const frame = this.frames.get(actionId);
    this.frames.delete(actionId);
    this.forced.delete(actionId);
    this.aimedAt.delete(actionId);
    if (!frame) {
      return;
    }
    const handle = frame.tab ?? stringParam(params(frame), "tab");
    const record = handle === undefined ? undefined : this.handles.get(handle);
    await this.host.activity.record({
      kind: frame.type === "tab.list" ? "enumeration" : "action",
      type: frame.type,
      actionId,
      sessionId: frame.sessionId,
      ...(frame.agentLabel !== undefined ? { agentLabel: frame.agentLabel } : {}),
      ...(record
        ? {
            tab: record.handle,
            title: record.lastTitle,
            ...urlFields(record.lastUrl),
            owner: record.owner,
          }
        : {}),
      outcome: "error",
    });
    if (!failure) {
      // A plain cancel: the server asked for this and already holds a
      // terminal record, and section 5.1 has no code for it.
      return;
    }
    await this.uploader.post({
      actionId,
      ok: false,
      error: failure.toWire(),
      finishedAt: this.deps.clock.now(),
    });
  }
}

/** Builds the executor Chrome runs, with the real APIs behind it. */
export function createChromeExecutor(host: ExecutorHost, version: () => string): Executor {
  return new Executor(host, {
    clock: systemClock,
    random: () => Math.random(),
    fetchImpl: (...args) => fetch(...args),
    version,
    ...chromeExecutorDeps,
  });
}

/** The activity fields a url contributes, with the query string dropped. */
function urlFields(url: string): { origin?: string; path?: string } {
  const { origin, path } = splitUrl(url);
  return {
    ...(origin !== undefined ? { origin } : {}),
    ...(path !== undefined ? { path } : {}),
  };
}

/** What a cancel reason owes the server, if anything. */
function failureForReason(reason: CancelReason): ActionFailure | undefined {
  switch (reason) {
    case "stopped":
      return new ActionFailure("stopped", "the kill switch landed while this action was in flight");
    case "expired":
      return new ActionFailure("expired", "the action passed its cutoff before it ran");
    case "cancelled":
      // The server cancelled it and already holds a terminal record for it,
      // and section 5.1 defines no code for a plain cancel.
      return undefined;
  }
}

/** A closed handle, shaped like a live tab, for the paths that allow one. */
function asLiveTab(record: TabRecord): LiveTab {
  return {
    id: record.chromeTabId,
    windowId: record.windowId,
    index: record.index,
    url: record.lastUrl,
    title: record.lastTitle,
    active: false,
    audible: false,
    discarded: false,
    groupId: -1,
  };
}

