// Enrolment: how this Chrome gets a credential, and how it gets one again
// after somebody clears the extension's storage.
//
// The shape is fixed by section 15 of the protocol. The extension opens the
// enrolment page for itself, the page signs the human in through Authentik,
// the server mints the credential under that identity, and the PAGE hands it
// back over chrome.runtime.sendMessage. The extension never asserts who it
// belongs to: identity flows from the authenticated side, so no
// unauthenticated route can mint a credential.
//
// Two checks make that handoff safe and both are load-bearing.
//
//   The sender's origin must be exactly our server's origin. A page on any
//   other origin cannot even reach this extension, because
//   externally_connectable lists one match, but the check is here as well
//   rather than trusting the manifest alone.
//
//   The nonce must be the one this extension generated and has not used. It
//   is what stops a second enrolment tab, or a page reloaded from history,
//   from injecting a credential this extension did not ask for.

import {
  DEFAULT_SERVER_URL,
  ENROLMENT_ORIGIN,
  ENROL_DEBOUNCE_MS,
  NONCE_TTL_MS,
  PAIRING_WINDOW_MS,
  STORAGE_KEYS,
  enrolmentUrl,
} from "./config.js";
import { loadCredential, saveCredential, type StoredCredential } from "./credentials.js";
import { logger } from "./log.js";
import { readKey, removeKey, writeKey } from "./storage.js";

const log = logger("enrol");

/** What the enrolment page sends after POST /v1/enrol succeeds. */
interface EnrolledMessage {
  type: "browser-bridge/enrolled";
  nonce: string;
  browserId: string;
  browserKey: string;
  expiresAt: number;
  isDefault?: boolean;
}

/** What the pair page sends after POST /v1/pair/redeem succeeds. */
interface PairedMessage {
  type: "browser-bridge/paired";
  browserId: string;
  browserKey: string;
  owner: string;
  expiresAt: number;
}

export interface HandoffReply {
  ok: boolean;
  reason?: string;
}

