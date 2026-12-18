import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { CONSULT_LIMITS } from "./consult.js";
import {
  callMoaDecision,
  callMoaReference,
  ConsultBridge,
  consultationMessage,
  createConsultTelemetry,
  MOA_REFERENCE_FIRST_OUTPUT_TIMEOUT_MS,
  MOA_REFERENCE_IDLE_TIMEOUT_MS,
  MOA_REFERENCE_MAX_TOKENS,
  MOA_REFERENCE_TOTAL_TIMEOUT_MS,
  sharedConsultTelemetry,
} from "./consult-runtime.js";

function bridge(overrides: Partial<ConstructorParameters<typeof ConsultBridge>[0]> = {}) {
  const events: any[] = [];
  const requestReference = vi.fn(async (_prompt: string, _signal?: AbortSignal) => ({ text: "root cause: stale cache; next: clear it" }));
  const instance = new ConsultBridge({
    sessionId: "s-1",
    log: (event) => events.push(event),
    requestReference,
    ...overrides,
  });
  return { instance, events, requestReference };
}

describe("strategy consultation bridge", () => {
  it("stays quiet while the run is making progress", async () => {
    const { instance, events, requestReference } = bridge();
    for (let i = 0; i < 5; i += 1) {
      instance.onToolEnd(false);
      instance.onRoundEnd();
    }
    expect(await instance.maybeConsult(0.1)).toBeNull();
    expect(requestReference).not.toHaveBeenCalled();
    expect(events.at(-1)).toMatchObject({ consult: false, reason: "on-track" });
  });

  it("consults once failures repeat and returns the advice", async () => {
    const { instance, events, requestReference } = bridge();
    instance.onRoundEnd();
    for (let i = 0; i < CONSULT_LIMITS.failureLimit; i += 1) {
      instance.onToolEnd(true, "command failed: exit 1");
    }
    const advice = await instance.maybeConsult(0.2);
    expect(requestReference).toHaveBeenCalledTimes(1);
    expect(requestReference.mock.calls[0]![0]).toContain("command failed: exit 1");
    expect(advice).toBe("root cause: stale cache; next: clear it");
    expect(events.at(-1)).toMatchObject({ consult: true, trigger: "repeated", kept: 1, outcome: "injected" });
  });

  it("does not consult once the spend ceiling is reached", async () => {
    const { instance, requestReference } = bridge();
    instance.onRoundEnd();
    for (let i = 0; i < CONSULT_LIMITS.failureLimit; i += 1) instance.onToolEnd(true);
    expect(await instance.maybeConsult(1)).toBeNull();
    expect(requestReference).not.toHaveBeenCalled();
  });

  it("logs an error outcome and returns null when the reference call fails", async () => {
    const { instance, events } = bridge({ requestReference: vi.fn(async () => { throw new Error("boom"); }) });
    instance.onRoundEnd();
    for (let i = 0; i < CONSULT_LIMITS.failureLimit; i += 1) instance.onToolEnd(true);
    expect(await instance.maybeConsult(0.1)).toBeNull();
    expect(events.at(-1)).toMatchObject({ consult: true, kept: 0, outcome: "error" });
  });

  it("passes the abort signal and never consults an already-aborted run", async () => {
    const { instance, requestReference } = bridge();
    instance.onRoundEnd();
    for (let i = 0; i < CONSULT_LIMITS.failureLimit; i += 1) instance.onToolEnd(true);
    const controller = new AbortController();
    controller.abort();
    expect(await instance.maybeConsult(0.1, controller.signal)).toBeNull();
    expect(requestReference).not.toHaveBeenCalled();
  });

  it("records an aborted reference call without injecting advice", async () => {
    const controller = new AbortController();
    const requestReference = vi.fn(async (_prompt: string, signal?: AbortSignal) => {
      controller.abort();
      expect(signal).toBe(controller.signal);
      throw new DOMException("aborted", "AbortError");
    });
    const events: any[] = [];
    const instance = new ConsultBridge({ sessionId: "s-1", log: (event) => events.push(event), requestReference });
    instance.onRoundEnd();
    for (let i = 0; i < CONSULT_LIMITS.failureLimit; i += 1) instance.onToolEnd(true);
    expect(await instance.maybeConsult(0.1, controller.signal)).toBeNull();
    expect(events.at(-1)).toMatchObject({ consult: true, kept: 0, outcome: "aborted" });
  });

  it("records the reference call usage when the provider reports it", async () => {
    const events: any[] = [];
    const instance = new ConsultBridge({
      sessionId: "s-1",
      log: (event) => events.push(event),
      requestReference: vi.fn(async () => ({ text: "do X", usage: { inputTokens: 11, outputTokens: 7 } })),
    });
    instance.onRoundEnd();
    for (let i = 0; i < CONSULT_LIMITS.failureLimit; i += 1) instance.onToolEnd(true);
    expect(await instance.maybeConsult(0.1)).toBe("do X");
    expect(events.at(-1)).toMatchObject({ consult: true, kept: 1, referenceInputTokens: 11, referenceOutputTokens: 7 });
  });

  it("appends the advice as a request-only user message", () => {
    const message = consultationMessage("try X");
    expect(message.role).toBe("user");
    expect(message.content[0]!.text).toContain("Second opinion from a stronger model");
    expect(message.content[0]!.text).toContain("try X");
  });

  it("appends JSONL telemetry lines to the given path", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-moa-"));
    try {
      const path = join(dir, "logs", "moa-consult.jsonl");
      const log = createConsultTelemetry(path);
      log({
        ts: "2026-01-01T00:00:00.000Z",
        sessionId: "s-1",
        round: 1,
        failures: 0,
        spent: 0.1,
        consult: false,
        reason: "on-track",
        outcome: "recorded",
      });
      await log.flush?.();
      const lines = readFileSync(path, "utf8").trim().split("\n");
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0]!)).toMatchObject({ consult: false, reason: "on-track" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rotates the telemetry file once it passes the size cap", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-moa-"));
    try {
      const path = join(dir, "logs", "moa-consult.jsonl");
      const log = createConsultTelemetry(path);
      const event = {
        ts: "2026-01-01T00:00:00.000Z",
        sessionId: "s-1",
        round: 1,
        failures: 0,
        spent: 0.1,
        consult: false,
        reason: "on-track",
        outcome: "recorded" as const,
      };
      log(event);
      await log.flush?.();
      // A pre-existing oversized file rotates before the next append.
      writeFileSync(path, "x".repeat(4 * 1024 * 1024 + 10), "utf8");
      const next = createConsultTelemetry(path);
      next(event);
      await next.flush?.();
      const rotated = readFileSync(`${path}.1`, "utf8").length;
      expect(rotated).toBe(4 * 1024 * 1024 + 10);
      const fresh = readFileSync(path, "utf8").trim().split("\n");
      expect(fresh).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("treats a verbatim repeated tool call as the repeated trigger", async () => {
    const { instance, events, requestReference } = bridge();
    instance.onToolEnd(true, "same failure", "Bash:{\"command\":\"cargo test\"}");
    instance.onToolEnd(true, "same failure", "Bash:{\"command\":\"cargo test\"}");
    expect(await instance.maybeConsult(0.1)).toBeDefined();
    expect(events.at(-1)).toMatchObject({ consult: true, trigger: "repeated" });
    expect(requestReference).toHaveBeenCalledTimes(1);
  });

  it("honours an explicit request from the main model", async () => {
    const { instance, requestReference } = bridge();
    for (let i = 0; i < 5; i += 1) {
      instance.onToolEnd(false);
      instance.onRoundEnd();
    }
    instance.requestConsultation();
    expect(await instance.maybeConsult(0.1)).toBe("root cause: stale cache; next: clear it");
    expect(requestReference).toHaveBeenCalledTimes(1);
  });

  it("does not treat two identical successful calls as a stuck loop", async () => {
    const { instance, events, requestReference } = bridge();
    instance.onRoundEnd();
    instance.onToolEnd(false, undefined, "Read:{\"path\":\"README.md\"}");
    instance.onToolEnd(false, undefined, "Read:{\"path\":\"README.md\"}");
    expect(await instance.maybeConsult(0.1)).toBeNull();
    expect(requestReference).not.toHaveBeenCalled();
    expect(events.at(-1)).toMatchObject({ consult: false, reason: "on-track" });
  });

  it("keeps an explicit request across a budget block and consults once affordable", async () => {
    const { instance, requestReference } = bridge();
    instance.onRoundEnd();
    instance.requestConsultation();
    expect(await instance.maybeConsult(0.95)).toBeNull();
    expect(requestReference).not.toHaveBeenCalled();
    expect(await instance.maybeConsult(0.1)).toBe("root cause: stale cache; next: clear it");
    expect(requestReference).toHaveBeenCalledTimes(1);
  });

  it("shares one telemetry sink per log path", () => {
    const path = join(tmpdir(), "pi-moa-shared", "moa-consult.jsonl");
    expect(sharedConsultTelemetry(path)).toBe(sharedConsultTelemetry(path));
  });

  it("caps the failure excerpt sent to the reference model at 2000 characters", async () => {
    const { instance, requestReference } = bridge();
    instance.onRoundEnd();
    const failure = "x".repeat(5000);
    for (let i = 0; i < CONSULT_LIMITS.failureLimit; i += 1) instance.onToolEnd(true, failure);
    expect(await instance.maybeConsult(0.1)).toBeDefined();
    const prompt = requestReference.mock.calls[0]![0] as string;
    expect(prompt).toContain("x".repeat(2000));
    expect(prompt).not.toContain("x".repeat(2001));
  });
});

