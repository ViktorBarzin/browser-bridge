// The spine: the one object that holds the extension together.
//
// It owns the credential, the stream, the ledger, the activity ring, the stop
// state and the survival kit. It executes no actions and touches no page. An
// ActionSink does that, and swapping the sink swaps the executor without
// touching anything here.
//
// The shape follows from one MV3 fact. This worker is killed and restarted
// constantly, so there is no "startup" and no long-lived state in a variable.
// activate() runs on every worker life, reads everything back from
// chrome.storage.local, and must be safe to call again at any moment.

import {
  postActivity,
  postQueueState,
  postResult,
  postStop,
  redeemPairCode,
  type ApiConfig,
} from "./api.js";
import { ActivityRecorder } from "./activity.js";
import { type Clock, systemClock } from "./clock.js";
import {
  DEFAULT_SERVER_URL,
  PAIR_PAGE,
  SIGNED_EXTENSION_ID,
  STORAGE_KEYS,
  extensionVersion,
  resolveBaseUrl,
  routes,
} from "./config.js";
import {
  asStreamCredential,
  clearCredential,
  loadCredential,
  saveCredential,
  type StoredCredential,
} from "./credentials.js";
import { ensureEnrolment, handleHandoff, type HandoffReply } from "./enrol.js";
import { LivenessTicker, installWakeAlarm } from "./keepalive.js";
import { ActionLedger } from "./ledger.js";
import { logger, recentLines } from "./log.js";
import type { SpineRequest, SpineResponse, SpineStatus } from "./messages.js";
import { NavigationWatch } from "./navwatch.js";
import { normalisePairCode, parsePairServer } from "./pairlink.js";
import {
  DEFAULT_SETTINGS,
  QUEUE_STATE_REPORT_MS,
  type ActionFrame,
  type ControlFrame,
  type ServerFrame,
  type Settings,
} from "./protocol.js";

/**
 * Error frames that end the stream instead of being logged and ridden out.
 *
 * An in-stream error is usually Redis having a bad minute, and reconnecting
 * would not fix that. These three are different: the credential the stream
 * runs on is gone, so the stream has to go with it. Revocation is the case
 * that matters. The server closes the stream itself, and this is what covers
 * an error frame that arrives from an older server or another replica.
 */
const TERMINAL_STREAM_CODES = new Set(["revoked", "no_browser", "bad_credential"]);
import { UnimplementedSink, type ActionSink, type SinkHost } from "./sink.js";
import { readKey, removeKey, touchAlive, writeKey } from "./storage.js";
import { StreamClient, type HaltReason, type StreamState } from "./stream.js";
import { assess, softReset } from "./watchdog.js";

const log = logger("spine");

/** The persisted kill-switch state. */
interface StopState {
  stopped: boolean;
  /** The highest stop epoch this extension has honoured. */
  epoch: number;
  at: number;
}

const NO_STOP: StopState = { stopped: false, epoch: 0, at: 0 };

export interface SpineDeps {
  clock: Clock;
  fetchImpl: typeof fetch;
  random(): number;
  /** Opens a tab. Injected so enrolment can be tested without chrome.tabs. */
  openTab(url: string): Promise<void>;
  extensionId(): string;
  /** The URL of one of the extension's own pages. chrome.runtime.getURL. */
  pageUrl(path: string): string;
  version(): string;
  /** Paints the toolbar badge. The kill switch uses it as its own indicator. */
  setBadge(text: string, colour: string): Promise<void>;
  /** Restarts the extension onto a staged update. chrome.runtime.reload. */
  reload(): void;
}

export const chromeSpineDeps: SpineDeps = {
  clock: systemClock,
  fetchImpl: (...args) => fetch(...args),
  random: () => Math.random(),
  openTab: async (url) => {
    await chrome.tabs.create({ url, active: true });
  },
  extensionId: () => chrome.runtime.id,
  pageUrl: (path) => chrome.runtime.getURL(path),
  version: () => extensionVersion(),
  setBadge: async (text, colour) => {
    try {
      await chrome.action.setBadgeText({ text });
      await chrome.action.setBadgeBackgroundColor({ color: colour });
    } catch {
      // No action surface, for example in a test profile. Not fatal.
    }
  },
  reload: () => chrome.runtime.reload(),
};

export class Spine {
  private readonly ledger = new ActionLedger();
  private readonly navWatch = new NavigationWatch();
  private readonly activity: ActivityRecorder;
  private readonly ticker: LivenessTicker;
  private sink: ActionSink;

