// chrome.storage.local, wrapped.
//
// Two jobs. One is typed reads and writes, so no caller does its own
// JSON.parse on an unknown. The other is survival mechanism 2: touchAlive()
// is a read whose VALUE nobody wants, fired on every received SSE chunk
// because Chrome idle-kills a service worker roughly 30 seconds after the
// last chrome.* API call and received network bytes are not an API call. It
// looks like a pointless read. Deleting it kills the worker mid-stream.

import { STORAGE_KEYS } from "./config.js";
import { logger } from "./log.js";

const log = logger("storage");

/**
 * Survival mechanism 2. An extension API call, fired on every received SSE
 * chunk, whose only purpose is to be an extension API call.
 *
 * Chrome's idle timer is reset by chrome.* calls and by nothing else. A
 * worker holding an open stream with bytes arriving every second still dies
 * about 30 seconds in, because reading bytes off a socket is not an API call.
 * This read is what keeps the worker alive while the stream is busy, and the
 * 30 s wake alarm is what recovers it when the stream is idle.
 *
 * It never throws. A keepalive that can take the stream down is worse than no
 * keepalive.
 */
export async function touchAlive(): Promise<void> {
  try {
    await chrome.storage.local.get(STORAGE_KEYS.alive);
  } catch (err) {
    log.debug("the keepalive read failed, the worker may be shutting down", err);
  }
}

/** Reads one key, or undefined when it is absent or unreadable. */
export async function readKey<T>(key: string): Promise<T | undefined> {
  try {
    const bag = await chrome.storage.local.get(key);
    const value = bag[key];
    return value === undefined || value === null ? undefined : (value as T);
  } catch (err) {
    log.warn(`reading ${key} failed`, err);
    return undefined;
  }
}

/** Writes one key. Returns false when the write failed. */
export async function writeKey(key: string, value: unknown): Promise<boolean> {
  try {
    await chrome.storage.local.set({ [key]: value });
    return true;
  } catch (err) {
    log.warn(`writing ${key} failed`, err);
    return false;
  }
}

/** Removes one key. */
export async function removeKey(key: string): Promise<void> {
  try {
    await chrome.storage.local.remove(key);
  } catch (err) {
    log.warn(`removing ${key} failed`, err);
  }
}

/** Reads several keys in one call, which is one API call rather than n. */
export async function readKeys(keys: readonly string[]): Promise<Record<string, unknown>> {
  try {
    return await chrome.storage.local.get([...keys]);
  } catch (err) {
    log.warn("a multi-key read failed", err);
    return {};
  }
}
