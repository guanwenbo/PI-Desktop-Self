import { describe, expect, it } from "vitest";

import { CONSULT_LIMITS } from "./consult.js";
import { ConsultationTracker } from "./consult-session.js";

/** One round of a run: an action, and what came of it. */
function round(
  tracker: ConsultationTracker,
  action: string,
  outcome: "ok" | "failed" | "neutral" = "neutral",
) {
  tracker.beginRound(action);
  if (outcome === "ok") tracker.progress();
  if (outcome === "failed") tracker.failure();
  tracker.endRound();
}

describe("consultation tracker", () => {
  it("stays quiet while a run keeps making progress", () => {
    const tracker = new ConsultationTracker();
    for (let index = 0; index < 10; index += 1) round(tracker, `step-${index}`, "ok");
    expect(tracker.decide()).toEqual({ consult: false, reason: "on-track" });
  });

  it("asks once three barren rounds have passed, then counts the consultation", () => {
    const tracker = new ConsultationTracker();
    round(tracker, "step-0", "ok");
    for (let index = 1; index <= CONSULT_LIMITS.stallRounds; index += 1) {
      round(tracker, `step-${index}`);
    }
    expect(tracker.decide()).toEqual({ consult: true, trigger: "stalled" });

    const kept = tracker.recordConsultation([
      { source: "reference", score: 0.9, text: "try the other approach" },
    ]);
    expect(kept).toHaveLength(1);
    expect(tracker.snapshot().consultations).toBe(1);
    // The next round is too soon for another consultation.
    round(tracker, "step-after");
    expect(tracker.decide()).toEqual({ consult: false, reason: "just-consulted" });
  });

  it("treats consecutive failures as the retry signal", () => {
    const tracker = new ConsultationTracker();
    round(tracker, "run-tests", "failed");
    round(tracker, "run-tests", "failed");
    expect(tracker.decide()).toEqual({ consult: true, trigger: "repeated" });
  });

  it("recognises a repeated action as a retry", () => {
    const tracker = new ConsultationTracker();
    round(tracker, "run-tests");
    round(tracker, "run-tests");
    expect(tracker.beginRound("run-tests")).toBe(true);
    expect(tracker.beginRound("edit-file")).toBe(false);
  });

  it("clears the failure streak on progress", () => {
    const tracker = new ConsultationTracker();
    round(tracker, "a", "failed");
    round(tracker, "b", "failed");
    expect(tracker.snapshot().failures).toBe(CONSULT_LIMITS.failureLimit);
    round(tracker, "c", "ok");
    expect(tracker.snapshot().failures).toBe(0);
  });

  it("counts a consultation that produced nothing worth keeping", () => {
    const tracker = new ConsultationTracker();
    const kept = tracker.recordConsultation([{ source: "weak", score: 0.1, text: "meh" }]);
    expect(kept).toEqual([]);
    expect(tracker.snapshot().consultations).toBe(1);
  });

  it("reports exhaustion at the limit", () => {
    const tracker = new ConsultationTracker();
    for (let index = 0; index < CONSULT_LIMITS.maxConsultations; index += 1) {
      tracker.recordConsultation([]);
    }
    expect(tracker.exhausted).toBe(true);
    expect(tracker.decide()).toEqual({ consult: false, reason: "too-many-consultations" });
  });
});