  private credential: StoredCredential | undefined;
  private stream: StreamClient | undefined;
  /** Where the credential lives, see resolveBaseUrl. Recomputed by rebase(). */
  private baseUrl = DEFAULT_SERVER_URL;
  /** The development override, as read on activation. */
  private serverOverride: string | undefined;
  private settings: Settings = DEFAULT_SETTINGS;
  private settingsVersion = 0;
  private stopState: StopState = NO_STOP;
  private activated = false;
  private activating: Promise<void> | undefined;
  /** Actions seen on the current stream, which is what the popup counts. */
  private actionCount = 0;
  private lastReportedDepth = -1;
  private lastEventId = "";
  /**
   * Set while localStop() is running its own teardown. Aborting the stream
   * fires onStreamState with a stopped halt, which owns the teardown for a
   * stop that came FROM the server. Without this guard a local stop would
   * run both and detach twice, clear twice, and write two stop entries into
   * the feed.
   */
  private stoppingLocally = false;

  constructor(private readonly deps: SpineDeps) {
    this.activity = new ActivityRecorder({
      clock: deps.clock,
      push: async (entries) => {
        const config = this.apiConfig();
        if (!config) {
          return false;
        }
        const result = await postActivity(config, { fetchImpl: this.deps.fetchImpl }, entries);
        return result.ok;
      },
      mirrorEnabled: () => this.settings.activityMirror,
    });
    this.ticker = new LivenessTicker(
      deps.clock,
      () => this.reportQueueState(),
      QUEUE_STATE_REPORT_MS,
    );
    this.sink = new UnimplementedSink((frame, code, message) => {
      void this.refuseAction(frame.actionId, code, message);
    });
  }

  /** Replaces the sink. The executor batch calls this before activate(). */
  useSink(sink: ActionSink): void {
    this.sink = sink;
  }

  /** The navigation watch, for an executor that needs load events. */
  navigation(): NavigationWatch {
    return this.navWatch;
  }

  /**
   * What a sink borrows from the spine: the credential, the one activity
   * recorder, the ledger's completion and the navigation watch. A sink
   * keeping its own copy of any of these would disagree with this one the
   * first time the worker restarted.
   */
  services(): SinkHost {
    return {
      apiConfig: () => this.apiConfig(),
      activity: this.activity,
      onResultAccepted: (actionId) => this.ledger.complete(actionId, this.deps.clock.now()),
      navigation: this.navWatch,
      settings: () => this.settings,
      serverSkewMs: () => this.serverSkewMs,
    };
  }

  /**
   * serverTime minus the local clock, from the last frame that carried one.
   * Both ready and heartbeat do, and heartbeat arrives every 15 s, so this
   * follows a clock that drifts rather than being read once at connect.
   */
  private serverSkewMs = 0;

  private noteServerTime(serverTime: number): void {
    if (!Number.isFinite(serverTime) || serverTime <= 0) {
      return;
    }
    // The frame spent its network latency in flight, so this reads the skew
    // as slightly smaller than it is. Against a 30 s grace that does not
    // matter, and erring small is the safe direction: it never makes an
    // action look MORE expired than it is.
    this.serverSkewMs = serverTime - this.deps.clock.now();
  }

  /** The local clock corrected onto the server's. */
  private serverNow(): number {
    return this.deps.clock.now() + this.serverSkewMs;
  }

  /**
   * Brings the extension up. Safe to call on every worker start, on every
   * alarm and after a credential handoff: a second call while the first is
   * in flight waits for it rather than doing the work twice.
   */
  async activate(): Promise<void> {
    if (this.activating) {
      await this.activating;
      return;
    }
    this.activating = this.doActivate().finally(() => {
      this.activating = undefined;
    });
    await this.activating;
  }

