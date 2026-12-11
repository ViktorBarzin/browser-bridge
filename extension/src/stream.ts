// The transport: one long-lived GET /v1/stream, read with fetch().
//
// fetch() rather than EventSource, for three reasons that all matter.
// EventSource is unreliable in an MV3 service worker. It cannot send headers,
// so the browser credential would have to go in the query string and would
// land in every access log and Referer along the way. And its automatic
// Last-Event-ID replay is not something this protocol wants anyway, because
// the authoritative list of work owed to a browser is the active index in
// Redis, not a replay buffer.
//
// What this file owns: connecting, reading bytes, firing the keepalive,
// noticing a dead stream, backing off, and handing typed frames upward. It
// executes nothing and knows nothing about tabs.

import { type Clock, sleep } from "./clock.js";
import { parseFrame, type FrameOutcome } from "./frames.js";
import { logger } from "./log.js";
import {
  BACKOFF_BASE_MS,
  BACKOFF_CAP_MS,
  HEADER_BROWSER_ID,
  HEADER_BROWSER_KEY,
  HEADER_EXTENSION_VERSION,
  HEADER_LAST_EVENT_ID,
  RECONNECT_RESET_MS,
  STREAM_DEAD_MS,
  type ServerFrame,
} from "./protocol.js";
import { SSEParser } from "./sse.js";

const log = logger("stream");

export type StreamState = "idle" | "connecting" | "open" | "backoff" | "halted";

/**
 * Why the stream stopped trying. Every one of these means "do not reconnect
 * on your own": a keepalive alarm that reconnected through a halt would undo
 * the kill switch within 30 seconds, which is the most obvious way to build a
 * stop button that does not stop anything.
 */
export type HaltReason =
  /** The human pulled the kill switch, or the server sent control op stop. */
  | "stopped"
  /** Another stream took over this browserId. */
  | "superseded"
  /** A frame carried a protocol version this build does not know. */
  | "protocolMismatch"
  /** 401: the browser key did not match. The credential needs replacing. */
  | "credentialRejected"
  /** 403: the enrolment was revoked in the web UI. */
  | "revoked"
  /** 404: the server has no record of this browserId. */
  | "noBrowser"
  /** There is no credential to connect with yet. */
  | "notEnrolled";

export interface StreamCredential {
  browserId: string;
  browserKey: string;
}

export interface StreamCallbacks {
  /** One well-formed frame. Called in arrival order. */
  onFrame(frame: ServerFrame): void;
  /** A frame that was dropped, or an action naming a type we cannot run. */
  onDropped(outcome: Exclude<FrameOutcome, { kind: "frame" }>): void;
  onStateChange(state: StreamState, halt?: HaltReason): void;
}

export interface StreamDeps {
  clock: Clock;
  fetchImpl: typeof fetch;
  /**
   * Survival mechanism 2, injected so a test can count it. Called on every
   * received chunk, not on every frame: a chunk that completes no frame still
   * proves bytes arrived, and it is the arriving bytes that fail to reset
   * Chrome's idle-kill timer.
   */
  touchAlive(): void;
  /** Full jitter on the reconnect delay. */
  random(): number;
}

export interface StreamConfig {
  url: string;
  credential: StreamCredential;
  extensionVersion: string;
  /** Sent back as Last-Event-ID, so the server can skip a settings frame we have. */
  lastEventId?: string;
  /**
   * Halt on a refusal only when its body is the protocol's error envelope,
   * never on the status alone. Set for any server other than ours: in front
   * of a server somebody else runs, a bare 401, 403 or 404 is as likely to be
   * a reverse proxy's sign-in page or a link pasted with the wrong path, and
   * a halt there makes the watchdog delete a credential that still works.
   */
  requireErrorEnvelope?: boolean;
}

