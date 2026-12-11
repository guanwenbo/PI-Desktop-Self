import { describe, expect, it } from "vitest";
import {
  DEFAULT_AUTO_RESUME_SETTINGS,
  RESUME_CONTINUATION,
  dismissedEntries,
  isUnsettledRun,
  normalizeAutoResumeSettings,
  planAutoResume,
  resumableSessions,
  resumeSessions,
  settledSessionIds,
} from "./session-auto-resume.js";

const interrupted = (sessionId: string) =>
  ({ sessionId, latestTurn: "interrupted" }) as const;

describe("session auto-resume planning", () => {
  it("offers an interrupted session instead of resuming it by default", () => {
    // The default has to be `ask`: resuming spends tokens without a keystroke,
    // so a fresh install must never do it on its own.
    const decision = planAutoResume({
      previous: { startedAt: 1, settledAt: 2 },
      candidates: [interrupted("a")],
    });
    expect(decision).toEqual({
      action: "ask",
      sessionIds: ["a"],
      unsettled: false,
      overSelectionLimit: false,
    });
  });

  it("resumes when the policy says so and the previous run had settled", () => {
    const decision = planAutoResume({
      previous: { startedAt: 1, settledAt: 2 },
      settings: { policy: "resume" },
      candidates: [interrupted("a")],
    });
    expect(decision.action).toBe("resume");
    expect(decision.sessionIds).toEqual(["a"]);
  });

  it("falls back to the unsettled policy when the previous run died early", () => {
    // A crash loop is exactly this shape: resume on launch, die before
    // settling, launch again. The second policy is what breaks the cycle.
    const decision = planAutoResume({
      previous: { startedAt: 1 },
      settings: { policy: "resume", unsettledPolicy: "ask" },
      candidates: [interrupted("a")],
    });
    expect(decision.action).toBe("ask");
    expect(decision.unsettled).toBe(true);
  });

  it("does nothing when the crash-loop policy is off", () => {
    const decision = planAutoResume({
      previous: { startedAt: 1 },
      settings: { policy: "resume", unsettledPolicy: "off" },
      candidates: [interrupted("a")],
    });
    expect(decision).toEqual({
      action: "off",
      sessionIds: [],
      unsettled: true,
      overSelectionLimit: false,
    });
  });

  it("never offers a session the user cancelled or that ended cleanly", () => {
    // Replaying work the user stopped is the worst failure this can produce.
    const candidates = [
      { sessionId: "ended", latestTurn: "ended" } as const,
      { sessionId: "never-ran", latestTurn: "none" } as const,
      interrupted("wanted"),
    ];
    expect(resumableSessions(candidates).map((c) => c.sessionId)).toEqual([
      "wanted",
    ]);
  });

  it("skips a session this process is already running", () => {
    const decision = planAutoResume({
      previous: { startedAt: 1, settledAt: 2 },
      candidates: [
        { sessionId: "live", latestTurn: "interrupted", runningNow: true },
        interrupted("idle"),
      ],
    });
    expect(decision.sessionIds).toEqual(["idle"]);
  });

  it("keeps an open turn resumable, not only an interrupted one", () => {
    const decision = planAutoResume({
      previous: { startedAt: 1, settledAt: 2 },
      candidates: [{ sessionId: "open", latestTurn: "open" }],
    });
    expect(decision.sessionIds).toEqual(["open"]);
  });

  it("reports when the list is too long for a per-session choice", () => {
    const candidates = ["a", "b", "c"].map(interrupted);
    const decision = planAutoResume({
      previous: { startedAt: 1, settledAt: 2 },
      settings: { selectionLimit: 2 },
      candidates,
    });
    expect(decision.overSelectionLimit).toBe(true);
    expect(decision.sessionIds).toHaveLength(3);
  });

  it("treats a missing previous run as settled", () => {
    // A first launch has nothing to compare against; calling it "unsettled"
    // would apply the crash-loop policy to every fresh install.
    expect(isUnsettledRun(undefined)).toBe(false);
    expect(isUnsettledRun({ startedAt: 1, settledAt: 2 })).toBe(false);
    expect(isUnsettledRun({ startedAt: 1 })).toBe(true);
  });
});

describe("auto-resume settings", () => {
  it("defaults to asking, never to resuming", () => {
    expect(normalizeAutoResumeSettings(undefined)).toEqual(
      DEFAULT_AUTO_RESUME_SETTINGS,
    );
  });

  it("replaces an unknown policy with ask rather than resume", () => {
    const settings = normalizeAutoResumeSettings({
      policy: "always" as never,
      unsettledPolicy: "" as never,
    });
    expect(settings.policy).toBe("ask");
    expect(settings.unsettledPolicy).toBe("ask");
  });

  it("rejects impossible numbers instead of clamping them into range", () => {
    const settings = normalizeAutoResumeSettings({
      settleMs: -1,
      concurrency: Number.NaN,
      selectionLimit: 0,
    });
    expect(settings.settleMs).toBe(DEFAULT_AUTO_RESUME_SETTINGS.settleMs);
    expect(settings.concurrency).toBe(
      DEFAULT_AUTO_RESUME_SETTINGS.concurrency,
    );
    expect(settings.selectionLimit).toBe(
      DEFAULT_AUTO_RESUME_SETTINGS.selectionLimit,
    );
  });

  it("keeps valid values, including zero settle time", () => {
    const settings = normalizeAutoResumeSettings({
      settleMs: 0,
      concurrency: 3,
      selectionLimit: 5,
    });
    expect(settings.settleMs).toBe(0);
    expect(settings.concurrency).toBe(3);
    expect(settings.selectionLimit).toBe(5);
  });
});