  private async doActivate(): Promise<void> {
    const now = this.deps.clock.now();

    const override = await readKey<string>(STORAGE_KEYS.server);
    this.serverOverride = typeof override === "string" && override !== "" ? override : undefined;

    this.stopState = (await readKey<StopState>(STORAGE_KEYS.stop)) ?? NO_STOP;
    this.credential = await loadCredential();
    this.rebase();
    if (!this.ledger.isLoaded()) {
      await this.ledger.load(now);
    }
    if (!this.activity.isLoaded()) {
      await this.activity.load();
    }
    this.lastEventId = (await readKey<string>(STORAGE_KEYS.lastEventId)) ?? "";
    const storedSettings = await readKey<{ settings: Settings; version: number }>(
      STORAGE_KEYS.settings,
    );
    if (storedSettings) {
      this.settings = storedSettings.settings;
      this.settingsVersion = storedSettings.version;
    }

    // Survival mechanism 3, first thing, before anything that can fail. If
    // this worker dies in the next line, the alarm is what brings it back.
    await installWakeAlarm();

    // The sink reads its own state back here, before the stream can deliver
    // an action: the handle map, the tab groups, and the debugger
    // attachments Chrome retained across the restart.
    this.sink.applySettings(this.settings);
    try {
      await this.sink.prepare?.();
    } catch (err) {
      log.warn("the executor did not come up cleanly", err);
    }

    this.activated = true;

    if (this.stopState.stopped) {
      await this.paintBadge();
      log.info("the kill switch is on, not connecting");
      return;
    }

    if (!this.credential) {
      // No tab. The badge and the popup's Connect button say it; see
      // onInstalled for why this does not reopen the page.
      await this.paintBadge();
      return;
    }

    this.connect();
    await this.paintBadge();
  }

  /**
   * The wake alarm, survival mechanism 3. This is the only thing that runs in
   * a worker Chrome killed, so it re-reads everything and then asks the
   * watchdog what the state it found needs.
   */
  async onWake(): Promise<void> {
    // An extension API call, which is the point of being here at all.
    await touchAlive();
    // A staged update waits for a moment when nothing is running. The wake
    // alarm is the regular chance to notice that moment.
    this.applyUpdateIfIdle();
    if (!this.activated) {
      await this.activate();
      return;
    }
    // The stop flag is re-read rather than trusted, because the popup may
    // have written it in a different worker life.
    this.stopState = (await readKey<StopState>(STORAGE_KEYS.stop)) ?? NO_STOP;

    // A timer cannot survive an idle-killed worker, so the sink's periodic
    // work (releasing a tab nobody has driven for ten minutes) rides on the
    // alarm that already exists.
    if (!this.stopState.stopped) {
      try {
        await this.sink.sweep?.();
      } catch (err) {
        log.debug("the executor's sweep failed", err);
      }
    }

    const verdict = assess({
      stopped: this.stopState.stopped,
      hasCredential: this.credential !== undefined,
      streamState: this.stream?.currentState() ?? "idle",
      halt: this.stream?.haltReason(),
      lastFrameAt: this.stream?.lastFrameTime() ?? 0,
      stateSince: this.stream?.stateEnteredAt() ?? 0,
      retryDueAt: this.stream?.retryDue() ?? 0,
      now: this.deps.clock.now(),
    });

    switch (verdict.action) {
      case "idle":
        log.debug(`wake: nothing to do, ${verdict.why}`);
        return;
      case "connect":
        log.info(`wake: connecting, ${verdict.why}`);
        this.connect();
        return;
      case "reconnect":
        // The stream is stuck mid-connect or past its retry, so connect()
        // would refuse it: only a halted stream gets past its guard. Abort
        // whatever is in flight and let the loop start a fresh attempt.
        log.warn(`wake: forcing a reconnect, ${verdict.why}`);
        if (this.stream) {
          this.stream.reconnectNow();
        } else {
          this.connect();
        }
        return;
      case "softReset":
        await this.runSoftReset(verdict.why);
        return;
      case "enrol":
        // The credential is gone or no good: revoked, expired, rejected.
        // Drop it and say so on the badge. Opening an enrolment tab here
        // would nag whoever just revoked it, and repeat on every wake.
        log.warn(`wake: unlinked, ${verdict.why}`);
        await clearCredential();
        this.credential = undefined;
        this.rebase();
        this.teardownStream();
        await this.paintBadge();
        return;
    }
  }

  /**
   * onInstalled. The ONE place the extension opens a tab on its own, and
   * only for a first install with no credential.
   *
   * Which tab depends on which copy this is. Our signed copy opens our
   * Authentik-gated enrolment page, as it always has. The Chrome Web Store
   * copy and any fork open connect.html, the local pairing page: their users
   * have no account on our server and should never be sent to its sign-in.
   *
   * Everything else stays quiet: an update, a Chrome upgrade, a worker
   * waking, a revoke, an expired enrolment. An unlinked browser shows the
   * amber "!" badge and the popup offers Connect. The alternative, which
   * shipped until 2026-09-27, reopened the enrolment page every ten minutes
   * for as long as the browser stayed unlinked, and on every release.
   */
  async onInstalled(reason: string): Promise<void> {
    await installWakeAlarm();
    await this.activate();
    if (reason === "install" && !this.credential) {
      if (this.deps.extensionId() === SIGNED_EXTENSION_ID) {
        await this.openEnrolment();
      } else {
        await this.openPairPage();
      }
    }
  }