/** 32 random bytes, base64url, unpadded. */
export function newNonce(randomBytes: (size: number) => Uint8Array = defaultRandomBytes): string {
  const bytes = randomBytes(32);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function defaultRandomBytes(size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  crypto.getRandomValues(bytes);
  return bytes;
}

/**
 * Compares two secrets without giving away where they first differ. The
 * nonce is short-lived and single use, so a timing oracle on it is a small
 * thing, but a comparison that early-exits is a habit worth not having.
 */
export function secretsMatch(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/** The origin a sender must have, taken from origin or, failing that, url. */
export function senderOrigin(sender: chrome.runtime.MessageSender): string | undefined {
  if (typeof sender.origin === "string" && sender.origin !== "") {
    return sender.origin;
  }
  if (typeof sender.url === "string" && sender.url !== "") {
    try {
      return new URL(sender.url).origin;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export interface EnrolDeps {
  now(): number;
  /** Opens the enrolment page. Separated so a test does not need chrome.tabs. */
  openTab(url: string): Promise<void>;
  extensionId(): string;
  baseUrl(): Promise<string>;
  randomBytes?: (size: number) => Uint8Array;
}

export const chromeEnrolDeps: Omit<EnrolDeps, "baseUrl"> = {
  now: () => Date.now(),
  openTab: async (url) => {
    await chrome.tabs.create({ url, active: true });
  },
  extensionId: () => chrome.runtime.id,
};

/**
 * Opens the enrolment page when this Chrome has no credential.
 *
 * Call it from exactly two places: onInstalled with reason "install", and
 * the popup's Connect button. Nothing else may open a tab. It used to run on
 * every worker activation too, behind a ten minute reopen window, so an
 * unlinked browser gained a tab six times an hour indefinitely. With both
 * remaining callers deliberate, that window could only ever swallow a
 * person's second click, so it is gone.
 *
 * The short debounce stays: install and a fast Connect click can land
 * together, and a second tab's nonce would invalidate the first tab's.
 */
export async function ensureEnrolment(deps: EnrolDeps): Promise<boolean> {
  const existing = await loadCredential();
  if (existing) {
    return false;
  }
  const now = deps.now();
  const lastOpened = (await readKey<number>(STORAGE_KEYS.enrolOpenedAt)) ?? 0;
  if (now - lastOpened < ENROL_DEBOUNCE_MS) {
    log.debug("an enrolment page was opened moments ago, not opening a second");
    return false;
  }

  // Reuse a nonce that is still live rather than minting a second one, so
  // reopening the page does not break the tab that is already open.
  const held = await readKey<{ nonce: string; at: number }>(STORAGE_KEYS.nonce);
  const nonce =
    held && typeof held.nonce === "string" && now - held.at < NONCE_TTL_MS
      ? held.nonce
      : newNonce(deps.randomBytes ?? defaultRandomBytes);
  await writeKey(STORAGE_KEYS.nonce, { nonce, at: held?.nonce === nonce ? held.at : now });
  await writeKey(STORAGE_KEYS.enrolOpenedAt, now);

  const url = enrolmentUrl(await deps.baseUrl(), deps.extensionId(), nonce);
  log.info("opening the enrolment page");
  try {
    await deps.openTab(url);
  } catch (err) {
    log.error("could not open the enrolment page", err);
    return false;
  }
  return true;
}

/**
 * Opens a window in which the external /pair page may replace a held
 * credential. Nothing in the extension calls it since 0.2.0: pairing from
 * connect.html redeems the code itself and needs no window, and holding one
 * open let the /pair page overwrite the credential for ten minutes after.
 */
export async function beginPairing(now: number): Promise<void> {
  await writeKey(STORAGE_KEYS.pairingUntil, now + PAIRING_WINDOW_MS);
}

function isEnrolled(message: unknown): message is EnrolledMessage {
  if (typeof message !== "object" || message === null) {
    return false;
  }
  const bag = message as Record<string, unknown>;
  return (
    bag["type"] === "browser-bridge/enrolled" &&
    typeof bag["nonce"] === "string" &&
    typeof bag["browserId"] === "string" &&
    typeof bag["browserKey"] === "string"
  );
}

function isPaired(message: unknown): message is PairedMessage {
  if (typeof message !== "object" || message === null) {
    return false;
  }
  const bag = message as Record<string, unknown>;
  return (
    bag["type"] === "browser-bridge/paired" &&
    typeof bag["browserId"] === "string" &&
    typeof bag["browserKey"] === "string"
  );
}

/**
 * Handles one externally-connectable message. Returns the reply the page
 * reads, which is what turns the page's status line green or red.
 *
 * The caller wires this to chrome.runtime.onMessageExternal and calls
 * onCredential after a successful handoff, so the spine can connect at once
 * rather than waiting for the next alarm.
 */
export async function handleHandoff(
  message: unknown,
  sender: chrome.runtime.MessageSender,
  deps: { now(): number; onCredential(credential: StoredCredential): Promise<void> },
): Promise<HandoffReply> {
  const origin = senderOrigin(sender);
  if (origin !== ENROLMENT_ORIGIN) {
    log.warn(`refused a handoff from ${origin ?? "an unknown origin"}`);
    return { ok: false, reason: "this extension only accepts a credential from its own server" };
  }

  const now = deps.now();

  if (isEnrolled(message)) {
    const stored = await readKey<{ nonce: string; at: number }>(STORAGE_KEYS.nonce);
    if (stored && now - stored.at > NONCE_TTL_MS) {
      await removeKey(STORAGE_KEYS.nonce);
      log.warn("refused a handoff whose nonce had expired");
      return { ok: false, reason: "the nonce expired, open the enrolment page again" };
    }
    if (!stored || !secretsMatch(stored.nonce, message.nonce)) {
      log.warn("refused a handoff whose nonce did not match the one we generated");
      return {
        ok: false,
        reason: "the nonce did not match, so the extension did not ask for this credential",
      };
    }
    // Single use. A second page holding the same nonce gets nothing.
    await removeKey(STORAGE_KEYS.nonce);

    const credential: StoredCredential = {
      browserId: message.browserId,
      browserKey: message.browserKey,
      expiresAt: typeof message.expiresAt === "number" ? message.expiresAt : 0,
      storedAt: now,
      // The sender origin is ours, checked above, so the credential is ours.
      server: DEFAULT_SERVER_URL,
    };
    if (message.isDefault !== undefined) {
      credential.isDefault = message.isDefault;
    }
    if (!(await saveCredential(credential))) {
      return { ok: false, reason: "the extension could not store the credential" };
    }
    await deps.onCredential(credential);
    return { ok: true };
  }

  if (isPaired(message)) {
    // The pair page is the fallback path and carries no nonce, because the
    // handshake started at a shell rather than in this extension. It is
    // accepted only when this Chrome has nothing to lose: either it holds no
    // credential, or a human opened a pairing window from the popup.
    const existing = await loadCredential();
    const pairingUntil = (await readKey<number>(STORAGE_KEYS.pairingUntil)) ?? 0;
    if (existing && now >= pairingUntil) {
      log.warn("refused a pair handoff: this browser is already enrolled");
      return {
        ok: false,
        reason: "this browser is already enrolled, start pairing from the extension popup first",
      };
    }
    await removeKey(STORAGE_KEYS.pairingUntil);

    const credential: StoredCredential = {
      browserId: message.browserId,
      browserKey: message.browserKey,
      owner: message.owner,
      expiresAt: typeof message.expiresAt === "number" ? message.expiresAt : 0,
      storedAt: now,
      server: DEFAULT_SERVER_URL,
    };
    if (!(await saveCredential(credential))) {
      return { ok: false, reason: "the extension could not store the credential" };
    }
    await deps.onCredential(credential);
    return { ok: true };
  }

  return { ok: false, reason: "unrecognised message" };
}