describe("sessions already answered for", () => {
  it("absorbs a dismissed or failed session and nothing else", () => {
    const settled = settledSessionIds([
      { sessionId: "closed", outcome: "dismissed", at: "t" },
      { sessionId: "broke", outcome: "failed", at: "t" },
      { sessionId: "started", outcome: "resumed", at: "t" },
      { sessionId: "skipped", outcome: "skipped", at: "t" },
    ]);
    expect([...settled]).toEqual(["closed", "broke"]);
  });

  it("does not offer a session the user already closed", () => {
    const decision = planAutoResume({
      previous: { startedAt: 1, settledAt: 2 },
      candidates: [interrupted("closed"), interrupted("fresh")],
      forgotten: new Set(["closed"]),
    });
    expect(decision.sessionIds).toEqual(["fresh"]);
  });

  it("offers nothing when every candidate was already answered", () => {
    const decision = planAutoResume({
      previous: { startedAt: 1, settledAt: 2 },
      settings: { policy: "resume" },
      candidates: [interrupted("closed")],
      forgotten: new Set(["closed"]),
    });
    expect(decision.action).toBe("off");
    expect(decision.sessionIds).toEqual([]);
  });
});

describe("resuming interrupted sessions", () => {
  it("starts every session from the recorded continuation text", async () => {
    const started: Array<{ sessionId: string; content: string }> = [];
    const entries = await resumeSessions({
      sessionIds: ["a", "b"],
      concurrency: 2,
      start: async (session) => {
        started.push(session);
      },
      now: () => "2026-01-01T00:00:00Z",
    });
    // The model request must be reproducible from the log: the same text for
    // every session, carried by the row the host records.
    expect(started).toEqual([
      { sessionId: "a", content: RESUME_CONTINUATION },
      { sessionId: "b", content: RESUME_CONTINUATION },
    ]);
    expect(entries.map((entry) => entry.outcome)).toEqual(["resumed", "resumed"]);
  });

  it("warns the model to re-check interrupted tool calls", () => {
    expect(RESUME_CONTINUATION).toContain("restarted");
    expect(RESUME_CONTINUATION).toContain("check its outcome");
    expect(RESUME_CONTINUATION).toContain("Subagents");
  });

  it("runs at most `concurrency` starts at once and keeps the order", async () => {
    let inFlight = 0;
    let peak = 0;
    const order: string[] = [];
    const entries = await resumeSessions({
      sessionIds: ["a", "b", "c", "d", "e"],
      concurrency: 2,
      start: async ({ sessionId }) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 1));
        inFlight -= 1;
        order.push(sessionId);
      },
      now: () => "2026-01-01T00:00:00Z",
    });
    expect(peak).toBe(2);
    expect(order).toEqual(["a", "b", "c", "d", "e"]);
    expect(entries).toHaveLength(5);
  });

  it("records a failed start instead of dropping the session or aborting the rest", async () => {
    const seen: string[] = [];
    const entries = await resumeSessions({
      sessionIds: ["a", "b"],
      concurrency: 1,
      start: async ({ sessionId }) => {
        if (sessionId === "a") throw new Error("host unavailable");
      },
      now: () => "2026-01-01T00:00:00Z",
      onEntry: (entry) => seen.push(`${entry.sessionId}:${entry.outcome}`),
    });
    expect(entries).toEqual([
      {
        sessionId: "a",
        outcome: "failed",
        at: "2026-01-01T00:00:00Z",
        error: "host unavailable",
      },
      { sessionId: "b", outcome: "resumed", at: "2026-01-01T00:00:00Z" },
    ]);
    // The card learns about a row as it settles, not only at the end.
    expect(seen).toEqual(["a:failed", "b:resumed"]);
  });

  it("treats a zero concurrency as one instead of hanging", async () => {
    const entries = await resumeSessions({
      sessionIds: ["a"],
      concurrency: 0,
      start: async () => {},
      now: () => "t",
    });
    expect(entries).toHaveLength(1);
  });

  it("records the sessions the user refused", () => {
    expect(dismissedEntries(["a", "b"], () => "t")).toEqual([
      { sessionId: "a", outcome: "dismissed", at: "t" },
      { sessionId: "b", outcome: "dismissed", at: "t" },
    ]);
  });
});