  private async openPairPage(): Promise<void> {
    try {
      await this.deps.openTab(this.deps.pageUrl(PAIR_PAGE));
    } catch (err) {
      log.error("could not open the pairing page", err);
    }
  }

  /**
   * Takes a new credential into use: from the enrolment page, the /pair page
   * or connect.html.
   *
   * A new credential is a new browser record, possibly on another server, so
   * the counters that belong to the old record go. The stop epoch above all:
   * the new record counts from zero, and an old epoch of 7 would hide its
   * first seven stops. The stop flag itself stays, because a human pressed it.
   */
  private async adoptCredential(credential: StoredCredential): Promise<void> {
    this.credential = credential;
    this.rebase();
    // The ledger is keyed by actionIds minted for a different browser.
    await this.ledger.clear();
    this.stopState = { ...this.stopState, epoch: 0 };
    await writeKey(STORAGE_KEYS.stop, this.stopState);
    this.settingsVersion = 0;
    await writeKey(STORAGE_KEYS.settings, { settings: this.settings, version: 0 });
    this.lastEventId = "";
    await removeKey(STORAGE_KEYS.lastEventId);
    this.teardownStream();
    this.connect();
  }

  /** Points every call at the server the current credential belongs to. */
  private rebase(): void {
    this.baseUrl = resolveBaseUrl(this.credential?.server, this.serverOverride);
  }

  private async openEnrolment(): Promise<void> {
    await ensureEnrolment({
      now: () => this.deps.clock.now(),
      openTab: this.deps.openTab,
      extensionId: this.deps.extensionId,
      baseUrl: async () => this.baseUrl,
    });
  }

  /** An externally-connectable handoff from the enrolment or pair page. */
  async onHandoff(
    message: unknown,
    sender: chrome.runtime.MessageSender,
  ): Promise<HandoffReply> {
    return handleHandoff(message, sender, {
      now: () => this.deps.clock.now(),
      onCredential: (credential) => this.adoptCredential(credential),
    });
  }

  /** The popup's message API. */
  async onMessage(request: SpineRequest): Promise<SpineResponse> {
    if (!this.activated) {
      await this.activate();
    }
    switch (request.type) {
      case "bb/status":
        return { type: "status", status: this.status() };
      case "bb/stop":
        await this.localStop();
        return { type: "status", status: this.status() };
      case "bb/resume":
        await this.resume();
        return { type: "status", status: this.status() };
      case "bb/reconnect":
        this.stream?.reconnectNow();
        if (!this.stream) {
          this.connect();
        }
        return { type: "ok" };
      case "bb/activity":
        return { type: "activity", entries: this.activity.recent(request.limit ?? 10) };
      case "bb/detach-all":
        return this.detachAllTabs();
      case "bb/log":
        return { type: "log", lines: [...recentLines()] };
      case "bb/enrol":
        // A human clicked Connect in the popup. This is the recovery path
        // for every unlinked state, now that nothing reopens on its own.
        await this.openEnrolment();
        return { type: "ok" };
      case "bb/pair":
        return this.redeemPair(request.code, request.server);
      case "bb/pair-page":
        await this.openPairPage();
        return { type: "ok" };
    }
  }

  /**
   * The kill switch, local half. The order is the protocol's, and the first
   * step is deliberate: abort the reader before anything else, because the
   * case where a human most wants to stop an agent includes the case where
   * the network is the problem.
   */
  async localStop(): Promise<void> {
    const now = this.deps.clock.now();
    log.warn("stop pressed");
    this.stoppingLocally = true;

    // 1. Abort the stream. No reconnect until a human resumes.
    this.stream?.stop("stopped");

    // 2. Drop every debugger attachment.
    await this.sink.detachAll();

    // 3. Clear the queue and every off-queue task.
    await this.sink.clear("stopped");
    await this.ledger.abandonRunning(now);

    // 4. Record the stop, so a worker that starts later knows not to connect.
    this.stopState = { stopped: true, epoch: this.stopState.epoch, at: now };
    await writeKey(STORAGE_KEYS.stop, this.stopState);

    // 5. The badge.
    await this.paintBadge();

    // 6. An activity entry, so the feed says when it happened.
    await this.activity.record({ kind: "stop" });

    this.ticker.stop();
    this.navWatch.releaseAll();

    this.stoppingLocally = false;

    // 7. Best effort, and deliberately not awaited. Everything above has
    // already happened by the time this line runs, and the case where a
    // human most wants to stop an agent includes the case where the server
    // is the problem: a fetch that never answers must not hold up the
    // popup's reply, or the human sees a Stop button that looks stuck on a
    // browser that has already stopped.
    const config = this.apiConfig();
    if (config) {
      void postStop(config, { fetchImpl: this.deps.fetchImpl }).then((delivered) => {
        log.info(delivered ? "the server was told about the stop" : "the server was not reachable");
      });
    }
    void this.activity.flush();
  }

