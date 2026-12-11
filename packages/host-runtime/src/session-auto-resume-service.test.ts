import { describe, expect, it } from "vitest";
import {
  type AutoResumeSnapshot,
  createAutoResumeService,
  decideAutoResume,
} from "./session-auto-resume-service.js";

describe("auto-resume snapshot mapping", () => {
  it("maps an interrupted session into an offer", () => {
    const snapshot: AutoResumeSnapshot = {
      previousRun: { startedAt: 1, settledAt: 2 },
      settings: { policy: "ask" },
      candidates: [{ sessionId: "s1", latestTurn: "interrupted" }],
    };
    expect(decideAutoResume(snapshot)).toMatchObject({
      action: "ask",
      sessionIds: ["s1"],
      unsettled: false,
      overSelectionLimit: false,
      sessions: [{ sessionId: "s1" }],
    });
  });

  it("carries the session title so the card can name the row", () => {
    const snapshot: AutoResumeSnapshot = {
      previousRun: { startedAt: 1, settledAt: 2 },
      candidates: [
        { sessionId: "s1", latestTurn: "interrupted", title: "Fix the flaky test" },
      ],
    };
    expect(decideAutoResume(snapshot).sessions).toEqual([
      { sessionId: "s1", title: "Fix the flaky test" },
    ]);
  });

  it("does not offer a session the stored report already answered", () => {
    // The interrupted turn stays in the transcript, so without the report the
    // same session would be offered on every launch.
    const snapshot: AutoResumeSnapshot = {
      previousRun: { startedAt: 1, settledAt: 2 },
      candidates: [
        { sessionId: "closed", latestTurn: "interrupted" },
        { sessionId: "fresh", latestTurn: "interrupted" },
      ],
      report: {
        runId: "run-1",
        startedAt: "2026-01-01T00:00:00Z",
        entries: [{ sessionId: "closed", outcome: "dismissed", at: "t" }],
      },
    };
    expect(decideAutoResume(snapshot).sessionIds).toEqual(["fresh"]);
  });

  it("does not offer a session whose earlier attempt failed", () => {
    // A retry that keeps failing would nag on every launch, so a failure is
    // recorded like a dismissal: the user can still open the session by hand.
    const snapshot: AutoResumeSnapshot = {
      previousRun: { startedAt: 1, settledAt: 2 },
      candidates: [{ sessionId: "broke", latestTurn: "interrupted" }],
      report: {
        runId: "run-2",
        startedAt: "2026-01-01T00:00:00Z",
        entries: [{ sessionId: "broke", outcome: "failed", at: "t" }],
      },
    };
    expect(decideAutoResume(snapshot).sessionIds).toEqual([]);
  });

  it("treats a running turn as live work and never resumes it", () => {
    // Boot marks leftover turns interrupted, so a row still `running` belongs to
    // the process that is asking: resuming it would collide with itself.
    const snapshot: AutoResumeSnapshot = {
      previousRun: { startedAt: 1, settledAt: 2 },
      settings: { policy: "resume" },
      candidates: [{ sessionId: "live", latestTurn: "running" }],
    };
    expect(decideAutoResume(snapshot).action).toBe("off");
  });

  it("survives a host payload with nothing in it", () => {
    expect(decideAutoResume({})).toMatchObject({
      action: "off",
      sessionIds: [],
      unsettled: false,
      overSelectionLimit: false,
      sessions: [],
    });
    expect(
      decideAutoResume({ previousRun: null, settings: null, candidates: null }),
    ).toMatchObject({
      action: "off",
      sessionIds: [],
      unsettled: false,
      overSelectionLimit: false,
      sessions: [],
    });
  });

  it("ignores malformed candidate entries instead of trusting them", () => {
    const snapshot: AutoResumeSnapshot = {
      candidates: [
        null,
        "not-an-object",
        { sessionId: "", latestTurn: "interrupted" },
        { sessionId: 42, latestTurn: "interrupted" },
        { sessionId: "ok", latestTurn: "interrupted" },
      ],
    };
    expect(decideAutoResume(snapshot).sessionIds).toEqual(["ok"]);
  });

  it("applies the crash-loop policy when the marker has no settle time", () => {
    const snapshot: AutoResumeSnapshot = {
      previousRun: { startedAt: 1 },
      settings: { policy: "resume", unsettledPolicy: "ask" },
      candidates: [{ sessionId: "s1", latestTurn: "interrupted" }],
    };
    const decision = decideAutoResume(snapshot);
    expect(decision.action).toBe("ask");
    expect(decision.unsettled).toBe(true);
  });
});

describe("auto-resume service", () => {
  it("asks the host once and returns its decision", async () => {
    const calls: Array<{ method: string; params?: unknown }> = [];
    const service = createAutoResumeService(
      () =>
        ({
          call: async <T>(method: string, params?: unknown): Promise<T> => {
            calls.push({ method, params });
            return {
              previousRun: { startedAt: 1, settledAt: 2 },
              settings: { policy: "resume" },
              candidates: [{ sessionId: "s1", latestTurn: "interrupted" }],
            } as T;
          },
        }) as never,
    );
    const decision = await service.plan();
    expect(decision.action).toBe("resume");
    expect(decision.sessionIds).toEqual(["s1"]);
    expect(calls).toEqual([{ method: "session.autoResume.state", params: {} }]);
  });

  it("does nothing when the host is not reachable", async () => {
    const decision = await createAutoResumeService(() => null).plan();
    expect(decision.action).toBe("off");
    expect(decision.sessionIds).toEqual([]);
  });
});