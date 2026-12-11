// The browser credential: one browserId and one browserKey, minted once by
// the server and never returned again.
//
// It lives in chrome.storage.local, which is the only store that survives a
// service-worker death. Nothing else in the extension reads the raw key, and
// it never goes into a URL, a log line or an activity entry.

import { STORAGE_KEYS } from "./config.js";
import { logger } from "./log.js";
import { readKey, removeKey, writeKey } from "./storage.js";
import type { StreamCredential } from "./stream.js";

const log = logger("credentials");

export interface StoredCredential {
  browserId: string;
  browserKey: string;
  /** The Authentik username the enrolment belongs to, when the server said. */
  owner?: string;
  /** Enrolment expiry, 30 days out, refreshed by the server on every reconnect. */
  expiresAt: number;
  storedAt: number;
  /** Whether the server marked this browser the user's default at enrolment. */
  isDefault?: boolean;
  /**
   * The base URL of the server that minted this credential, path kept, no
   * trailing slash. Absent on every credential stored before 0.2.0 learned
   * other servers, and absent means ours: see resolveBaseUrl.
   */
  server?: string;
}

export async function loadCredential(): Promise<StoredCredential | undefined> {
  const stored = await readKey<StoredCredential>(STORAGE_KEYS.credential);
  if (!stored || typeof stored.browserId !== "string" || typeof stored.browserKey !== "string") {
    return undefined;
  }
  if (stored.browserId === "" || stored.browserKey === "") {
    return undefined;
  }
  if (stored.server !== undefined && (typeof stored.server !== "string" || stored.server === "")) {
    // A key is only good at the server that minted it, and this one does not
    // say which. Sending it to ours would leak it to a server that never
    // issued it.
    log.warn("the stored credential names an unreadable server, ignoring it");
    return undefined;
  }
  return stored;
}

export async function saveCredential(credential: StoredCredential): Promise<boolean> {
  const ok = await writeKey(STORAGE_KEYS.credential, credential);
  if (ok) {
    log.info(`enrolled as ${credential.browserId}`);
  }
  return ok;
}

/**
 * Forgets the credential. Called when the server says the enrolment is
 * revoked or the key no longer matches, so the next activation opens the
 * enrolment page rather than retrying a credential that can never work.
 */
export async function clearCredential(): Promise<void> {
  await removeKey(STORAGE_KEYS.credential);
  log.warn("the stored credential was cleared");
}

export function asStreamCredential(stored: StoredCredential): StreamCredential {
  return { browserId: stored.browserId, browserKey: stored.browserKey };
}
