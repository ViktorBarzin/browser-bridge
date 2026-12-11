// Survival mechanisms 3 and 4, and the local half of mechanism 2.
//
// The one fact behind all of them: Chrome idle-kills an MV3 service worker
// roughly 30 seconds after the last chrome.* API call, and RECEIVED NETWORK
// BYTES DO NOT RESET THAT TIMER. A worker holding an open stream with a
// heartbeat arriving every 15 seconds still dies, because reading bytes off a
// socket is not an extension API call.
//
// So there are two clocks to beat and they need different answers.
//
//   While the stream has traffic, storage.touchAlive() on every chunk is the
//   API call that keeps the worker alive. That lives in stream.ts because it
//   has to sit in the read loop.
//
//   While the stream is quiet, or the worker is already dead, nothing in this
//   extension is running to make any call at all. That is what the alarm is
//   for: Chrome starts the worker to deliver it.
//
// The alarm is a recovery mechanism and not a guarantee. Alarms are delivered
// TO the worker, so a dead worker is started in order to receive its own
// keepalive, and on a heavily idle browser that start can be slow. A worker
// has been seen staying dead for about 27 minutes. The server
// therefore has to treat an absent liveness key as a sleeping laptop rather
// than an error, which is exactly what the 90 second TTL on bb:live does.

import { ALARMS, WAKE_ALARM_PERIOD_MINUTES } from "./config.js";
import { logger } from "./log.js";
import { touchAlive } from "./storage.js";
import { LIVENESS_REFRESH_MS } from "./protocol.js";
import type { Clock } from "./clock.js";

const log = logger("keepalive");

/**
 * Survival mechanism 3. Creates the repeating wake alarm.
 *
 * 30 seconds is the shortest repeating period Chrome grants, expressed here
 * in minutes because chrome.alarms counts minutes. Chrome has moved this
 * floor before; if a release clamps it to 60 seconds this mechanism slows
 * down and the liveness TTL has to grow with it.
 *
 * chrome.alarms.create with the same name replaces the existing alarm, so
 * calling this on every activation is idempotent and also repairs an alarm
 * that was somehow cleared.
 */
export async function installWakeAlarm(): Promise<void> {
  try {
    await chrome.alarms.create(ALARMS.wake, {
      periodInMinutes: WAKE_ALARM_PERIOD_MINUTES,
      delayInMinutes: WAKE_ALARM_PERIOD_MINUTES,
    });
  } catch (err) {
    log.error("could not create the wake alarm, this worker will not recover from an idle kill", err);
  }
}

export async function clearWakeAlarm(): Promise<void> {
  try {
    await chrome.alarms.clear(ALARMS.wake);
  } catch (err) {
    log.warn("could not clear the wake alarm", err);
  }
}

/**
 * Survival mechanism 4, the extension's half.
 *
 * The liveness key itself is written server-side, refreshed every 30 seconds
 * for as long as the stream is open, and it is the only thing the CLI's
 * "is a browser connected" answer reads. Nothing here writes it.
 *
 * What runs here is the local tick, which the spine drives at the queue-state
 * cadence of 10 seconds rather than at 30. It makes one storage call, which is
 * what stops Chrome killing a worker whose stream is quiet between
 * heartbeats, and it reports queue state so the dashboard can show depth. The
 * two jobs share one timer on purpose: a second timer would be a second thing
 * to forget to stop, and the extra storage reads cost microseconds.
 */
export class LivenessTicker {
  private handle: number | undefined;
  private running = false;

  constructor(
    private readonly clock: Clock,
    private readonly tick: () => Promise<void> | void,
    private readonly periodMs: number = LIVENESS_REFRESH_MS,
  ) {}

  start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    this.schedule();
  }

  stop(): void {
    this.running = false;
    if (this.handle !== undefined) {
      this.clock.clearTimeout(this.handle);
      this.handle = undefined;
    }
  }

  isRunning(): boolean {
    return this.running;
  }

  private schedule(): void {
    this.handle = this.clock.setTimeout(() => {
      this.handle = undefined;
      if (!this.running) {
        return;
      }
      // touchAlive first and unconditionally. Whatever else the tick does
      // may fail, and the one thing that must happen on this timer is an
      // extension API call.
      void touchAlive();
      void Promise.resolve(this.tick()).catch((err: unknown) => {
        log.warn("the liveness tick failed", err);
      });
      if (this.running) {
        this.schedule();
      }
    }, this.periodMs);
  }
}
