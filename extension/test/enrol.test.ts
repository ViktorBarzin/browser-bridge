// Enrolment, and the two checks that keep the handoff safe.
//
// The interesting cases are all refusals, because the happy path is one
// storage write and the value of this code is entirely in what it will not
// accept.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ENROL_DEBOUNCE_MS, NONCE_TTL_MS, STORAGE_KEYS } from "../src/config.js";
import { loadCredential } from "../src/credentials.js";
import {
  beginPairing,
  ensureEnrolment,
  handleHandoff,
  newNonce,
  secretsMatch,
  senderOrigin,
} from "../src/enrol.js";
import { installChrome, quiet, uninstallChrome, type FakeChrome } from "./harness.js";

const NOW = 1_700_000_000_000;
const ORIGIN = "https://browser-bridge.viktorbarzin.me";
const EXT_ID = "hleocpbgnegeofflmfijfanenkmcndai";

let fake: FakeChrome;
let opened: string[];

function deps(now = NOW) {
  return {
    now: () => now,
    openTab: async (url: string) => {
      opened.push(url);
    },
    extensionId: () => EXT_ID,
    baseUrl: async () => ORIGIN,
  };
}

function onCredential() {
  return { now: () => NOW, onCredential: async () => undefined };
}

beforeEach(() => {
  fake = installChrome();
  opened = [];
  quiet();
});
afterEach(() => {
  uninstallChrome();
  vi.restoreAllMocks();
});

describe("newNonce", () => {
  it("is 32 bytes of base64url with no padding", () => {
    // 32 bytes is 43 base64 characters, the last of which carries only four
    // of the six bits, which is why it is not another underscore.
    const nonce = newNonce((size) => new Uint8Array(size).fill(0xff));
    expect(nonce).toBe(`${"_".repeat(42)}8`);
    expect(nonce).toHaveLength(43);
    expect(nonce).not.toContain("=");
    expect(nonce).not.toContain("+");
    expect(nonce).not.toContain("/");
  });

  it("differs every time, using the platform's randomness", () => {
    const seen = new Set([newNonce(), newNonce(), newNonce()]);
    expect(seen.size).toBe(3);
  });
});

describe("secretsMatch", () => {
  it("matches equal strings and nothing else", () => {
    expect(secretsMatch("abc", "abc")).toBe(true);
    expect(secretsMatch("abc", "abd")).toBe(false);
    expect(secretsMatch("abc", "abcd")).toBe(false);
    expect(secretsMatch("", "")).toBe(false);
  });
});

describe("senderOrigin", () => {
  it("prefers the origin chrome stamped", () => {
    expect(senderOrigin({ origin: ORIGIN, url: "https://evil.example/x" })).toBe(ORIGIN);
  });

  it("falls back to the url's origin", () => {
    expect(senderOrigin({ url: `${ORIGIN}/enrol?ext=1` })).toBe(ORIGIN);
  });

  it("gives nothing when there is nothing to read, so the caller fails closed", () => {
    expect(senderOrigin({})).toBeUndefined();
    expect(senderOrigin({ url: "not a url" })).toBeUndefined();
  });
});

