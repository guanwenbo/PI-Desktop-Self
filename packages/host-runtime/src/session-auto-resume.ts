/**
 * The decision half of session auto-resume: which sessions a host restart left
 * unfinished, and what the user's policy says to do about them.
 *
 * Kept pure and free of storage so the policy matrix and the crash-loop guard
 * are testable without a database, a clock, or a running agent. The caller
 * supplies the previous host run, the settings, and one row per session whose
 * latest turn needs a decision.
 */

/** What to do with a session a restart interrupted. */
export type AutoResumePolicy = "resume" | "ask" | "off";

/**
 * Where a session's latest turn stands. `open` is a turn still marked running,
 * which only a live process should produce; `interrupted` is what boot writes
 * for a turn the previous process died inside.
 */
export type LatestTurnState = "none" | "open" | "interrupted" | "ended";

export type AutoResumeSettings = {
  /** Applied when the previous host run had settled before it exited. */
  policy: AutoResumePolicy;
  /**
   * Applied when the previous run died before settling, which is what a crash
   * loop looks like. Resuming automatically there is how a broken plugin
   * spends a token budget on every launch.
   */
  unsettledPolicy: AutoResumePolicy;
  /** How long a run must survive before it counts as settled. */
  settleMs: number;
  /** Sessions resumed at once; the rest keep running afterwards. */
  concurrency: number;
  /** Sessions listed before the card falls back to all-or-nothing. */
  selectionLimit: number;
};

export const DEFAULT_AUTO_RESUME_SETTINGS: AutoResumeSettings = {
  policy: "ask",
  unsettledPolicy: "ask",
  settleMs: 60_000,
  concurrency: 2,
  selectionLimit: 10,
};

/** The previous host process, as recorded when it last started. */
export type PreviousHostRun = {
  startedAt: number;
  /** Absent when the process died before it reached its settle window. */
  settledAt?: number;
};

export type AutoResumeCandidate = {
  sessionId: string;
  latestTurn: LatestTurnState;
  /** A turn this process already started: never resume over live work. */
  runningNow?: boolean;
};

export type AutoResumeDecision = {
  /**
   * `resume`: start the listed sessions now.
   * `ask`: show the listed sessions and wait for the user.
   * `off`: do nothing; the list is empty.
   */
  action: AutoResumePolicy;
  /** Sessions to resume, or to offer, in the order they should be handled. */
  sessionIds: string[];
  /** True when `unsettledPolicy` applied because the previous run died early. */
  unsettled: boolean;
  /** True when the list exceeded `selectionLimit`, so the card offers only all/none. */
  overSelectionLimit: boolean;
};

/**
 * True when the previous host run never reached its settle window.
 *
 * The record cannot distinguish a run that died early from one that lived and
 * simply failed to write its marker, so a missing marker counts as unsettled.
 * That errs toward asking rather than resuming, which is the safe direction.
 */
export function isUnsettledRun(previous: PreviousHostRun | undefined): boolean {
  return previous !== undefined && previous.settledAt === undefined;
}

/**
 * Sessions a restart left unfinished. A turn the user cancelled, and a turn
 * that ended, are never candidates: replaying work the user stopped is the
 * worst failure this feature can produce.
 */
export function resumableSessions(
  candidates: readonly AutoResumeCandidate[],
): AutoResumeCandidate[] {
  return candidates.filter(
    (candidate) =>
      !candidate.runningNow &&
      (candidate.latestTurn === "open" ||
        candidate.latestTurn === "interrupted"),
  );
}

/**
 * Turn the policy and the previous run into one decision. Pure: every input is
 * a parameter, so the same call always produces the same answer.
 */
export function planAutoResume(input: {
  previous: PreviousHostRun | undefined;
  settings?: Partial<AutoResumeSettings>;
  candidates: readonly AutoResumeCandidate[];
}): AutoResumeDecision {
  const settings: AutoResumeSettings = {
    ...DEFAULT_AUTO_RESUME_SETTINGS,
    ...input.settings,
  };
  const unsettled = isUnsettledRun(input.previous);
  const action = unsettled ? settings.unsettledPolicy : settings.policy;
  const resumable = resumableSessions(input.candidates);
  if (action === "off" || resumable.length === 0) {
    return { action: "off", sessionIds: [], unsettled, overSelectionLimit: false };
  }
  const sessionIds = resumable.map((candidate) => candidate.sessionId);
  return {
    action,
    sessionIds,
    unsettled,
    overSelectionLimit: sessionIds.length > settings.selectionLimit,
  };
}

/**
 * Normalise a settings read. An unknown or missing value must never silently
 * become `resume`, because that spends tokens without a keystroke.
 */
export function normalizeAutoResumeSettings(
  raw: Partial<AutoResumeSettings> | undefined,
): AutoResumeSettings {
  const policy = (
    value: unknown,
    fallback: AutoResumePolicy,
  ): AutoResumePolicy =>
    value === "resume" || value === "ask" || value === "off" ? value : fallback;
  const count = (value: unknown, fallback: number, minimum: number): number =>
    typeof value === "number" && Number.isFinite(value) && value >= minimum
      ? Math.floor(value)
      : fallback;
  return {
    policy: policy(raw?.policy, DEFAULT_AUTO_RESUME_SETTINGS.policy),
    unsettledPolicy: policy(
      raw?.unsettledPolicy,
      DEFAULT_AUTO_RESUME_SETTINGS.unsettledPolicy,
    ),
    settleMs: count(raw?.settleMs, DEFAULT_AUTO_RESUME_SETTINGS.settleMs, 0),
    concurrency: count(
      raw?.concurrency,
      DEFAULT_AUTO_RESUME_SETTINGS.concurrency,
      1,
    ),
    selectionLimit: count(
      raw?.selectionLimit,
      DEFAULT_AUTO_RESUME_SETTINGS.selectionLimit,
      1,
    ),
  };
}