  /**
   * Gives every borrowed tab back, without stopping.
   *
   * The popup's detach-all. It is a smaller lever than Stop: the agent
   * keeps its session and the stream stays open, and what goes away is
   * Chrome's debugging banner, the overlays and every emulation override
   * the attachments were carrying.
   */
  private async detachAllTabs(): Promise<SpineResponse> {
    const held = this.sink.snapshot().attachedTabs;
    await this.sink.detachAll();
    if (held > 0) {
      await this.activity.record({
        kind: "detach",
        title: `${held} tab${held === 1 ? "" : "s"} released from the popup`,
        outcome: "ok",
      });
    }
    return { type: "status", status: this.status() };
  }

  /** Clears the stop and reconnects. The popup's Resume lands here. */
  async resume(): Promise<void> {
    const now = this.deps.clock.now();
    this.stopState = { stopped: false, epoch: this.stopState.epoch, at: now };
    await writeKey(STORAGE_KEYS.stop, this.stopState);
    await this.activity.record({ kind: "resume" });
    await this.paintBadge();
    if (!this.credential) {
      this.credential = await loadCredential();
      this.rebase();
    }
    if (this.stream) {
      this.stream.resume();
    } else {
      this.connect();
    }
    log.info("resumed");
  }

  status(): SpineStatus {
    const snapshot = this.sink.snapshot();
    const status: SpineStatus = {
      version: this.deps.version(),
      enrolled: this.credential !== undefined,
      streamState: this.stream?.currentState() ?? "idle",
      stopped: this.stopState.stopped,
      stopEpoch: this.stopState.epoch,
      actionCount: this.actionCount,
      queueDepth: snapshot.queueDepth,
      offQueueCount: snapshot.offQueueCount,
      attachedTabs: snapshot.attachedTabs,
      lastFrameAt: this.stream?.lastFrameTime() ?? 0,
      settings: this.settings,
      serverUrl: this.baseUrl,
    };
    if (this.credential) {
      status.browserId = this.credential.browserId;
      if (this.credential.owner !== undefined) {
        status.owner = this.credential.owner;
      }
      status.enrolmentExpiresAt = this.credential.expiresAt;
    }
    const halt = this.stream?.haltReason();
    if (halt !== undefined) {
      status.halt = halt;
    }
    if (snapshot.currentAction !== undefined) {
      status.currentAction = snapshot.currentAction;
    }
    return status;
  }

  private connect(): void {
    if (!this.credential || this.stopState.stopped) {
      return;
    }
    if (this.stream && this.stream.currentState() !== "halted") {
      return;
    }
    this.teardownStream();

    const client = new StreamClient(
      {
        url: routes(this.baseUrl).stream,
        credential: asStreamCredential(this.credential),
        extensionVersion: this.deps.version(),
        // Our server answers every refusal in the protocol's envelope, and
        // has done since 0.1.0. A server somebody else runs may sit behind a
        // proxy that does not, see StreamConfig.
        requireErrorEnvelope: this.baseUrl !== DEFAULT_SERVER_URL,
        // Sent back as Last-Event-ID so the server can skip a settings frame
        // we already hold. It is never used to decide which actions replay:
        // the active index in Redis answers that, and a second source of
        // truth would let the two disagree.
        ...(this.lastEventId !== "" ? { lastEventId: this.lastEventId } : {}),
      },
      {
        onFrame: (frame) => {
          void this.onFrame(frame);
        },
        onDropped: (outcome) => {
          if (outcome.kind === "unsupportedAction") {
            void this.refuseAction(
              outcome.actionId,
              "internal",
              `this browser-bridge build does not know the action type ${outcome.type}`,
            );
          }
        },
        onStateChange: (state, halt) => {
          // A stream this spine has already let go of speaks for nobody.
          // teardownStream() halts it with "stopped", and read as a stop
          // from the server that would pull the kill switch on a browser
          // that was only swapping credentials.
          if (this.stream !== client) {
            return;
          }
          void this.onStreamState(state, halt);
        },
      },
      {
        clock: this.deps.clock,
        fetchImpl: this.deps.fetchImpl,
        touchAlive: () => {
          void touchAlive();
        },
        random: this.deps.random,
      },
    );
    this.stream = client;
    client.start();
  }

