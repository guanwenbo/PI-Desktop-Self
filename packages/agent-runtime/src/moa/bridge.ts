/**
 * MoA bridge (REQ-20261217-pi-moa-mode, T-16, design 6.1 / 6.2 / section 7).
 *
 * One bridge wires the per-session MoA pieces together:
 *
 *   orchestrator (trigger -> references -> scoring -> injection)
 *   + verifier (periodic decision-model check every `interval` rounds)
 *   + experience reporter (two-stage `moa_experience` writes)
 *   + consultation policy (active revision, built-in default fallback)
 *
 * The bridge is built ONLY for the builtin `strategy` mode. Every other mode
 * gets `null` from `buildMoaBridge`, so Agent / Plan / Goal runs never build a
 * bridge and stay byte-for-byte unchanged.
 *
 * The legacy heuristic thresholds in `consult.ts` are NOT consulted here: a
 * consultation starts only from an explicit main-model request
 * (`[[second-opinion]]`, handled by `consult-session.ts`) or from the periodic
 * verifier.
 */
import type {
  MoaConsultationTrigger,
  MoaProgressEvent,
  MoaReferenceLimits,
  MoaThresholds,
} from "@pi-desktop/shared";

import type { MoaCallInput } from "../consult-runtime.js";
import {
  createMoaExperienceReporter,
  type MoaExperienceReporter,
  type MoaExperienceRpc,
  type MoaExperienceTelemetry,
  type MoaFinalizeTaskInput,
  type MoaFinalizeTaskResult,
} from "./experience.js";
import type { MoaResolvedDecisionModel, MoaResolvedGroup } from "./model-group.js";
import {
  createMoaOrchestrator,
  type MoaConsultationResult,
  type MoaDecisionCaller,
  type MoaOrchestratorTelemetry,
  type MoaReferenceCaller,
} from "./orchestrator.js";
import type { MoaPolicyProvider } from "./policy.js";
import {
  createMoaVerifier,
  type MoaVerifierDecisionCall,
  type MoaVerifierResult,
} from "./verifier.js";

/** Builtin Agent-level mode that enables MoA. */
export const MOA_STRATEGY_MODE = "strategy";

/** Whether `mode` enables the MoA bridge. Only `strategy` does. */
export function isMoaModeEnabled(mode: string | null | undefined): boolean {
  return mode === MOA_STRATEGY_MODE;
}

const NOOP_EXPERIENCE_RPC: MoaExperienceRpc = {
  async record() {
    return { inserted: false };
  },
  async finalize() {
    return { finalized: false };
  },
};

