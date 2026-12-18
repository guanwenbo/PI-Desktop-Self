import { describe, expect, it, vi } from "vitest";

import {
  MOA_RETRY_INITIAL_DELAY_MS,
  MOA_RETRY_JITTER_FACTOR,
  MOA_RETRY_MAX_DELAY_MS,
  MOA_TRANSIENT_MAX_ATTEMPTS,
  isTransientMoaError,
  moaRetryDelayMs,
  normalizeMoaMaxAttempts,
  runMoaRetry,
} from "./retry.js";

function codedError(
  errorCode: string,
  options: { retriable?: boolean; message?: string } = {},
): Error {
  return Object.assign(new Error(options.message ?? errorCode), {
    errorCode,
    ...(options.retriable !== undefined ? { data: { retriable: options.retriable } } : {}),
  });
}

function abortError(): Error {
  return Object.assign(new Error("aborted"), { name: "AbortError" });
}

describe("MoA transient error classification", () => {
  it.each([
    "PROVIDER_RATE_LIMITED",
    "NETWORK_ERROR",
    "TIMEOUT",
    "STREAM_FAILED",
    "PROVIDER_ERROR",
  ])("treats %s as transient", (code) => {
    expect(isTransientMoaError(codedError(code))).toBe(true);
  });

  it("honours the structured retriable flag on PROVIDER_ERROR", () => {
    expect(isTransientMoaError(codedError("PROVIDER_ERROR", { retriable: true }))).toBe(true);
    expect(isTransientMoaError(codedError("PROVIDER_ERROR", { retriable: false }))).toBe(false);
  });

  it.each([
    "TURN_ABORTED",
    "PROVIDER_UNAUTHORIZED",
    "CONTEXT_TOO_LARGE",
    "MODEL_NOT_CONFIGURED",
    "EMPTY_COMPLETION",
    "REQUEST_TOO_LARGE",
  ])("treats %s as terminal", (code) => {
    expect(isTransientMoaError(codedError(code))).toBe(false);
  });

  it("never retries cancellations", () => {
    expect(isTransientMoaError(abortError())).toBe(false);
    expect(isTransientMoaError({ stopReason: "aborted" })).toBe(false);
    expect(isTransientMoaError(codedError("TURN_ABORTED", { retriable: true }))).toBe(false);
  });

  it("classifies raw provider and network errors", () => {
    expect(isTransientMoaError(new Error("429 Too Many Requests"))).toBe(true);
    expect(isTransientMoaError(new Error("500 status code (no body)"))).toBe(true);
    expect(isTransientMoaError(new Error("503 Service Unavailable"))).toBe(true);
    expect(isTransientMoaError(new Error("401 Unauthorized"))).toBe(false);
    expect(isTransientMoaError(new Error("400 invalid parameter"))).toBe(false);
    expect(isTransientMoaError(new Error("boom"))).toBe(false);
    expect(
      isTransientMoaError(Object.assign(new Error("fetch failed"), { cause: { code: "ECONNRESET" } })),
    ).toBe(true);
  });

  it("treats non-errors as terminal", () => {
    expect(isTransientMoaError(undefined)).toBe(false);
    expect(isTransientMoaError(null)).toBe(false);
    expect(isTransientMoaError("boom")).toBe(false);
  });
});

describe("MoA retry delay", () => {
  it("grows exponentially with positive jitter", () => {
    expect(moaRetryDelayMs(1, 0)).toBe(MOA_RETRY_INITIAL_DELAY_MS);
    expect(moaRetryDelayMs(1, 1)).toBe(
      Math.ceil(MOA_RETRY_INITIAL_DELAY_MS * (1 + MOA_RETRY_JITTER_FACTOR)),
    );
    expect(moaRetryDelayMs(2, 0)).toBe(MOA_RETRY_INITIAL_DELAY_MS * 2);
    expect(moaRetryDelayMs(3, 0)).toBe(MOA_RETRY_INITIAL_DELAY_MS * 4);
  });

  it("never exceeds the cap and clamps invalid jitter", () => {
    expect(moaRetryDelayMs(20, 1)).toBe(MOA_RETRY_MAX_DELAY_MS);
    expect(moaRetryDelayMs(1, -5)).toBe(MOA_RETRY_INITIAL_DELAY_MS);
    expect(moaRetryDelayMs(1, Number.NaN)).toBe(MOA_RETRY_INITIAL_DELAY_MS);
  });
});

describe("MoA retry budget", () => {
  it("hard-caps attempts at three", () => {
    expect(MOA_TRANSIENT_MAX_ATTEMPTS).toBe(3);
    expect(normalizeMoaMaxAttempts(undefined)).toBe(3);
    expect(normalizeMoaMaxAttempts(10)).toBe(3);
    expect(normalizeMoaMaxAttempts(2)).toBe(2);
    expect(normalizeMoaMaxAttempts(0)).toBe(1);
    expect(normalizeMoaMaxAttempts(Number.NaN)).toBe(3);
  });
});

