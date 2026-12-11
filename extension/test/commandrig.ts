// A whole executor with fake everything, for the command tests.
//
// Each command test wants the same five things: a tab to aim at, a
// debugger that answers, a record of the CDP calls that were made, the
// result that was posted, and the activity entry that went with it. Setting
// that up inline is a hundred lines per file, so it is here once.
//
// The interesting part is the page bridge. A page command is sent as
// `(function probeElement(arg){...})({"selector":"#a"})`, so the fake reads
// the function's NAME out of the expression and calls whatever the test
// registered for it, with the real argument. The test says what the page
// would have answered; the handler under test does the rest for real.

import { ActivityRecorder } from "../src/activity.js";
import { Executor } from "../src/executor.js";
import { NavigationWatch } from "../src/navwatch.js";
import { DEFAULT_SETTINGS, type ActionFrame, type ActivityEntry, type Settings } from "../src/protocol.js";
import {
  FakeDebugger,
  FakeTabs,
  ManualClock,
  flush,
  installChrome,
  quiet,
  uninstallChrome,
  type FakeChrome,
} from "./harness.js";
import type { ApiConfig } from "../src/api.js";
import type { OverlayPayload } from "../src/overlay.js";
import type { ScanHit, ScanProbe } from "../src/scan.js";
import { LOCATE_SOURCE } from "../src/page.js";

const config: ApiConfig = {
  baseUrl: "https://browser-bridge.viktorbarzin.me",
  credential: { browserId: "b_one", browserKey: "k".repeat(43) },
  extensionVersion: "0.1.0",
};

export interface Posted {
  url: string;
  body: Record<string, unknown>;
  contentType: string;
  raw: unknown;
}

export interface CdpCall {
  tabId: number;
  method: string;
  params: unknown;
}

/** What a page function was asked, and what the test says the page answers. */
export type PageAnswer = (arg: Record<string, unknown>) => unknown;

