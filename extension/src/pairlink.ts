// The pairing link: what `browser-bridge pair` prints and what a person
// pastes into connect.html.
//
// A link is `<server base URL>#<CODE>`, for example
// https://bb.example.com#K7M2QX or https://example.com/bb#K7M2QX. A bare code
// means "the server this extension already uses".
//
// The server in that link receives this browser's key and can drive every
// tab in it, so the parser is strict. https anywhere. Plain http only for the
// loopback names, because http to a LAN address carries the key in clear text
// on whatever network the laptop joins next. No user name or password, no
// query string, and nothing a URL parser would quietly rewrite into a
// different host.
//
// Pure, with no chrome and no document, so every refusal is a unit test.

export const PAIR_CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
export const PAIR_CODE_LENGTH = 6;

/** The only hosts plain http may name. Compared with URL.hostname, exactly. */
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

export interface PairLink {
  /** The server base URL, path kept, no trailing slash. Undefined for a bare code. */
  server: string | undefined;
  code: string;
}

const NO_CODE =
  "This link has no pairing code. It should end in #CODE, the way browser-bridge pair prints it.";

const CODE_RULE = `Codes are ${PAIR_CODE_LENGTH} characters from 2-9 and A-Z, without 0, 1, I, L and O.`;

/** Upper case, spaces removed, then checked against the alphabet and length. */
export function normalisePairCode(raw: string): Parsed<string> {
  const code = raw.replace(/\s+/g, "").toUpperCase();
  if (code === "") {
    return { ok: false, error: NO_CODE };
  }
  const strangers = [...new Set([...code].filter((ch) => !PAIR_CODE_ALPHABET.includes(ch)))];
  if (strangers.length > 0) {
    return {
      ok: false,
      error: `The code has characters browser-bridge never uses: ${strangers.join(" ")}. ${CODE_RULE}`,
    };
  }
  if (code.length !== PAIR_CODE_LENGTH) {
    return {
      ok: false,
      error: `The code should be ${PAIR_CODE_LENGTH} characters, like K7M2QX. This one has ${code.length}.`,
    };
  }
  return { ok: true, value: code };
}

/**
 * Checks a server base URL and returns it normalised: origin plus path, with
 * no trailing slash. The spine runs it again on what the page sends, so a
 * message that did not come through the page is held to the same rules.
 */
export function parsePairServer(raw: string): Parsed<string> {
  const text = raw.trim();
  if (/\s/.test(text) || text.includes("\\")) {
    return { ok: false, error: "The server address has spaces or backslashes in it." };
  }
  // Exactly "scheme://". The URL parser would also take "https:host" and
  // "https:/host" and rewrite them; what the person pasted should be what
  // the page shows, with no repair in between.
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(text);
  if (!scheme || !["http", "https"].includes((scheme[1] ?? "").toLowerCase())) {
    return { ok: false, error: "The server address must start with https://." };
  }
  const authority = text.slice(scheme[0].length).split(/[/?#]/, 1)[0] ?? "";
  if (authority.includes("@")) {
    return { ok: false, error: "The link must not carry a user name or password." };
  }
  if (text.includes("?")) {
    return { ok: false, error: "The link must not carry a query string (the part after ?)." };
  }
  if (text.includes("#")) {
    return { ok: false, error: "The server address must not carry a #fragment." };
  }

  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, error: "That is not a web address." };
  }
  if (url.username !== "" || url.password !== "") {
    return { ok: false, error: "The link must not carry a user name or password." };
  }
  if (url.hostname === "") {
    return { ok: false, error: "The server address has no host." };
  }
  if (url.protocol === "http:" && !LOOPBACK_HOSTS.has(url.hostname)) {
    return {
      ok: false,
      error:
        "Plain http is allowed only for localhost, 127.0.0.1 and [::1], because anywhere else it sends this browser's key unencrypted. Use the server's https address.",
    };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return { ok: false, error: "The server address must start with https://." };
  }
  return { ok: true, value: url.origin + url.pathname.replace(/\/+$/, "") };
}

/** Parses a pasted pairing link, or a bare code. */
export function parsePairLink(raw: string): Parsed<PairLink> {
  const text = raw.trim();
  if (text === "") {
    return { ok: false, error: "Paste the link that browser-bridge pair printed." };
  }

  const hash = text.indexOf("#");
  const serverPart = hash === -1 ? text : text.slice(0, hash).trim();
  const codePart = hash === -1 ? text : text.slice(hash + 1);

  if (hash === -1 && /[:/.]/.test(text)) {
    // An address with no code. Reading it as a code would only produce a
    // confusing complaint about its characters.
    return { ok: false, error: NO_CODE };
  }

  const code = normalisePairCode(codePart);
  if (hash === -1 || serverPart === "") {
    return code.ok ? { ok: true, value: { server: undefined, code: code.value } } : code;
  }

  const server = parsePairServer(serverPart);
  if (!server.ok) {
    return server;
  }
  if (!code.ok) {
    return code;
  }
  return { ok: true, value: { server: server.value, code: code.value } };
}

/** The origin of a server base URL: scheme, punycode host and any port. */
export function serverOrigin(server: string): string {
  try {
    return new URL(server).origin;
  } catch {
    return server;
  }
}

/** The host of a server base URL, punycode, with any port. */
export function serverHost(server: string): string {
  try {
    return new URL(server).host;
  } catch {
    return server;
  }
}
