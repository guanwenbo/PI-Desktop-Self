/**
 * Transient-error retry for MoA reference and decision calls
 * (REQ-20261217-pi-moa-mode, design 6.4 / 6.5).
 *
 * Only transient provider/network/rate-limit failures are retried. The total
 * attempt count is hard-capped at three (first try included), each wait grows
 * exponentially with positive jitter, and an AbortSignal stops both the call
 * and any backoff wait immediately. Non-transient errors return at once.
 */
import { classifyAgentError } from "../agent-errors.js";
import { delayWithAbort } from "../provider-retry.js";

/** Hard ceiling on total attempts per call (first try included), design 6.4. */
export const MOA_TRANSIENT_MAX_ATTEMPTS = 3;
export const MOA_RETRY_INITIAL_DELAY_MS = 1_000;
export const MOA_RETRY_MAX_DELAY_MS = 30_000;
export const MOA_RETRY_JITTER_FACTOR = 0.25;

export type MoaRetryAttemptInfo = {
  /** 1-based attempt that just failed. */
  attempt: number;
  delayMs: number;
  error: unknown;
};

export type MoaRetryOptions = {
  /** Total attempts including the first; clamped to [1, MOA_TRANSIENT_MAX_ATTEMPTS]. */
  maxAttempts?: number;
  signal?: AbortSignal;
  /** Test seams; production uses the abortable timer and Math.random. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
  onRetry?: (info: MoaRetryAttemptInfo) => void;
};

export type MoaRetryOutcome<T> =
  | { ok: true; value: T; attempts: number }
  | { ok: false; error: unknown; attempts: number; aborted: boolean };

const TERMINAL_ERROR_CODES = new Set([
  "TURN_ABORTED",
  "ABORT_ERR",
  "PROVIDER_UNAUTHORIZED",
  "CONTEXT_TOO_LARGE",
  "MODEL_NOT_CONFIGURED",
  "REQUEST_TOO_LARGE",
  "INTERNAL",
  "EMPTY_COMPLETION",
  "CONTEXT_COMPACTION_FAILED",
  "VALIDATION_FAILED",
]);

const TRANSIENT_ERROR_CODES = new Set([
  "PROVIDER_RATE_LIMITED",
  "NETWORK_ERROR",
  "TIMEOUT",
  "STREAM_FAILED",
  "HOST_OVERLOADED",
  "HOST_UNAVAILABLE",
]);

const TRANSIENT_NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "ESOCKETTIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

const TRANSIENT_MESSAGE_PATTERN =
  /rate.?limit|too many requests|overload|service unavailable|bad gateway|gateway timeout|try again|temporar|connection reset|socket hang up|fetch failed|network error|ECONNRESET|ETIMEDOUT|ENOTFOUND|EPIPE|stream stalled/i;

/**
 * Stable string error code of a failure, looking through the shapes the
 * repository produces: `errorCode`, a nested `data.errorCode` (host RPC wire
 * errors carry a numeric `code` plus the string code here), a string `code`,
 * and the `cause` chain. Exported so MoA consumers (`policy.ts`) classify
 * host RPC failures the same way the retry logic does.
 */
export function readMoaErrorCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current; depth += 1) {
    if (current === null || typeof current !== "object") return undefined;
    const record = current as Record<string, unknown>;
    if (typeof record.errorCode === "string" && record.errorCode.length > 0) return record.errorCode;
    const data = record.data;
    if (data !== null && typeof data === "object") {
      const nested = (data as Record<string, unknown>).errorCode;
      if (typeof nested === "string" && nested.length > 0) return nested;
    }
    if (typeof record.code === "string" && record.code.length > 0) return record.code;
    current = record.cause;
  }
  return undefined;
}

function readRetriableHint(error: unknown): boolean | undefined {
  if (error === null || typeof error !== "object") return undefined;
  const record = error as Record<string, unknown>;
  const data = record.data;
  if (data !== null && typeof data === "object") {
    const flag = (data as Record<string, unknown>).retriable;
    if (typeof flag === "boolean") return flag;
  }
  if (typeof record.retriable === "boolean") return record.retriable;
  return undefined;
}

/** Whether the error is a cancellation (user Stop or an aborted request). */
export function isMoaAbortError(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const record = error as Record<string, unknown>;
  if (record.name === "AbortError") return true;
  if (record.stopReason === "aborted") return true;
  const code = readMoaErrorCode(error);
  return code === "TURN_ABORTED" || code === "ABORT_ERR";
}