export type MoaBridgeDeps = {
  /** Current runtime mode; only `"strategy"` builds a bridge. */
  mode: string;
  sessionId: string;
  group: MoaResolvedGroup;
  decisionModel: MoaResolvedDecisionModel;
  callReference: MoaReferenceCaller;
  callDecision: MoaDecisionCaller;
  /** Telemetry writer surface (orchestrator + experience events). */
  telemetry?: MoaOrchestratorTelemetry & MoaExperienceTelemetry;
  /** Active consultation-policy provider; absent uses the built-in default. */
  policy?: Pick<MoaPolicyProvider, "get">;
  /** Shared experience reporter; when absent one is built from `experienceRpc`. */
  experience?: MoaExperienceReporter;
  /** host-core experience RPCs; absent means no persistence (test/no-op). */
  experienceRpc?: MoaExperienceRpc;
  thresholds?: MoaThresholds;
  /** Custom scoring guidance overriding the policy's scoring prompt. */
  scoringGuidance?: string;
  maxKept?: number;
  limits?: MoaReferenceLimits;
  /** Verifier cadence in request-boundary rounds; defaults to 10. */
  verifierInterval?: number;
  now?: () => number;
  onProgress?: (event: MoaProgressEvent) => void;
  onWarn?: (message: string, details?: Record<string, unknown>) => void;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

export type MoaBridgeConsultRequest = {
  round: number;
  trigger: MoaConsultationTrigger;
  goal: string;
  recentActivity: string;
  signal?: AbortSignal;
  requestKey?: string;
};

export type MoaBridgeVerifyRequest = {
  round: number;
  goal: string;
  recentActions: readonly string[];
  toolFeedback: readonly string[];
  signal?: AbortSignal;
};

export type MoaBridge = {
  readonly sessionId: string;
  /** Effective verifier check interval in request-boundary rounds. */
  readonly interval: number;
  /** Last allocated session consultation sequence (0 before the first). */
  readonly currentSeq: number;
  readonly inFlightConsultationId: string | null;
  readonly isInFlight: boolean;
  readonly disposed: boolean;
  consult(request: MoaBridgeConsultRequest): Promise<MoaConsultationResult>;
  verify(request: MoaBridgeVerifyRequest): Promise<MoaVerifierResult>;
  recordConsultation(
    result: MoaConsultationResult,
    options?: { taskId?: string | null; costUsd?: number | null },
  ): boolean;
  observeAssistantMessage(assistantText: string, round?: number): void;
  finalizeTaskOutcome(input: Omit<MoaFinalizeTaskInput, "sessionId">): MoaFinalizeTaskResult;
  /** Stop: abort the in-flight consultation's reference/decision calls. */
  abort(): void;
  /** Teardown / mode switch: abort in-flight work and refuse further consults. */
  dispose(): void;
};

/**
 * Build the MoA bridge for a strategy-mode session. Returns `null` for every
 * other mode so non-strategy runs build no MoA state at all.
 */
export function buildMoaBridge(deps: MoaBridgeDeps): MoaBridge | null {
  if (!isMoaModeEnabled(deps.mode)) return null;

  const reporter =
    deps.experience ??
    createMoaExperienceReporter({
      rpc: deps.experienceRpc ?? NOOP_EXPERIENCE_RPC,
      ...(deps.telemetry ? { telemetry: deps.telemetry } : {}),
      ...(deps.onWarn ? { warn: (message: string) => deps.onWarn?.(message) } : {}),
      ...(deps.now ? { now: deps.now } : {}),
      ...(deps.sleep ? { sleep: deps.sleep } : {}),
    });

  const orchestrator = createMoaOrchestrator({
    sessionId: deps.sessionId,
    group: deps.group,
    decisionModel: deps.decisionModel,
    callReference: deps.callReference,
    callDecision: deps.callDecision,
    ...(deps.telemetry ? { telemetry: deps.telemetry } : {}),
    ...(deps.policy ? { policy: deps.policy } : {}),
    ...(deps.thresholds ? { thresholds: deps.thresholds } : {}),
    ...(deps.scoringGuidance ? { scoringGuidance: deps.scoringGuidance } : {}),
    ...(deps.maxKept !== undefined ? { maxKept: deps.maxKept } : {}),
    ...(deps.limits ? { limits: deps.limits } : {}),
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.onProgress ? { onProgress: deps.onProgress } : {}),
    ...(deps.onWarn ? { onWarn: deps.onWarn } : {}),
  });

  const decide: MoaVerifierDecisionCall = (request) => {
    const input: MoaCallInput = {
      systemPrompt: request.systemPrompt,
      prompt: request.prompt,
    };
    return deps.callDecision(deps.decisionModel, input, {
      ...(request.signal ? { signal: request.signal } : {}),
      sessionId: deps.sessionId,
      ...(deps.limits ? { limits: deps.limits } : {}),
      ...(deps.now ? { now: deps.now } : {}),
    });
  };

  const verifier = createMoaVerifier({
    decide,
    ...(deps.verifierInterval !== undefined ? { interval: deps.verifierInterval } : {}),
    ...(deps.onWarn ? { onWarn: deps.onWarn } : {}),
  });

  let disposed = false;
  const sessionId = deps.sessionId;

  const bridge: MoaBridge = {
    sessionId,
    get interval() {
      return verifier.interval;
    },
    get currentSeq() {
      return orchestrator.currentSeq;
    },
    get inFlightConsultationId() {
      return orchestrator.inFlightConsultationId;
    },
    get isInFlight() {
      return orchestrator.isInFlight;
    },
    get disposed() {
      return disposed;
    },
    consult(request) {
      return orchestrator.consult(request);
    },
    verify(request) {
      if (disposed) {
        return Promise.resolve({
          status: "aborted",
          round: request.round,
          shouldTrigger: false,
          consecutiveFailures: verifier.consecutiveFailures,
        });
      }
      return verifier.maybeCheck(request);
    },
    recordConsultation(result, options = {}) {
      return reporter.recordConsultation(result, options);
    },
    observeAssistantMessage(assistantText, round) {
      reporter.observeAssistantMessage(sessionId, assistantText, round);
    },
    finalizeTaskOutcome(input) {
      return reporter.finalizeTaskOutcome({ ...input, sessionId });
    },
    abort() {
      orchestrator.abort();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      orchestrator.dispose();
      reporter.disposeSession(sessionId);
    },
  };

  return bridge;
}
