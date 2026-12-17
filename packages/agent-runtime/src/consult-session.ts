import type { MoaConsultationTrigger, MoaInjection } from "@pi-desktop/shared";

import {
  CONSULT_LIMITS,
  decideConsultation,
  shortlistConsultations,
  type ConsultCandidate,
  type ConsultDecision,
  type ConsultState,
} from "./consult.js";
import {
  MOA_STRATEGY_MODE,
  buildMoaBridge,
  isMoaModeEnabled,
  type MoaBridge,
  type MoaBridgeDeps,
} from "./moa/bridge.js";
import type { MoaFinalizeTaskResult, MoaTaskOutcome } from "./moa/experience.js";
import type { MoaConsultationResult } from "./moa/orchestrator.js";
import {
  isMoaVerifierDue,
  type MoaVerifierResult,
} from "./moa/verifier.js";

/**
 * Bookkeeping for one run's consultation state.
 *
 * The policy in `consult.ts` is a pure function of what the loop knows; this is
 * the part that keeps that knowledge up to date while a run proceeds, so wiring
 * it into the loop is "tell the tracker what happened, ask it what to do next"
 * instead of scattering counters through the runtime.
 *
 * No I/O: the caller still owns the model calls and the advice it puts back into
 * the context.
 */
export class ConsultationTracker {
  private iteration = 0;
  private lastProgress = 0;
  private failures = 0;
  private consultations = 0;
  private lastConsult?: number;
  private lastAction?: string;

  /** Start a new round. Returns false when the previous action was repeated verbatim. */
  beginRound(action: string): boolean {
    const repeated = this.lastAction !== undefined && this.lastAction === action;
    this.lastAction = action;
    return repeated;
  }

  /** Register that the round moved the task forward. */
  progress(): void {
    this.lastProgress = this.iteration;
    this.failures = 0;
  }

  /** Register that the round failed, without progress. */
  failure(): void {
    this.failures += 1;
  }

  /** End the round. */
  endRound(): void {
    this.iteration += 1;
  }

  /** Ask the policy what to do at the current point of the run. */
  decide(
    hints: { spent?: number; requested?: boolean; repeatedAction?: boolean } = {},
  ): ConsultDecision {
    const state: ConsultState = {
      iteration: this.iteration,
      lastProgress: this.lastProgress,
      failures: this.failures,
      consultations: this.consultations,
      lastConsult: this.lastConsult,
      spent: hints.spent ?? 0,
      repeatedAction: hints.repeatedAction,
      requested: hints.requested,
    };
    return decideConsultation(state);
  }

  /**
   * Record one paid consultation and return what may go back into the context.
   * An advice list can be empty — the run still paid for the consultation, and
   * counting it is what stops a weak loop from asking again immediately.
   */
  recordConsultation(candidates: readonly ConsultCandidate[]): ConsultCandidate[] {
    this.consultations += 1;
    this.lastConsult = this.iteration;
    return shortlistConsultations(candidates);
  }

  /** Read-only view for the run record. */
  snapshot(): Readonly<
    Pick<ConsultState, "iteration" | "lastProgress" | "failures" | "consultations" | "lastConsult">
  > {
    return {
      iteration: this.iteration,
      lastProgress: this.lastProgress,
      failures: this.failures,
      consultations: this.consultations,
      lastConsult: this.lastConsult,
    };
  }

  /** True when the run has spent its consultation allowance. */
  get exhausted(): boolean {
    return this.consultations >= CONSULT_LIMITS.maxConsultations;
  }
}

// ---------------------------------------------------------------------------
// MoA session state (REQ-20261217-pi-moa-mode, T-16, design 6.1 / section 7)
// ---------------------------------------------------------------------------

/** The main model asks for a second opinion with this marker in its reply. */
export const SECOND_OPINION_MARKER = /\[\[\s*second[- ]opinion\s*\]\]/i;

/** Regex detection of the `[[second-opinion]]` marker (pure). */
export function hasSecondOpinionMarker(text: string): boolean {
  return typeof text === "string" && SECOND_OPINION_MARKER.test(text);
}

