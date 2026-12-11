// A logger with a ring buffer behind it.
//
// An MV3 service worker's console is gone the moment the worker dies, and the
// worker dies constantly by design. Anything worth reading after the fact has
// to be held somewhere the popup can ask for it, so every line goes to a
// bounded in-memory ring as well as to the console.
//
// The ring is deliberately in memory and not in chrome.storage: a log write
// on every line would be an extension API call on every line, which would
// hide survival mechanism 2 behind an accident and would churn storage.

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogLine {
  at: number;
  level: LogLevel;
  /** The subsystem, so a line reads "stream: reconnecting in 4 s". */
  scope: string;
  message: string;
  detail?: unknown;
}

const RING_SIZE = 300;

const ring: LogLine[] = [];

function push(line: LogLine): void {
  ring.push(line);
  if (ring.length > RING_SIZE) {
    ring.splice(0, ring.length - RING_SIZE);
  }
}

/** Every line held in memory, oldest first. */
export function recentLines(): readonly LogLine[] {
  return ring;
}

export function clearLines(): void {
  ring.length = 0;
}

export interface Logger {
  debug(message: string, detail?: unknown): void;
  info(message: string, detail?: unknown): void;
  warn(message: string, detail?: unknown): void;
  error(message: string, detail?: unknown): void;
  child(scope: string): Logger;
}

function emit(scope: string, level: LogLevel, message: string, detail?: unknown): void {
  const line: LogLine =
    detail === undefined
      ? { at: Date.now(), level, scope, message }
      : { at: Date.now(), level, scope, message, detail };
  push(line);
  const text = `[bb:${scope}] ${message}`;
  // console is present in a service worker and in vitest, but a test that
  // silences it should not take the extension down with it.
  try {
    if (level === "error") {
      detail === undefined ? console.error(text) : console.error(text, detail);
    } else if (level === "warn") {
      detail === undefined ? console.warn(text) : console.warn(text, detail);
    } else if (level === "debug") {
      detail === undefined ? console.debug(text) : console.debug(text, detail);
    } else {
      detail === undefined ? console.info(text) : console.info(text, detail);
    }
  } catch {
    // A logger that throws is worse than a logger that loses a line.
  }
}

export function logger(scope: string): Logger {
  return {
    debug: (message, detail) => emit(scope, "debug", message, detail),
    info: (message, detail) => emit(scope, "info", message, detail),
    warn: (message, detail) => emit(scope, "warn", message, detail),
    error: (message, detail) => emit(scope, "error", message, detail),
    child: (child) => logger(`${scope}:${child}`),
  };
}
