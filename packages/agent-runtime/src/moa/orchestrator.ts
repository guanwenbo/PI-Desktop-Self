/**
 * MoA consultation orchestrator (REQ-20261217-pi-moa-mode, T-14, design 6.1 /
 * 6.2 / 6.5 / section 7).
 *
 * One consultation runs the full flow:
 *
 *   trigger -> concurrent reference calls -> decision-model scoring ->
 *   threshold filter/rank -> request-only injection block -> kept markers
 *
 * The orchestrator owns only the lifecycle of one session's consultations:
 * - `consultationId = <sessionId>:<round>:<seq>:<triggerSource>` where `seq`
 *   is a session-scoped monotonic counter (1-based, never reset per round).
 * - Single flight: at most one in-flight consultation per session; a trigger
 *   arriving while one is in flight is merged into it (same result, `merged:
 *   true`) and starts no second set of paid calls. An optional caller-supplied
 *   `requestKey` also dedupes a completed consultation.
 * - Stop/abort: the shared AbortSignal cancels every in-flight reference and
 *   decision call, records `aborted` and never injects. Results that arrive
 *   after the consultation was aborted/finished are discarded by
 *   `consultationId` (they emit no telemetry and never reach scoring).
 * - Progress events are throttled to at most one per second (default 1000ms)
 *   and also forwarded to `onProgress` for sidecar status events.
 * - Telemetry: `requested`, `candidate.completed`, `scored`, `injected`,
 *   `skipped` and `progress` are written through the injected sink (the
 *   `MoaTelemetryWriter` in production, a fake in tests).
 *
 * All transports (reference/decision calls, clock, telemetry, policy) are
 * injected; the module performs no I/O of its own.
 */
import type {
  MoaActivePolicy,
  MoaPolicyProvider,
} from "./policy.js";
import { DEFAULT_MOA_POLICY } from "./policy.js";
import type {
  MoaResolvedDecisionModel,
  MoaResolvedGroup,
  MoaResolvedRoute,
} from "./model-group.js";
import type { MoaCallInput, MoaCallOptions, MoaCallOutcome } from "../consult-runtime.js";
import { isMoaAbortError } from "./retry.js";
import {
  buildMoaInjection,
  buildMoaScoringPrompt,
  isScoreableMoaCandidate,
  parseMoaScoringOutput,
  rankMoaCandidates,
} from "./scoring.js";
import { truncateProposalSummary } from "./telemetry.js";
import type {
  MoaCandidate,
  MoaCandidateCompletedEvent,
  MoaCandidateMarker,
  MoaCandidateStatus,
  MoaConsultationRequestedEvent,
  MoaConsultationStatus,
  MoaConsultationTrigger,
  MoaInjectedEvent,
  MoaInjection,
  MoaProgressEvent,
  MoaProgressStage,
  MoaReferenceLimits,
  MoaScoredCandidate,
  MoaScoredEvent,
  MoaSkipReason,
  MoaSkippedEvent,
  MoaThresholds,
  MoaTokenUsage,
} from "@pi-desktop/shared";

// ---------------------------------------------------------------------------
// Telemetry sink contract
// ---------------------------------------------------------------------------

/** Event input before the writer stamps `type`, `eventSeq` and `at`. */
type MoaEventPayload<T extends { type: string; eventSeq: number; at?: number }> = Omit<
  T,
  "type" | "eventSeq" | "at"
>;

/**
 * Minimal telemetry surface the orchestrator needs. `MoaTelemetryWriter`
 * satisfies it structurally; tests pass a collecting fake.
 */
export type MoaOrchestratorTelemetry = {
  requested(input: MoaEventPayload<MoaConsultationRequestedEvent>): unknown;
  progress(input: MoaEventPayload<MoaProgressEvent>): unknown;
  candidateCompleted(input: MoaEventPayload<MoaCandidateCompletedEvent>): unknown;
  scored(input: MoaEventPayload<MoaScoredEvent>): unknown;
  injected(input: MoaEventPayload<MoaInjectedEvent>): unknown;
  skipped(input: MoaEventPayload<MoaSkippedEvent>): unknown;
};

