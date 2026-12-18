/**
 * MoA consultation orchestrator public contracts (REQ-20261217-pi-moa-mode, T-14).
 *
 * Types, injected transport contracts and prompt constants shared between the
 * orchestrator and its extracted helper modules. `orchestrator.ts` re-exports
 * every symbol defined here so existing consumers keep importing from there.
 */
import type { MoaPolicyProvider } from "./policy.js";
import type {
  MoaResolvedDecisionModel,
  MoaResolvedGroup,
  MoaResolvedRoute,
} from "./model-group.js";
import type { MoaCallInput, MoaCallOptions, MoaCallOutcome } from "../consult-runtime.js";
import type {
  MoaCandidate,
  MoaCandidateCompletedEvent,
  MoaCandidateMarker,
  MoaConsultationRequestedEvent,
  MoaConsultationStatus,
  MoaConsultationTrigger,
  MoaInjectedEvent,
  MoaInjection,
  MoaProgressEvent,
  MoaReferenceLimits,
  MoaScoredCandidate,
  MoaScoredEvent,
  MoaSkipReason,
  MoaSkippedEvent,
  MoaThresholds,
} from "@pi-desktop/shared";

// ---------------------------------------------------------------------------
// Telemetry sink contract
// ---------------------------------------------------------------------------

/** Event input before the writer stamps `type`, `eventSeq` and `at`. */
export type MoaEventPayload<T extends { type: string; eventSeq: number; at?: number }> = Omit<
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
// Public constants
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

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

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
  /**
   * Custom scoring guidance from the session's MoaConfig override. When
   * non-empty it replaces the policy's `scoringPrompt` for scoring calls.
   */
  scoringGuidance?: string;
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

export type ActiveConsultation = {
  consultationId: string;
  controller: AbortController;
  promise: Promise<MoaConsultationResult>;
};