/** Pulls the page function's name out of what inPage() built. */
export function pageFunctionName(expression: string): string | undefined {
  const named = /^\(\s*(?:async\s+)?function\s+([A-Za-z0-9_$]+)/.exec(expression);
  return named?.[1];
}

/** And its argument, which the test usually wants to assert on. */
export function pageFunctionArg(composed: string): Record<string, unknown> {
  // The shape is always `(FN)(ARG, LOCATE)`. With the locator engine's
  // known source taken off the end it is `(FN)(ARG)`, so the call's own
  // parenthesis is the last `)(` in the string. A body containing one would
  // confuse this, and none of the page functions has one.
  const tail = `, ${LOCATE_SOURCE})`;
  const expression = composed.endsWith(tail) ? `${composed.slice(0, -tail.length)})` : composed;
  const opened = expression.lastIndexOf(")(");
  if (opened < 0) {
    return {};
  }
  const json = expression.slice(opened + 2, expression.lastIndexOf(")"));
  try {
    const parsed: unknown = JSON.parse(json);
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export class CommandRig {
  readonly chrome: FakeChrome;
  readonly clock = new ManualClock();
  readonly tabs = new FakeTabs();
  readonly transport = new FakeDebugger();
  readonly activity: ActivityRecorder;
  readonly executor: Executor;
  readonly posts: Posted[] = [];
  readonly mirrored: ActivityEntry[] = [];
  readonly accepted: string[] = [];
  readonly injections: Array<{ tabId: number; payload: OverlayPayload }> = [];
  /** serverTime minus this machine's clock, for the skew tests. */
  skewMs = 0;
  readonly scans: Array<{ tabId: number; probe: ScanProbe }> = [];
  readonly navigation = new NavigationWatch();
  settings: Settings = { ...DEFAULT_SETTINGS };
  /** What the fake scanner answers. A test replaces it. */
  scanAnswer: (probe: ScanProbe) => ScanHit | null = () => null;
  /** What the server says to a blob upload. */
  blobId = "bl_one";

  private readonly pages = new Map<string, PageAnswer>();
  private readonly plain = new Map<string, unknown>();
  private counter = 0;

  constructor() {
    quiet();
    this.chrome = installChrome();
    this.activity = new ActivityRecorder({
      clock: this.clock,
      push: async (entries) => {
        this.mirrored.push(...entries);
        return true;
      },
      mirrorEnabled: () => true,
    });

    this.transport.sendHandler = async (_tabId, method, params) => this.answerCdp(method, params);

    this.executor = new Executor(
      {
        apiConfig: () => config,
        activity: this.activity,
        onResultAccepted: async (actionId) => {
          this.accepted.push(actionId);
        },
        navigation: this.navigation,
        settings: () => this.settings,
        serverSkewMs: () => this.skewMs,
      },
      {
        clock: this.clock,
        random: () => 0.5,
        version: () => "0.1.0",
        tabs: this.tabs,
        transport: this.transport,
        injector: {
          execute: async (tabId, _func, args) => {
            this.injections.push({ tabId, payload: args[0] });
            return true;
          },
        },
        grouping: {
          group: async (opts) => opts.groupId ?? 100,
          updateGroup: async () => undefined,
        },
        scanner: {
          readiness: async () => ({ readyState: "complete", kids: 3, chars: 40 }),
          scan: async (tabId, probe) => {
            this.scans.push({ tabId, probe });
            return this.scanAnswer(probe);
          },
        },
        fetchImpl: async (input, init) => {
          const url = typeof input === "string" ? input : String(input);
          const headers = new Headers(init?.headers as HeadersInit | undefined);
          let body: Record<string, unknown> = {};
          let raw: unknown = init?.body;
          if (typeof init?.body === "string") {
            body = JSON.parse(init.body) as Record<string, unknown>;
            raw = init.body;
          }
          this.posts.push({
            url,
            body,
            contentType: headers.get("Content-Type") ?? "",
            raw,
          });
          if (url.includes("/v1/blobs")) {
            // An empty blobId is how a test says the server refused it.
            return this.blobId === ""
              ? new Response(JSON.stringify({ error: { code: "too_large", message: "no" } }), {
                  status: 413,
                })
              : new Response(JSON.stringify({ blobId: this.blobId, bytes: 12, expiresAt: 0 }), {
                  status: 200,
                });
          }
          return new Response(JSON.stringify({ ok: true, accepted: 1 }), { status: 200 });
        },
      },
    );
  }

  async start(seed: Array<{ id: number } & Record<string, unknown>> = [{ id: 4471 }]): Promise<void> {
    await this.activity.load();
    this.tabs.seed(seed as Parameters<FakeTabs["seed"]>[0]);
    await this.executor.prepare();
  }

  stop(): void {
    uninstallChrome();
  }

  /** What a named page function answers when a handler calls it. */
  page(name: string, answer: PageAnswer): void {
    this.pages.set(name, answer);
  }

  /** What one raw Runtime.evaluate expression answers, matched by substring. */
  expression(contains: string, value: unknown): void {
    this.plain.set(contains, value);
  }

  /** What a CDP method other than Runtime.evaluate answers. */
  reply(method: string, value: unknown): void {
    this.plain.set(`cdp:${method}`, value);
  }

  handleFor(chromeTabId: number): Promise<string> {
    return this.executor.handleFor(chromeTabId);
  }

  cdpCalls(method?: string): CdpCall[] {
    return this.transport.calls.filter((call) => method === undefined || call.method === method);
  }

  /** Every Runtime.evaluate the handler sent, as its page function name. */
  pageCalls(): string[] {
    return this.transport.calls
      .filter((call) => call.method === "Runtime.evaluate")
      .map((call) => pageFunctionName(String((call.params as { expression?: string })?.expression ?? "")))
      .filter((name): name is string => name !== undefined);
  }

  results(): Array<Record<string, unknown>> {
    return this.posts.filter((post) => post.url.endsWith("/v1/results")).map((post) => post.body);
  }

  blobs(): Posted[] {
    return this.posts.filter((post) => post.url.includes("/v1/blobs"));
  }

  entries(kind?: string): ActivityEntry[] {
    return this.activity.recent(200).filter((entry) => kind === undefined || entry.kind === kind);
  }

  frame(over: Partial<ActionFrame> & { type: ActionFrame["type"] }): ActionFrame {
    this.counter += 1;
    return {
      v: 1,
      seq: this.counter,
      actionId: `a_${this.counter}`,
      sessionId: "s_one",
      createdAt: this.clock.now(),
      timeoutMs: 60000,
      expiresAt: this.clock.now() + 90000,
      lane: "serial",
      replay: false,
      agentLabel: "wizard@devvm",
      ...over,
    };
  }

  /** Submits one action and waits for its result to be posted. */
  async run(
    type: ActionFrame["type"],
    actionParams: Record<string, unknown>,
    over: Partial<ActionFrame> = {},
  ): Promise<Record<string, unknown>> {
    const before = this.results().length;
    this.executor.submit(this.frame({ type, params: actionParams, ...over }));
    for (let i = 0; i < 40; i++) {
      await flush(2);
      if (this.results().length > before) {
        const posted = this.results()[this.results().length - 1];
        if (posted) {
          return posted;
        }
      }
      this.clock.advance(300);
    }
    throw new Error(`${type} never posted a result`);
  }

  /** The result body of a successful action, or a thrown description of the error. */
  async ok(
    type: ActionFrame["type"],
    actionParams: Record<string, unknown>,
    over: Partial<ActionFrame> = {},
  ): Promise<Record<string, unknown>> {
    const body = await this.run(type, actionParams, over);
    if (body["ok"] !== true) {
      throw new Error(`${type} failed: ${JSON.stringify(body["error"])}`);
    }
    return body["result"] as Record<string, unknown>;
  }

  /** The error of a failed action. */
  async fails(
    type: ActionFrame["type"],
    actionParams: Record<string, unknown>,
    over: Partial<ActionFrame> = {},
  ): Promise<{ code: string; message: string; hint?: string }> {
    const body = await this.run(type, actionParams, over);
    if (body["ok"] !== false) {
      throw new Error(`${type} was expected to fail and returned ${JSON.stringify(body["result"])}`);
    }
    return body["error"] as { code: string; message: string; hint?: string };
  }

  /** Delivers a CDP event, as Chrome would. */
  fireEvent(tabId: number, method: string, params: unknown): void {
    this.transport.fireEvent(tabId, method, params);
  }

  private answerCdp(method: string, params: unknown): unknown {
    if (method === "Runtime.evaluate") {
      const expression = String((params as { expression?: string })?.expression ?? "");
      const name = pageFunctionName(expression);
      if (name !== undefined) {
        const answer = this.pages.get(name);
        if (!answer) {
          throw new Error(`the rig has no page answer for ${name}`);
        }
        return { result: { type: "object", value: answer(pageFunctionArg(expression)) } };
      }
      for (const [needle, value] of this.plain) {
        if (!needle.startsWith("cdp:") && expression.includes(needle)) {
          return value;
        }
      }
      return { result: { type: "undefined", value: undefined } };
    }
    const canned = this.plain.get(`cdp:${method}`);
    return canned ?? {};
  }
}
