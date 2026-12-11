import { describe, expect, it } from "vitest";
import {
  DEFAULT_AUTO_RESUME_SETTINGS,
  isUnsettledRun,
  normalizeAutoResumeSettings,
  planAutoResume,
  resumableSessions,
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