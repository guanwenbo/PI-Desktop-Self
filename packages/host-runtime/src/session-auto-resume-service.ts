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
  type AutoResumeReport,
  type AutoResumeSettings,
  type LatestTurnState,
  type PreviousHostRun,
  type ResumeReportEntry,
  normalizeAutoResumeSettings,
  planAutoResume,
  settledSessionIds,
} from "./session-auto-resume.js";

/** Raw `session.autoResume.state` payload; every field is untrusted. */
export type AutoResumeSnapshot = {
  previousRun?: unknown;
  settings?: unknown;
  candidates?: unknown;
  /** The stored report of an earlier launch, if the host has one. */
  report?: unknown;
};

/** One session the card lists: an id to act on and a name to show. */
export type AutoResumeSession = {
  sessionId: string;
  title?: string;
};

/** The decision, the rows it refers to, and the last run's report. */
export type AutoResumePlan = AutoResumeDecision & {
  sessions: AutoResumeSession[];
  /** The normalised settings the decision was made with. */
  settings: AutoResumeSettings;
  /** The previous launch's report, present when the host stored one. */
  previousReport?: AutoResumeReport;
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
 *
 * Titles come back with the ids so the card can name a session without a
 * second round-trip per row.
 */
function readCandidates(value: unknown): {
  candidates: AutoResumeCandidate[];
  titles: Map<string, string>;
} {
  const candidates: AutoResumeCandidate[] = [];
  const titles = new Map<string, string>();
  if (!Array.isArray(value)) return { candidates, titles };
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) continue;
    const sessionId = (entry as { sessionId?: unknown }).sessionId;
    const latestTurn = (entry as { latestTurn?: unknown }).latestTurn;
    if (typeof sessionId !== "string" || sessionId.trim() === "") continue;
    const title = (entry as { title?: unknown }).title;
    if (typeof title === "string" && title.trim() !== "") titles.set(sessionId, title);
    if (latestTurn === "interrupted") {
      candidates.push({ sessionId, latestTurn: "interrupted" satisfies LatestTurnState });
    } else if (latestTurn === "running") {
      candidates.push({ sessionId, latestTurn: "open", runningNow: true });
    }
  }
  return { candidates, titles };
}

function readReport(value: unknown): AutoResumeReport | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const source = value as {
    runId?: unknown;
    startedAt?: unknown;
    finishedAt?: unknown;
    acknowledged?: unknown;
    entries?: unknown;
  };
  if (typeof source.runId !== "string" || !Array.isArray(source.entries)) {
    return undefined;
  }
  const entries: ResumeReportEntry[] = [];
  for (const entry of source.entries) {
    if (typeof entry !== "object" || entry === null) continue;
    const sessionId = (entry as { sessionId?: unknown }).sessionId;
    const outcome = (entry as { outcome?: unknown }).outcome;
    if (typeof sessionId !== "string") continue;
    if (
      outcome !== "resumed" &&
      outcome !== "failed" &&
      outcome !== "dismissed" &&
      outcome !== "skipped"
    ) {
      continue;
    }
    const at = (entry as { at?: unknown }).at;
    const error = (entry as { error?: unknown }).error;
    const title = (entry as { title?: unknown }).title;
    entries.push({
      sessionId,
      outcome,
      at: typeof at === "string" ? at : "",
      ...(typeof error === "string" ? { error } : {}),
      ...(typeof title === "string" && title.trim() ? { title } : {}),
    });
  }
  return {
    runId: source.runId,
    startedAt: typeof source.startedAt === "string" ? source.startedAt : "",
    ...(typeof source.finishedAt === "string" ? { finishedAt: source.finishedAt } : {}),
    ...(source.acknowledged === true ? { acknowledged: true } : {}),
    entries,
  };
}

/** Pure: apply the stored policy to a host snapshot. */
export function decideAutoResume(snapshot: AutoResumeSnapshot): AutoResumePlan {
  const rawSettings =
    typeof snapshot.settings === "object" && snapshot.settings !== null
      ? (snapshot.settings as Partial<AutoResumeSettings>)
      : undefined;
  const { candidates, titles } = readCandidates(snapshot.candidates);
  const previousReport = readReport(snapshot.report);
  const settings = normalizeAutoResumeSettings(rawSettings);
  const decision = planAutoResume({
    previous: readPreviousRun(snapshot.previousRun),
    settings,
    candidates,
    forgotten: settledSessionIds(previousReport?.entries),
  });
  return {
    ...decision,
    settings,
    sessions: decision.sessionIds.map((sessionId) => {
      const title = titles.get(sessionId);
      return title ? { sessionId, title } : { sessionId };
    }),
    ...(previousReport ? { previousReport } : {}),
  };
}

export type AutoResumeService = {
  /**
   * Read the snapshot once and decide. Meant to run once per launch: the host
   * rotates its run marker on read, so a second call would compare against the
   * run that is already in progress.
   */
  plan: () => Promise<AutoResumePlan>;
};

export function createAutoResumeService(
  getHost: () => HostRpc | null,
): AutoResumeService {
  return {
    async plan() {
      const host = getHost();
      if (!host) {
        return {
          ...OFF,
          settings: normalizeAutoResumeSettings(undefined),
          sessions: [],
        };
      }
      const snapshot = await host.call<AutoResumeSnapshot>(
        "session.autoResume.state",
        {},
      );
      return decideAutoResume(snapshot);
    },
  };
}