  private teardownStream(): void {
    const stream = this.stream;
    if (!stream) {
      return;
    }
    // Let go first, so the halt below reaches no handler. See connect().
    this.stream = undefined;
    stream.stop("stopped");
    this.ticker.stop();
  }

  private async onStreamState(state: StreamState, halt?: HaltReason): Promise<void> {
    log.debug(`stream ${state}${halt ? ` (${halt})` : ""}`);
    if (state === "open") {
      this.actionCount = 0;
      this.ticker.start();
    } else {
      this.ticker.stop();
    }
    if (state === "halted" && halt === "stopped" && !this.stoppingLocally) {
      // A stop that came down the stream tears the browser down locally, the
      // same as the popup button, and it stays stopped until a human
      // resumes. Otherwise the wake alarm would reconnect within 30 seconds
      // and the stop would have meant nothing.
      if (!this.stopState.stopped) {
        this.stopState = { stopped: true, epoch: this.stopState.epoch, at: this.deps.clock.now() };
        await writeKey(STORAGE_KEYS.stop, this.stopState);
        await this.sink.detachAll();
        await this.sink.clear("stopped");
        await this.activity.record({ kind: "stop" });
      }
    }
    await this.paintBadge();
  }

  private async onFrame(frame: ServerFrame): Promise<void> {
    switch (frame.event) {
      case "ready":
        this.noteServerTime(frame.data.serverTime);
        await this.onReady(frame.data.stopEpoch, frame.data.replayCount);
        return;
      case "heartbeat":
        this.noteServerTime(frame.data.serverTime);
        return;
      case "settings":
        if (frame.data.version <= this.settingsVersion) {
          // A replayed settings frame is harmless because of this line.
          return;
        }
        this.settings = frame.data.settings;
        this.settingsVersion = frame.data.version;
        await writeKey(STORAGE_KEYS.settings, {
          settings: this.settings,
          version: this.settingsVersion,
        });
        this.sink.applySettings(this.settings);
        return;
      case "action":
        await this.onAction(frame.data);
        return;
      case "cancel":
        await this.ledger.forget(frame.data.actionId);
        this.sink.cancel(frame.data.actionId, frame.data.reason);
        return;
      case "control":
        await this.onControl(frame.data);
        return;
      case "error":
        if (TERMINAL_STREAM_CODES.has(frame.data.code)) {
          // Not a passing fault. The credential behind this stream is gone,
          // so staying open means going on driving the human's tabs with a
          // browser the server has already disowned.
          log.warn(`the stream is over: ${frame.data.code}: ${frame.data.message}`);
          await this.onControl({ v: frame.data.v, seq: frame.data.seq, op: "revoked" });
          return;
        }
        // The stream stays open. Reconnecting will not fix Redis being down.
        log.warn(`the server reported ${frame.data.code}: ${frame.data.message}`);
        return;
    }
  }

  /**
   * Records an epoch the server sent. It never moves backwards, so a frame
   * that arrives out of order cannot un-record a stop.
   */
  private rememberStopEpoch(epoch: number | undefined): void {
    if (epoch === undefined || !Number.isFinite(epoch) || epoch <= this.stopState.epoch) {
      return;
    }
    this.stopState = { ...this.stopState, epoch };
  }

  private async onReady(stopEpoch: number, replayCount: number): Promise<void> {
    log.info(`ready, stop epoch ${stopEpoch}, ${replayCount} action(s) to replay`);
    if (stopEpoch > this.stopState.epoch) {
      // A stop landed while this browser was offline. Tear down before
      // executing anything, including anything about to be replayed. A stop
      // issued while a laptop was shut does not evaporate when it wakes.
      log.warn(`a stop landed while offline (epoch ${stopEpoch}), tearing down`);
      this.stopState = { stopped: true, epoch: stopEpoch, at: this.deps.clock.now() };
      await writeKey(STORAGE_KEYS.stop, this.stopState);
      await this.sink.detachAll();
      await this.sink.clear("stopped");
      await this.ledger.abandonRunning(this.deps.clock.now());
      await this.activity.record({ kind: "stop" });
      this.stream?.stop("stopped");
      await this.paintBadge();
    }
  }

