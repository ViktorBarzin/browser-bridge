// Names and numbers the extension owns: where the server is, what the
// storage keys are called, what the alarms are called. Kept in one file so a
// key rename is one edit and so nothing invents a key inline.

import { PROTOCOL_VERSION, ROUTE_PREFIX } from "./protocol.js";

/**
 * Our server, and the one every credential stored without a server of its
 * own belongs to. Overridable at runtime through the STORAGE_KEYS.server key,
 * for development against a local build; nothing in the shipped extension
 * writes the override. See resolveBaseUrl for the order.
 */
export const DEFAULT_SERVER_URL = "https://browser-bridge.viktorbarzin.me";

/**
 * The id the key pinned in manifest.json produces: our self-signed CRX, the
 * managed-policy install and an unpacked development load. Only this copy
 * opens our Authentik-gated /enrol page on a first install. The Chrome Web
 * Store copy (ieemnanbkklejolafdipiagoldakinkb) and any fork open the local
 * pairing page instead, because their users have no account on our server.
 */
export const SIGNED_EXTENSION_ID = "hleocpbgnegeofflmfijfanenkmcndai";

/** The extension page where a person pastes a pairing link. */
export const PAIR_PAGE = "connect.html";

/**
 * The server this extension talks to: the one stored with the credential,
 * else the development override, else ours. A credential stored before
 * servers were per credential has none, so it stays on ours.
 */
export function resolveBaseUrl(credentialServer: string | undefined, override: string | undefined): string {
  if (credentialServer !== undefined && credentialServer !== "") {
    return credentialServer;
  }
  if (override !== undefined && override !== "") {
    return override;
  }
  return DEFAULT_SERVER_URL;
}

/**
 * The origin allowed to hand this extension a credential. It is checked
 * against sender.origin on every externally-connectable message, exactly, and
 * it must stay in step with externally_connectable.matches in manifest.json.
 */
export const ENROLMENT_ORIGIN = "https://browser-bridge.viktorbarzin.me";

/** chrome.storage.local keys. Every one is prefixed so a clash is visible. */
export const STORAGE_KEYS = {
  /**
   * The keepalive probe, read on every received SSE chunk. Its VALUE is never
   * used and it is never written. Reading it is an extension API call, and an
   * extension API call is the only thing that resets Chrome's idle-kill
   * timer. See survival mechanism 2.
   */
  alive: "bb-alive",
  /** The browser credential: browserId, browserKey, owner, expiresAt, server. */
  credential: "bb-credential",
  /** The enrolment nonce, written before the enrolment page is opened. */
  nonce: "bb-nonce",
  /** The kill-switch state: stopped, epoch, at. */
  stop: "bb-stop",
  /** The action ledger, which is what stops a resent frame running twice. */
  actions: "bb-actions",
  /** The activity ring buffer the popup renders with no network call. */
  activity: "bb-activity",
  /** The next activity seq, monotonic per browser across worker restarts. */
  activitySeq: "bb-activity-seq",
  /** The settings version last applied, so a replayed settings frame is a no-op. */
  settings: "bb-settings",
  /** The last SSE id line seen, sent back as Last-Event-ID on reconnect. */
  lastEventId: "bb-last-event-id",
  /** A development override for the server base URL. */
  server: "bb-server",
  /** When the enrolment page was last opened, so a failing enrol cannot spam tabs. */
  enrolOpenedAt: "bb-enrol-opened-at",
  /** Accepts a /pair page handoff over a held credential while set, see enrol.ts. */
  pairingUntil: "bb-pairing-until",
  /** The tab handle map, section 11.1. */
  tabs: "bb-tabs",
  /** Which Chrome tab group each agent session's created tabs live in. */
  groups: "bb-groups",
  /** The tab each agent session last acted on, used when an action names none. */
  sessionTabs: "bb-session-tabs",
} as const;

/** chrome.alarms names. */
export const ALARMS = {
  /**
   * Survival mechanism 3. Fires every 30 s, the shortest repeating period
   * Chrome grants, and reconnects if the worker was killed. Nothing else
   * wakes a worker that has already died.
   */
  wake: "bb-wake",
} as const;

/** The keepalive alarm period, in minutes, because chrome.alarms counts minutes. */
export const WAKE_ALARM_PERIOD_MINUTES = 0.5;

/**
 * The shortest gap between two enrolment tabs, which even an explicit
 * "open it again" respects. Activation and chrome.runtime.onInstalled both
 * reach for the enrolment page on a fresh install and they race, so without
 * this the human gets two tabs and the second one's nonce invalidates the
 * first one's. Measured in a real Chromium: both tabs, 6 ms apart.
 */
export const ENROL_DEBOUNCE_MS = 30 * 1000;

/** How long a minted nonce stays usable, and therefore reusable. */
export const NONCE_TTL_MS = 10 * 60 * 1000;

/** How long a popup-initiated pairing window stays open for a redeem message. */
export const PAIRING_WINDOW_MS = 10 * 60 * 1000;

/** The activity ring buffer the popup reads. 200 entries, oldest dropped. */
export const ACTIVITY_RING_SIZE = 200;

/** At most this many entries in one POST /v1/activity. */
export const MAX_ACTIVITY_BATCH = 50;

/** The action ledger is capped, oldest cutoff first, so storage stays bounded. */
export const LEDGER_MAX_ENTRIES = 256;

/** Routes, built from a base URL. */
export function routes(baseUrl: string) {
  const base = baseUrl.replace(/\/+$/, "") + ROUTE_PREFIX;
  return {
    stream: `${base}/stream`,
    results: `${base}/results`,
    blobs: `${base}/blobs`,
    activity: `${base}/activity`,
    queueState: `${base}/queue-state`,
    pairRedeem: `${base}/pair/redeem`,
    controlStop: `${base}/control/stop`,
  };
}

/** The enrolment page, which the extension opens for itself on install. */
export function enrolmentUrl(baseUrl: string, extensionId: string, nonce: string): string {
  const url = new URL("/enrol", baseUrl.replace(/\/+$/, ""));
  url.searchParams.set("ext", extensionId);
  url.searchParams.set("nonce", nonce);
  return url.toString();
}

/** The version this build reports, read from the manifest so the two agree. */
export function extensionVersion(): string {
  try {
    return chrome.runtime.getManifest().version;
  } catch {
    return "0.0.0";
  }
}

export { PROTOCOL_VERSION };