/**
 * The reconnect delay for attempt n: min(1000 * 2^n, 30000) ms with full
 * jitter. Full jitter, rather than a fixed delay, because every browser that
 * lost the same server would otherwise come back in the same millisecond.
 *
 * A draw can be 0, which is fine: setTimeout still yields, so a zero delay is
 * a fast retry rather than a spin, and the cap climbs on the next attempt.
 */
export function backoffDelay(attempt: number, random: () => number): number {
  const capped = Math.min(BACKOFF_BASE_MS * 2 ** Math.max(0, attempt), BACKOFF_CAP_MS);
  return Math.floor(random() * capped);
}

/** What the transport learned from a response it could not stream. */
interface RefusalOutcome {
  halt?: HaltReason;
  message: string;
}

async function classifyRefusal(
  response: Response,
  requireErrorEnvelope: boolean,
): Promise<RefusalOutcome> {
  let code = "";
  let message = `${response.status} ${response.statusText}`.trim();
  try {
    const body = (await response.json()) as { error?: { code?: string; message?: string } };
    if (body && typeof body === "object" && body.error) {
      code = typeof body.error.code === "string" ? body.error.code : "";
      if (typeof body.error.message === "string" && body.error.message !== "") {
        message = body.error.message;
      }
    }
  } catch {
    // A refusal with no JSON body is still a refusal. The status decides.
  }

  // The code is preferred over the status, because the protocol says a client
  // branches on the code and never on the message, and a proxy can produce a
  // 403 of its own that means something else entirely.
  switch (code) {
    case "revoked":
      return { halt: "revoked", message };
    case "no_browser":
      return { halt: "noBrowser", message };
    case "bad_credential":
    case "no_credential":
      return { halt: "credentialRejected", message };
    case "stopped":
      return { halt: "stopped", message };
    default:
      break;
  }
  if (requireErrorEnvelope) {
    // No envelope, or a code that names none of the halts above: transient,
    // retried with backoff like a 503.
    return { message };
  }
  switch (response.status) {
    case 401:
      return { halt: "credentialRejected", message };
    case 403:
      return { halt: "revoked", message };
    case 404:
      return { halt: "noBrowser", message };
    default:
      // 429, 500, 502, 503 and anything else: retry with backoff. The server
      // being restarted or Redis being down is not a reason to stay down.
      return { message };
  }
}

export class StreamClient {
  private state: StreamState = "idle";
  /** When `state` was entered. The watchdog reads it to spot a stuck state. */
  private stateSince = 0;
  /** When the backoff retry is due, 0 when none is scheduled. */
  private retryDueAt = 0;
  private halt: HaltReason | undefined;
  private running = false;
  private attempt = 0;
  private controller: AbortController | undefined;
  private deadTimer: number | undefined;
  private resetTimer: number | undefined;
  private backoffSignal: AbortController | undefined;
  private readonly parser = new SSEParser();
  private loop: Promise<void> | undefined;
  private lastFrameAt = 0;

  constructor(
    private readonly config: StreamConfig,
    private readonly callbacks: StreamCallbacks,
    private readonly deps: StreamDeps,
  ) {}

  /** When the current state was entered, for the watchdog's staleness check. */
  stateEnteredAt(): number {
    return this.stateSince;
  }

  /** When the backoff retry is due, 0 when none is scheduled. */
  retryDue(): number {
    return this.retryDueAt;
  }

  currentState(): StreamState {
    return this.state;
  }

  haltReason(): HaltReason | undefined {
    return this.halt;
  }

  /** The last id line seen, which a caller persists so a reconnect can send it. */
  lastEventId(): string {
    return this.parser.lastEventId() || (this.config.lastEventId ?? "");
  }

  /** When the last frame of any kind arrived, for the watchdog to look at. */
  lastFrameTime(): number {
    return this.lastFrameAt;
  }

