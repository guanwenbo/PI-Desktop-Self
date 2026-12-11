import {
  CONSULT_LIMITS,
  decideConsultation,
  shortlistConsultations,
  type ConsultCandidate,
  type ConsultDecision,
  type ConsultState,
} from "./consult.js";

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
    hints: { spent?: number; uncertain?: boolean; requested?: boolean; repeatedAction?: boolean } = {},
  ): ConsultDecision {
    const state: ConsultState = {
      iteration: this.iteration,
      lastProgress: this.lastProgress,
      failures: this.failures,
      consultations: this.consultations,
      lastConsult: this.lastConsult,
      spent: hints.spent ?? 0,
      repeatedAction: hints.repeatedAction,
      uncertain: hints.uncertain,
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