/**
 * Delegation runtime observation (plugin-facing).
 *
 * A delegate's execution lives only in the agent runtime: its own tool calls are
 * never written to the parent session's transcript, so anything outside this
 * process can only see the four `Task` snapshot rows. These types give the host
 * a small, permission-gated view of what a delegate is actually doing, without
 * persisting anything: the steps and events below are process state, cleared
 * with the runtime, and never replayed.
 */

/** One tool step inside a delegation run. */
export type DelegationStep = {
  toolCallId: string;
  toolName: string;
  phase: "start" | "end";
  /** Wall-clock time of the step, in epoch milliseconds. */
  at: number;
  /** Present on `end` only. */
  durationMs?: number;
  /** Present on `end` only. */
  status?: "completed" | "failed";
};

/**
 * Steps retained per delegation.
 *
 * A long delegate can call hundreds of tools. The board that consumes this shows
 * the current run, so a bounded tail is enough and keeps a 20-minute delegation
 * from pinning its whole call history in the runtime.
 */
export const MAX_DELEGATION_STEPS = 50;

/** Default number of steps `delegations.get` returns. */
export const DEFAULT_DELEGATION_STEPS = 20;

export type DelegationEventKind =
  | "delegation:started"
  | "delegation:progress"
  | "delegation:settled";

/**
 * One observation of a delegation's lifecycle.
 *
 * `step` is present on `progress` only. Nothing here carries tool arguments or
 * results: the host decides what a plugin may see, and the default is the name
 * and the outcome.
 */
export type DelegationEvent = {
  kind: DelegationEventKind;
  sessionId: string;
  delegationId: string;
  agent: string;
  at: number;
  /** Present on `settled`. */
  status?: string;
  /** Present on `progress`. */
  step?: DelegationStep;
};

/** Append a step, keeping only the newest `MAX_DELEGATION_STEPS`. */
export function appendDelegationStep(
  steps: DelegationStep[],
  step: DelegationStep,
): void {
  steps.push(step);
  if (steps.length > MAX_DELEGATION_STEPS) {
    steps.splice(0, steps.length - MAX_DELEGATION_STEPS);
  }
}

/** The newest `limit` steps, oldest first. */
export function recentDelegationSteps(
  steps: readonly DelegationStep[] | undefined,
  limit: number,
): DelegationStep[] {
  const all = steps ?? [];
  if (limit >= all.length) return [...all];
  return all.slice(all.length - limit);
}