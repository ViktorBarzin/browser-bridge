// An SSE parser. Pure: it takes decoded text in and gives events out, and it
// touches nothing else.
//
// We parse the format ourselves because the extension reads the stream with
// fetch() rather than EventSource. EventSource is unreliable in an MV3
// service worker, it cannot carry the credential headers the protocol
// requires, and it would put browserKey in a query string and therefore in
// access logs. fetch() gets none of the browser's built-in SSE handling, so
// this file is that handling.
//
// The grammar is the WHATWG one: fields are `name: value` lines, a leading
// space after the colon is dropped, a line with no colon is a field with an
// empty value, a line starting with a colon is a comment, and a blank line
// dispatches the event. Line breaks may be LF, CR or CRLF, and a chunk
// boundary may fall anywhere, including between the CR and the LF of one
// break.

export interface SSEEvent {
  /** The event name, or "message" when the stream sent none. */
  event: string;
  /** The data lines, joined with newlines, with the trailing newline dropped. */
  data: string;
  /** The last id line seen, or "" when the stream sent none. */
  id: string;
  /** A retry hint in milliseconds, when the stream sent one. */
  retryMs?: number;
}

export class SSEParser {
  /** Text carried over from the previous chunk, up to the next line break. */
  private pending = "";
  /** True when the previous chunk ended on a CR, so a leading LF is that break. */
  private sawCR = false;
  private dataLines: string[] = [];
  private eventName = "";
  private lastId = "";
  private retryMs: number | undefined;
  private atStart = true;

  /**
   * Feeds one decoded chunk in and returns every event it completed. A chunk
   * that completes nothing returns an empty array, which is normal and is not
   * a reason to do anything: the caller still has to fire the keepalive,
   * because bytes arrived.
   */
  push(chunk: string): SSEEvent[] {
    if (chunk === "") {
      return [];
    }
    let text = chunk;
    if (this.atStart) {
      // A stream may open with a UTF-8 byte order mark. It belongs to no
      // field and would otherwise become part of the first field name.
      if (text.charCodeAt(0) === 0xfeff) {
        text = text.slice(1);
      }
      this.atStart = false;
    }
    if (this.sawCR) {
      this.sawCR = false;
      // The break was a CRLF split across two chunks. The LF is the rest of
      // that one break and starts no new line.
      if (text.startsWith("\n")) {
        text = text.slice(1);
      }
    }

    const events: SSEEvent[] = [];
    let line = this.pending;
    this.pending = "";

    for (let i = 0; i < text.length; i++) {
      const ch = text[i] as string;
      if (ch === "\n") {
        const done = this.consumeLine(line);
        if (done) {
          events.push(done);
        }
        line = "";
        continue;
      }
      if (ch === "\r") {
        const done = this.consumeLine(line);
        if (done) {
          events.push(done);
        }
        line = "";
        if (i === text.length - 1) {
          // The chunk ends on a CR. If the next chunk opens with an LF it is
          // the other half of this break, not an empty line.
          this.sawCR = true;
        } else if (text[i + 1] === "\n") {
          i++;
        }
        continue;
      }
      line += ch;
    }

    this.pending = line;
    return events;
  }

  /**
   * Drops everything held mid-frame. Called when a stream is abandoned, so a
   * half-read frame cannot be completed by the first chunk of the next one.
   */
  reset(): void {
    this.pending = "";
    this.sawCR = false;
    this.dataLines = [];
    this.eventName = "";
    this.retryMs = undefined;
    this.atStart = true;
    // lastId survives on purpose: it is what goes back as Last-Event-ID.
  }

  /** The most recent id line, which the transport sends back on reconnect. */
  lastEventId(): string {
    return this.lastId;
  }

  private consumeLine(line: string): SSEEvent | null {
    if (line === "") {
      return this.dispatch();
    }
    if (line.startsWith(":")) {
      // A comment. The protocol uses named heartbeat frames rather than
      // comments, so this is only the line the server writes before the first
      // frame, plus anything an intermediary injects to keep the pipe warm.
      return null;
    }
    const colon = line.indexOf(":");
    let field: string;
    let value: string;
    if (colon === -1) {
      field = line;
      value = "";
    } else {
      field = line.slice(0, colon);
      value = line.slice(colon + 1);
      if (value.startsWith(" ")) {
        value = value.slice(1);
      }
    }

    switch (field) {
      case "event":
        this.eventName = value;
        break;
      case "data":
        this.dataLines.push(value);
        break;
      case "id":
        // The spec says an id containing a NUL is ignored.
        if (!value.includes("\u0000")) {
          this.lastId = value;
        }
        break;
      case "retry": {
        const ms = Number(value);
        if (Number.isInteger(ms) && ms >= 0) {
          this.retryMs = ms;
        }
        break;
      }
      default:
        // An unknown field is ignored, which is what lets the server add one.
        break;
    }
    return null;
  }

  private dispatch(): SSEEvent | null {
    if (this.dataLines.length === 0) {
      // A blank line with no data lines before it dispatches nothing, but it
      // does clear a stray event name.
      this.eventName = "";
      this.retryMs = undefined;
      return null;
    }
    const event: SSEEvent = {
      event: this.eventName === "" ? "message" : this.eventName,
      data: this.dataLines.join("\n"),
      id: this.lastId,
    };
    if (this.retryMs !== undefined) {
      event.retryMs = this.retryMs;
    }
    this.dataLines = [];
    this.eventName = "";
    this.retryMs = undefined;
    return event;
  }
}
