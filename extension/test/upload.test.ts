// Posting a result, and the retries behind it.
//
// A result that does not land is the worst failure the extension has: the
// side effect already happened in the human's browser and the agent is left
// waiting out a 60 second timeout for news of it. So the upload retries a
// transient failure and stops dead on a permanent one, and the two are told
// apart by the code the server named rather than by the status alone.

import { beforeEach, describe, expect, it } from "vitest";
import {
  MAX_UPLOAD_ATTEMPTS,
  MAX_INLINE_RESULT_BYTES,
  ResultUploader,
} from "../src/upload.js";
import { ManualClock, flush, quiet } from "./harness.js";
import type { ApiConfig } from "../src/api.js";

interface Reply {
  status: number;
  body: unknown;
}

class FakeServer {
  readonly requests: Array<{ url: string; method: string; body: unknown; headers: Headers }> = [];
  replies: Reply[] = [];
  networkErrors = 0;

  fetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : String(input);
    let body: unknown = init?.body;
    if (typeof init?.body === "string" && (init.headers as Record<string, string>)) {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    this.requests.push({
      url,
      method: init?.method ?? "GET",
      body,
      headers: new Headers(init?.headers as HeadersInit | undefined),
    });
    if (this.networkErrors > 0) {
      this.networkErrors -= 1;
      throw new TypeError("Failed to fetch");
    }
    const reply = this.replies.shift() ?? { status: 200, body: { ok: true } };
    return new Response(JSON.stringify(reply.body), {
      status: reply.status,
      headers: { "Content-Type": "application/json" },
    });
  };
}

const config: ApiConfig = {
  baseUrl: "https://browser-bridge.viktorbarzin.me",
  credential: { browserId: "b_one", browserKey: "k".repeat(43) },
  extensionVersion: "0.1.0",
};

describe("the result uploader", () => {
  let server: FakeServer;
  let clock: ManualClock;

  beforeEach(() => {
    quiet();
    server = new FakeServer();
    clock = new ManualClock();
  });

  function uploader(): ResultUploader {
    return new ResultUploader({
      clock,
      random: () => 1,
      fetchImpl: server.fetch,
      config: () => config,
    });
  }

  it("posts a result and reports that the server took it", async () => {
    const outcome = await uploader().post({ actionId: "a_1", ok: true, result: { url: "x" } });
    expect(outcome).toBe("accepted");
    expect(server.requests[0]?.url).toContain("/v1/results");
    expect(server.requests[0]?.headers.get("X-BB-Browser")).toBe("b_one");
  });

  it("reports a duplicate, which is what makes a retry safe", async () => {
    server.replies = [{ status: 200, body: { ok: true, duplicate: true } }];
    await expect(uploader().post({ actionId: "a_1", ok: true })).resolves.toBe("duplicate");
  });

  it("retries a server error and backs off between attempts", async () => {
    server.replies = [
      { status: 503, body: { error: { code: "store_unavailable", message: "redis" } } },
      { status: 200, body: { ok: true } },
    ];
    const pending = uploader().post({ actionId: "a_1", ok: true });
    await flush();
    expect(server.requests).toHaveLength(1);
    // Nothing else happens until the backoff elapses.
    clock.advance(1000);
    await flush();
    await expect(pending).resolves.toBe("accepted");
    expect(server.requests).toHaveLength(2);
  });

  it("retries a request that never reached the server", async () => {
    server.networkErrors = 1;
    const pending = uploader().post({ actionId: "a_1", ok: true });
    await flush();
    clock.advance(1000);
    await flush();
    await expect(pending).resolves.toBe("accepted");
  });

  it("gives up after a bounded number of attempts", async () => {
    for (let i = 0; i < MAX_UPLOAD_ATTEMPTS; i++) {
      server.replies.push({ status: 500, body: { error: { code: "internal", message: "boom" } } });
    }
    const pending = uploader().post({ actionId: "a_1", ok: true });
    for (let i = 0; i < MAX_UPLOAD_ATTEMPTS; i++) {
      await flush();
      clock.advance(30000);
    }
    await flush();
    await expect(pending).resolves.toBe("gaveUp");
    expect(server.requests).toHaveLength(MAX_UPLOAD_ATTEMPTS);
  });

  it("stops at once when the server says the action is already finished", async () => {
    server.replies = [
      { status: 409, body: { error: { code: "already_complete", message: "done" } } },
    ];
    await expect(uploader().post({ actionId: "a_1", ok: true })).resolves.toBe("terminal");
    expect(server.requests).toHaveLength(1);
  });

  it("stops at once when the action is unknown or expired", async () => {
    server.replies = [{ status: 404, body: { error: { code: "no_action", message: "gone" } } }];
    await expect(uploader().post({ actionId: "a_1", ok: true })).resolves.toBe("terminal");
    server.replies = [{ status: 410, body: { error: { code: "expired", message: "late" } } }];
    await expect(uploader().post({ actionId: "a_2", ok: true })).resolves.toBe("terminal");
    expect(server.requests).toHaveLength(2);
  });

  it("uploads bytes out of band, bound to the action that produced them", async () => {
    server.replies = [{ status: 201, body: { blobId: "bl_one", bytes: 4, expiresAt: 1 } }];
    const blobId = await uploader().uploadBytes(
      "a_1",
      new Uint8Array([1, 2, 3, 4]),
      "image/png",
    );
    expect(blobId).toBe("bl_one");
    const request = server.requests[0];
    expect(request?.url).toContain("/v1/blobs?actionId=a_1");
    expect(request?.headers.get("Content-Type")).toBe("image/png");
  });

  it("gives back nothing when a blob will not upload, so the action can still answer", async () => {
    server.replies = [
      { status: 413, body: { error: { code: "too_large", message: "over the cap" } } },
    ];
    await expect(
      uploader().uploadBytes("a_1", new Uint8Array([1]), "image/png"),
    ).resolves.toBeUndefined();
  });

  it("refuses a result body over the inline cap rather than letting the server refuse it", async () => {
    const huge = "x".repeat(MAX_INLINE_RESULT_BYTES + 10);
    await expect(uploader().post({ actionId: "a_1", ok: true, result: { text: huge } })).resolves.toBe(
      "tooLarge",
    );
    expect(server.requests).toHaveLength(0);
  });

  it("does nothing at all before the browser is enrolled", async () => {
    const orphan = new ResultUploader({
      clock,
      random: () => 1,
      fetchImpl: server.fetch,
      config: () => undefined,
    });
    await expect(orphan.post({ actionId: "a_1", ok: true })).resolves.toBe("noCredential");
    expect(server.requests).toHaveLength(0);
  });

  it("abandons its retries when the kill switch is pulled", async () => {
    server.replies = [{ status: 503, body: { error: { code: "store_unavailable", message: "x" } } }];
    const client = uploader();
    const pending = client.post({ actionId: "a_1", ok: true });
    await flush();
    client.abandon();
    clock.advance(30000);
    await flush();
    await expect(pending).resolves.toBe("abandoned");
    expect(server.requests).toHaveLength(1);
  });
});