/**
 * Whether a failed MoA call may be retried. Provider/network/rate-limit
 * failures are transient; cancellation, auth, context, model-config and
 * malformed-request failures are terminal.
 */
export function isTransientMoaError(error: unknown): boolean {
  if (error === undefined || error === null) return false;
  if (isMoaAbortError(error)) return false;
  const code = readMoaErrorCode(error);
  if (code !== undefined && TERMINAL_ERROR_CODES.has(code)) return false;
  const retriableHint = readRetriableHint(error);
  if (retriableHint === false) return false;
  if (
    code !== undefined &&
    (TRANSIENT_ERROR_CODES.has(code) || TRANSIENT_NETWORK_CODES.has(code))
  ) {
    return true;
  }
  if (retriableHint === true) return true;
  const classified = classifyAgentError(error);
  if (!classified.retriable) return false;
  if (TRANSIENT_ERROR_CODES.has(classified.code)) return true;
  if (classified.code === "PROVIDER_ERROR") {
    const status = classified.details?.providerStatus;
    if (typeof status === "number") return status === 408 || status === 429 || status >= 500;
    // An error that explicitly carries PROVIDER_ERROR and is still classified
    // retriable is a provider-side failure (no transport hint needed). Plain
    // errors need a transient hint in their message.
    if (code === "PROVIDER_ERROR") return true;
    return TRANSIENT_MESSAGE_PATTERN.test(classified.message);
  }
  return false;
}

/** Clamp a requested attempt budget to the hard ceiling of three attempts. */
export function normalizeMoaMaxAttempts(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return MOA_TRANSIENT_MAX_ATTEMPTS;
  return Math.min(MOA_TRANSIENT_MAX_ATTEMPTS, Math.max(1, Math.floor(value)));
}

/**
 * Exponential backoff with positive jitter for the failed attempt `attempt`
 * (1-based): 1s, 2s, ... capped at 30s, plus up to 25% jitter.
 */
export function moaRetryDelayMs(attempt: number, random: number = Math.random()): number {
  const safeAttempt = Number.isFinite(attempt) ? Math.max(1, Math.floor(attempt)) : 1;
  const base = MOA_RETRY_INITIAL_DELAY_MS * 2 ** (safeAttempt - 1);
  const jitter = Number.isFinite(random) ? Math.min(1, Math.max(0, random)) : 0;
  return Math.min(
    MOA_RETRY_MAX_DELAY_MS,
    Math.ceil(base + base * MOA_RETRY_JITTER_FACTOR * jitter),
  );
}

function moaAbortError(): Error {
  return Object.assign(new Error("MoA call aborted"), {
    name: "AbortError",
    errorCode: "TURN_ABORTED",
  });
}

/**
 * Run `operation` with bounded transient retry. The returned outcome reports
 * the attempts made (including the first try) so callers can record them in
 * telemetry; it never throws for an operation failure.
 */
export async function runMoaRetry<T>(
  operation: (attempt: number, signal?: AbortSignal) => Promise<T>,
  options: MoaRetryOptions = {},
): Promise<MoaRetryOutcome<T>> {
  const maxAttempts = normalizeMoaMaxAttempts(options.maxAttempts);
  const signal = options.signal;
  const sleep = options.sleep ?? delayWithAbort;
  const random = options.random ?? Math.random;
  let attempts = 0;
  for (;;) {
    if (signal?.aborted) {
      return { ok: false, error: moaAbortError(), attempts, aborted: true };
    }
    attempts += 1;
    try {
      const value = await operation(attempts, signal);
      return { ok: true, value, attempts };
    } catch (error) {
      if (signal?.aborted || isMoaAbortError(error)) {
        return { ok: false, error, attempts, aborted: true };
      }
      if (!isTransientMoaError(error) || attempts >= maxAttempts) {
        return { ok: false, error, attempts, aborted: false };
      }
      const delayMs = moaRetryDelayMs(attempts, random());
      options.onRetry?.({ attempt: attempts, delayMs, error });
      try {
        await sleep(delayMs, signal);
      } catch (sleepError) {
        return { ok: false, error: sleepError, attempts, aborted: true };
      }
    }
  }
}