describe("ensureEnrolment", () => {
  it("opens the enrolment page with the extension id and a fresh nonce", async () => {
    expect(await ensureEnrolment(deps())).toBe(true);
    expect(opened).toHaveLength(1);
    const url = new URL(opened[0] as string);
    expect(url.origin).toBe(ORIGIN);
    expect(url.pathname).toBe("/enrol");
    expect(url.searchParams.get("ext")).toBe(EXT_ID);
    const nonce = url.searchParams.get("nonce");
    expect(nonce).toHaveLength(43);
    expect((fake.store[STORAGE_KEYS.nonce] as { nonce: string }).nonce).toBe(nonce);
  });

  it("does nothing when this Chrome is already enrolled", async () => {
    fake.store[STORAGE_KEYS.credential] = { browserId: "b_1", browserKey: "k", expiresAt: 0, storedAt: 0 };
    expect(await ensureEnrolment(deps())).toBe(false);
    expect(opened).toHaveLength(0);
  });

  // The ten minute reopen window is gone, and this is why it had to go: the
  // only callers left are a first install and a person clicking Connect, so
  // a window could only ever swallow that person's second click. Nothing
  // opens the page on a timer any more (spine.test.ts, "never opens a tab on
  // its own however long it stays unlinked").
  it("opens again whenever a human asks, once the debounce has passed", async () => {
    await ensureEnrolment(deps(NOW));
    expect(await ensureEnrolment(deps(NOW + ENROL_DEBOUNCE_MS))).toBe(true);
    expect(opened).toHaveLength(2);
  });

  // Measured in a real Chromium: two openers 6 ms apart gave the human two
  // tabs, and the second tab's nonce made the first tab's handoff fail.
  // Activation no longer opens anything, but install and a fast Connect
  // click can still collide.
  it("opens one tab when two requests land together", async () => {
    expect(await ensureEnrolment(deps(NOW))).toBe(true);
    expect(await ensureEnrolment(deps(NOW + 6))).toBe(false);
    expect(opened).toHaveLength(1);
  });

  it("reuses a live nonce when it does reopen, so the open tab still works", async () => {
    await ensureEnrolment(deps(NOW));
    const first = new URL(opened[0] as string).searchParams.get("nonce");

    await ensureEnrolment(deps(NOW + ENROL_DEBOUNCE_MS));
    const second = new URL(opened[1] as string).searchParams.get("nonce");
    expect(second).toBe(first);
  });

  it("mints a new nonce once the old one has expired", async () => {
    await ensureEnrolment(deps(NOW));
    const first = new URL(opened[0] as string).searchParams.get("nonce");

    await ensureEnrolment(deps(NOW + NONCE_TTL_MS + 1));
    const second = new URL(opened[1] as string).searchParams.get("nonce");
    expect(second).not.toBe(first);
  });

  // After a storage clear the page opens again when asked. Nothing asks on
  // its own now: the popup's Connect is what brings a wiped browser back.
  it("opens again after the credential is wiped, when asked", async () => {
    fake.store[STORAGE_KEYS.credential] = { browserId: "b_1", browserKey: "k", expiresAt: 0, storedAt: 0 };
    expect(await ensureEnrolment(deps(NOW))).toBe(false);

    delete fake.store[STORAGE_KEYS.credential];
    expect(await ensureEnrolment(deps(NOW))).toBe(true);
  });
});

describe("handleHandoff, the enrolled message", () => {
  const message = (nonce: string) => ({
    type: "browser-bridge/enrolled",
    nonce,
    browserId: "b_abc",
    browserKey: "k".repeat(43),
    expiresAt: NOW + 2592000000,
    isDefault: true,
  });

  it("stores the credential when the origin and the nonce both check out", async () => {
    await ensureEnrolment(deps());
    const nonce = (fake.store[STORAGE_KEYS.nonce] as { nonce: string }).nonce;

    const reply = await handleHandoff(message(nonce), { origin: ORIGIN }, onCredential());
    expect(reply).toEqual({ ok: true });

    const stored = await loadCredential();
    expect(stored?.browserId).toBe("b_abc");
    expect(stored?.isDefault).toBe(true);
    // The page's origin is ours, so the credential belongs to our server.
    expect(stored?.server).toBe("https://browser-bridge.viktorbarzin.me");
    // Single use: the nonce is gone, so a second tab holding it gets nothing.
    expect(fake.store[STORAGE_KEYS.nonce]).toBeUndefined();
  });

  it("refuses a message from any other origin", async () => {
    await ensureEnrolment(deps());
    const nonce = (fake.store[STORAGE_KEYS.nonce] as { nonce: string }).nonce;

    for (const origin of [
      "https://browser-bridge.viktorbarzin.me.evil.example",
      "http://browser-bridge.viktorbarzin.me",
      "https://viktorbarzin.me",
      undefined,
    ]) {
      const reply = await handleHandoff(message(nonce), { origin }, onCredential());
      expect(reply.ok).toBe(false);
    }
    expect(await loadCredential()).toBeUndefined();
  });

  it("refuses a nonce that has gone stale", async () => {
    await ensureEnrolment(deps());
    const nonce = (fake.store[STORAGE_KEYS.nonce] as { nonce: string }).nonce;
    const reply = await handleHandoff(message(nonce), { origin: ORIGIN }, {
      now: () => NOW + NONCE_TTL_MS + 1,
      onCredential: async () => undefined,
    });
    expect(reply.ok).toBe(false);
    expect(reply.reason).toContain("expired");
    expect(await loadCredential()).toBeUndefined();
  });

  it("refuses a nonce this extension did not generate", async () => {
    await ensureEnrolment(deps());
    const reply = await handleHandoff(message("a-nonce-from-somewhere-else"), { origin: ORIGIN }, onCredential());
    expect(reply.ok).toBe(false);
    expect(await loadCredential()).toBeUndefined();
  });

  it("refuses a replayed handoff, because the nonce is spent", async () => {
    await ensureEnrolment(deps());
    const nonce = (fake.store[STORAGE_KEYS.nonce] as { nonce: string }).nonce;
    expect((await handleHandoff(message(nonce), { origin: ORIGIN }, onCredential())).ok).toBe(true);
    expect((await handleHandoff(message(nonce), { origin: ORIGIN }, onCredential())).ok).toBe(false);
  });

  it("tells the spine about a new credential so it can connect at once", async () => {
    await ensureEnrolment(deps());
    const nonce = (fake.store[STORAGE_KEYS.nonce] as { nonce: string }).nonce;
    const told: string[] = [];
    await handleHandoff(message(nonce), { origin: ORIGIN }, {
      now: () => NOW,
      onCredential: async (credential) => void told.push(credential.browserId),
    });
    expect(told).toEqual(["b_abc"]);
  });
});