  private async onControl(frame: ControlFrame): Promise<void> {
    switch (frame.op) {
      case "stop":
        // stream.ts already halted the transport the moment it parsed the
        // frame. The rest of the teardown runs from onStreamState.
        //
        // What does NOT run from there is the epoch. The server bumped it to
        // send this frame, and dropping it leaves the local copy one behind,
        // so the ready frame after the next Resume looks like a stop that
        // landed while offline and the browser tears itself down again. The
        // human presses Resume twice and the first press looks broken.
        this.rememberStopEpoch(frame.stopEpoch);
        return;
      case "revoked":
        // The enrolment is gone. Give every borrowed tab back before the
        // transport finishes closing, because nothing will reconnect to do
        // it later: Chrome's debugging bar and the overlays would stay up on
        // pages the human is using until they restart the browser.
        log.warn(`this enrolment was revoked${frame.reason ? `: ${frame.reason}` : ""}`);
        // A control frame has already halted the transport by the time this
        // runs; an error frame carrying the same code has not, so say it
        // here too rather than leaving the stream reading from a browser the
        // server has disowned. The watchdog turns this halt into an
        // enrolment attempt, not a reconnect.
        this.stream?.stop("revoked");
        await this.sink.detachAll();
        await this.sink.clear("stopped");
        await this.ledger.abandonRunning(this.deps.clock.now());
        this.ticker.stop();
        this.navWatch.releaseAll();
        await this.paintBadge();
        return;
      case "detachAll":
        await this.sink.detachAll();
        return;
      case "superseded":
        log.warn("another stream took over this browser");
        return;
      case "reloadSettings":
        // The next settings frame carries them; nothing to do but let it
        // through, which happens because the version will be higher.
        return;
      default:
        return;
    }
  }

  private async onAction(frame: ActionFrame): Promise<void> {
    this.actionCount += 1;
    // The server's clock, because expiresAt is the server's timestamp.
    const now = this.serverNow();

    if (this.stopState.stopped) {
      log.warn(`refusing ${frame.actionId}: the kill switch is on`);
      await this.refuseAction(
        frame.actionId,
        "stopped",
        "the kill switch was pulled on this browser",
      );
      return;
    }

    const decision = await this.ledger.claim(frame, now);
    switch (decision) {
      case "inFlight":
        log.debug(`${frame.actionId} is already running here, dropping the resend`);
        return;
      case "duplicate":
        log.debug(`${frame.actionId} already has a result, dropping the resend`);
        return;
      case "expired":
        // Past its zombie cutoff. Do not run it: an extension that reloads
        // mid-command must not re-execute a stale navigation hours later.
        // The server's own sweep turns it into an expired result.
        log.warn(`${frame.actionId} arrived past its cutoff, not running it`);
        return;
      case "retry":
        log.info(`${frame.actionId} was in flight when the worker died, running it again`);
        break;
      case "run":
        break;
    }

    this.sink.submit(frame);
  }

  /**
   * Answers an action this build cannot run. Without this the CLI waits out
   * the whole timeout for an action that was never going to happen.
   */
  private async refuseAction(actionId: string, code: string, message: string): Promise<void> {
    const config = this.apiConfig();
    if (!config) {
      return;
    }
    const finishedAt = this.deps.clock.now();
    const result = await postResult(config, { fetchImpl: this.deps.fetchImpl }, {
      actionId,
      ok: false,
      error: { code, message },
      finishedAt,
    });
    if (result.ok) {
      await this.ledger.complete(actionId, finishedAt);
    }
  }

  private async runSoftReset(why: string): Promise<void> {
    await softReset(
      {
        abandonInFlight: () => this.ledger.abandonRunning(this.deps.clock.now()),
        clearQueue: () => this.sink.clear("reset"),
        detachAll: () => this.sink.detachAll(),
        reconnect: () => {
          this.navWatch.releaseAll();
          if (this.stream) {
            this.stream.reconnectNow();
          } else {
            this.connect();
          }
        },
      },
      why,
    );
  }

  /**
   * POST /v1/queue-state, every 10 seconds while the queue is non-empty and
   * once on the transition to empty. The record's 25 second TTL is what makes
   * the "once on empty" enough: stop reporting and it clears itself.
   */
  /**
   * An update Chrome has downloaded and is holding.
   *
   * Chrome swaps a staged update in only when the extension goes idle, and
   * this one never does: the per-chunk keepalive exists to stop Chrome
   * killing the worker. Measured on the cluster browser 2026-09-27: 0.1.4
   * sat staged on disk while the worker ran 0.1.3, with nothing short of a
   * Chrome restart to apply it. So the extension applies it itself, as soon
   * as nothing is running, because a reload kills the worker and must never
   * land mid-action. The credential lives in chrome.storage and survives a
   * reload; onInstalled then fires with reason "update", which opens nothing.
   */
  private updatePending = false;

