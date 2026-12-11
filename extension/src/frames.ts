// Turns a raw SSE event into a typed frame, or into a reason it was dropped.
//
// Three rules from section 6.3 of the protocol are enforced here rather than
// left to the transport. Do not infer a frame type from its fields: the event
// name decides, and nothing else. Do not treat a missing event name as an
// action. Do not act on a frame whose v is unknown.
//
// Nothing in this file throws. A malformed frame from a server we cannot
// inspect is a normal event on a long-lived connection, and an exception in
// the read loop would tear down a stream that is otherwise healthy.

import {
  DEFAULT_SETTINGS,
  PROTOCOL_VERSION,
  isActionType,
  isCancelReason,
  isControlOp,
  isEventName,
  isLane,
  type ActionFrame,
  type CancelFrame,
  type ControlFrame,
  type ErrorFrame,
  type HeartbeatFrame,
  type ReadyFrame,
  type ServerFrame,
  type SettingsFrame,
  type Settings,
} from "./protocol.js";
import type { SSEEvent } from "./sse.js";

export type FrameOutcome =
  | { kind: "frame"; frame: ServerFrame }
  /** Dropped. The reason is for the log; nothing branches on it. */
  | { kind: "ignored"; reason: string }
  /** A frame carrying a protocol version this build does not know. */
  | { kind: "mismatch"; version: number }
  /**
   * A well-formed action naming a type this build cannot run. Kept separate
   * from "ignored" because the caller owes the agent an answer: dropping it
   * silently makes the CLI wait out the full timeout for no reason.
   */
  | { kind: "unsupportedAction"; actionId: string; type: string };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(bag: Record<string, unknown>, key: string): string | undefined {
  const value = bag[key];
  return typeof value === "string" ? value : undefined;
}