describe("MoA call watchdogs (TC-044)", () => {
  const target = () => ({
    provider: {
      id: "p-main",
      name: "Primary",
      modelId: "m-main",
      apiKey: "k",
      supportsReasoning: false,
      supportedThinkingLevels: ["off" as const],
    },
    thinkingLevel: "off" as const,
  });
  const input = { systemPrompt: "system", prompt: "user" };

  it("aborts the provider request at the 600s total timeout and clears timers", async () => {
    vi.useFakeTimers();
    try {
      const requests: Array<{ idleTimeoutMs?: number; maxOutputTokens?: number }> = [];
      const signals: Array<AbortSignal | undefined> = [];
      const complete = vi.fn((request: { signal?: AbortSignal; idleTimeoutMs?: number; maxOutputTokens?: number }) => {
        requests.push(request);
        signals.push(request.signal);
        return new Promise<never>(() => undefined);
      });
      const pending = callMoaReference(target(), input, { complete });
      expect(complete).toHaveBeenCalled();
      expect(requests[0]?.idleTimeoutMs).toBe(MOA_REFERENCE_IDLE_TIMEOUT_MS);
      expect(requests[0]?.maxOutputTokens).toBe(MOA_REFERENCE_MAX_TOKENS);
      expect(signals[0]?.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(MOA_REFERENCE_TOTAL_TIMEOUT_MS);
      const outcome = await pending;

      expect(outcome.status).toBe("timeout");
      expect(outcome.errorCode).toBe("TIMEOUT");
      expect(outcome.errorMessage).toContain(`${MOA_REFERENCE_TOTAL_TIMEOUT_MS}ms`);
      expect(signals.every((signal) => signal?.aborted === true)).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts the attempt at the 300s first-output timeout", async () => {
    vi.useFakeTimers();
    try {
      let providerSignal: AbortSignal | undefined;
      const complete = vi.fn((request: { signal?: AbortSignal }) => {
        providerSignal = request.signal;
        return new Promise<never>(() => undefined);
      });
      const pending = callMoaReference(target(), input, {
        complete,
        limits: { transientMaxAttempts: 1 },
      });
      expect(providerSignal?.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(MOA_REFERENCE_FIRST_OUTPUT_TIMEOUT_MS);
      const outcome = await pending;

      expect(outcome.status).toBe("timeout");
      expect(outcome.errorCode).toBe("TIMEOUT");
      expect(outcome.errorMessage).toContain(`${MOA_REFERENCE_FIRST_OUTPUT_TIMEOUT_MS}ms`);
      expect(providerSignal?.aborted).toBe(true);
      expect(complete).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("passes the 60s idle timeout to decision calls and reports an idle timeout", async () => {
    vi.useFakeTimers();
    try {
      const observedIdle: number[] = [];
      const complete = vi.fn((request: { idleTimeoutMs: number; signal?: AbortSignal }) => {
        observedIdle.push(request.idleTimeoutMs);
        return new Promise<never>((_resolve, reject) => {
          // Emulate the provider stream's idle watchdog: no chunk within
          // `idleTimeoutMs` fails the call with a retriable stream error.
          const timer = setTimeout(() => {
            reject(
              Object.assign(new Error("stream stalled: idle timeout"), {
                errorCode: "STREAM_FAILED",
              }),
            );
          }, request.idleTimeoutMs);
          request.signal?.addEventListener("abort", () => clearTimeout(timer), { once: true });
        });
      });
      const pending = callMoaDecision(target(), input, {
        complete,
        limits: { transientMaxAttempts: 1 },
      });

      await vi.advanceTimersByTimeAsync(MOA_REFERENCE_IDLE_TIMEOUT_MS);
      const outcome = await pending;

      expect(observedIdle).toEqual([MOA_REFERENCE_IDLE_TIMEOUT_MS]);
      expect(outcome.status).toBe("timeout");
      expect(outcome.errorCode).toBe("TIMEOUT");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("Stop (abort signal) cancels in-flight reference and decision calls", async () => {
    vi.useFakeTimers();
    try {
      for (const run of [callMoaReference, callMoaDecision]) {
        const controller = new AbortController();
        let providerSignal: AbortSignal | undefined;
        const complete = vi.fn((request: { signal?: AbortSignal }) => {
          providerSignal = request.signal;
          return new Promise<never>(() => undefined);
        });
        const pending = run(target(), input, {
          complete,
          signal: controller.signal,
        });
        expect(complete).toHaveBeenCalledTimes(1);
        expect(providerSignal?.aborted).toBe(false);

        controller.abort();
        const outcome = await pending;

        expect(outcome.status).toBe("aborted");
        expect(outcome.errorCode).toBe("TURN_ABORTED");
        expect(providerSignal?.aborted).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
