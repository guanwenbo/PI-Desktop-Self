import { randomUUID } from "node:crypto";
import type {
  SessionResumeRow,
  SessionResumeSettings,
  SessionResumeState,
} from "@pi-desktop/shared";
import {
  createAutoResumeService,
  dismissedEntries,
  normalizeAutoResumeSettings,
  resumeSessions,
  type AutoResumePlan,
  type AutoResumeReport,
  type AutoResumeSettings,
  type ResumeReportEntry,
} from "@pi-desktop/host-runtime";

type HostLike = {
  call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
};

/** The continuation turn's provenance; mirrors `AutoResumeOrigin` in shared. */
export type ResumeOrigin = {
  reason: "host-restart";
  runId: string;
  resumedAt: string;
};

export type SessionAutoResumeDeps = {
  getHost: () => HostLike | null;
  /**
   * Start one turn through the ordinary prompt path. It resolves when the host
   * accepted the turn, not when the reply finished: the card reports starts,
   * and waiting for whole replies would hold it open for minutes.
   */
  startTurn: (input: {
    sessionId: string;
    content: string;
    origin: ResumeOrigin;
  }) => Promise<void>;
  /** Push the current state to the renderer, whose card renders it. */
  publish: (state: SessionResumeState) => void;
  log: (level: "info" | "warn", message: string, data?: Record<string, unknown>) => void;
  now?: () => Date;
};

export type SessionAutoResume = {
  /** Decide once per launch. A second call is a no-op by design. */
  start: () => Promise<void>;
  state: () => SessionResumeState;
  /** Start the sessions the user kept selected on the card. */
  resume: (sessionIds: unknown) => Promise<SessionResumeState>;
  /** Refuse the offer, or close a finished report. Remembered either way. */
  dismiss: () => Promise<SessionResumeState>;
  /** The stored policy, read without disturbing this launch's decision. */
  settings: () => Promise<SessionResumeSettings>;
  /** Store the policy for the next launch; this one keeps its decision. */
  saveSettings: (policy: unknown) => Promise<SessionResumeSettings>;
};

const IDLE: SessionResumeState = {
  runId: "",
  phase: "idle",
  unsettled: false,
  overSelectionLimit: false,
  sessions: [],
};

/**
 * The launch's runner. There is exactly one per process — the decision is made
 * once, against the run marker of the process that asked — so it is reachable
 * from the IPC layer without threading it through every signature, the same
 * way the remote-hosts boot is (see `setActiveRemoteHostsBoot`).
 */
let active: SessionAutoResume | null = null;

export function setActiveSessionAutoResume(runner: SessionAutoResume | null): void {
  active = runner;
}

export function activeSessionAutoResume(): SessionAutoResume | null {
  return active;
}

function rowsFrom(
  sessions: readonly { sessionId: string; title?: string }[],
  entries: readonly ResumeReportEntry[] = [],
): SessionResumeRow[] {
  const byId = new Map(entries.map((entry) => [entry.sessionId, entry]));
  return sessions.map(({ sessionId, title }) => {
    const entry = byId.get(sessionId);
    return {
      sessionId,
      ...(title ? { title } : {}),
      ...(entry ? { outcome: entry.outcome } : {}),
      ...(entry?.error ? { error: entry.error } : {}),
    };
  });
}

/** The report's own rows, for a launch that only displays the last run. */
function rowsFromReport(report: AutoResumeReport): SessionResumeRow[] {
  return report.entries.map((entry) => ({
    sessionId: entry.sessionId,
    ...(entry.title ? { title: entry.title } : {}),
    outcome: entry.outcome,
    ...(entry.error ? { error: entry.error } : {}),
  }));
}

