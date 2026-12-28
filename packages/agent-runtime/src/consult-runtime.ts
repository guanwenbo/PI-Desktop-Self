/**
 * Strategy-mode consultation: the adaptive policy (`consult.ts`) wired to a
 * live run.
 *
 * Only the builtin `strategy` mode turns this on. Any other mode never builds
 * a bridge, so Agent/Plan/Goal runs are byte-for-byte unaffected by this file.
 *
 * Every decision is appended to a JSONL telemetry file (one line per round
 * boundary) so the real trigger rate can be measured before relying on it.
 * The telemetry carries no prompt text and no credentials.
 */

import { appendFile, mkdir, rename, stat, unlink } from "node:fs/promises";
import { dirname } from "node:path";

import type { AssistantMessageEvent, AssistantMessageEventStream } from "@earendil-works/pi-ai";
import {
  addUsage,
  type MessageUsage,
  type MoaReferenceLimits,
  type ThinkingLevel,
} from "@pi-desktop/shared";
import { classifyAgentError } from "./agent-errors.js";
import type { ConsultCandidate, ConsultDecision } from "./consult.js";
import { ConsultationTracker } from "./consult-session.js";
import {
  MOA_TRANSIENT_MAX_ATTEMPTS,
  isMoaAbortError,
  runMoaRetry,
} from "./moa/retry.js";
import { completeOneShot, type OneShotCompleteStream } from "./one-shot-complete.js";
import {
  buildProviderModel,
  createProviderModels,
  type RuntimeProviderConfig,
} from "./provider-binding.js";
import {
  completeWithAntigravityCli,
  isAntigravityCliProvider,
} from "./antigravity-cli.js";

export interface ConsultTelemetryEvent {
  ts: string;
  sessionId: string;
  turnId?: string;
  round: number;
  failures: number;
  spent: number;
  consult: boolean;
  trigger?: string;
  reason?: string;
  kept?: number;
  scores?: number[];
  outcome: "injected" | "recorded" | "error" | "aborted";
  referenceMs?: number;
  /** Tokens the reference call actually billed, when the provider reported usage. */
  referenceInputTokens?: number;
  referenceOutputTokens?: number;
}

export type ConsultTelemetrySink = ((event: ConsultTelemetryEvent) => void) & {
  /** Waits until every accepted line has been written (tests and shutdown). */
  flush?: () => Promise<void>;
};

/** Rotate the log once it reaches this size; one previous file is kept. */
export const CONSULT_LOG_MAX_BYTES = 4 * 1024 * 1024;

/**
 * Buffered JSONL writer: `log` never blocks the run's hot path, lines are
 * written asynchronously in order, and a log above the size cap is rotated to
 * `<path>.1`. Any failure is swallowed — telemetry must never take a run down.
 */
export function createConsultTelemetry(path: string): ConsultTelemetrySink {
  let queue: string[] = [];
  let writing: Promise<void> = Promise.resolve();
  let sizeKnown: number | undefined;

  const writeBatch = async () => {
    const batch = queue;
    queue = [];
    if (batch.length === 0) return;
    const text = batch.join("");
    try {
      await mkdir(dirname(path), { recursive: true });
      if (sizeKnown === undefined) {
        sizeKnown = await stat(path).then((info) => info.size).catch(() => 0);
      }
      if (sizeKnown + Buffer.byteLength(text) > CONSULT_LOG_MAX_BYTES) {
        await unlink(`${path}.1`).catch(() => undefined);
        await rename(path, `${path}.1`).catch(() => undefined);
        sizeKnown = 0;
      }
      await appendFile(path, text, { encoding: "utf8", mode: 0o600 });
      sizeKnown += Buffer.byteLength(text);
    } catch {
      // A broken log path is not a reason to fail a run.
    }
  };

  const schedule = () => {
    writing = writing.then(writeBatch).catch(() => undefined);
  };

  const sink = ((event: ConsultTelemetryEvent) => {
    queue.push(`${JSON.stringify(event)}\n`);
    schedule();
  }) as ConsultTelemetrySink;
  sink.flush = async () => {
    await writing;
    if (queue.length) {
      schedule();
      await writing;
    }
  };
  return sink;
}