  /** chrome.runtime.onUpdateAvailable. */
  async onUpdateAvailable(): Promise<void> {
    log.info("an update is staged; applying it as soon as nothing is running");
    this.updatePending = true;
    this.applyUpdateIfIdle();
  }

  private applyUpdateIfIdle(): void {
    if (!this.updatePending) {
      return;
    }
    const snapshot = this.sink.snapshot();
    const busy =
      snapshot.queueDepth > 0 || snapshot.offQueueCount > 0 || snapshot.currentAction !== undefined;
    if (busy) {
      return;
    }
    this.updatePending = false;
    log.info("nothing running, reloading onto the staged update");
    this.deps.reload();
  }

  private async reportQueueState(): Promise<void> {
    this.applyUpdateIfIdle();
    const seen = this.stream?.lastEventId() ?? "";
    if (seen !== "" && seen !== this.lastEventId) {
      this.lastEventId = seen;
      await writeKey(STORAGE_KEYS.lastEventId, seen);
    }
    const config = this.apiConfig();
    if (!config) {
      return;
    }
    const snapshot = this.sink.snapshot();
    const busy = snapshot.queueDepth > 0 || snapshot.offQueueCount > 0;
    if (!busy && this.lastReportedDepth === 0) {
      return;
    }
    this.lastReportedDepth = snapshot.queueDepth;
    await postQueueState(config, { fetchImpl: this.deps.fetchImpl }, {
      queueDepth: snapshot.queueDepth,
      offQueueCount: snapshot.offQueueCount,
      attachedTabs: snapshot.attachedTabs,
      ...(snapshot.currentAction !== undefined ? { currentAction: snapshot.currentAction } : {}),
    });
  }

  /**
   * Redeems a pair code from connect.html at the server the pasted link
   * named, or at the server already in use for a bare code.
   *
   * No pairing window is opened. This path redeems the code itself, and a
   * window would let the external /pair page overwrite the credential for
   * ten minutes after. The server and the code are checked again here with
   * the page's own parser, so nothing reaches the network that the page
   * would have refused.
   */
  private async redeemPair(rawCode: string, rawServer: string | undefined): Promise<SpineResponse> {
    const code = normalisePairCode(typeof rawCode === "string" ? rawCode : "");
    if (!code.ok) {
      return { type: "error", message: code.error };
    }
    let server = this.baseUrl;
    if (rawServer !== undefined) {
      const parsed = parsePairServer(typeof rawServer === "string" ? rawServer : "");
      if (!parsed.ok) {
        return { type: "error", message: parsed.error };
      }
      server = parsed.value;
    }

    const now = this.deps.clock.now();
    const label = `${this.deps.extensionId().slice(0, 8)} Chrome`;
    const result = await redeemPairCode(
      server,
      { fetchImpl: this.deps.fetchImpl },
      code.value,
      this.deps.extensionId(),
      label,
    );
    if (!result.ok) {
      return { type: "error", message: result.error.message };
    }
    const credential: StoredCredential = {
      browserId: result.body.browserId,
      browserKey: result.body.browserKey,
      owner: result.body.owner,
      expiresAt: result.body.expiresAt,
      storedAt: now,
      server,
    };
    if (!(await saveCredential(credential))) {
      return { type: "error", message: "the extension could not store the credential" };
    }
    log.info(`paired with ${server}`);
    await this.adoptCredential(credential);
    return { type: "status", status: this.status() };
  }

  private apiConfig(): ApiConfig | undefined {
    if (!this.credential) {
      return undefined;
    }
    return {
      baseUrl: this.baseUrl,
      credential: asStreamCredential(this.credential),
      extensionVersion: this.deps.version(),
    };
  }

  private async paintBadge(): Promise<void> {
    if (this.stopState.stopped) {
      await this.deps.setBadge("STOP", "#e5484d");
      return;
    }
    if (!this.credential) {
      await this.deps.setBadge("!", "#f5a623");
      return;
    }
    const state = this.stream?.currentState();
    if (state === "open") {
      await this.deps.setBadge("", "#30a46c");
      return;
    }
    await this.deps.setBadge("·", "#8b8d98");
  }
}
