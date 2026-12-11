// The extension's outbound HTTP calls. Everything except GET /v1/stream,
// which is stream.ts.
//
// Every call here carries the browser credential in headers. None of them
// ever puts a credential in a query string, and none of them sends bytes
// through the stream: a large result goes to POST /v1/blobs and the result
// body names the blob.

import { routes } from "./config.js";
import { logger } from "./log.js";
import {
  HEADER_BROWSER_ID,
  HEADER_BROWSER_KEY,
  HEADER_EXTENSION_VERSION,
  type ActivityEntry,
  type QueueStateRequest,
  type ResultRequest,
  type WireError,
} from "./protocol.js";
import type { StreamCredential } from "./stream.js";

const log = logger("api");

export interface ApiConfig {
  baseUrl: string;
  credential: StreamCredential;
  extensionVersion: string;
}

export interface ApiDeps {
  fetchImpl: typeof fetch;
}

/** What a call returned: the parsed body, or the error the server named. */
export type ApiResult<T> = { ok: true; body: T } | { ok: false; status: number; error: WireError };

function headers(config: ApiConfig): Record<string, string> {
  return {
    "Content-Type": "application/json",
    [HEADER_BROWSER_ID]: config.credential.browserId,
    [HEADER_BROWSER_KEY]: config.credential.browserKey,
    [HEADER_EXTENSION_VERSION]: config.extensionVersion,
  };
}

async function readError(response: Response): Promise<WireError> {
  try {
    const body = (await response.json()) as { error?: WireError };
    if (body?.error && typeof body.error.code === "string") {
      return body.error;
    }
  } catch {
    // A refusal with no JSON body still has a status.
  }
  return {
    code: "internal",
    message: `${response.status} ${response.statusText}`.trim(),
    retryable: response.status >= 500,
  };
}

async function post<T>(
  config: ApiConfig,
  deps: ApiDeps,
  url: string,
  body: unknown,
): Promise<ApiResult<T>> {
  try {
    const response = await deps.fetchImpl(url, {
      method: "POST",
      headers: headers(config),
      body: JSON.stringify(body),
      cache: "no-store",
      credentials: "omit",
    });
    if (!response.ok) {
      return { ok: false, status: response.status, error: await readError(response) };
    }
    const parsed = (await response.json()) as T;
    return { ok: true, body: parsed };
  } catch (err) {
    log.warn(`POST ${url} failed`, err);
    return {
      ok: false,
      status: 0,
      error: { code: "internal", message: String(err), retryable: true },
    };
  }
}

export interface ResultResponse {
  ok: boolean;
  duplicate?: boolean;
}

/** POST /v1/results. One result for one action. */
export function postResult(
  config: ApiConfig,
  deps: ApiDeps,
  body: ResultRequest,
): Promise<ApiResult<ResultResponse>> {
  return post<ResultResponse>(config, deps, routes(config.baseUrl).results, body);
}

export interface ActivityPushResponse {
  accepted: number;
}

/**
 * POST /v1/activity. The extension's own ring buffer stays authoritative;
 * this mirror exists so the web UI and the CLI can show the same feed.
 */
export function postActivity(
  config: ApiConfig,
  deps: ApiDeps,
  entries: readonly ActivityEntry[],
): Promise<ApiResult<ActivityPushResponse>> {
  return post<ActivityPushResponse>(config, deps, routes(config.baseUrl).activity, { entries });
}

/**
 * POST /v1/queue-state. Sent every 10 s while the queue is non-empty and once
 * on the transition to empty. The record has a 25 s TTL, so it clears itself
 * when the extension stops reporting.
 */
export function postQueueState(
  config: ApiConfig,
  deps: ApiDeps,
  state: QueueStateRequest,
): Promise<ApiResult<{ ok: boolean }>> {
  return post<{ ok: boolean }>(config, deps, routes(config.baseUrl).queueState, state);
}

/**
 * POST /v1/control/stop, best effort. The local teardown has already
 * happened by the time this is called, and a failure here changes nothing:
 * the case where a human most wants to stop an agent includes the case where
 * the network is the problem.
 */
export async function postStop(config: ApiConfig, deps: ApiDeps): Promise<boolean> {
  const result = await post<{ stopEpoch: number }>(config, deps, routes(config.baseUrl).controlStop, {
    browserId: config.credential.browserId,
  });
  return result.ok;
}

export interface BlobUploadResponse {
  blobId: string;
  bytes: number;
  expiresAt: number;
}

/**
 * POST /v1/blobs. The payloads too big for a result body: a screenshot, the
 * tail of a long read, a captured response body.
 *
 * The body is raw bytes with its own Content-Type, and fetch sets
 * Content-Length from them, which the server requires: an upload with no
 * length is refused with 411, and that is what stops a chunked upload
 * sidestepping the size cap.
 */
export async function uploadBlob(
  config: ApiConfig,
  deps: ApiDeps,
  actionId: string,
  bytes: Uint8Array,
  contentType: string,
): Promise<ApiResult<BlobUploadResponse>> {
  const url = `${routes(config.baseUrl).blobs}?actionId=${encodeURIComponent(actionId)}`;
  try {
    const response = await deps.fetchImpl(url, {
      method: "POST",
      headers: {
        "Content-Type": contentType,
        [HEADER_BROWSER_ID]: config.credential.browserId,
        [HEADER_BROWSER_KEY]: config.credential.browserKey,
        [HEADER_EXTENSION_VERSION]: config.extensionVersion,
      },
      // A fresh ArrayBuffer view, because a Uint8Array over a shared buffer
      // is not a valid fetch body in every runtime this has to run in.
      body: bytes.slice().buffer as ArrayBuffer,
      cache: "no-store",
      credentials: "omit",
    });
    if (!response.ok) {
      return { ok: false, status: response.status, error: await readError(response) };
    }
    return { ok: true, body: (await response.json()) as BlobUploadResponse };
  } catch (err) {
    log.warn("a blob upload failed", err);
    return {
      ok: false,
      status: 0,
      error: { code: "internal", message: String(err), retryable: true },
    };
  }
}

export interface PairRedeemResponse {
  browserId: string;
  browserKey: string;
  owner: string;
  expiresAt: number;
}

/**
 * POST /v1/pair/redeem. The code is the credential on this route, because
 * the browser has no id and no key yet, so this is the one outbound call
 * that sends no browser headers.
 */
export async function redeemPairCode(
  baseUrl: string,
  deps: ApiDeps,
  code: string,
  extensionId: string,
  label: string,
): Promise<ApiResult<PairRedeemResponse>> {
  try {
    const response = await deps.fetchImpl(routes(baseUrl).pairRedeem, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, extensionId, label }),
      cache: "no-store",
      credentials: "omit",
    });
    if (!response.ok) {
      return { ok: false, status: response.status, error: await readError(response) };
    }
    return { ok: true, body: (await response.json()) as PairRedeemResponse };
  } catch (err) {
    log.warn("redeeming a pair code failed", err);
    return {
      ok: false,
      status: 0,
      error: { code: "internal", message: String(err), retryable: true },
    };
  }
}