  /** Starts the connect loop. Calling it twice is a no-op. */
  start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    this.halt = undefined;
    this.loop = this.run().catch((err: unknown) => {
      log.error("the connect loop threw, which it must never do", err);
      this.setState("idle");
      this.running = false;
    });
  }

  /**
   * Stops reading and does not reconnect. This is the local half of the kill
   * switch: it aborts the reader rather than telling the server to stop
   * sending, because the case where a human most wants to stop an agent
   * includes the case where the network is the problem.
   */
  stop(reason: HaltReason): void {
    this.halt = reason;
    this.running = false;
    this.abortInFlight();
    this.setState("halted", reason);
  }

  /** Clears a halt and starts again. The popup's Resume button lands here. */
  resume(): void {
    this.halt = undefined;
    this.attempt = 0;
    this.parser.reset();
    if (!this.running) {
      this.start();
    }
  }

  /** Drops the current connection and reconnects immediately, no backoff. */
  reconnectNow(): void {
    this.attempt = 0;
    this.abortInFlight();
  }

  /** Waits for the loop to finish, for tests and for a clean teardown. */
  async finished(): Promise<void> {
    await this.loop;
  }

  private abortInFlight(): void {
    this.controller?.abort();
    this.backoffSignal?.abort();
    this.clearDeadTimer();
    this.clearResetTimer();
  }

  private setState(state: StreamState, halt?: HaltReason): void {
    if (this.state === state) {
      return;
    }
    this.state = state;
    this.stateSince = this.deps.clock.now();
    if (state !== "backoff") {
      this.retryDueAt = 0;
    }
    this.callbacks.onStateChange(state, halt);
  }

  private async run(): Promise<void> {
    while (this.running && this.halt === undefined) {
      try {
        await this.readOnce();
      } catch (err) {
        if (this.halt !== undefined || !this.running) {
          break;
        }
        log.warn("the stream ended", err);
      }
      if (!this.running || this.halt !== undefined) {
        break;
      }
      const wait = backoffDelay(this.attempt, this.deps.random);
      this.attempt += 1;
      this.setState("backoff");
      // Recorded AFTER setState, which clears it for any other state. The
      // watchdog forces a reconnect once this is past, because the sleep
      // below rides a timer a suspended worker can sail straight past.
      this.retryDueAt = this.deps.clock.now() + wait;
      log.info(`reconnecting in ${wait} ms, attempt ${this.attempt}`);
      this.backoffSignal = new AbortController();
      await sleep(this.deps.clock, wait, this.backoffSignal.signal);
      this.backoffSignal = undefined;
    }
    if (this.halt !== undefined) {
      this.setState("halted", this.halt);
    } else if (!this.running) {
      this.setState("idle");
    }
  }

  private async readOnce(): Promise<void> {
    this.setState("connecting");
    this.parser.reset();
    const controller = new AbortController();
    this.controller = controller;

    const headers: Record<string, string> = {
      Accept: "text/event-stream",
      [HEADER_BROWSER_ID]: this.config.credential.browserId,
      [HEADER_BROWSER_KEY]: this.config.credential.browserKey,
      [HEADER_EXTENSION_VERSION]: this.config.extensionVersion,
    };
    const lastId = this.lastEventId();
    if (lastId !== "") {
      headers[HEADER_LAST_EVENT_ID] = lastId;
    }

    const response = await this.deps.fetchImpl(this.config.url, {
      method: "GET",
      headers,
      signal: controller.signal,
      // No cache anywhere in the path. A cached event stream is a stream that
      // never delivers a frame.
      cache: "no-store",
      credentials: "omit",
    });

    if (!response.ok) {
      const outcome = await classifyRefusal(response, this.config.requireErrorEnvelope ?? false);
      if (outcome.halt) {
        log.error(`the server refused the stream: ${outcome.message}`);
        this.halt = outcome.halt;
        this.running = false;
        return;
      }
      throw new Error(`the server answered ${response.status}: ${outcome.message}`);
    }

    if (!response.body) {
      throw new Error("the response carried no body, so there is nothing to read");
    }

    this.armResetTimer();
    this.armDeadTimer();
    this.setState("open");
    log.info("stream open");

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        // Survival mechanism 2, first thing, before any parsing. Received
        // bytes do not reset Chrome's idle-kill timer; this call does. It
        // fires per chunk rather than per frame so that a large frame
        // arriving in pieces keeps the worker alive while it arrives.
        this.deps.touchAlive();

        const text = decoder.decode(value, { stream: true });
        for (const raw of this.parser.push(text)) {
          this.lastFrameAt = this.deps.clock.now();
          this.armDeadTimer();
          this.handle(parseFrame(raw));
          if (this.halt !== undefined) {
            controller.abort();
            return;
          }
        }
      }
    } finally {
      this.clearDeadTimer();
      this.clearResetTimer();
      this.controller = undefined;
      try {
        reader.releaseLock();
      } catch {
        // Releasing a lock on an aborted reader can throw and means nothing.
      }
    }
  }

  private handle(outcome: FrameOutcome): void {
    if (outcome.kind === "frame") {
      const frame = outcome.frame;
      if (frame.event === "control") {
        // Control frames are handled the moment they are parsed, even while
        // the action queue is stuck. That is the whole point of the frame,
        // and the two ops below have to reach the transport itself.
        if (frame.data.op === "stop") {
          this.halt = "stopped";
          this.running = false;
        } else if (frame.data.op === "superseded") {
          // Two live streams for one browserId would double-deliver every
          // action, so the older one closes and stays closed.
          this.halt = "superseded";
          this.running = false;
        } else if (frame.data.op === "revoked") {
          // The credential this stream runs on is dead. Reconnecting would
          // be refused anyway, and staying open would go on driving the
          // human's tabs after they pressed Revoke.
          this.halt = "revoked";
          this.running = false;
        }
      }
      this.callbacks.onFrame(frame);
      return;
    }

    if (outcome.kind === "mismatch") {
      log.error(
        `the server sent protocol v${outcome.version} and this build speaks v1, so the stream stops rather than guessing at the payload`,
      );
      this.halt = "protocolMismatch";
      this.running = false;
    } else {
      log.warn(`dropped a frame: ${describe(outcome)}`);
    }
    this.callbacks.onDropped(outcome);
  }

  private armDeadTimer(): void {
    this.clearDeadTimer();
    // Three missed heartbeats, not one: a laptop that suspends for a few
    // seconds is normal and must not cost a reconnect. A half-open TCP
    // connection looks perfectly healthy for minutes, which is why this
    // timer exists at all rather than trusting the socket.
    this.deadTimer = this.deps.clock.setTimeout(() => {
      log.warn(`no frame for ${STREAM_DEAD_MS} ms, treating the stream as dead`);
      this.controller?.abort();
    }, STREAM_DEAD_MS);
  }

  private clearDeadTimer(): void {
    if (this.deadTimer !== undefined) {
      this.deps.clock.clearTimeout(this.deadTimer);
      this.deadTimer = undefined;
    }
  }

  private armResetTimer(): void {
    this.clearResetTimer();
    // The backoff resets on a stream that stayed open, not on one that merely
    // connected. A server that accepts and immediately closes would otherwise
    // be retried every second forever.
    this.resetTimer = this.deps.clock.setTimeout(() => {
      this.attempt = 0;
    }, RECONNECT_RESET_MS);
  }

  private clearResetTimer(): void {
    if (this.resetTimer !== undefined) {
      this.deps.clock.clearTimeout(this.resetTimer);
      this.resetTimer = undefined;
    }
  }
}

function describe(outcome: Exclude<FrameOutcome, { kind: "frame" }>): string {
  switch (outcome.kind) {
    case "ignored":
      return outcome.reason;
    case "mismatch":
      return `protocol version ${outcome.version}`;
    case "unsupportedAction":
      return `action ${outcome.actionId} asked for ${outcome.type}, which this build cannot run`;
  }
}
