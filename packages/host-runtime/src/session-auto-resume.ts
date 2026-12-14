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
 * Sessions already answered for: the user closed the offer, or a resume
 * attempt failed. Their interrupted turn stays in the transcript, so without
 * this they would be offered again on every launch.
 */
export function settledSessionIds(
  entries: readonly ResumeReportEntry[] | undefined,
): Set<string> {
  const settled = new Set<string>();
  for (const entry of entries ?? []) {
    if (entry.outcome === "dismissed" || entry.outcome === "failed") {
      settled.add(entry.sessionId);
    }
  }
  return settled;
}

/**
 * Turn the policy and the previous run into one decision. Pure: every input is
 * a parameter, so the same call always produces the same answer.
 */
export function planAutoResume(input: {
  previous: PreviousHostRun | undefined;
  settings?: Partial<AutoResumeSettings>;
  candidates: readonly AutoResumeCandidate[];
  /** Sessions the user already dismissed or that failed: never offered again. */
  forgotten?: ReadonlySet<string>;
}): AutoResumeDecision {
  const settings: AutoResumeSettings = {
    ...DEFAULT_AUTO_RESUME_SETTINGS,
    ...input.settings,
  };
  const unsettled = isUnsettledRun(input.previous);
  const action = unsettled ? settings.unsettledPolicy : settings.policy;
  const resumable = resumableSessions(
    input.forgotten?.size
      ? input.candidates.filter((candidate) => !input.forgotten?.has(candidate.sessionId))
      : input.candidates,
  );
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
 *
 * Fields are typed `unknown`: this is the boundary where a stored document or a
 * host reply is parsed, so the signature has to admit what it actually accepts.
 */
export function normalizeAutoResumeSettings(
  raw:
    | {
        policy?: unknown;
        unsettledPolicy?: unknown;
        settleMs?: unknown;
        concurrency?: unknown;
        selectionLimit?: unknown;
      }
    | undefined,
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

/** What became of one session's resume attempt. */
export type ResumeOutcome = "resumed" | "failed" | "dismissed" | "skipped";

export type ResumeReportEntry = {
  sessionId: string;
  outcome: ResumeOutcome;
  /** ISO timestamp of the attempt. */
  at: string;
  /** Session title at the time of the attempt, kept for the stored report. */
  title?: string;
  /** Provider or transport message; present only for `failed`. */
  error?: string;
};

/**
 * Durable record of one launch's decision. Persisted in host storage so a
 * reload — or the next restart — still shows what happened to each session,
 * instead of the card vanishing with the renderer that displayed it.
 */
export type AutoResumeReport = {
  runId: string;
  startedAt: string;
  finishedAt?: string;
  /** The user closed the report; the next launch stays quiet about it. */
  acknowledged?: boolean;
  entries: ResumeReportEntry[];
};

/**
 * The message a resumed turn starts from.
 *
 * It is model-facing: it has to survive being read by a model that no longer
 * remembers the previous process, so it states what happened, what not to
 * trust, and what to do next. Tool calls are named explicitly because a
 * resumed turn inherits their side effects: repeating a write that already
 * landed is the harm this paragraph exists to prevent.
 */
export const RESUME_CONTINUATION = [
  "PI Desktop restarted while this session was still working, so the previous turn",
  "was interrupted. Nobody stopped it; no result was recorded for anything that was",
  "still in progress.",
  "",
  "Before you repeat any tool call, check its outcome. A call that reports no",
  "result may or may not have taken effect: read the file, list the directory, or",
  "run the query before writing again. Subagents that were running were",
  "interrupted with the process and will not report back on their own.",
  "",
  "Then continue the work this session was doing. If it already finished, say so",
  "briefly instead of starting something new.",
].join("\n");

/** What one resume attempt needs from its caller to start a turn. */
export type ResumeTurnStart = {
  sessionId: string;
  /** Always `RESUME_CONTINUATION`; a parameter so tests can read the value. */
  content: string;
};

/**
 * Start the listed turns, at most `concurrency` at a time.
 *
 * An attempt is the start call, not the whole reply: a turn the host accepted
 * keeps running in the background, and waiting for it would make the card
 * block for minutes. Every session is accounted for in the returned entries,
 * including the ones that threw, so the report never silently drops a session.
 */
export async function resumeSessions(input: {
  sessionIds: readonly string[];
  concurrency: number;
  start: (session: ResumeTurnStart) => Promise<void>;
  now: () => string;
  onEntry?: (entry: ResumeReportEntry) => void;
}): Promise<ResumeReportEntry[]> {
  const entries: ResumeReportEntry[] = [];
  const limit = Math.max(1, Math.floor(input.concurrency) || 1);
  for (let index = 0; index < input.sessionIds.length; index += limit) {
    const group = input.sessionIds.slice(index, index + limit);
    const settled = await Promise.all(
      group.map(async (sessionId): Promise<ResumeReportEntry> => {
        try {
          await input.start({ sessionId, content: RESUME_CONTINUATION });
          return { sessionId, outcome: "resumed", at: input.now() };
        } catch (error) {
          return {
            sessionId,
            outcome: "failed",
            at: input.now(),
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }),
    );
    for (const entry of settled) {
      entries.push(entry);
      input.onEntry?.(entry);
    }
  }
  return entries;
}

/** Report entries for sessions the user refused to resume. */
export function dismissedEntries(
  sessionIds: readonly string[],
  now: () => string,
): ResumeReportEntry[] {
  return sessionIds.map((sessionId) => ({
    sessionId,
    outcome: "dismissed" as const,
    at: now(),
  }));
}