describe("runMoaRetry", () => {
  it("retries a transient failure and succeeds on the third attempt", async () => {
    const operation = vi
      .fn<(attempt: number) => Promise<string>>()
      .mockRejectedValueOnce(codedError("PROVIDER_ERROR", { retriable: true }))
      .mockRejectedValueOnce(codedError("PROVIDER_RATE_LIMITED"))
      .mockResolvedValueOnce("ok");
    const delays: number[] = [];
    const retries: Array<{ attempt: number; delayMs: number }> = [];
    const outcome = await runMoaRetry(operation, {
      sleep: async (ms) => {
        delays.push(ms);
      },
      random: () => 0,
      onRetry: (info) => retries.push({ attempt: info.attempt, delayMs: info.delayMs }),
    });
    expect(outcome).toEqual({ ok: true, value: "ok", attempts: 3 });
    expect(operation).toHaveBeenCalledTimes(3);
    expect(delays).toEqual([moaRetryDelayMs(1, 0), moaRetryDelayMs(2, 0)]);
    expect(retries).toEqual([
      { attempt: 1, delayMs: moaRetryDelayMs(1, 0) },
      { attempt: 2, delayMs: moaRetryDelayMs(2, 0) },
    ]);
  });

  it("stops after three attempts for a persistent transient failure", async () => {
    const error = codedError("PROVIDER_ERROR", { retriable: true, message: "503" });
    const operation = vi.fn(async () => {
      throw error;
    });
    const sleep = vi.fn(async () => undefined);
    const outcome = await runMoaRetry(operation, { sleep, random: () => 0 });
    expect(outcome).toMatchObject({ ok: false, error, attempts: 3, aborted: false });
    expect(operation).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("never makes a fourth attempt even when a higher budget is requested", async () => {
    const operation = vi.fn(async () => {
      throw codedError("NETWORK_ERROR");
    });
    const outcome = await runMoaRetry(operation, {
      maxAttempts: 9,
      sleep: async () => undefined,
      random: () => 0,
    });
    expect(outcome).toMatchObject({ ok: false, attempts: 3 });
    expect(operation).toHaveBeenCalledTimes(3);
  });

  it("returns immediately for a non-transient failure", async () => {
    const error = codedError("PROVIDER_UNAUTHORIZED", { retriable: false });
    const operation = vi.fn(async () => {
      throw error;
    });
    const sleep = vi.fn(async () => undefined);
    const outcome = await runMoaRetry(operation, { sleep, random: () => 0 });
    expect(outcome).toEqual({ ok: false, error, attempts: 1, aborted: false });
    expect(sleep).not.toHaveBeenCalled();
  });

  it("stops when a retry turns non-transient", async () => {
    const operation = vi
      .fn<(attempt: number) => Promise<string>>()
      .mockRejectedValueOnce(codedError("TIMEOUT"))
      .mockRejectedValueOnce(codedError("CONTEXT_TOO_LARGE", { retriable: false }));
    const outcome = await runMoaRetry(operation, {
      sleep: async () => undefined,
      random: () => 0,
    });
    expect(outcome).toMatchObject({ ok: false, attempts: 2, aborted: false });
    expect(operation).toHaveBeenCalledTimes(2);
  });

  it("does not start when already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const operation = vi.fn(async () => "never");
    const outcome = await runMoaRetry(operation, { signal: controller.signal });
    expect(outcome).toMatchObject({ ok: false, attempts: 0, aborted: true });
    expect(operation).not.toHaveBeenCalled();
  });

  it("stops without retrying when the operation is aborted", async () => {
    const controller = new AbortController();
    const operation = vi.fn(async () => {
      controller.abort();
      throw abortError();
    });
    const sleep = vi.fn(async () => undefined);
    const outcome = await runMoaRetry(operation, {
      signal: controller.signal,
      sleep,
      random: () => 0,
    });
    expect(outcome).toMatchObject({ ok: false, attempts: 1, aborted: true });
    expect(operation).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("interrupts the backoff wait on abort and makes no further attempt", async () => {
    const controller = new AbortController();
    const operation = vi.fn(async () => {
      throw codedError("PROVIDER_RATE_LIMITED");
    });
    const outcome = await runMoaRetry(operation, {
      signal: controller.signal,
      random: () => 0,
      sleep: async (_ms, signal) => {
        expect(signal).toBe(controller.signal);
        controller.abort();
        throw abortError();
      },
    });
    expect(outcome).toMatchObject({ ok: false, attempts: 1, aborted: true });
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it("cancels a real backoff timer when aborted", async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const operation = vi.fn(async () => {
        throw codedError("NETWORK_ERROR");
      });
      const pending = runMoaRetry(operation, {
        signal: controller.signal,
        random: () => 0,
      });
      await vi.advanceTimersByTimeAsync(10);
      controller.abort();
      const outcome = await pending;
      expect(outcome).toMatchObject({ ok: false, attempts: 1, aborted: true });
      expect(operation).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
