/**
 * Turns the host's auto-resume snapshot into a decision.
 *
 * The host supplies data (previous run, unfinished sessions, stored policy) and
 * this module applies the policy, so the matrix has one implementation. Both
 * halves are separated on purpose: the mapping below is pure, and only the
 * factory touches the host.
 */
import type { HostRpc } from "./host-ports.js";
import {
  type AutoResumeCandidate,
  type AutoResumeDecision,
  type AutoResumeSettings,
  type LatestTurnState,
  type PreviousHostRun,
  planAutoResume,
} from "./session-auto-resume.js";

/** Raw `session.autoResume.state` payload; every field is untrusted. */
export type AutoResumeSnapshot = {
  previousRun?: unknown;
  settings?: unknown;
  candidates?: unknown;
};

const OFF: AutoResumeDecision = {
  action: "off",
  sessionIds: [],
  unsettled: false,
  overSelectionLimit: false,
};

function readPreviousRun(value: unknown): PreviousHostRun | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const startedAt = (value as { startedAt?: unknown }).startedAt;
  if (typeof startedAt !== "number" || !Number.isFinite(startedAt)) {
    return undefined;
  }
  const settledAt = (value as { settledAt?: unknown }).settledAt;
  return typeof settledAt === "number" && Number.isFinite(settledAt)
    ? { startedAt, settledAt }
    : { startedAt };
}

/**
 * Host turns carry the turn table's vocabulary: `interrupted` for a turn the
 * previous process died inside, and `running` for a turn this process owns.
 * A live turn must never be a resume candidate, so it becomes `open` plus
 * `runningNow` rather than a second `interrupted`.
 */
function readCandidates(value: unknown): AutoResumeCandidate[] {
  if (!Array.isArray(value)) return [];
  const candidates: AutoResumeCandidate[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) continue;
    const sessionId = (entry as { sessionId?: unknown }).sessionId;
    const latestTurn = (entry as { latestTurn?: unknown }).latestTurn;
    if (typeof sessionId !== "string" || sessionId.trim() === "") continue;
    if (latestTurn === "interrupted") {
      candidates.push({ sessionId, latestTurn: "interrupted" satisfies LatestTurnState });
    } else if (latestTurn === "running") {
      candidates.push({ sessionId, latestTurn: "open", runningNow: true });
    }
  }
  return candidates;
}

/** Pure: apply the stored policy to a host snapshot. */
export function decideAutoResume(snapshot: AutoResumeSnapshot): AutoResumeDecision {
  const rawSettings =
    typeof snapshot.settings === "object" && snapshot.settings !== null
      ? (snapshot.settings as Partial<AutoResumeSettings>)
      : undefined;
  return planAutoResume({
    previous: readPreviousRun(snapshot.previousRun),
    settings: rawSettings,
    candidates: readCandidates(snapshot.candidates),
  });
}

export type AutoResumeService = {
  /**
   * Read the snapshot once and decide. Meant to run once per launch: the host
   * rotates its run marker on read, so a second call would compare against the
   * run that is already in progress.
   */
  plan: () => Promise<AutoResumeDecision>;
};

export function createAutoResumeService(
  getHost: () => HostRpc | null,
): AutoResumeService {
  return {
    async plan() {
      const host = getHost();
      if (!host) return OFF;
      const snapshot = await host.call<AutoResumeSnapshot>(
        "session.autoResume.state",
        {},
      );
      return decideAutoResume(snapshot);
    },
  };
}