describe("handleHandoff, the pair fallback", () => {
  const paired = {
    type: "browser-bridge/paired",
    browserId: "b_pair",
    browserKey: "k".repeat(43),
    owner: "wizard",
    expiresAt: NOW + 2592000000,
  };

  it("accepts a pair handoff when this Chrome holds no credential", async () => {
    const reply = await handleHandoff(paired, { origin: ORIGIN }, onCredential());
    expect(reply).toEqual({ ok: true });
    expect((await loadCredential())?.owner).toBe("wizard");
    expect((await loadCredential())?.server).toBe("https://browser-bridge.viktorbarzin.me");
  });

  // Identity flows from the authenticated side. This is the one path with no
  // nonce, so an already-enrolled browser is not silently re-pointed at
  // somebody else's account.
  it("refuses a pair handoff for a browser already enrolled", async () => {
    fake.store[STORAGE_KEYS.credential] = {
      browserId: "b_existing",
      browserKey: "k",
      expiresAt: 0,
      storedAt: 0,
    };
    const reply = await handleHandoff(paired, { origin: ORIGIN }, onCredential());
    expect(reply.ok).toBe(false);
    expect((await loadCredential())?.browserId).toBe("b_existing");
  });

  it("accepts one while a human has a pairing window open from the popup", async () => {
    fake.store[STORAGE_KEYS.credential] = {
      browserId: "b_existing",
      browserKey: "k",
      expiresAt: 0,
      storedAt: 0,
    };
    await beginPairing(NOW + 60000);
    const reply = await handleHandoff(paired, { origin: ORIGIN }, onCredential());
    expect(reply.ok).toBe(true);
    expect((await loadCredential())?.browserId).toBe("b_pair");
    // The window closes behind it.
    expect(fake.store[STORAGE_KEYS.pairingUntil]).toBeUndefined();
  });

  it("refuses a pair handoff from another origin", async () => {
    const reply = await handleHandoff(paired, { origin: "https://evil.example" }, onCredential());
    expect(reply.ok).toBe(false);
  });
});

describe("loadCredential", () => {
  // A key is only good at the server that minted it. One whose server is
  // unreadable must not fall back to ours.
  it("ignores a credential whose server is unreadable", async () => {
    for (const server of [42, "", null]) {
      fake.store[STORAGE_KEYS.credential] = { browserId: "b_1", browserKey: "k", expiresAt: 0, storedAt: 0, server };
      expect(await loadCredential()).toBeUndefined();
    }
  });
});

describe("handleHandoff, anything else", () => {
  it("refuses a message it does not recognise", async () => {
    for (const message of [
      null,
      "a string",
      { type: "browser-bridge/enrolled" },
      { type: "browser-bridge/something" },
      { browserId: "b_1", browserKey: "k" },
    ]) {
      const reply = await handleHandoff(message, { origin: ORIGIN }, onCredential());
      expect(reply.ok).toBe(false);
    }
  });
});