// ---------------------------------------------------------------------------
// Injected call transports
// ---------------------------------------------------------------------------

/** One reference-route call; production wraps `callMoaReference`. */
export type MoaReferenceCaller = (
  route: MoaResolvedRoute,
  input: MoaCallInput,
  options: MoaCallOptions,
) => Promise<MoaCallOutcome>;

/** One decision-model call; production wraps `callMoaDecision`. */
export type MoaDecisionCaller = (
  decision: MoaResolvedDecisionModel,
  input: MoaCallInput,
  options: MoaCallOptions,
) => Promise<MoaCallOutcome>;

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** Default progress throttle: at most one `moa.progress` event per second. */
export const MOA_PROGRESS_MIN_INTERVAL_MS = 1_000;

/** System prompt for reference-model calls. */
export const MOA_REFERENCE_SYSTEM_PROMPT = [
  "You are a MoA reference model. You propose candidate approaches only; you never execute tools or change files.",
  "Return one concrete, self-contained proposal for the next step.",
].join("\n");

/** System prompt for the decision-model scoring call. */
export const MOA_DECISION_SYSTEM_PROMPT =
  "You are the MoA decision model. Reply with one JSON object and nothing else.";

/** Bound applied to each prompt section (goal / recent activity). */
const MOA_PROMPT_SECTION_MAX_CHARS = 8_000;

export type MoaOrchestratorDeps = {
  /** Session this orchestrator belongs to; part of every `consultationId`. */
  sessionId: string;
  /** Resolved model group: `references` are the concurrent reference routes. */
  group: MoaResolvedGroup;
  /** Resolved decision model (independent short call, even when following primary). */
  decisionModel: MoaResolvedDecisionModel;
  callReference: MoaReferenceCaller;
  callDecision: MoaDecisionCaller;
  telemetry?: MoaOrchestratorTelemetry;
  /** Active consultation-policy provider; absent uses the built-in default. */
  policy?: Pick<MoaPolicyProvider, "get">;
  thresholds?: MoaThresholds;
  /** Cap on kept candidates; absent uses `MOA_DEFAULT_MAX_KEPT` (3). */
  maxKept?: number;
  /** Reference/decision call limits forwarded to the transport. */
  limits?: MoaReferenceLimits;
  /** Clock; defaults to `Date.now`. */
  now?: () => number;
  /** Progress throttle in ms; defaults to {@link MOA_PROGRESS_MIN_INTERVAL_MS}. */
  progressIntervalMs?: number;
  /** Receives each emitted progress event (sidecar status events). */
  onProgress?: (event: MoaProgressEvent) => void;
  /** Non-fatal warnings (never prompt text or credentials). */
  onWarn?: (message: string, details?: Record<string, unknown>) => void;
};

export type MoaConsultRequest = {
  /** Request-boundary round (1-based, monotonic per session). */
  round: number;
  trigger: MoaConsultationTrigger;
  /** User goal / task statement. */
  goal: string;
  /** Recent execution summary (actions, tool feedback). */
  recentActivity: string;
  /** Stop / teardown signal; aborting it cancels in-flight calls. */
  signal?: AbortSignal;
  /**
   * Optional idempotency key. While a consultation is in flight every trigger
   * merges into it; after completion a repeat with the same key returns the
   * cached result (`merged: true`) instead of starting a new consultation.
   */
  requestKey?: string;
};