/** Reason recorded for a main-model initiated consultation. */
export const MOA_MAIN_REQUESTED_REASON = "uncertainty" as const;

export type MoaConsultSessionOptions = MoaBridgeDeps;

export type MoaBoundaryInput = {
  /** User goal / task statement the verifier judges against. */
  goal: string;
  /** Bounded summary of recent execution for the reference prompt. */
  recentActivity?: string;
  /** Recent actions digest (verifier input). */
  recentActions?: readonly string[];
  /** Tool feedback digest (verifier input). */
  toolFeedback?: readonly string[];
  /** Turn / Stop signal; aborting it cancels the verifier and consultation. */
  signal?: AbortSignal;
};

export type MoaBoundaryOutcome = {
  /** Request-boundary round (1-based; 0 when MoA is not enabled). */
  round: number;
  /** Request-only injection block for the next request; `null` when none. */
  injection: MoaInjection | null;
  /** The consultation that ran (or was merged), if any. */
  consultation: MoaConsultationResult | null;
  /** Why this boundary consulted. */
  trigger?: MoaConsultationTrigger;
  /** True when a concurrent boundary merged into the in-flight one. */
  merged?: boolean;
};

export type MoaFinalizeOptions = {
  taskId?: string | null;
  tokensMain?: number;
  endRound?: number;
};

function combineSignals(signals: ReadonlyArray<AbortSignal | undefined>): {
  signal: AbortSignal;
  dispose: () => void;
} {
  const controller = new AbortController();
  const cleanups: Array<() => void> = [];
  for (const source of signals) {
    if (!source) continue;
    if (source.aborted) {
      controller.abort();
      break;
    }
    const onAbort = () => controller.abort();
    source.addEventListener("abort", onAbort, { once: true });
    cleanups.push(() => source.removeEventListener("abort", onAbort));
  }
  return {
    signal: controller.signal,
    dispose: () => {
      for (const cleanup of cleanups) cleanup();
    },
  };
}

/**
 * Session-scoped MoA state for one runtime session.
 *
 * - Only `strategy` mode builds the bridge (`buildMoaBridge`); every other
 *   mode keeps `bridge === null`, never increments `round`, never consumes the
 *   `[[second-opinion]]` marker, and never calls the verifier/references
 *   (zero difference for Agent / Plan / Goal).
 * - `round` counts request boundaries (`prepareNextTurn`); `seq` is the
 *   session-monotonic consultation sequence allocated by the orchestrator and
 *   is never reset per round.
 * - Single flight: concurrent request boundaries merge into the in-flight one
 *   and start no second set of paid calls.
 * - Marker detection consumes the `[[second-opinion]]` marker exactly once at
 *   the next request boundary; the marker text itself stays in the transcript
 *   (existing second-opinion behaviour), only the injection block is
 *   request-only.
 * - Stop aborts in-flight verifier/consultation calls and drops any pending
 *   injection; switching away from `strategy` or disposing the session aborts,
 *   destroys the bridge and calls `finalizeTaskOutcome`.
 */
export class MoaConsultSession {
  private readonly deps: MoaBridgeDeps;
  private currentMode: string;
  private bridge: MoaBridge | null;
  private round = 0;
  private pendingSecondOpinion = false;
  private boundaryInFlight: Promise<MoaBoundaryOutcome> | null = null;
  private boundaryEpoch = 0;
  private abortController = new AbortController();
  private disposed = false;

  constructor(deps: MoaConsultSessionOptions) {
    this.deps = deps;
    this.currentMode = deps.mode;
    this.bridge = buildMoaBridge(deps);
  }

  /** Current runtime mode. */
  get mode(): string {
    return this.currentMode;
  }

  /** True only in strategy mode with a live bridge. */
  get enabled(): boolean {
    return this.bridge !== null && !this.disposed;
  }

  /** Request-boundary rounds seen in this session (0 outside strategy). */
  get currentRound(): number {
    return this.round;
  }

  /** Last allocated session consultation sequence (0 before the first). */
  get currentSeq(): number {
    return this.bridge?.currentSeq ?? 0;
  }

