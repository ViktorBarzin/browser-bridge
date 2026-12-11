// The survival kit's own tests: the wake alarm, the liveness tick, and the
// navigation listeners that must not be a wake source.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ALARMS, STORAGE_KEYS, WAKE_ALARM_PERIOD_MINUTES } from "../src/config.js";
import { LivenessTicker, clearWakeAlarm, installWakeAlarm } from "../src/keepalive.js";
import { NavigationWatch } from "../src/navwatch.js";
import { touchAlive } from "../src/storage.js";
import { ManualClock, flush, installChrome, quiet, uninstallChrome, type FakeChrome } from "./harness.js";

let fake: FakeChrome;

beforeEach(() => {
  fake = installChrome();
  quiet();
});
afterEach(() => {
  uninstallChrome();
  vi.restoreAllMocks();
});

describe("survival mechanism 2, the keepalive read", () => {
  it("reads the keepalive key, which is the whole point of it", async () => {
    await touchAlive();
    expect(fake.storage.local.get).toHaveBeenCalledWith(STORAGE_KEYS.alive);
  });

  it("does not throw when storage is gone, because the stream must not die with it", async () => {
    fake.storage.local.get.mockRejectedValueOnce(new Error("storage is shutting down"));
    await expect(touchAlive()).resolves.toBeUndefined();
  });
});

describe("survival mechanism 3, the wake alarm", () => {
  it("creates a 30 second repeating alarm, the floor Chrome allows", async () => {
    await installWakeAlarm();
    expect(fake.alarms.create).toHaveBeenCalledWith(ALARMS.wake, {
      periodInMinutes: WAKE_ALARM_PERIOD_MINUTES,
      delayInMinutes: WAKE_ALARM_PERIOD_MINUTES,
    });
    expect(WAKE_ALARM_PERIOD_MINUTES * 60).toBe(30);
  });

  it("survives chrome refusing to create it", async () => {
    fake.alarms.create.mockRejectedValueOnce(new Error("no alarms for you"));
    await expect(installWakeAlarm()).resolves.toBeUndefined();
  });

  it("clears the alarm on request", async () => {
    await clearWakeAlarm();
    expect(fake.alarms.clear).toHaveBeenCalledWith(ALARMS.wake);
  });
});

describe("the liveness ticker", () => {
  it("fires the keepalive read on every tick, whatever the tick body does", async () => {
    const clock = new ManualClock();
    const ticker = new LivenessTicker(clock, () => Promise.reject(new Error("nope")), 10000);
    ticker.start();

    clock.advance(10000);
    await flush();
    expect(fake.storage.local.get).toHaveBeenCalledWith(STORAGE_KEYS.alive);

    const first = fake.storage.local.get.mock.calls.length;
    clock.advance(10000);
    await flush();
    expect(fake.storage.local.get.mock.calls.length).toBeGreaterThan(first);
    ticker.stop();
  });

  it("stops meaning stops, with no timer left behind", async () => {
    const clock = new ManualClock();
    let ticks = 0;
    const ticker = new LivenessTicker(clock, () => void (ticks += 1), 10000);
    ticker.start();
    clock.advance(10000);
    await flush();
    expect(ticks).toBe(1);

    ticker.stop();
    expect(clock.pending()).toBe(0);
    clock.advance(60000);
    await flush();
    expect(ticks).toBe(1);
  });

  it("starting twice does not run two timers", async () => {
    const clock = new ManualClock();
    let ticks = 0;
    const ticker = new LivenessTicker(clock, () => void (ticks += 1), 10000);
    ticker.start();
    ticker.start();
    clock.advance(10000);
    await flush();
    expect(ticks).toBe(1);
    ticker.stop();
  });
});

describe("survival mechanism 5, navigation listeners", () => {
  it("attaches nothing until something subscribes", () => {
    const watch = new NavigationWatch();
    expect(watch.isRegistered()).toBe(false);
    expect(fake.webNavigation.onCommitted.count()).toBe(0);
  });

  it("attaches on the first subscriber and detaches with the last", () => {
    const watch = new NavigationWatch();
    const off1 = watch.subscribe(() => undefined);
    expect(fake.webNavigation.onCommitted.count()).toBe(1);
    expect(fake.webNavigation.onCompleted.count()).toBe(1);
    expect(fake.webNavigation.onErrorOccurred.count()).toBe(1);

    const off2 = watch.subscribe(() => undefined);
    // Still one Chrome listener per event, however many subscribers there are.
    expect(fake.webNavigation.onCommitted.count()).toBe(1);

    off1();
    expect(watch.isRegistered()).toBe(true);
    off2();
    expect(watch.isRegistered()).toBe(false);
    expect(fake.webNavigation.onCommitted.count()).toBe(0);
  });

  it("delivers committed, completed and error events", () => {
    const watch = new NavigationWatch();
    const seen: string[] = [];
    watch.subscribe((event) => void seen.push(`${event.kind}:${event.url}`));

    fake.webNavigation.onCommitted.emit({ tabId: 1, frameId: 0, url: "https://a.example/" });
    fake.webNavigation.onCompleted.emit({ tabId: 1, frameId: 0, url: "https://a.example/" });
    fake.webNavigation.onErrorOccurred.emit({
      tabId: 1,
      frameId: 0,
      url: "https://b.example/",
      error: "net::ERR_FAILED",
    });

    expect(seen).toEqual([
      "committed:https://a.example/",
      "completed:https://a.example/",
      "error:https://b.example/",
    ]);
    watch.releaseAll();
  });

  it("keeps delivering to the others when one subscriber throws", () => {
    const watch = new NavigationWatch();
    const seen: string[] = [];
    watch.subscribe(() => {
      throw new Error("a bad subscriber");
    });
    watch.subscribe((event) => void seen.push(event.kind));

    expect(() =>
      fake.webNavigation.onCompleted.emit({ tabId: 1, frameId: 0, url: "https://a.example/" }),
    ).not.toThrow();
    expect(seen).toEqual(["completed"]);
    watch.releaseAll();
  });

  it("releaseAll drops every listener, which is what a stop needs", () => {
    const watch = new NavigationWatch();
    watch.subscribe(() => undefined);
    watch.subscribe(() => undefined);
    watch.releaseAll();
    expect(fake.webNavigation.onCommitted.count()).toBe(0);
    expect(fake.webNavigation.onCompleted.count()).toBe(0);
    expect(fake.webNavigation.onErrorOccurred.count()).toBe(0);
  });
});