const sharedSinks = new Map<string, ConsultTelemetrySink>();

/**
 * One telemetry sink per log path for the whole process: every turn and every
 * session share the same write chain and size counter, so rotation cannot race
 * and a shutdown flush covers every accepted line.
 */
export function sharedConsultTelemetry(path: string): ConsultTelemetrySink {
  let sink = sharedSinks.get(path);
  if (!sink) {
    sink = createConsultTelemetry(path);
    sharedSinks.set(path, sink);
  }
  return sink;
}

export interface ConsultBridgeDeps {
  sessionId: string;
  turnId?: string;
  log: ConsultTelemetrySink;
  /** One paid completion against the reference model. */
  requestReference: (
    prompt: string,
    signal?: AbortSignal,
  ) => Promise<{ text: string; usage?: { inputTokens?: number; outputTokens?: number } }>;
}

/**
 * What the run tells the bridge, and what the bridge hands back.
 *
 * `onToolEnd` is the only progress signal: a tool that succeeded moved the
 * task forward, one that failed counts toward the failure limit. `maybeConsult`
 * runs at a request boundary and returns advice to inject, or null.
 */
export class ConsultBridge {
  private tracker = new ConsultationTracker();
  private lastFailure = "";
  private repeated = false;
  private requested = false;

  constructor(private readonly deps: ConsultBridgeDeps) {}

  /**
   * One tool finished. `actionKey` identifies the call (tool + arguments) so a
   * verbatim retry is visible to the policy as a repeatedAction.
   */
  onToolEnd(isError: boolean, failureSummary?: string, actionKey?: string): void {
    // A verbatim retry recorded so far in this consult window counts, so a
    // retry interleaved with other tool calls is not hidden. Consecutive
    // comparison is with the immediately previous action key.
    if (actionKey !== undefined) {
      const repeated = this.tracker.beginRound(actionKey);
      // A verbatim retry only means the run is stuck when the call failed:
      // two identical successful calls (Read the same file twice) are work,
      // not a loop, and must not spend a paid consultation.
      if (isError) this.repeated = repeated || this.repeated;
    }
    if (isError) {
      this.tracker.failure();
      if (failureSummary) this.lastFailure = failureSummary;
    } else {
      this.tracker.progress();
      // Progress means the old failure is no longer what the run is stuck on.
      this.lastFailure = "";
    }
  }

  onRoundEnd(): void {
    this.tracker.endRound();
  }

  /**
   * The main model explicitly asked for a second opinion (the strategy prompt
   * documents the `[[second-opinion]]` marker for this). The next request
   * boundary acts on it, budget permitting.
   */
  requestConsultation(): void {
    this.requested = true;
  }

  private log(fields: Partial<ConsultTelemetryEvent> & Pick<ConsultTelemetryEvent, "consult" | "outcome">, spent: number): void {
    const snapshot = this.tracker.snapshot();
    this.deps.log({
      ts: new Date().toISOString(),
      sessionId: this.deps.sessionId,
      ...(this.deps.turnId ? { turnId: this.deps.turnId } : {}),
      round: snapshot.iteration,
      failures: snapshot.failures,
      spent,
      ...fields,
    });
  }

