// Getting a result back to the server.
//
// This is the least glamorous part of the extension and the one with the
// worst failure mode. The side effect already happened in a human's
// browser. If the result does not land, the agent waits out its whole
// timeout and then learns nothing about what was done on its behalf.
//
// So: retry a transient failure with backoff, and stop dead on a permanent
// one. Which is which is decided by the error code the server named, not by
// the status on its own, because the same 409 means "already complete,
// nothing more to do" and a 500 means "ask again".
//
// A payload too big for a result body goes to POST /v1/blobs and the result
// names the blob. Bytes never travel through the stream.

import { postResult, uploadBlob } from "./api.js";
import { logger } from "./log.js";
import type { ApiConfig } from "./api.js";
import type { Clock } from "./clock.js";
import type { ResultRequest } from "./protocol.js";

const log = logger("upload");

/** How many times one result is attempted before the extension gives up. */
export const MAX_UPLOAD_ATTEMPTS = 5;

/** Backoff between attempts: min(500 * 2^n, 8000) ms with full jitter. */
export const UPLOAD_BACKOFF_BASE_MS = 500;
export const UPLOAD_BACKOFF_CAP_MS = 8000;

/**
 * The largest result body the extension will send inline. The server caps a
 * result at 1 MiB; this sits below that so a handler that forgot to spill
 * into a blob fails here, with a message naming the size, rather than as a
 * 413 that reads like a network problem.
 */
export const MAX_INLINE_RESULT_BYTES = 512 * 1024;

export type UploadOutcome =
  /** The server recorded it. */
  | "accepted"
  /** The server already had this exact result, which makes a retry safe. */
  | "duplicate"
  /** The server will never take it: already complete, unknown or expired. */
  | "terminal"
  /** Retries ran out. The action's zombie expiry is what closes it now. */
  | "gaveUp"
  /** The body is over the inline cap and belongs in a blob. */
  | "tooLarge"
  /** There is no browser credential yet, so there is nobody to post to. */
  | "noCredential"
  /** A stop or a reset dropped the retry. */
  | "abandoned";

export interface UploadDeps {
  clock: Clock;
  random(): number;
  fetchImpl: typeof fetch;
  /** The browser credential, or undefined before enrolment. */
  config(): ApiConfig | undefined;
}

/**
 * Error codes that mean the server has made up its mind. Retrying any of
 * these is asking the same question and getting the same answer, slower.
 */
const TERMINAL_CODES = new Set([
  "already_complete",
  "no_action",
  "expired",
  "bad_id",
  "bad_request",
  "not_owner",
  "revoked",
  "no_browser",
  "too_large",
  "length_required",
]);

export class ResultUploader {
  /** Set while a stop or a reset is dropping everything in flight. */
  private abandoned = false;

  constructor(private readonly deps: UploadDeps) {}

  /** Lets a new stream's uploads run after a stop was resumed. */
  resume(): void {
    this.abandoned = false;
  }

  /** Drops every retry in flight. The kill switch and the soft reset use it. */
  abandon(): void {
    this.abandoned = true;
  }

  /** POST /v1/results, with retries. */
  async post(result: ResultRequest): Promise<UploadOutcome> {
    const size = bodySize(result);
    if (size > MAX_INLINE_RESULT_BYTES) {
      log.error(
        `the result for ${result.actionId} is ${size} bytes, over the ${MAX_INLINE_RESULT_BYTES} byte inline cap, so it was not sent`,
      );
      return "tooLarge";
    }
    return this.attempt(async (config) => {
      const response = await postResult(config, { fetchImpl: this.deps.fetchImpl }, result);
      if (response.ok) {
        return response.body.duplicate === true ? "duplicate" : "accepted";
      }
      return { status: response.status, code: response.error.code };
    }, `result ${result.actionId}`);
  }

  /**
   * POST /v1/blobs. Returns the blob id, or undefined when the upload did
   * not land: a screenshot that failed to upload is a failed action, not a
   * failed extension, and the handler decides what to say about it.
   */
  async uploadBytes(
    actionId: string,
    bytes: Uint8Array,
    contentType: string,
  ): Promise<string | undefined> {
    let blobId: string | undefined;
    const outcome = await this.attempt(async (config) => {
      const response = await uploadBlob(
        config,
        { fetchImpl: this.deps.fetchImpl },
        actionId,
        bytes,
        contentType,
      );
      if (response.ok) {
        blobId = response.body.blobId;
        return "accepted";
      }
      return { status: response.status, code: response.error.code };
    }, `blob for ${actionId}`);
    return outcome === "accepted" ? blobId : undefined;
  }

  /** The same, for a payload that is JSON rather than bytes. */
  async uploadJson(actionId: string, value: unknown): Promise<string | undefined> {
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    return this.uploadBytes(actionId, bytes, "application/json");
  }

  private async attempt(
    call: (config: ApiConfig) => Promise<UploadOutcome | { status: number; code: string }>,
    what: string,
  ): Promise<UploadOutcome> {
    for (let attempt = 0; attempt < MAX_UPLOAD_ATTEMPTS; attempt++) {
      if (this.abandoned) {
        return "abandoned";
      }
      const config = this.deps.config();
      if (!config) {
        return "noCredential";
      }
      const outcome = await call(config);
      if (typeof outcome === "string") {
        return outcome;
      }
      if (TERMINAL_CODES.has(outcome.code)) {
        log.info(`the server will not take the ${what}: ${outcome.code}`);
        return "terminal";
      }
      if (outcome.status >= 400 && outcome.status < 500 && outcome.status !== 429) {
        // A 4xx that is not rate limiting is a request this extension got
        // wrong. Sending it again unchanged asks the same question.
        log.warn(`the ${what} was refused with ${outcome.status} ${outcome.code}`);
        return "terminal";
      }
      if (attempt + 1 < MAX_UPLOAD_ATTEMPTS) {
        await this.wait(attempt);
      }
    }
    log.error(`gave up posting the ${what} after ${MAX_UPLOAD_ATTEMPTS} attempts`);
    return "gaveUp";
  }

  /** min(500 * 2^n, 8000) ms with full jitter, and interruptible by a stop. */
  private wait(attempt: number): Promise<void> {
    const ceiling = Math.min(UPLOAD_BACKOFF_BASE_MS * 2 ** attempt, UPLOAD_BACKOFF_CAP_MS);
    const delay = Math.max(1, Math.floor(ceiling * this.deps.random()));
    return new Promise<void>((resolve) => {
      this.deps.clock.setTimeout(resolve, delay);
    });
  }
}

function bodySize(result: ResultRequest): number {
  try {
    return JSON.stringify(result).length;
  } catch {
    // A result with a cycle in it cannot be sent at all, and reporting it as
    // oversize gets the same refusal with a clearer log line.
    return Number.MAX_SAFE_INTEGER;
  }
}
