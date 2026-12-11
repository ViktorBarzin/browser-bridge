// The pairing link a person pastes into connect.html.
//
// Most of these are refusals. The link decides which server gets this
// browser's key and the power to drive every tab, so the parser's value is in
// what it will not accept.

import { describe, expect, it } from "vitest";
import {
  normalisePairCode,
  parsePairLink,
  parsePairServer,
  serverHost,
  serverOrigin,
} from "../src/pairlink.js";

function link(input: string) {
  const parsed = parsePairLink(input);
  if (!parsed.ok) {
    throw new Error(`expected ${input} to parse, got: ${parsed.error}`);
  }
  return parsed.value;
}

function refusal(input: string): string {
  const parsed = parsePairLink(input);
  if (parsed.ok) {
    throw new Error(`expected ${input} to be refused, got ${JSON.stringify(parsed.value)}`);
  }
  return parsed.error;
}

describe("parsePairLink, links it accepts", () => {
  it.each([
    ["https://bb.example.com#K7M2QX", "https://bb.example.com"],
    ["https://bb.example.com/#K7M2QX", "https://bb.example.com"],
    ["https://example.com/bb#K7M2QX", "https://example.com/bb"],
    ["https://example.com/bb/#K7M2QX", "https://example.com/bb"],
    ["https://bb.example.com:8443#K7M2QX", "https://bb.example.com:8443"],
    ["HTTPS://BB.Example.COM#K7M2QX", "https://bb.example.com"],
    ["http://localhost:8080#K7M2QX", "http://localhost:8080"],
    ["http://127.0.0.1:8080#K7M2QX", "http://127.0.0.1:8080"],
    ["http://[::1]:8080#K7M2QX", "http://[::1]:8080"],
    ["http://localhost#K7M2QX", "http://localhost"],
    ["  https://bb.example.com#K7M2QX \n", "https://bb.example.com"],
  ])("%s pairs with %s", (input, server) => {
    expect(link(input)).toEqual({ server, code: "K7M2QX" });
  });

  it("drops a default port, which the origin never shows", () => {
    expect(link("https://bb.example.com:443#K7M2QX").server).toBe("https://bb.example.com");
  });

  it("keeps a non-ASCII host as punycode, which is what the page shows", () => {
    expect(link("https://bücher.example#K7M2QX").server).toBe("https://xn--bcher-kva.example");
  });

  it("normalises the code to upper case and ignores spaces", () => {
    expect(link("https://bb.example.com#k7m 2qx").code).toBe("K7M2QX");
  });

  it("reads a bare code as the server this extension already uses", () => {
    expect(link("K7M2QX")).toEqual({ server: undefined, code: "K7M2QX" });
    expect(link(" k7m 2qx ")).toEqual({ server: undefined, code: "K7M2QX" });
    expect(link("#K7M2QX")).toEqual({ server: undefined, code: "K7M2QX" });
  });
});

describe("parsePairLink, links it refuses", () => {
  it("refuses nothing at all", () => {
    expect(refusal("")).toMatch(/paste/i);
    expect(refusal("   ")).toMatch(/paste/i);
  });

  // Plain http to anything but this machine would send the browser key over
  // a network somebody else may be watching.
  it.each([
    "http://bb.example.com#K7M2QX",
    "http://192.168.1.5:8080#K7M2QX",
    "http://10.0.0.1#K7M2QX",
    "http://localhost.#K7M2QX",
    "http://localhost.evil.example#K7M2QX",
    "http://127.0.0.2#K7M2QX",
  ])("refuses plain http to %s", (input) => {
    expect(refusal(input)).toMatch(/http/);
  });

  it.each([
    "ftp://bb.example.com#K7M2QX",
    "ws://localhost#K7M2QX",
    "javascript:alert(1)#K7M2QX",
    "chrome-extension://abc#K7M2QX",
    "file:///etc/passwd#K7M2QX",
  ])("refuses a scheme that is not https: %s", (input) => {
    expect(parsePairLink(input).ok).toBe(false);
  });

  it.each([
    "https://user:pass@bb.example.com#K7M2QX",
    "https://user@bb.example.com#K7M2QX",
    "https://@bb.example.com#K7M2QX",
    "https://bb.example.com@evil.example#K7M2QX",
  ])("refuses credentials in the address: %s", (input) => {
    expect(refusal(input)).toMatch(/user name or password/);
  });

  it.each(["https://bb.example.com?x=1#K7M2QX", "https://bb.example.com/?#K7M2QX"])(
    "refuses a query string: %s",
    (input) => {
      expect(refusal(input)).toMatch(/query/);
    },
  );

  it.each([
    "https:bb.example.com#K7M2QX",
    "https:/bb.example.com#K7M2QX",
    "https://evil.example\\bb.example.com#K7M2QX",
    "https://bb.exa mple.com#K7M2QX",
    "bb.example.com#K7M2QX",
    "https://#K7M2QX",
  ])("refuses an address that is not a plain https URL: %s", (input) => {
    expect(parsePairLink(input).ok).toBe(false);
  });

  it("asks for the code when the link has none", () => {
    expect(refusal("https://bb.example.com")).toMatch(/code/);
    expect(refusal("https://bb.example.com#")).toMatch(/code/);
  });

  it.each([
    ["K7M2Q", /6 characters/],
    ["K7M2QXX", /6 characters/],
    ["K7M2Q0", /0, 1, I, L and O/],
    ["K7M2QI", /0, 1, I, L and O/],
    ["K7M-QX", /6 characters|never uses/],
    ["https://bb.example.com#K7M2QX#2", /never uses|6 characters/],
  ])("refuses a malformed code: %s", (input, why) => {
    expect(refusal(input)).toMatch(why);
  });
});

describe("parsePairServer", () => {
  it("accepts a server it already normalised, so the spine can check it again", () => {
    const server = link("https://example.com/bb#K7M2QX").server ?? "";
    expect(parsePairServer(server)).toEqual({ ok: true, value: server });
  });

  it("refuses what the link parser refuses", () => {
    expect(parsePairServer("http://bb.example.com").ok).toBe(false);
    expect(parsePairServer("https://bb.example.com#K7M2QX").ok).toBe(false);
  });
});

describe("normalisePairCode", () => {
  it("accepts every character of the alphabet", () => {
    expect(normalisePairCode("234567").ok).toBe(true);
    expect(normalisePairCode("89ABCD").ok).toBe(true);
    expect(normalisePairCode("EFGHJK").ok).toBe(true);
    expect(normalisePairCode("MNPQRS").ok).toBe(true);
    expect(normalisePairCode("TUVWXY").ok).toBe(true);
    expect(normalisePairCode("ZZZZZZ").ok).toBe(true);
  });
});

describe("serverOrigin and serverHost", () => {
  it("name the origin and host, punycode and port included", () => {
    expect(serverOrigin("https://example.com/bb")).toBe("https://example.com");
    expect(serverHost("https://bb.example.com:8443")).toBe("bb.example.com:8443");
    expect(serverHost("https://bücher.example")).toBe("xn--bcher-kva.example");
    expect(serverHost("http://[::1]:8080")).toBe("[::1]:8080");
  });

  it("fall back to the text itself rather than throwing on something odd", () => {
    expect(serverOrigin("not a url")).toBe("not a url");
    expect(serverHost("not a url")).toBe("not a url");
  });
});
