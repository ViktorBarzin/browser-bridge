// What connect.html shows for a pasted pairing link, and what its one button
// sends, with no DOM in sight.
//
// The page is where a person hands this browser to a server, maybe one they
// run themselves and maybe one a stranger sent them a link to. So the rule
// is: show the server's full origin, punycode, and what it will be able to
// do, before anything leaves the page. Nothing is sent until Pair is
// pressed, and Pair sends exactly the server the page showed.
//
// connect.ts is the thin part that renders this.

import type { SpineRequest, SpineResponse } from "./messages.js";
import { parsePairLink, serverOrigin } from "./pairlink.js";

export const GRANT_SENTENCE =
  "This server will be able to see and drive every tab in this Chrome without asking.";

/** What the worker said about the connection this Chrome has now. */
export interface ConnectContext {
  serverUrl: string;
  enrolled: boolean;
}

export type ConnectPlan =
  | { kind: "empty" }
  | { kind: "invalid"; error: string }
  | {
      kind: "ready";
      /** The base URL Pair sends, path kept, no trailing slash. */
      server: string;
      /** Scheme, punycode host and port: what the page shows in large text. */
      origin: string;
      /** The path under the origin, or an empty string. */
      path: string;
      code: string;
      /** Names what pairing replaces, or an empty string when nothing. */
      warning: string;
    };

function trimSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

/** The origin plus any path, which is how the page names a server in a sentence. */
function displayServer(server: string): string {
  const origin = serverOrigin(server);
  const rest = trimSlash(server).slice(origin.length);
  return rest.startsWith("/") ? origin + rest : origin;
}

/** Pure: one pasted text and the current connection in, one plan out. */
export function planPairing(input: string, context: ConnectContext | undefined): ConnectPlan {
  if (input.trim() === "") {
    return { kind: "empty" };
  }
  const parsed = parsePairLink(input);
  if (!parsed.ok) {
    return { kind: "invalid", error: parsed.error };
  }
  let server = parsed.value.server;
  if (server === undefined) {
    if (!context) {
      return {
        kind: "invalid",
        error: "A code on its own pairs with the server this extension already uses, and the extension has not said which yet. Paste the whole link.",
      };
    }
    server = trimSlash(context.serverUrl);
  }

  const origin = serverOrigin(server);
  const path = displayServer(server).slice(origin.length);
  let warning = "";
  if (context?.enrolled) {
    warning =
      trimSlash(context.serverUrl) === server
        ? "This Chrome is already enrolled with this server. Pairing replaces that enrolment with a new one."
        : `This Chrome is connected to ${displayServer(context.serverUrl)}. Pairing replaces that connection.`;
  }
  return { kind: "ready", server, origin, path, code: parsed.value.code, warning };
}

export type ConnectPhase = "editing" | "pairing" | "paired" | "failed";

export interface ConnectView {
  plan: ConnectPlan;
  phase: ConnectPhase;
  /** The server's error, the success line, or a note about the worker. */
  message: string;
  canPair: boolean;
}

export interface ConnectDeps {
  send(request: SpineRequest): Promise<SpineResponse>;
  onView(view: ConnectView): void;
}

const NO_WORKER = "The extension's worker did not answer. Chrome may be restarting it; try again in a moment.";

export class ConnectController {
  private context: ConnectContext | undefined;
  private input = "";
  private phase: ConnectPhase = "editing";
  private message = "";

  constructor(private readonly deps: ConnectDeps) {}

  view(): ConnectView {
    const planned = planPairing(this.input, this.context);
    // Once paired, the context is the new connection, and warning that
    // pairing would replace it reads as if the click had not landed.
    const plan = planned.kind === "ready" && this.phase === "paired" ? { ...planned, warning: "" } : planned;
    return {
      plan,
      phase: this.phase,
      message: this.message,
      // Not before the worker has answered, because until then the page
      // cannot say what the pairing would replace.
      canPair:
        plan.kind === "ready" &&
        this.context !== undefined &&
        this.phase !== "pairing" &&
        this.phase !== "paired",
    };
  }

  private emit(): void {
    this.deps.onView(this.view());
  }

  /** Reads the current connection, which is what the replace warning names. */
  async load(): Promise<void> {
    try {
      const answer = await this.deps.send({ type: "bb/status" });
      if (answer.type === "status") {
        this.context = { serverUrl: answer.status.serverUrl, enrolled: answer.status.enrolled };
      } else if (answer.type === "error") {
        this.message = answer.message;
      }
    } catch {
      this.message = NO_WORKER;
    }
    this.emit();
  }

  setInput(text: string): void {
    if (this.phase === "pairing") {
      return;
    }
    this.input = text;
    this.phase = "editing";
    this.message = this.context ? "" : this.message;
    this.emit();
  }

  async pair(): Promise<void> {
    const view = this.view();
    if (!view.canPair || view.plan.kind !== "ready") {
      return;
    }
    const plan = view.plan;
    this.phase = "pairing";
    this.message = "";
    this.emit();
    try {
      const answer = await this.deps.send({ type: "bb/pair", code: plan.code, server: plan.server });
      if (answer.type === "status") {
        this.context = { serverUrl: answer.status.serverUrl, enrolled: answer.status.enrolled };
        this.phase = "paired";
        this.message = `Paired. This Chrome is now connected to ${plan.origin}.`;
      } else if (answer.type === "error") {
        this.phase = "failed";
        this.message = answer.message;
      } else {
        this.phase = "failed";
        this.message = "The extension gave an answer this page does not understand.";
      }
    } catch {
      this.phase = "failed";
      this.message = NO_WORKER;
    }
    this.emit();
  }
}