export type MoaConsultationResult = {
  consultationId: string;
  sessionId: string;
  round: number;
  seq: number;
  trigger: MoaConsultationTrigger;
  status: MoaConsultationStatus;
  /** True only when ranked candidates reached the injection block. */
  injected: boolean;
  skipReason?: MoaSkipReason;
  /** Request-only injection block; `null` when nothing is injected. */
  injection: MoaInjection | null;
  /** Route ids kept for injection, in rank order. */
  keptRouteIds: string[];
  /** Markers assigned to kept candidates (`[MoA#1]` …) for adoption tracking. */
  keptMarkers: MoaCandidateMarker[];
  /** Every reference candidate (ok/failed/timeout/aborted), in route order. */
  candidates: MoaCandidate[];
  /** Scored candidates (kept and dropped) in ranking order. */
  scored: MoaScoredCandidate[];
  /** Kept candidates in rank order. */
  kept: MoaScoredCandidate[];
  /** Reference-call token total across routes. */
  tokensReference: number;
  /** Decision-call token total. */
  tokensDecision: number;
  /** True when any call reported missing/unknown usage. */
  usageUnknown: boolean;
  latencyMs: number;
  startedAt: number;
  endedAt: number;
  policyRevision: number | null;
  /** True when this caller merged into an in-flight or completed consultation. */
  merged?: boolean;
};