  /** Consultation id currently in flight, or `null`. */
  get inFlightConsultationId(): string | null {
    return this.bridge?.inFlightConsultationId ?? null;
  }

  get isInFlight(): boolean {
    return this.bridge?.isInFlight ?? false;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  /** True when a `[[second-opinion]]` marker is waiting for the next boundary. */
  get hasPendingSecondOpinion(): boolean {
    return this.pendingSecondOpinion;
  }

  /** The live bridge, for observability/tests; `null` outside strategy. */
  get currentBridge(): MoaBridge | null {
    return this.bridge;
  }

  /**
   * Detect and consume the `[[second-opinion]]` marker from an assistant
   * message. Returns true when the marker was found. Only a strategy session
   * consumes the marker; other modes leave it untouched.
   */
  consumeSecondOpinionMarker(text: string): boolean {
    if (this.disposed || this.bridge === null) return false;
    if (!hasSecondOpinionMarker(text)) return false;
    this.pendingSecondOpinion = true;
    return true;
  }

  /** Explicit main-model request (same effect as consuming the marker). */
  requestConsultation(): void {
    if (this.disposed || this.bridge === null) return;
    this.pendingSecondOpinion = true;
  }

  /**
   * Assistant message completed: detect the `[[second-opinion]]` marker for
   * the next request boundary and run the adoption observation for injected
   * consultations (each consultation judged once).
   */
  observeAssistantMessage(text: string): { marker: boolean } {
    if (this.disposed || this.bridge === null) return { marker: false };
    const marker = this.consumeSecondOpinionMarker(text);
    this.bridge.observeAssistantMessage(text, this.round);
    return { marker };
  }

  /**
   * Request boundary (`prepareNextTurn`): count the round, consume a pending
   * marker or run the periodic verifier, and consult at most once (single
   * flight). Returns the request-only injection block for the next request.
   */
  async prepareNextTurn(input: MoaBoundaryInput): Promise<MoaBoundaryOutcome> {
    const bridge = this.bridge;
    if (this.disposed || bridge === null) {
      return { round: this.round, injection: null, consultation: null };
    }
    this.round += 1;
    const round = this.round;
    const existing = this.boundaryInFlight;
    if (existing) {
      const outcome = await existing;
      return {
        round,
        injection: null,
        consultation: outcome.consultation,
        ...(outcome.trigger ? { trigger: outcome.trigger } : {}),
        merged: true,
      };
    }
    let tracked!: Promise<MoaBoundaryOutcome>;
    tracked = this.runBoundary(round, input, bridge).finally(() => {
      if (this.boundaryInFlight === tracked) this.boundaryInFlight = null;
    });
    this.boundaryInFlight = tracked;
    return tracked;
  }

  private async runBoundary(
    round: number,
    input: MoaBoundaryInput,
    bridge: MoaBridge,
  ): Promise<MoaBoundaryOutcome> {
    const epoch = this.boundaryEpoch;
    const requested = this.pendingSecondOpinion;
    this.pendingSecondOpinion = false;
    const combined = combineSignals([input.signal, this.abortController.signal]);
    try {
      if (combined.signal.aborted) {
        return { round, injection: null, consultation: null };
      }
      let trigger: MoaConsultationTrigger | null = null;
      if (requested) {
        trigger = { source: "main_requested", reason: MOA_MAIN_REQUESTED_REASON };
      } else if (isMoaVerifierDue(round, bridge.interval)) {
        let verdict: MoaVerifierResult;
        try {
          verdict = await bridge.verify({
            round,
            goal: input.goal,
            recentActions: input.recentActions ?? [],
            toolFeedback: input.toolFeedback ?? [],
            signal: combined.signal,
          });
        } catch {
          verdict = {
            status: "call_failed",
            round,
            shouldTrigger: false,
            consecutiveFailures: 0,
          };
        }
        if (this.disposed || this.bridge !== bridge || epoch !== this.boundaryEpoch) {
          return { round, injection: null, consultation: null };
        }
        if (combined.signal.aborted) {
          return { round, injection: null, consultation: null };
        }
        if (verdict.shouldTrigger) {
          trigger = { source: "verifier", reason: verdict.reason };
        }
      }
      if (!trigger) return { round, injection: null, consultation: null };
      if (this.disposed || this.bridge !== bridge || combined.signal.aborted) {
        return { round, injection: null, consultation: null };
      }
      let consultation: MoaConsultationResult;
      try {
        consultation = await bridge.consult({
          round,
          trigger,
          goal: input.goal,
          recentActivity: input.recentActivity ?? "",
          signal: combined.signal,
        });
      } catch {
        return { round, injection: null, consultation: null };
      }
      // First-stage experience write for every terminal consultation
      // (injected/skipped/aborted); the reporter dedupes merged results.
      bridge.recordConsultation(consultation);
      if (this.disposed || this.bridge !== bridge || epoch !== this.boundaryEpoch) {
        return { round, injection: null, consultation };
      }
      if (combined.signal.aborted || !consultation.injected) {
        return { round, injection: null, consultation, trigger };
      }
      return { round, injection: consultation.injection, consultation, trigger };
    } finally {
      combined.dispose();
    }
  }

  /**
   * Stop: abort in-flight verifier/reference/decision calls, discard any
   * pending marker and in-flight result, and never inject the aborted
   * consultation. Round/seq state is kept so the strategy session stays
   * monotonic across turns.
   */
  stop(): void {
    if (this.disposed) return;
    this.boundaryEpoch += 1;
    this.pendingSecondOpinion = false;
    this.abortController.abort();
    this.abortController = new AbortController();
    this.bridge?.abort();
  }

  /**
   * Task terminal state: converge pending consultations and run the missed
   * scan through `finalizeTaskOutcome` (terminal upsert + missed synthesis).
   */
  finalizeTaskOutcome(
    outcome: MoaTaskOutcome,
    options: MoaFinalizeOptions = {},
  ): MoaFinalizeTaskResult | null {
    const bridge = this.bridge;
    if (this.disposed || bridge === null) return null;
    return bridge.finalizeTaskOutcome({
      outcome,
      endRound: options.endRound ?? this.round,
      verifierInterval: bridge.interval,
      ...(options.taskId !== undefined ? { taskId: options.taskId } : {}),
      ...(options.tokensMain !== undefined ? { tokensMain: options.tokensMain } : {}),
    });
  }

  /**
   * Mode switch. Leaving `strategy` finalizes the task outcome, aborts
   * in-flight work and destroys the bridge so MoA state never leaks into the
   * next mode; entering `strategy` builds a fresh bridge.
   */
  setMode(mode: string, outcome: MoaTaskOutcome = "abandoned"): void {
    if (mode === this.currentMode) return;
    if (isMoaModeEnabled(this.currentMode)) {
      this.finalizeTaskOutcome(outcome);
      this.abortController.abort();
      this.abortController = new AbortController();
      this.boundaryEpoch += 1;
      this.pendingSecondOpinion = false;
      this.boundaryInFlight = null;
      this.destroyBridge();
    }
    this.currentMode = mode;
    if (!this.disposed && isMoaModeEnabled(mode) && this.bridge === null) {
      this.bridge = buildMoaBridge({ ...this.deps, mode });
    }
  }

  /** Session teardown: finalize, abort and destroy the bridge. */
  dispose(outcome: MoaTaskOutcome = "abandoned"): void {
    if (this.disposed) return;
    this.finalizeTaskOutcome(outcome);
    this.disposed = true;
    this.boundaryEpoch += 1;
    this.pendingSecondOpinion = false;
    this.abortController.abort();
    this.destroyBridge();
  }

  private destroyBridge(): void {
    const bridge = this.bridge;
    this.bridge = null;
    if (!bridge) return;
    try {
      bridge.dispose();
    } catch {
      // Teardown must never throw into the runtime.
    }
  }
}

export function createMoaConsultSession(options: MoaConsultSessionOptions): MoaConsultSession {
  return new MoaConsultSession(options);
}