  /**
   * Ask the policy at a request boundary. Returns advice text to inject into
   * the next request, or null when the policy stays quiet, the run was
   * aborted, or the reference call failed.
   *
   * The caller's signal reaches the reference request so stopping a turn also
   * stops the paid call; an aborted call never injects advice or counts as a
   * consultation.
   */
  async maybeConsult(spent: number, signal?: AbortSignal): Promise<string | null> {
    if (signal?.aborted) return null;
    if (this.tracker.exhausted) {
      this.log({ consult: false, reason: "too-many-consultations", outcome: "recorded" }, spent);
      return null;
    }
    const requested = this.requested;
    const decision: ConsultDecision = this.tracker.decide({
      spent,
      repeatedAction: this.repeated,
      requested: this.requested,
    });
    this.repeated = false;
    this.requested = false;
    if (!decision.consult) {
      // An explicit request is not lost to a transient guard (budget or the
      // minimum gap): it stays pending for a later request boundary.
      if (requested && (decision.reason === "budget-spent" || decision.reason === "just-consulted")) {
        this.requested = true;
      }
      this.log({ consult: false, reason: decision.reason, outcome: "recorded" }, spent);
      return null;
    }
    const startedAt = Date.now();
    let reply: { text: string; usage?: { inputTokens?: number; outputTokens?: number } };
    try {
      reply = await this.deps.requestReference(
        buildReferencePrompt(decision.trigger, this.lastFailure),
        signal,
      );
    } catch {
      if (signal?.aborted) {
        this.log({ consult: true, trigger: decision.trigger, kept: 0, outcome: "aborted", referenceMs: Date.now() - startedAt }, spent);
        return null;
      }
      this.log({ consult: true, trigger: decision.trigger, kept: 0, outcome: "error", referenceMs: Date.now() - startedAt }, spent);
      return null;
    }
    if (signal?.aborted) {
      this.log(
        { consult: true, trigger: decision.trigger, kept: 0, outcome: "aborted", referenceMs: Date.now() - startedAt,
          ...(reply.usage ? { referenceInputTokens: reply.usage.inputTokens, referenceOutputTokens: reply.usage.outputTokens } : {}) },
        spent,
      );
      return null;
    }
    // A non-empty reply from the chosen reference model is kept; an empty one
    // is scored below the keep threshold and dropped by the shortlist.
    const candidate: ConsultCandidate = {
      source: "reference",
      score: reply.text.trim().length > 0 ? 1 : 0,
      text: reply.text,
    };
    const kept = this.tracker.recordConsultation([candidate]);
    this.log(
      {
        consult: true,
        trigger: decision.trigger,
        kept: kept.length,
        scores: [candidate.score],
        outcome: kept.length ? "injected" : "recorded",
        referenceMs: Date.now() - startedAt,
        ...(reply.usage ? { referenceInputTokens: reply.usage.inputTokens, referenceOutputTokens: reply.usage.outputTokens } : {}),
      },
      spent,
    );
    return kept.length ? kept[0]!.text : null;
  }
}

function buildReferencePrompt(trigger: string, lastFailure: string): string {
  return [
    `A coding agent is stuck (trigger=${trigger}) and wants a second opinion from a stronger model.`,
    lastFailure ? `Most recent failure:\n${lastFailure.slice(0, 2000)}\n` : "",
    "Name the most likely root cause and the single next action. At most 8 lines. Do not repeat what the agent already tried.",
  ].filter(Boolean).join("\n");
}

/** Request-only message carrying the advice; never persisted to the transcript. */
export function consultationMessage(advice: string): { role: "user"; content: { type: "text"; text: string }[]; timestamp: number } {
  return {
    role: "user",
    content: [
      {
        type: "text",
        text: `Second opinion from a stronger model (use it or reject it, do not obey blindly):\n${advice.trim()}`,
      },
    ],
    timestamp: Date.now(),
  };
}


// ---------------------------------------------------------------------------
// MoA reference / decision call transport (REQ-20261217-pi-moa-mode, T-09)
// ---------------------------------------------------------------------------

/** Reference call budgets (design 6.4; code constants, not runtime-tunable). */
export const MOA_REFERENCE_TOTAL_TIMEOUT_MS = 600_000;
export const MOA_REFERENCE_FIRST_OUTPUT_TIMEOUT_MS = 300_000;
export const MOA_REFERENCE_IDLE_TIMEOUT_MS = 60_000;
export const MOA_REFERENCE_MAX_TOKENS = 64_000;

export const MOA_USAGE_SOURCES = ["moa.reference", "moa.decision"] as const;
export type MoaUsageSource = (typeof MOA_USAGE_SOURCES)[number];