type ActiveConsultation = {
  consultationId: string;
  controller: AbortController;
  promise: Promise<MoaConsultationResult>;
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function abortError(): Error {
  return Object.assign(new Error("MoA consultation aborted"), {
    name: "AbortError",
    errorCode: "TURN_ABORTED",
  });
}

function errorCodeOf(error: unknown): string | undefined {
  if (error === null || typeof error !== "object") return undefined;
  const record = error as Record<string, unknown>;
  if (typeof record.errorCode === "string" && record.errorCode.length > 0) return record.errorCode;
  if (typeof record.code === "string" && record.code.length > 0) return record.code;
  return undefined;
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Resolve with `promise`, or reject with an abort error as soon as `signal` aborts. */
function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.reject(abortError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      promise.catch(() => undefined);
      reject(abortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function clampPromptSection(text: string, maxChars = MOA_PROMPT_SECTION_MAX_CHARS): string {
  const normalized = typeof text === "string" ? text.trim() : "";
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(0, maxChars - 1))}…`;
}

/** Build the reference-model prompt (goal + recent execution record + trigger). */
export function buildMoaReferencePrompt(input: {
  goal: string;
  recentActivity: string;
  trigger: MoaConsultationTrigger;
}): string {
  const goal = clampPromptSection(input.goal) || "(no goal provided)";
  const recentActivity = clampPromptSection(input.recentActivity) || "(no recent activity recorded)";
  return [
    `Trigger: ${input.trigger.source} (${input.trigger.reason})`,
    "",
    "## Goal",
    goal,
    "",
    "## Recent execution record",
    recentActivity,
    "",
    "## Task",
    "Propose the most promising next step for the goal above. Be specific and concise; explain why it is likely to work. Do not repeat approaches that already failed.",
  ].join("\n");
}

function usageTokens(outcome: MoaCallOutcome): number {
  const usage = outcome.usage;
  if (!usage) return 0;
  if (typeof usage.totalTokens === "number" && Number.isFinite(usage.totalTokens)) {
    return usage.totalTokens;
  }
  const input = typeof usage.inputTokens === "number" ? usage.inputTokens : 0;
  const output = typeof usage.outputTokens === "number" ? usage.outputTokens : 0;
  return input + output;
}

function toTokenUsage(outcome: MoaCallOutcome): MoaTokenUsage | undefined {
  if (!outcome.usage) return outcome.usageUnknown ? { usageUnknown: true } : undefined;
  const usage: MoaTokenUsage = {};
  if (typeof outcome.usage.inputTokens === "number") usage.inputTokens = outcome.usage.inputTokens;
  if (typeof outcome.usage.outputTokens === "number") usage.outputTokens = outcome.usage.outputTokens;
  if (typeof outcome.usage.totalTokens === "number") usage.totalTokens = outcome.usage.totalTokens;
  if (outcome.usageUnknown) usage.usageUnknown = true;
  return Object.keys(usage).length > 0 ? usage : undefined;
}

function toCandidate(route: MoaResolvedRoute, outcome: MoaCallOutcome): MoaCandidate {
  const status: MoaCandidateStatus = outcome.status;
  const text = typeof outcome.text === "string" ? outcome.text : "";
  const trimmed = text.trim();
  const usage = toTokenUsage(outcome);
  const candidate: MoaCandidate = {
    routeId: route.id,
    providerId: route.providerId,
    modelId: route.modelId,
    status,
    latencyMs: Math.max(0, outcome.latencyMs),
    attempts: Math.max(0, outcome.attempts),
  };
  if (status === "ok" && trimmed.length > 0) {
    candidate.summary = truncateProposalSummary(trimmed);
    candidate.summaryLength = text.length;
  }
  if (usage) candidate.usage = usage;
  if (outcome.errorCode) candidate.errorCode = outcome.errorCode;
  if (outcome.errorMessage) candidate.errorMessage = outcome.errorMessage;
  return candidate;
}

function outcomeFromError(error: unknown): MoaCallOutcome {
  const aborted = isMoaAbortError(error);
  return {
    status: aborted ? "aborted" : "failed",
    usageUnknown: true,
    attempts: 1,
    latencyMs: 0,
    errorCode: errorCodeOf(error) ?? (aborted ? "TURN_ABORTED" : "INTERNAL"),
    errorMessage: errorMessageOf(error),
  };
}

function isProgressEvent(value: unknown): value is MoaProgressEvent {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { type?: unknown }).type === "moa.progress"
  );
}

// ---------------------------------------------------------------------------
// Orchestrator
// ---------------------------------------------------------------------------

/**
 * Session-scoped MoA consultation orchestrator. One instance owns the
 * session's `seq` counter, its single-flight slot and its aborted/completed
 * `consultationId` sets.
 */
export class MoaOrchestrator {
  private readonly deps: MoaOrchestratorDeps;
  private readonly sessionId: string;
  private readonly now: () => number;
  private readonly progressIntervalMs: number;
  private seqCounter = 0;
  private active: ActiveConsultation | null = null;
  private readonly abortedIds = new Set<string>();
  private readonly completedIds = new Set<string>();
  private readonly completedByKey = new Map<string, MoaConsultationResult>();
  private mergedTriggers = 0;
  private lateDiscarded = 0;
  private disposed = false;

  constructor(deps: MoaOrchestratorDeps) {
    this.deps = deps;
    this.sessionId = deps.sessionId;
    this.now = deps.now ?? (() => Date.now());
    const interval = deps.progressIntervalMs ?? MOA_PROGRESS_MIN_INTERVAL_MS;
    this.progressIntervalMs = Number.isFinite(interval) ? Math.max(0, interval) : MOA_PROGRESS_MIN_INTERVAL_MS;
  }

  /** Last allocated consultation sequence (0 before the first consultation). */
  get currentSeq(): number {
    return this.seqCounter;
  }

  /** Consultation id currently in flight, or `null`. */
  get inFlightConsultationId(): string | null {
    return this.active?.consultationId ?? null;
  }

  get isInFlight(): boolean {
    return this.active !== null;
  }

  /** Triggers that merged into an in-flight or completed consultation. */
  get mergedTriggerCount(): number {
    return this.mergedTriggers;
  }

  /** Late results dropped because their consultation was aborted/finished. */
  get lateResultsDiscardedCount(): number {
    return this.lateDiscarded;
  }

  /** Whether `consultationId` is the live in-flight consultation. */
  isConsultationActive(consultationId: string): boolean {
    return this.active?.consultationId === consultationId;
  }

  /**
   * Stop/teardown: abort the in-flight consultation's calls. The consultation
   * settles as `aborted` (no injection); results arriving later are discarded.
   */
  abort(): void {
    const active = this.active;
    if (!active) return;
    this.abortedIds.add(active.consultationId);
    active.controller.abort();
  }

  /** Abort and refuse further consultations (session teardown / mode switch). */
  dispose(): void {
    this.disposed = true;
    this.abort();
  }

  /**
   * Run one consultation, or merge into the in-flight / already completed one.
   * Never rejects: failures degrade to a `skipped`/`aborted` result.
   */
  consult(request: MoaConsultRequest): Promise<MoaConsultationResult> {
    // Teardown: a disposed orchestrator refuses new consultations outright.
    // Nothing is allocated or recorded — no seq, no slot, no telemetry.
    if (this.disposed) {
      const at = this.now();
      const seq = this.seqCounter;
      return Promise.resolve({
        consultationId: `${this.sessionId}:${request.round}:${seq}:${request.trigger.source}`,
        sessionId: this.sessionId,
        round: request.round,
        seq,
        trigger: request.trigger,
        status: "aborted",
        injected: false,
        skipReason: "aborted",
        injection: null,
        keptRouteIds: [],
        keptMarkers: [],
        candidates: [],
        scored: [],
        kept: [],
        tokensReference: 0,
        tokensDecision: 0,
        usageUnknown: false,
        latencyMs: 0,
        startedAt: at,
        endedAt: at,
        policyRevision: null,
      });
    }
    const active = this.active;
    if (active) {
      this.mergedTriggers += 1;
      return active.promise.then((result) => ({ ...result, merged: true }));
    }
    if (request.requestKey) {
      const cached = this.completedByKey.get(request.requestKey);
      if (cached) {
        this.mergedTriggers += 1;
        return Promise.resolve({ ...cached, merged: true });
      }
    }

    const seq = (this.seqCounter += 1);
    const consultationId = `${this.sessionId}:${request.round}:${seq}:${request.trigger.source}`;
    const controller = new AbortController();
    const callerSignal = request.signal;
    const onCallerAbort = () => controller.abort();
    if (this.disposed || callerSignal?.aborted) {
      controller.abort();
    } else if (callerSignal) {
      callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }

    let resolveSlot!: (result: MoaConsultationResult) => void;
    let rejectSlot!: (error: unknown) => void;
    const promise = new Promise<MoaConsultationResult>((resolve, reject) => {
      resolveSlot = resolve;
      rejectSlot = reject;
    });
    const slot: ActiveConsultation = { consultationId, controller, promise };
    // Claim the single-flight slot before the run starts so synchronous work
    // inside `runConsultation` (and an immediate second `consult`) sees it.
    this.active = slot;
    void (async () => {
      try {
        const result = await this.runConsultation(consultationId, seq, request, controller.signal);
        if (this.active === slot) this.active = null;
        resolveSlot(result);
      } catch (error) {
        if (this.active === slot) this.active = null;
        rejectSlot(error);
      } finally {
        callerSignal?.removeEventListener("abort", onCallerAbort);
      }
    })();

    if (request.requestKey) {
      const key = request.requestKey;
      promise.then(
        (result) => {
          this.completedByKey.set(key, result);
        },
        () => undefined,
      );
    }
    return promise;
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private isLive(consultationId: string): boolean {
    return (
      !this.abortedIds.has(consultationId) &&
      !this.completedIds.has(consultationId) &&
      this.active?.consultationId === consultationId
    );
  }

  private warn(message: string, details?: Record<string, unknown>): void {
    try {
      this.deps.onWarn?.(message, details);
    } catch {
      // Warning sinks must never break a consultation.
    }
  }

  private emit(fn: (telemetry: MoaOrchestratorTelemetry) => unknown): void {
    const telemetry = this.deps.telemetry;
    if (!telemetry) return;
    try {
      fn(telemetry);
    } catch (error) {
      this.warn("moa.orchestrator.telemetry_failed", { error: errorMessageOf(error) });
    }
  }

  private async runConsultation(
    consultationId: string,
    seq: number,
    request: MoaConsultRequest,
    signal: AbortSignal,
  ): Promise<MoaConsultationResult> {
    const startedAt = this.now();
    try {
      return await this.runConsultationInner(consultationId, seq, request, signal, startedAt);
    } catch (error) {
      // Unexpected internal failure: skip, never inject, keep the run alive.
      this.warn("moa.orchestrator.internal_error", {
        consultationId,
        error: errorMessageOf(error),
      });
      this.emitSkipped(consultationId, request.round, "decision_failed");
      this.completedIds.add(consultationId);
      const endedAt = this.now();
      return {
        consultationId,
        sessionId: this.sessionId,
        round: request.round,
        seq,
        trigger: request.trigger,
        status: "skipped",
        injected: false,
        skipReason: "decision_failed",
        injection: null,
        keptRouteIds: [],
        keptMarkers: [],
        candidates: [],
        scored: [],
        kept: [],
        tokensReference: 0,
        tokensDecision: 0,
        usageUnknown: true,
        latencyMs: Math.max(0, endedAt - startedAt),
        startedAt,
        endedAt,
        policyRevision: null,
      };
    }
  }

  private async runConsultationInner(
    consultationId: string,
    seq: number,
    request: MoaConsultRequest,
    signal: AbortSignal,
    startedAt: number,
  ): Promise<MoaConsultationResult> {
    const round = request.round;
    const trigger = request.trigger;
    const sessionId = this.sessionId;
    const now = this.now;

    let candidates: MoaCandidate[] = [];
    let scored: MoaScoredCandidate[] = [];
    let kept: MoaScoredCandidate[] = [];
    let tokensReference = 0;
    let tokensDecision = 0;
    let usageUnknown = false;
    let policyRevision: number | null = null;
    let lastProgressAt: number | null = null;

    const finish = (
      partial: Pick<MoaConsultationResult, "status" | "injected" | "skipReason" | "injection" | "keptRouteIds" | "keptMarkers">,
    ): MoaConsultationResult => {
      this.completedIds.add(consultationId);
      const endedAt = now();
      const result: MoaConsultationResult = {
        consultationId,
        sessionId,
        round,
        seq,
        trigger,
        status: partial.status,
        injected: partial.injected,
        injection: partial.injection,
        keptRouteIds: partial.keptRouteIds,
        keptMarkers: partial.keptMarkers,
        candidates,
        scored,
        kept,
        tokensReference,
        tokensDecision,
        usageUnknown,
        latencyMs: Math.max(0, endedAt - startedAt),
        startedAt,
        endedAt,
        policyRevision,
      };
      if (partial.skipReason !== undefined) result.skipReason = partial.skipReason;
      return result;
    };

    const emitSkippedEvent = (reason: MoaSkipReason): void => {
      this.emitSkipped(consultationId, round, reason);
    };

    const finishAborted = (): MoaConsultationResult => {
      this.abortedIds.add(consultationId);
      emitSkippedEvent("aborted");
      return finish({
        status: "aborted",
        injected: false,
        skipReason: "aborted",
        injection: null,
        keptRouteIds: [],
        keptMarkers: [],
      });
    };

    const finishSkipped = (reason: MoaSkipReason, emitEvent: boolean): MoaConsultationResult => {
      if (emitEvent) emitSkippedEvent(reason);
      return finish({
        status: "skipped",
        injected: false,
        skipReason: reason,
        injection: null,
        keptRouteIds: [],
        keptMarkers: [],
      });
    };

    const progress = (stage: MoaProgressStage): void => {
      if (!this.isLive(consultationId)) return;
      const at = now();
      if (lastProgressAt !== null && at - lastProgressAt < this.progressIntervalMs) return;
      lastProgressAt = at;
      const elapsedMs = Math.max(0, at - startedAt);
      const payload = { sessionId, round, consultationId, stage, elapsedMs };
      let event: MoaProgressEvent | undefined;
      if (this.deps.telemetry) {
        try {
          const written = this.deps.telemetry.progress(payload);
          if (isProgressEvent(written)) event = written;
        } catch (error) {
          this.warn("moa.orchestrator.telemetry_failed", { error: errorMessageOf(error) });
        }
      }
      if (!event) {
        event = { type: "moa.progress", eventSeq: 0, at, ...payload };
      }
      try {
        this.deps.onProgress?.(event);
      } catch (error) {
        this.warn("moa.orchestrator.progress_listener_failed", {
          error: errorMessageOf(error),
        });
      }
    };

    // Policy snapshot (active revision or built-in default).
    let policy: MoaActivePolicy = DEFAULT_MOA_POLICY;
    if (this.deps.policy) {
      try {
        policy = await this.deps.policy.get();
      } catch (error) {
        this.warn("moa.orchestrator.policy_read_failed", { error: errorMessageOf(error) });
        policy = DEFAULT_MOA_POLICY;
      }
    }
    policyRevision = policy.revision;

    // requested telemetry + first progress event.
    this.emit((t) =>
      t.requested({
        sessionId,
        round,
        consultationId,
        trigger: trigger.source,
        reason: trigger.reason,
        policyRevision,
      }),
    );
    progress("triggered");

    if (signal.aborted) return finishAborted();

    const references = this.deps.group.references;
    if (references.length === 0) {
      return finishSkipped("failed_all_routes", true);
    }

    // Concurrent reference calls. One route failing/timing out drops only that
    // candidate; the shared signal cancels every in-flight call.
    progress("references_running");
    const referenceInput: MoaCallInput = {
      systemPrompt: MOA_REFERENCE_SYSTEM_PROMPT,
      prompt: buildMoaReferencePrompt({
        goal: request.goal,
        recentActivity: request.recentActivity,
        trigger,
      }),
    };
    const limits = this.deps.limits;
    const referencePromise = Promise.all(
      references.map(async (route): Promise<MoaCandidate | null> => {
        let outcome: MoaCallOutcome;
        try {
          outcome = await this.deps.callReference(route, referenceInput, {
            signal,
            sessionId,
            ...(limits ? { limits } : {}),
            now,
          });
        } catch (error) {
          outcome = outcomeFromError(error);
        }
        // Late result: the consultation was aborted or finished meanwhile.
        if (signal.aborted || !this.isLive(consultationId)) {
          this.lateDiscarded += 1;
          return null;
        }
        tokensReference += usageTokens(outcome);
        if (outcome.usageUnknown || !outcome.usage) usageUnknown = true;
        const candidate = toCandidate(route, outcome);
        this.emit((t) =>
          t.candidateCompleted({
            sessionId,
            round,
            consultationId,
            routeId: candidate.routeId,
            modelId: candidate.modelId,
            status: candidate.status,
            attempts: candidate.attempts,
            ...(candidate.usage ? { usage: candidate.usage } : {}),
            latencyMs: candidate.latencyMs,
            ...(candidate.summaryLength !== undefined
              ? { summaryLength: candidate.summaryLength }
              : {}),
            ...(candidate.errorCode ? { errorCode: candidate.errorCode } : {}),
          }),
        );
        return candidate;
      }),
    );

    let collected: Array<MoaCandidate | null>;
    try {
      collected = await raceWithAbort(referencePromise, signal);
    } catch (error) {
      if (signal.aborted || isMoaAbortError(error)) return finishAborted();
      this.warn("moa.orchestrator.reference_failed", { error: errorMessageOf(error) });
      return finishSkipped("failed_all_routes", true);
    }
    if (signal.aborted || !this.isLive(consultationId)) return finishAborted();
    candidates = collected.filter((candidate): candidate is MoaCandidate => candidate !== null);

    const scoreable = candidates.filter(isScoreableMoaCandidate);
    if (scoreable.length === 0) {
      return finishSkipped("failed_all_routes", true);
    }

    // Decision-model scoring. Transient retries live in exactly one place:
    // `callMoaDecision` -> `callMoaModel` (<= 3 total attempts). The
    // orchestrator issues the call once so a transient failure can never be
    // retried twice (outer x inner would be up to 9 paid calls).
    progress("scoring");
    const scoringInput: MoaCallInput = {
      systemPrompt: MOA_DECISION_SYSTEM_PROMPT,
      prompt: buildMoaScoringPrompt({
        goal: request.goal,
        recentActivity: request.recentActivity,
        candidates,
        scoringGuidance: policy.scoringPrompt,
      }),
    };
    let decisionOutcome: MoaCallOutcome;
    const decisionPromise = this.deps.callDecision(this.deps.decisionModel, scoringInput, {
      signal,
      sessionId,
      ...(limits ? { limits } : {}),
      now,
    });
    try {
      decisionOutcome = await raceWithAbort(decisionPromise, signal);
    } catch (error) {
      // Abort settles the consultation immediately; a late decision result
      // is discarded by `consultationId` when the call finally resolves.
      if (signal.aborted || isMoaAbortError(error)) {
        void decisionPromise.then(
          () => {
            this.lateDiscarded += 1;
          },
          () => undefined,
        );
        return finishAborted();
      }
      this.warn("moa.orchestrator.decision_failed", {
        consultationId,
        error: errorMessageOf(error),
      });
      return finishSkipped("decision_failed", true);
    }

    if (signal.aborted || !this.isLive(consultationId)) {
      this.lateDiscarded += 1;
      return finishAborted();
    }
    tokensDecision += usageTokens(decisionOutcome);
    if (decisionOutcome.usageUnknown || !decisionOutcome.usage) usageUnknown = true;

    if (decisionOutcome.status !== "ok") {
      if (decisionOutcome.status === "aborted" && signal.aborted) return finishAborted();
      return finishSkipped("decision_failed", true);
    }

    const parsed = parseMoaScoringOutput(decisionOutcome.text ?? "", candidates);
    if (!parsed.ok) {
      this.warn("moa.orchestrator.decision_unparseable", {
        consultationId,
        reason: parsed.reason,
      });
      return finishSkipped("decision_failed", true);
    }

    const decision = rankMoaCandidates(candidates, parsed.entries, {
      ...(this.deps.thresholds ? { thresholds: this.deps.thresholds } : {}),
      ...(this.deps.maxKept !== undefined ? { maxKept: this.deps.maxKept } : {}),
    });
    scored = decision.scored;
    kept = decision.kept;

    for (const item of scored) {
      this.emit((t) =>
        t.scored({
          sessionId,
          round,
          consultationId,
          routeId: item.routeId,
          executionScore: item.executionScore,
          proposalScore: item.proposalScore,
          kept: item.kept,
          ...(item.rank !== undefined ? { rank: item.rank } : {}),
        }),
      );
    }

    if (kept.length === 0) {
      // Nothing passed the thresholds: no injection, `injected: false`.
      return finish({
        status: "skipped",
        injected: false,
        injection: null,
        keptRouteIds: [],
        keptMarkers: [],
      });
    }

    const injection = buildMoaInjection(consultationId, kept);
    if (!injection) {
      return finish({
        status: "skipped",
        injected: false,
        injection: null,
        keptRouteIds: [],
        keptMarkers: [],
      });
    }

    const keptRouteIds = kept.map((item) => item.routeId);
    const keptMarkers = injection.entries.map((entry) => entry.marker);
    this.emit((t) =>
      t.injected({
        sessionId,
        round,
        consultationId,
        keptRouteIds,
        markers: keptMarkers,
      }),
    );
    progress("injected");

    return finish({
      status: "injected",
      injected: true,
      injection,
      keptRouteIds,
      keptMarkers,
    });
  }

  private emitSkipped(consultationId: string, round: number, reason: MoaSkipReason): void {
    this.emit((t) =>
      t.skipped({
        sessionId: this.sessionId,
        round,
        consultationId,
        reason,
      }),
    );
  }
}

/** Factory form of {@link MoaOrchestrator}. */
export function createMoaOrchestrator(deps: MoaOrchestratorDeps): MoaOrchestrator {
  return new MoaOrchestrator(deps);
}
