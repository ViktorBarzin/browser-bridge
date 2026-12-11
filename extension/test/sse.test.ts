// The SSE parser. Pure, so no chrome and no clock.
//
// The cases that matter are the ones a real connection produces and a naive
// split-on-newline parser gets wrong: a frame arriving in pieces, a line
// break split across two chunks, and multi-line data.

import { describe, expect, it } from "vitest";
import { SSEParser } from "../src/sse.js";

describe("SSEParser", () => {
  it("reads one complete frame", () => {
    const parser = new SSEParser();
    const events = parser.push('event: ready\ndata: {"v":1}\n\n');
    expect(events).toEqual([{ event: "ready", data: '{"v":1}', id: "" }]);
  });

  it("keeps the id line and hands it back for Last-Event-ID", () => {
    const parser = new SSEParser();
    const [event] = parser.push('id: 4.118\nevent: heartbeat\ndata: {"v":1}\n\n');
    expect(event?.id).toBe("4.118");
    expect(parser.lastEventId()).toBe("4.118");
  });

  it("joins multi-line data with newlines and drops one leading space", () => {
    const parser = new SSEParser();
    const [event] = parser.push("event: error\ndata: line one\ndata:line two\n\n");
    expect(event?.data).toBe("line one\nline two");
  });

  it("completes a frame that arrives one character at a time", () => {
    const parser = new SSEParser();
    const text = 'event: action\ndata: {"v":1,"actionId":"a_1"}\n\n';
    const events = [];
    for (const ch of text) {
      events.push(...parser.push(ch));
    }
    expect(events).toHaveLength(1);
    expect(events[0]?.event).toBe("action");
    expect(events[0]?.data).toBe('{"v":1,"actionId":"a_1"}');
  });

  it("handles a CRLF split across two chunks", () => {
    const parser = new SSEParser();
    expect(parser.push("event: ready\r")).toEqual([]);
    const events = parser.push('\ndata: {"v":1}\r\n\r\n');
    expect(events).toHaveLength(1);
    expect(events[0]?.event).toBe("ready");
  });

  it("treats a bare CR as a line break", () => {
    const parser = new SSEParser();
    const events = parser.push('event: ready\rdata: {"v":1}\r\r');
    expect(events).toHaveLength(1);
    expect(events[0]?.data).toBe('{"v":1}');
  });

  it("ignores comments, which is what the server's first line is", () => {
    const parser = new SSEParser();
    expect(parser.push(": connected\n\n")).toEqual([]);
    const events = parser.push('event: ready\ndata: {"v":1}\n\n');
    expect(events).toHaveLength(1);
  });

  it("drops a byte order mark rather than making it part of a field name", () => {
    const parser = new SSEParser();
    const events = parser.push('﻿event: ready\ndata: {"v":1}\n\n');
    expect(events[0]?.event).toBe("ready");
  });

  it("names an event with no event line 'message', which the protocol never sends", () => {
    const parser = new SSEParser();
    const [event] = parser.push('data: {"v":1}\n\n');
    expect(event?.event).toBe("message");
  });

  it("reads several frames out of one chunk, in order", () => {
    const parser = new SSEParser();
    const events = parser.push(
      'event: ready\ndata: {"v":1,"seq":1}\n\nevent: heartbeat\ndata: {"v":1,"seq":2}\n\n',
    );
    expect(events.map((e) => e.event)).toEqual(["ready", "heartbeat"]);
  });

  it("ignores an unknown field so the server can add one", () => {
    const parser = new SSEParser();
    const [event] = parser.push('event: ready\nwhatever: 7\ndata: {"v":1}\n\n');
    expect(event?.data).toBe('{"v":1}');
  });

  it("dispatches nothing for a blank line with no data before it", () => {
    const parser = new SSEParser();
    expect(parser.push("\n\n\n")).toEqual([]);
  });

  it("reads a retry line", () => {
    const parser = new SSEParser();
    const [event] = parser.push('retry: 2500\nevent: ready\ndata: {"v":1}\n\n');
    expect(event?.retryMs).toBe(2500);
  });

  it("keeps the last id across a reset, because that is what reconnect sends", () => {
    const parser = new SSEParser();
    parser.push('id: 9.3\nevent: ready\ndata: {"v":1}\n\n');
    parser.push("event: action\ndata: half a fr");
    parser.reset();
    expect(parser.lastEventId()).toBe("9.3");
    // The half-read frame is gone, so the rest of it cannot complete it: the
    // leftover text is a field name nobody knows, carrying no data, and the
    // blank line after it dispatches nothing.
    const events = parser.push('ame\n\nevent: heartbeat\ndata: {"v":1}\n\n');
    expect(events.map((e) => e.event)).toEqual(["heartbeat"]);
  });
});
