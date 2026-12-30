import { AudDConnectionError, isUserAbortError, networkErrorMessage } from "./errors.js";
import type { HttpResponse } from "./http.js";

/**
 * Cost-aware retry classes.
 *
 * - READ        — idempotent reads (`streams.list`, `streams.getCallbackUrl`,
 *                 `streams.plays`, `streams.report`, `customCatalog.list`, …):
 *                 retry on 408/429/5xx + any connection error.
 * - RECOGNITION — `recognize`, `recognizeEnterprise`, `advanced.findLyrics`:
 *                 retry on pre-upload connection failures + 5xx.
 *                 DO NOT retry on read-timeout-after-upload (cost protection).
 * - MUTATING    — `streams.add`, `streams.delete`, `customCatalog.delete`, etc.:
 *                 retry only on pre-upload connection failures. DO NOT retry
 *                 5xx (the side effect may have happened).
 * - NONE        — `customCatalog.add`: sent once, never retried
 *                 automatically. The caller checks the error before sending
 *                 it again (an upload to an `audio_id` that already holds a
 *                 song replaces it).
 */
export type RetryClass = "read" | "recognition" | "mutating" | "none";

export interface RetryPolicy {
  retryClass: RetryClass;
  maxAttempts: number;
  backoffFactorMs: number;
  backoffMaxMs: number;
}

export const DEFAULT_BACKOFF_FACTOR_MS = 500;
export const DEFAULT_BACKOFF_MAX_MS = 30_000;
export const DEFAULT_MAX_ATTEMPTS = 3;

const HTTP_REQUEST_TIMEOUT = 408;
const HTTP_TOO_MANY_REQUESTS = 429;
const HTTP_SERVER_ERROR_FLOOR = 500;

/** Node's message for a server that hangs up during the TLS handshake; its code is a plain ECONNRESET. */
const TLS_HANDSHAKE_CUT =
  "Client network socket disconnected before secure TLS connection was established";

export function defaultPolicy(retryClass: RetryClass): RetryPolicy {
  return {
    retryClass,
    maxAttempts: DEFAULT_MAX_ATTEMPTS,
    backoffFactorMs: DEFAULT_BACKOFF_FACTOR_MS,
    backoffMaxMs: DEFAULT_BACKOFF_MAX_MS,
  };
}

function backoffDelayMs(attempt: number, policy: RetryPolicy): number {
  const base = Math.min(policy.backoffFactorMs * 2 ** attempt, policy.backoffMaxMs);
  return base * (0.5 + Math.random());
}

/**
 * AbortError (or DOMException/AbortError) means the caller's AbortSignal
 * fired — could be pre- or post-upload, treated as post-upload conservatively
 * for cost-protection.
 */
function isAbortError(err: unknown): boolean {
  if (err === null || typeof err !== "object") return false;
  const e = err as { name?: unknown };
  return e.name === "AbortError";
}

/** `fetch()` reports every network failure as a `TypeError`. */
function isNetworkError(err: unknown): boolean {
  return err instanceof TypeError;
}

/**
 * True when the connection was never made, so the server can't have received
 * the request. The same `TypeError` also reports a connection that broke
 * after the upload; only its `cause` tells the two apart. Without a cause (in
 * browsers) the request may have been received, so the answer is no.
 */
function isPreUploadConnectionError(err: unknown): boolean {
  return isNetworkError(err) && failedToConnect((err as { cause?: unknown }).cause);
}

function failedToConnect(cause: unknown): boolean {
  if (cause === null || typeof cause !== "object") return false;
  const c = cause as { code?: unknown; syscall?: unknown; message?: unknown; errors?: unknown };
  // A host with several addresses: one error for each address that was tried.
  if (Array.isArray(c.errors)) return c.errors.length > 0 && c.errors.every(failedToConnect);
  return (
    c.syscall === "getaddrinfo" ||
    c.syscall === "connect" ||
    c.code === "UND_ERR_CONNECT_TIMEOUT" ||
    c.message === TLS_HANDSHAKE_CUT
  );
}

function shouldRetryResponse(resp: HttpResponse, retryClass: RetryClass): boolean {
  const s = resp.httpStatus;
  switch (retryClass) {
    case "read":
      return (
        s === HTTP_REQUEST_TIMEOUT ||
        s === HTTP_TOO_MANY_REQUESTS ||
        s >= HTTP_SERVER_ERROR_FLOOR
      );
    case "recognition":
      return s >= HTTP_SERVER_ERROR_FLOOR;
    case "mutating":
      return false;
    case "none":
      return false;
  }
}

function shouldRetryError(err: unknown, retryClass: RetryClass): boolean {
  switch (retryClass) {
    case "read":
      // Idempotent reads can be retried freely, whether or not the server
      // received the request.
      return isNetworkError(err) || isAbortError(err);
    case "recognition":
      // Pre-upload only — explicitly NOT a timeout or a connection that broke
      // after the upload (cost protection).
      return isPreUploadConnectionError(err);
    case "mutating":
      // Pre-upload only — server-side side-effect may have happened.
      return isPreUploadConnectionError(err);
    case "none":
      // customCatalog.add: sent once; the caller decides whether to resend.
      return false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function retry<T extends HttpResponse>(
  fn: () => Promise<T>,
  policy: RetryPolicy,
): Promise<T> {
  // Every call makes at least one attempt, whatever `maxRetries` says.
  const maxAttempts = Math.max(1, Math.trunc(policy.maxAttempts) || 1);
  let lastError: unknown;
  let lastResp: T | undefined;
  let haveResp = false;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const resp = await fn();
      if (!shouldRetryResponse(resp, policy.retryClass)) return resp;
      lastResp = resp;
      haveResp = true;
      lastError = undefined;
    } catch (err) {
      if (!shouldRetryError(err, policy.retryClass)) throw err;
      lastError = err;
      haveResp = false;
      if (attempt + 1 >= maxAttempts) throw err;
    }
    if (attempt + 1 >= maxAttempts) break;
    await sleep(backoffDelayMs(attempt, policy));
  }
  if (haveResp && lastResp !== undefined) return lastResp;
  throw lastError;
}

/**
 * Run `fn` under the retry policy and map transport-level failures onto
 * {@link AudDConnectionError}:
 *
 * - caller-cancelled requests (their AbortSignal fired) → cancellation
 *   message, never retried;
 * - `TypeError` from fetch (DNS/TCP/TLS) → network error;
 * - `AbortError` (the SDK's own timeout) → timeout message.
 */
export async function runRetried<T extends HttpResponse>(
  fn: () => Promise<T>,
  policy: RetryPolicy,
): Promise<T> {
  try {
    return await retry(fn, policy);
  } catch (err) {
    if (isUserAbortError(err)) {
      throw new AudDConnectionError("Request was cancelled by the caller's AbortSignal", err);
    }
    if (err instanceof TypeError) {
      throw new AudDConnectionError(networkErrorMessage(err), err);
    }
    if (err !== null && typeof err === "object" && (err as { name?: string }).name === "AbortError") {
      throw new AudDConnectionError("Request was aborted (timeout)", err);
    }
    throw err;
  }
}