export function createSessionAutoResume(
  deps: SessionAutoResumeDeps,
): SessionAutoResume {
  const now = () => (deps.now ? deps.now() : new Date());
  const service = createAutoResumeService(() => deps.getHost());
  const runId = randomUUID();
  let plan: AutoResumePlan | undefined;
  let settings: AutoResumeSettings | undefined;
  /** Session titles by id, so the report stays readable after a restart. */
  let titles = new Map<string, string>();
  let current: SessionResumeState = IDLE;
  let started = false;

  const publish = (next: SessionResumeState): SessionResumeState => {
    current = next;
    deps.publish(current);
    return current;
  };

  const storeReport = async (report: AutoResumeReport): Promise<void> => {
    const host = deps.getHost();
    if (!host) return;
    try {
      await host.call("session.autoResume.report", { report });
    } catch (error) {
      // The turns already started; losing the display record must not fail the
      // action that produced it.
      deps.log("warn", "session auto-resume report not stored", {
        data: String(error),
      });
    }
  };

  const entryFor = (
    sessionId: string,
    outcome: ResumeReportEntry["outcome"],
    extra: { error?: string } = {},
  ): ResumeReportEntry => {
    const title = titles.get(sessionId);
    return {
      sessionId,
      outcome,
      at: now().toISOString(),
      ...(title ? { title } : {}),
      ...extra,
    };
  };

  const run = async (sessionIds: readonly string[]): Promise<SessionResumeState> => {
    const pending = new Map(current.sessions.map((row) => [row.sessionId, row]));
    const startedAt = now().toISOString();
    publish({
      runId,
      phase: "running",
      unsettled: plan?.unsettled ?? false,
      overSelectionLimit: plan?.overSelectionLimit ?? false,
      sessions: sessionIds.map((sessionId) => pending.get(sessionId) ?? { sessionId }),
    });
    const entries = await resumeSessions({
      sessionIds,
      concurrency: settings?.concurrency ?? 1,
      now: () => now().toISOString(),
      start: (session) =>
        deps.startTurn({
          sessionId: session.sessionId,
          content: session.content,
          origin: { reason: "host-restart", runId, resumedAt: startedAt },
        }),
      onEntry: (entry) => {
        publish({
          ...current,
          sessions: current.sessions.map((row) =>
            row.sessionId === entry.sessionId
              ? {
                  ...row,
                  outcome: entry.outcome,
                  ...(entry.error ? { error: entry.error } : {}),
                }
              : row,
          ),
        });
      },
    });
    // A title can be missing when the session was renamed away since the plan;
    // the entry's own value wins so the report still names the row.
    const withTitles = entries.map((entry) => ({
      ...entry,
      ...(titles.get(entry.sessionId) && !entry.title
        ? { title: titles.get(entry.sessionId) }
        : {}),
    }));
    const report: AutoResumeReport = {
      runId,
      startedAt,
      finishedAt: now().toISOString(),
      entries: withTitles,
    };
    await storeReport(report);
    const resumable = report.entries.filter((entry) => entry.outcome === "resumed");
    const failed = report.entries.filter((entry) => entry.outcome === "failed");
    deps.log("info", "session auto-resume finished", {
      data: `${resumable.length} resumed, ${failed.length} failed`,
    });
    return publish({ ...current, phase: "done" });
  };

  return {
    state: () => current,

    async start() {
      if (started) return;
      started = true;
      if (!deps.getHost()) return;
      try {
        plan = await service.plan();
      } catch (error) {
        deps.log("warn", "session auto-resume plan failed", { data: String(error) });
        return;
      }
      titles = new Map(
        plan.sessions.flatMap((session) =>
          session.title ? [[session.sessionId, session.title] as const] : [],
        ),
      );
      settings = plan.settings;
      if (plan.action === "off") {
        // A finished run from the previous launch stays on screen until it is
        // closed, which is what makes a restart explainable rather than silent.
        const report = plan.previousReport;
        if (report && !report.acknowledged && report.entries.length > 0) {
          publish({
            runId: report.runId,
            phase: "done",
            unsettled: plan.unsettled,
            overSelectionLimit: false,
            sessions: rowsFromReport(report),
          });
        }
        return;
      }
      const rows = rowsFrom(plan.sessions);
      if (plan.action === "resume") {
        publish({
          runId,
          phase: "running",
          unsettled: plan.unsettled,
          overSelectionLimit: plan.overSelectionLimit,
          sessions: rows,
        });
        await run(plan.sessionIds);
        return;
      }
      publish({
        runId,
        phase: "pending",
        unsettled: plan.unsettled,
        overSelectionLimit: plan.overSelectionLimit,
        sessions: rows,
      });
    },

    async resume(sessionIds: unknown) {
      if (current.phase !== "pending") return current;
      const requested = Array.isArray(sessionIds)
        ? sessionIds.filter((id): id is string => typeof id === "string")
        : [];
      // Only sessions the card offered can be started: the renderer cannot name
      // an arbitrary session and turn it into a resume.
      const offered = new Set(current.sessions.map((row) => row.sessionId));
      const selected = requested.filter((id) => offered.has(id));
      if (selected.length === 0) return current;
      return run(selected);
    },

    async dismiss() {
      if (current.phase === "pending") {
        const entries = dismissedEntries(
          current.sessions.map((row) => row.sessionId),
          () => now().toISOString(),
        ).map((entry) => ({
          ...entry,
          ...(titles.get(entry.sessionId)
            ? { title: titles.get(entry.sessionId) }
            : {}),
        }));
        await storeReport({
          runId,
          startedAt: now().toISOString(),
          finishedAt: now().toISOString(),
          entries,
        });
        return publish({ ...IDLE, runId });
      }
      if (current.phase === "done") {
        // Closing the report is what keeps the next launch quiet about it.
        await storeReport({
          runId: current.runId,
          startedAt: now().toISOString(),
          finishedAt: now().toISOString(),
          acknowledged: true,
          entries: current.sessions.map((row) =>
            entryFor(row.sessionId, row.outcome ?? "dismissed", {
              ...(row.error ? { error: row.error } : {}),
            }),
          ),
        });
        return publish({ ...IDLE, runId });
      }
      return current;
    },

    async settings() {
      const host = deps.getHost();
      const fallback: SessionResumeSettings = {
        policy: "ask",
        unsettledPolicy: "ask",
      };
      if (!host) return fallback;
      try {
        const stored = await host.call<Record<string, unknown>>(
          "session.autoResume.settings",
        );
        // The reader normalises, so a hand-edited document cannot make the
        // surface disagree with the policy the next launch will apply.
        const normalized = normalizeAutoResumeSettings(stored ?? undefined);
        return {
          policy: normalized.policy,
          unsettledPolicy: normalized.unsettledPolicy,
        };
      } catch (error) {
        deps.log("warn", "session auto-resume settings unreadable", {
          data: String(error),
        });
        return fallback;
      }
    },

    async saveSettings(patch: unknown) {
      const host = deps.getHost();
      if (!host) throw new Error("host unavailable");
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
        throw Object.assign(new Error("auto-resume settings are invalid"), {
          errorCode: "INVALID_ARGUMENT",
        });
      }
      const policy = (patch as { policy?: unknown }).policy;
      const unsettledPolicy = (patch as { unsettledPolicy?: unknown }).unsettledPolicy;
      // A write is not a place to guess: an unknown value is refused instead of
      // being coerced to `ask`, which would hide the caller's bug.
      const valid = (value: unknown): value is "resume" | "ask" | "off" =>
        value === "resume" || value === "ask" || value === "off";
      for (const [key, value] of [
        ["policy", policy],
        ["unsettledPolicy", unsettledPolicy],
      ] as const) {
        if (value !== undefined && !valid(value)) {
          throw Object.assign(new Error(`${key} is invalid`), {
            errorCode: "INVALID_ARGUMENT",
          });
        }
      }
      if (policy === undefined && unsettledPolicy === undefined) {
        throw Object.assign(new Error("auto-resume settings are empty"), {
          errorCode: "INVALID_ARGUMENT",
        });
      }
      const stored = await host.call<Record<string, unknown>>(
        "session.autoResume.settings.set",
        {
          settings: {
            ...(policy === undefined ? {} : { policy }),
            ...(unsettledPolicy === undefined ? {} : { unsettledPolicy }),
          },
        },
      );
      deps.log("info", "session auto-resume policy stored", { data: String(policy ?? unsettledPolicy) });
      const normalized = normalizeAutoResumeSettings(stored ?? undefined);
      return {
        policy: normalized.policy,
        unsettledPolicy: normalized.unsettledPolicy,
      };
    },
  };
}