/**
 * Adaptive consultation policy — the decision half of a multi-model loop.
 *
 * A cheap model stays in charge of a run; a stronger reference model is only
 * consulted when the run needs it, instead of paying for every model on every
 * turn. Three things make that work, and all three live here rather than in the
 * loop:
 *
 * 1. When to ask. A run that is converging must never be interrupted; a run that
 *    stopped making progress, keeps retrying the same action, or asks for help
 *    is exactly the run a second opinion helps.
 * 2. How often. Consultations are rate limited and share the run's budget, so an
 *    unproductive loop cannot turn into an expensive one.
 * 3. What comes back. Reference suggestions are scored, filtered, and capped
 *    before they reach the context: a weak suggestion costs context and can pull
 *    the main model off course.
 *
 * The module is also the public entry point for the MoA bridge
 * (`buildMoaBridge`, re-exported from `moa/bridge.ts`). Strategy-mode sessions
 * build the bridge and start consultations from an explicit main-model request
 * (`[[second-opinion]]`) or the periodic decision-model verifier
 * (`moa/verifier.ts`). The threshold policy below is legacy: it is kept only so
 * the existing `ConsultBridge` (`consult-runtime.ts`) and older callers keep
 * working, and it is no longer the only — or the default MoA — trigger.
 *
 * Everything in the legacy policy is pure — no model calls, no clock — so a
 * recorded run can be replayed against the policy and the resulting schedule
 * asserted in tests.
 */

export interface ConsultState {
  /** Rounds completed so far. */
  iteration: number;
  /** Last round that produced measurable progress. */
  lastProgress: number;
  /** Consecutive failures of the current step. */
  failures: number;
  /** Consultations this run already paid for. */
  consultations: number;
  /** The round of the most recent consultation, if there was one. */
  lastConsult?: number;
  /** Share of the run's budget already spent, `0..=1`. */
  spent: number;
  /** The main model repeated its previous action verbatim. */
  repeatedAction?: boolean;
  /** The main model asked for a second opinion directly. */
  requested?: boolean;
}

export type ConsultTrigger = "requested" | "repeated" | "stalled";

export type ConsultSkipReason =
  | "budget-spent"
  | "too-many-consultations"
  | "just-consulted"
  | "on-track";

export type ConsultDecision =
  | { consult: true; trigger: ConsultTrigger }
  | { consult: false; reason: ConsultSkipReason };

export const CONSULT_LIMITS = {
  /** Rounds without progress before the policy steps in. */
  stallRounds: 3,
  /** Consultations one run may pay for. */
  maxConsultations: 6,
  /** Rounds that must pass between two consultations. */
  minGap: 2,
  /** Context-window share (`spent`) above which a consultation is skipped. */
  spendCeiling: 0.85,
  /** Consecutive failures that justify a second opinion. */
  failureLimit: 2,
  /** Score below which a suggestion is not worth the context it costs. */
  keepThreshold: 0.55,
  /** Suggestions handed back to the main model at most. */
  maxKept: 3,
} as const;

/**
 * Decide whether this round should consult a reference model.
 *
 * The guards come first: no trigger is worth a consultation the run cannot
 * afford, and an explicit request does not override the budget either.
 */
export function decideConsultation(state: ConsultState): ConsultDecision {
  const { stallRounds, maxConsultations, minGap, spendCeiling, failureLimit } = CONSULT_LIMITS;
  if (state.spent >= spendCeiling) return { consult: false, reason: "budget-spent" };
  if (state.consultations >= maxConsultations) {
    return { consult: false, reason: "too-many-consultations" };
  }
  if (state.lastConsult !== undefined && state.iteration - state.lastConsult < minGap) {
    return { consult: false, reason: "just-consulted" };
  }
  // An explicit request is the cheapest signal there is: the main model has
  // already noticed it cannot settle the next step on its own.
  if (state.requested) return { consult: true, trigger: "requested" };
  // Otherwise only a run that is being retried or has stopped moving gets a
  // second opinion; a converging run is left alone.
  if (state.repeatedAction || state.failures >= failureLimit) {
    return { consult: true, trigger: "repeated" };
  }
  if (state.iteration - state.lastProgress >= stallRounds) {
    return { consult: true, trigger: "stalled" };
  }
  return { consult: false, reason: "on-track" };
}

/** One suggestion returned by a reference model, already scored by the decision model. */
export interface ConsultCandidate {
  /** Which reference model produced it, for the run record. */
  source: string;
  /** Usefulness score in `0..=1`. */
  score: number;
  /** The suggestion itself, as it would be injected into the context. */
  text: string;
}

/**
 * Rank what the reference models returned: keep the useful ones, drop the weak
 * ones, and cap the total so a consultation cannot flood the context.
 */
export function shortlistConsultations(
  candidates: readonly ConsultCandidate[],
): ConsultCandidate[] {
  const { keepThreshold, maxKept } = CONSULT_LIMITS;
  return candidates
    .filter((candidate) => candidate.score >= keepThreshold && candidate.text.trim().length > 0)
    .sort(
      (left, right) =>
        right.score - left.score || (left.source < right.source ? -1 : left.source > right.source ? 1 : 0),
    )
    .slice(0, maxKept);
}

/**
 * MoA bridge entry (T-16): builds the strategy-mode bridge or returns `null`
 * for every other mode. Re-exported here so callers import the consult entry
 * point only.
 */
export {
  MOA_STRATEGY_MODE,
  buildMoaBridge,
  isMoaModeEnabled,
  type MoaBridge,
  type MoaBridgeConsultRequest,
  type MoaBridgeDeps,
  type MoaBridgeVerifyRequest,
} from "./moa/bridge.js";