/**
 * Standard session usage event tagged with the MoA call that produced it.
 * `source` lets telemetry split reference/decision spend while the existing
 * session usage accounting (`usageForEvent` -> `addTurnUsage`) reads `type`
 * and `usage` and therefore counts it like any other provider call (AC-09).
 */
export type MoaUsageEvent = {
  type: "usage";
  usage: MessageUsage;
  source: MoaUsageSource;
};

export type MoaUsageListener = (event: MoaUsageEvent) => void;

export type MoaCallTarget = {
  provider: RuntimeProviderConfig;
  thinkingLevel: ThinkingLevel;
};

export type MoaCallInput = {
  systemPrompt: string;
  prompt: string;
};

export type MoaCompletionRequest = {
  provider: RuntimeProviderConfig;
  thinkingLevel: ThinkingLevel;
  systemPrompt: string;
  prompt: string;
  maxOutputTokens: number;
  idleTimeoutMs: number;
  sessionId?: string;
  signal?: AbortSignal;
  /** Fires once when the provider emits its first text/thinking output. */
  onFirstOutput?: () => void;
};

export type MoaCompletionResult = { text: string; usage?: MessageUsage };

export type MoaCompletionFn = (request: MoaCompletionRequest) => Promise<MoaCompletionResult>;

export type MoaCallOptions = {
  signal?: AbortSignal;
  sessionId?: string;
  limits?: MoaReferenceLimits;
  /** Receives one source-tagged usage event per billed attempt. */
  onUsage?: MoaUsageListener;
  /** Telemetry hook for each retry wait. */
  onRetry?: (info: { attempt: number; delayMs: number; error: unknown }) => void;
  /** Injectable transport; defaults to `completeOneShot` over pi-ai. */
  complete?: MoaCompletionFn;
  /** Test seams for retry timing. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
  now?: () => number;
};

export type MoaCallStatus = "ok" | "failed" | "timeout" | "aborted";

export type MoaCallOutcome = {
  status: MoaCallStatus;
  text?: string;
  usage?: MessageUsage;
  usageUnknown: boolean;
  attempts: number;
  latencyMs: number;
  errorCode?: string;
  errorMessage?: string;
};

export type MoaReferenceTarget = MoaCallTarget & { routeId: string };

export type MoaReferenceCall = {
  routeId: string;
  providerId: string;
  modelId: string;
  outcome: MoaCallOutcome;
};

const KNOWN_MOA_ERROR_CODES = new Set([
  "TURN_ABORTED",
  "TIMEOUT",
  "NETWORK_ERROR",
  "STREAM_FAILED",
  "PROVIDER_RATE_LIMITED",
  "PROVIDER_ERROR",
  "PROVIDER_UNAUTHORIZED",
  "CONTEXT_TOO_LARGE",
  "MODEL_NOT_CONFIGURED",
  "EMPTY_COMPLETION",
  "REQUEST_TOO_LARGE",
  "INTERNAL",
  "HOST_OVERLOADED",
  "HOST_UNAVAILABLE",
]);

function moaTimeoutError(message: string): Error {
  return Object.assign(new Error(message), {
    errorCode: "TIMEOUT",
    data: { retriable: true },
  });
}

function moaAbortCallError(): Error {
  return Object.assign(new Error("MoA call aborted"), {
    name: "AbortError",
    errorCode: "TURN_ABORTED",
  });
}

function structuredMoaErrorCode(error: unknown): string | undefined {
  if (error === null || typeof error !== "object") return undefined;
  const record = error as Record<string, unknown>;
  if (typeof record.errorCode === "string") return record.errorCode;
  if (typeof record.code === "string") return record.code;
  return undefined;
}

function usageFromError(error: unknown): MessageUsage | undefined {
  if (error === null || typeof error !== "object") return undefined;
  const data = (error as { data?: unknown }).data;
  if (data === null || typeof data !== "object") return undefined;
  const usage = (data as { usage?: unknown }).usage;
  if (usage === null || typeof usage !== "object") return undefined;
  return usage as MessageUsage;
}

function classifyMoaFailure(error: unknown): {
  code: string;
  message: string;
  timeout: boolean;
} {
  if (isMoaAbortError(error)) {
    return { code: "TURN_ABORTED", message: "MoA call aborted.", timeout: false };
  }
  const rawCode = structuredMoaErrorCode(error);
  const classified = classifyAgentError(error);
  const code = rawCode !== undefined && KNOWN_MOA_ERROR_CODES.has(rawCode) ? rawCode : classified.code;
  const timeout =
    code === "TIMEOUT" ||
    (code === "STREAM_FAILED" && /stall|timeout|timed out/i.test(classified.message));
  return {
    code: timeout ? "TIMEOUT" : code,
    message: classified.message,
    timeout,
  };
}

function raceCompletion<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  onAbort: () => Error,
): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.reject(onAbort());
  }
  return new Promise<T>((resolve, reject) => {
    const handleAbort = () => {
      signal.removeEventListener("abort", handleAbort);
      promise.catch(() => undefined);
      reject(onAbort());
    };
    signal.addEventListener("abort", handleAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", handleAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", handleAbort);
        reject(error);
      },
    );
  });
}

const FIRST_OUTPUT_EVENT_TYPES = new Set<AssistantMessageEvent["type"]>([
  "text_start",
  "text_delta",
  "text_end",
  "thinking_start",
  "thinking_delta",
  "thinking_end",
  "toolcall_start",
  "toolcall_delta",
  "toolcall_end",
  "hosted_search_update",
]);

/**
 * Forward a provider stream unchanged while reporting the first output event.
 * Methods are bound to the real stream because pi-ai's event stream class
 * carries private state that a proxy receiver would not satisfy.
 */
function observeFirstOutput(
  inner: AssistantMessageEventStream,
  onFirstOutput: () => void,
): AssistantMessageEventStream {
  let seen = false;
  const note = (event: AssistantMessageEvent) => {
    if (seen || !FIRST_OUTPUT_EVENT_TYPES.has(event.type)) return;
    seen = true;
    onFirstOutput();
  };
  return new Proxy(inner, {
    get(target, property, receiver) {
      if (property === Symbol.asyncIterator) {
        return async function* () {
          for await (const event of target) {
            note(event);
            yield event;
          }
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

const defaultMoaComplete: MoaCompletionFn = async (request) => {
  if (isAntigravityCliProvider(request.provider)) {
    // `agy --print --output-format json` only emits its payload when the
    // process exits, so there is no intermediate first-output signal. Clear
    // the first-output watchdog at process start and let the total timeout
    // bound the call.
    request.onFirstOutput?.();
    const result = await completeWithAntigravityCli({
      modelId: request.provider.modelId,
      ...(request.provider.cliBinaryPath
        ? { cliBinaryPath: request.provider.cliBinaryPath }
        : {}),
      systemPrompt: request.systemPrompt,
      prompt: request.prompt,
      thinkingLevel: request.thinkingLevel,
      ...(request.signal ? { signal: request.signal } : {}),
    });
    return { text: result.text, usage: result.usage };
  }
  const model = buildProviderModel(request.provider);
  const models = createProviderModels(request.provider, model);
  const stream: OneShotCompleteStream = (requestModel, context, streamOptions) => {
    const inner = models.streamSimple(requestModel, context, streamOptions);
    return request.onFirstOutput ? observeFirstOutput(inner, request.onFirstOutput) : inner;
  };
  const result = await completeOneShot(
    request.provider,
    {
      systemPrompt: request.systemPrompt,
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: request.prompt }],
          timestamp: Date.now(),
        },
      ],
    },
    request.thinkingLevel,
    {
      maxOutputTokens: request.maxOutputTokens,
      idleTimeoutMs: request.idleTimeoutMs,
      ...(request.sessionId ? { sessionId: request.sessionId } : {}),
      ...(request.signal ? { signal: request.signal } : {}),
      stream,
    },
  );
  return { text: result.text, usage: result.usage };
};

/**
 * One MoA model call (reference or decision) with total / first-output / idle
 * watchdogs, maxTokens cap, bounded transient retry, abort passthrough and
 * source-tagged usage events. Never throws: the outcome carries the status,
 * attempts, latency, error code and accumulated usage.
 */
export async function callMoaModel(
  source: MoaUsageSource,
  target: MoaCallTarget,
  input: MoaCallInput,
  options: MoaCallOptions = {},
): Promise<MoaCallOutcome> {
  const now = options.now ?? Date.now;
  const startedAt = now();
  const complete = options.complete ?? defaultMoaComplete;
  const callerSignal = options.signal;
  if (callerSignal?.aborted) {
    return {
      status: "aborted",
      usageUnknown: true,
      attempts: 0,
      latencyMs: 0,
      errorCode: "TURN_ABORTED",
      errorMessage: "MoA call aborted before it started.",
    };
  }

  const limits = options.limits ?? {};
  const totalTimeoutMs = limits.totalTimeoutMs ?? MOA_REFERENCE_TOTAL_TIMEOUT_MS;
  const firstOutputTimeoutMs = limits.firstOutputTimeoutMs ?? MOA_REFERENCE_FIRST_OUTPUT_TIMEOUT_MS;
  const idleTimeoutMs = limits.idleTimeoutMs ?? MOA_REFERENCE_IDLE_TIMEOUT_MS;
  const maxTokens = limits.maxTokens ?? MOA_REFERENCE_MAX_TOKENS;
  const maxAttempts = limits.transientMaxAttempts ?? MOA_TRANSIENT_MAX_ATTEMPTS;

  const totalController = new AbortController();
  let totalTimedOut = false;
  let totalTimer: ReturnType<typeof setTimeout> | undefined;
  if (totalTimeoutMs > 0) {
    totalTimer = setTimeout(() => {
      totalTimedOut = true;
      totalController.abort();
    }, totalTimeoutMs);
  }
  const callSignal = callerSignal
    ? AbortSignal.any([callerSignal, totalController.signal])
    : totalController.signal;

  let accumulatedUsage: MessageUsage | undefined;
  const recordUsage = (usage: MessageUsage | undefined) => {
    if (!usage) return;
    accumulatedUsage = addUsage(accumulatedUsage, usage);
    options.onUsage?.({ type: "usage", usage, source });
  };

  const operation = async (_attempt: number, retrySignal?: AbortSignal) => {
    const attemptController = new AbortController();
    let firstOutputTimedOut = false;
    let firstOutputTimer: ReturnType<typeof setTimeout> | undefined;
    if (firstOutputTimeoutMs > 0) {
      firstOutputTimer = setTimeout(() => {
        firstOutputTimedOut = true;
        attemptController.abort();
      }, firstOutputTimeoutMs);
    }
    const attemptSignal = retrySignal
      ? AbortSignal.any([retrySignal, attemptController.signal])
      : attemptController.signal;
    const clearFirstOutputTimer = () => {
      if (firstOutputTimer !== undefined) {
        clearTimeout(firstOutputTimer);
        firstOutputTimer = undefined;
      }
    };
    try {
      const result = await raceCompletion(
        complete({
          provider: target.provider,
          thinkingLevel: target.thinkingLevel,
          systemPrompt: input.systemPrompt,
          prompt: input.prompt,
          maxOutputTokens: maxTokens,
          idleTimeoutMs,
          ...(options.sessionId ? { sessionId: options.sessionId } : {}),
          signal: attemptSignal,
          onFirstOutput: clearFirstOutputTimer,
        }),
        attemptSignal,
        () => {
          if (firstOutputTimedOut) {
            return moaTimeoutError(
              `MoA call produced no output within ${firstOutputTimeoutMs}ms.`,
            );
          }
          if (totalTimedOut) {
            return moaTimeoutError(
              `MoA call exceeded the total timeout of ${totalTimeoutMs}ms.`,
            );
          }
          return moaAbortCallError();
        },
      );
      recordUsage(result.usage);
      return result;
    } catch (error) {
      recordUsage(usageFromError(error));
      if (firstOutputTimedOut) {
        throw moaTimeoutError(`MoA call produced no output within ${firstOutputTimeoutMs}ms.`);
      }
      throw error;
    } finally {
      clearFirstOutputTimer();
    }
  };

  try {
    const retryOutcome = await runMoaRetry(operation, {
      maxAttempts,
      signal: callSignal,
      ...(options.sleep ? { sleep: options.sleep } : {}),
      ...(options.random ? { random: options.random } : {}),
      ...(options.onRetry ? { onRetry: options.onRetry } : {}),
    });
    const latencyMs = Math.max(0, now() - startedAt);
    if (retryOutcome.ok) {
      return {
        status: "ok",
        text: retryOutcome.value.text,
        ...(accumulatedUsage ? { usage: accumulatedUsage } : {}),
        usageUnknown: accumulatedUsage === undefined,
        attempts: retryOutcome.attempts,
        latencyMs,
      };
    }
    if (callerSignal?.aborted) {
      return {
        status: "aborted",
        ...(accumulatedUsage ? { usage: accumulatedUsage } : {}),
        usageUnknown: accumulatedUsage === undefined,
        attempts: retryOutcome.attempts,
        latencyMs,
        errorCode: "TURN_ABORTED",
        errorMessage: "MoA call aborted.",
      };
    }
    if (totalTimedOut) {
      return {
        status: "timeout",
        ...(accumulatedUsage ? { usage: accumulatedUsage } : {}),
        usageUnknown: accumulatedUsage === undefined,
        attempts: retryOutcome.attempts,
        latencyMs,
        errorCode: "TIMEOUT",
        errorMessage: `MoA call exceeded the total timeout of ${totalTimeoutMs}ms.`,
      };
    }
    if (retryOutcome.aborted) {
      return {
        status: "aborted",
        ...(accumulatedUsage ? { usage: accumulatedUsage } : {}),
        usageUnknown: accumulatedUsage === undefined,
        attempts: retryOutcome.attempts,
        latencyMs,
        errorCode: "TURN_ABORTED",
        errorMessage: "MoA call aborted.",
      };
    }
    const classified = classifyMoaFailure(retryOutcome.error);
    return {
      status: classified.timeout ? "timeout" : "failed",
      ...(accumulatedUsage ? { usage: accumulatedUsage } : {}),
      usageUnknown: accumulatedUsage === undefined,
      attempts: retryOutcome.attempts,
      latencyMs,
      errorCode: classified.code,
      errorMessage: classified.message,
    };
  } finally {
    if (totalTimer !== undefined) clearTimeout(totalTimer);
  }
}

/** One reference-model call (source `moa.reference`). */
export function callMoaReference(
  target: MoaCallTarget,
  input: MoaCallInput,
  options: MoaCallOptions = {},
): Promise<MoaCallOutcome> {
  return callMoaModel("moa.reference", target, input, options);
}

/** One decision-model short call (source `moa.decision`). */
export function callMoaDecision(
  target: MoaCallTarget,
  input: MoaCallInput,
  options: MoaCallOptions = {},
): Promise<MoaCallOutcome> {
  return callMoaModel("moa.decision", target, input, options);
}

/**
 * Run every reference route concurrently and collect the outcomes in route
 * order. One route failing or timing out never cancels the others; the shared
 * abort signal cancels every in-flight call.
 */
export async function callMoaReferences(
  targets: ReadonlyArray<MoaReferenceTarget>,
  input: MoaCallInput,
  options: MoaCallOptions = {},
): Promise<MoaReferenceCall[]> {
  return Promise.all(
    targets.map(async (target) => ({
      routeId: target.routeId,
      providerId: target.provider.id,
      modelId: target.provider.modelId,
      outcome: await callMoaReference(target, input, options),
    })),
  );
}