function num(bag: Record<string, unknown>, key: string, fallback: number): number {
  const value = bag[key];
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function bool(bag: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = bag[key];
  return typeof value === "boolean" ? value : fallback;
}

/**
 * Parses one raw event. The caller passes it straight from SSEParser and gets
 * back either a frame it can act on or a reason it cannot.
 */
export function parseFrame(raw: SSEEvent): FrameOutcome {
  if (!isEventName(raw.event)) {
    // Forward compatibility: an unknown event name is logged and ignored, so
    // the server can add a frame type without breaking an older extension.
    // This is also where an unnamed "message" event lands, which the protocol
    // does not define and which must never be guessed at as an action.
    return { kind: "ignored", reason: `unknown event name ${JSON.stringify(raw.event)}` };
  }

  let body: unknown;
  try {
    body = JSON.parse(raw.data);
  } catch {
    return { kind: "ignored", reason: `${raw.event} frame carried data that is not JSON` };
  }
  if (!isObject(body)) {
    return { kind: "ignored", reason: `${raw.event} frame carried ${typeof body}, not an object` };
  }

  const version = body["v"];
  if (typeof version !== "number" || !Number.isFinite(version)) {
    // A frame with no version is malformed rather than a version we do not
    // know, so it is dropped and the stream carries on.
    return { kind: "ignored", reason: `${raw.event} frame carried no usable v` };
  }
  if (version !== PROTOCOL_VERSION) {
    return { kind: "mismatch", version };
  }

  const seq = num(body, "seq", 0);

  switch (raw.event) {
    case "ready":
      return readyFrame(body, seq);
    case "heartbeat":
      return heartbeatFrame(body, seq);
    case "action":
      return actionFrame(body, seq);
    case "cancel":
      return cancelFrame(body, seq);
    case "control":
      return controlFrame(body, seq);
    case "settings":
      return settingsFrame(body, seq);
    case "error":
      return errorFrame(body, seq);
  }
}

function readyFrame(body: Record<string, unknown>, seq: number): FrameOutcome {
  const browserId = str(body, "browserId");
  if (!browserId) {
    return { kind: "ignored", reason: "ready frame named no browserId" };
  }
  const data: ReadyFrame = {
    v: PROTOCOL_VERSION,
    seq,
    browserId,
    serverTime: num(body, "serverTime", 0),
    serverVersion: str(body, "serverVersion") ?? "",
    heartbeatMs: num(body, "heartbeatMs", 0),
    stopEpoch: num(body, "stopEpoch", 0),
    replayCount: num(body, "replayCount", 0),
    enrolmentExpiresAt: num(body, "enrolmentExpiresAt", 0),
  };
  return { kind: "frame", frame: { event: "ready", data } };
}

function heartbeatFrame(body: Record<string, unknown>, seq: number): FrameOutcome {
  const data: HeartbeatFrame = {
    v: PROTOCOL_VERSION,
    seq,
    serverTime: num(body, "serverTime", 0),
    queueDepth: num(body, "queueDepth", 0),
  };
  return { kind: "frame", frame: { event: "heartbeat", data } };
}

function actionFrame(body: Record<string, unknown>, seq: number): FrameOutcome {
  const actionId = str(body, "actionId");
  if (!actionId) {
    return { kind: "ignored", reason: "action frame named no actionId" };
  }
  const type = str(body, "type");
  if (!type) {
    return { kind: "ignored", reason: `action ${actionId} named no type` };
  }
  if (!isActionType(type)) {
    return { kind: "unsupportedAction", actionId, type };
  }
  const sessionId = str(body, "sessionId");
  if (!sessionId) {
    return { kind: "ignored", reason: `action ${actionId} named no sessionId` };
  }

  const laneValue = str(body, "lane");
  // The server sends a lane and the extension keeps its own table. A
  // mismatch resolves in favour of the extension, because the lane is a
  // property of what the extension does rather than of what the server
  // thinks, so an unreadable lane is not an error.
  const lane = laneValue && isLane(laneValue) ? laneValue : "serial";

  const data: ActionFrame = {
    v: PROTOCOL_VERSION,
    seq,
    actionId,
    sessionId,
    type,
    createdAt: num(body, "createdAt", 0),
    timeoutMs: num(body, "timeoutMs", 0),
    expiresAt: num(body, "expiresAt", 0),
    lane,
    replay: bool(body, "replay", false),
  };
  if (body["params"] !== undefined) {
    data.params = body["params"];
  }
  const tab = str(body, "tab");
  if (tab) {
    data.tab = tab;
  }
  const agentLabel = str(body, "agentLabel");
  if (agentLabel) {
    data.agentLabel = agentLabel;
  }
  return { kind: "frame", frame: { event: "action", data } };
}

function cancelFrame(body: Record<string, unknown>, seq: number): FrameOutcome {
  const actionId = str(body, "actionId");
  if (!actionId) {
    return { kind: "ignored", reason: "cancel frame named no actionId" };
  }
  const reasonValue = str(body, "reason");
  // An unreadable reason still cancels. Dropping the frame would leave an
  // action running that the server has already given up on, which is the
  // worse of the two failures.
  const reason = reasonValue && isCancelReason(reasonValue) ? reasonValue : "cancelled";
  const data: CancelFrame = { v: PROTOCOL_VERSION, seq, actionId, reason };
  return { kind: "frame", frame: { event: "cancel", data } };
}

function controlFrame(body: Record<string, unknown>, seq: number): FrameOutcome {
  const opValue = str(body, "op");
  if (!opValue) {
    return { kind: "ignored", reason: "control frame named no op" };
  }
  if (!isControlOp(opValue)) {
    return { kind: "ignored", reason: `control frame named an unknown op ${opValue}` };
  }
  const data: ControlFrame = { v: PROTOCOL_VERSION, seq, op: opValue };
  const stopEpoch = body["stopEpoch"];
  if (typeof stopEpoch === "number" && Number.isFinite(stopEpoch)) {
    data.stopEpoch = stopEpoch;
  }
  const reason = str(body, "reason");
  if (reason) {
    data.reason = reason;
  }
  return { kind: "frame", frame: { event: "control", data } };
}

function settingsFrame(body: Record<string, unknown>, seq: number): FrameOutcome {
  const version = body["version"];
  if (typeof version !== "number" || !Number.isFinite(version)) {
    return { kind: "ignored", reason: "settings frame carried no version" };
  }
  const bag = isObject(body["settings"]) ? body["settings"] : {};
  const settings: Settings = {
    cursorOverlay: bool(bag, "cursorOverlay", DEFAULT_SETTINGS.cursorOverlay),
    groupAgentTabs: bool(bag, "groupAgentTabs", DEFAULT_SETTINGS.groupAgentTabs),
    groupColor: str(bag, "groupColor") ?? DEFAULT_SETTINGS.groupColor,
    idleDetachMs: num(bag, "idleDetachMs", DEFAULT_SETTINGS.idleDetachMs),
    activityMirror: bool(bag, "activityMirror", DEFAULT_SETTINGS.activityMirror),
  };
  const data: SettingsFrame = { v: PROTOCOL_VERSION, seq, settings, version };
  const label = str(body, "label");
  if (label) {
    data.label = label;
  }
  return { kind: "frame", frame: { event: "settings", data } };
}

function errorFrame(body: Record<string, unknown>, seq: number): FrameOutcome {
  const code = str(body, "code");
  if (!code) {
    return { kind: "ignored", reason: "error frame named no code" };
  }
  const data: ErrorFrame = {
    v: PROTOCOL_VERSION,
    seq,
    code,
    message: str(body, "message") ?? "",
  };
  return { kind: "frame", frame: { event: "error", data } };
}
