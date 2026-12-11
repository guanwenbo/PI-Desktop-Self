import { describe, expect, it } from "vitest";

import {
  CONSULT_LIMITS,
  decideConsultation,
  shortlistConsultations,
  type ConsultCandidate,
  type ConsultState,
} from "./consult.js";

function healthy(): ConsultState {
  return { iteration: 5, lastProgress: 5, failures: 0, consultations: 0, spent: 0 };
}

function candidate(source: string, score: number, text = `advice from ${source}`): ConsultCandidate {
  return { source, score, text };
}

describe("consultation policy", () => {
  it("does not interrupt a run that is converging", () => {
    const run = { ...healthy(), iteration: 40, lastProgress: 39 };
    expect(decideConsultation(run)).toEqual({ consult: false, reason: "on-track" });
  });

  it("answers an explicit request before any periodic check", () => {
    const run = { ...healthy(), iteration: 40, lastProgress: 39, requested: true };
    expect(decideConsultation(run)).toEqual({ consult: true, trigger: "requested" });
  });

  it("lets the budget override even an explicit request", () => {
    const run = {
      ...healthy(),
      requested: true,
      spent: CONSULT_LIMITS.spendCeiling,
    };
    expect(decideConsultation(run)).toEqual({ consult: false, reason: "budget-spent" });
  });

  it("consults after three rounds without progress, and not before", () => {
    const stalled = { ...healthy(), iteration: 3 + CONSULT_LIMITS.stallRounds, lastProgress: 3 };
    const almost = { ...stalled, iteration: stalled.iteration - 1 };
    expect(decideConsultation(stalled)).toEqual({ consult: true, trigger: "stalled" });
    expect(decideConsultation(almost)).toEqual({ consult: false, reason: "on-track" });
  });

  it("treats a retried action and consecutive failures as the same signal", () => {
    const stalledish = {
      ...healthy(),
      iteration: CONSULT_LIMITS.stallRounds,
      lastProgress: 0,
    };
    expect(decideConsultation({ ...stalledish, repeatedAction: true })).toEqual({
      consult: true,
      trigger: "repeated",
    });
    expect(decideConsultation({ ...stalledish, failures: CONSULT_LIMITS.failureLimit })).toEqual({
      consult: true,
      trigger: "repeated",
    });
  });

  it("rate limits consultations", () => {
    const base = { ...healthy(), lastProgress: 0, iteration: 10, lastConsult: 9 };
    expect(decideConsultation(base)).toEqual({ consult: false, reason: "just-consulted" });
    expect(decideConsultation({ ...base, iteration: 9 + CONSULT_LIMITS.minGap })).toEqual({
      consult: true,
      trigger: "stalled",
    });
  });

  it("stops asking once the run is out of budget or out of patience", () => {
    const stalled = { ...healthy(), iteration: 10, lastProgress: 0 };
    expect(decideConsultation({ ...stalled, spent: CONSULT_LIMITS.spendCeiling })).toEqual({
      consult: false,
      reason: "budget-spent",
    });
    expect(
      decideConsultation({ ...stalled, consultations: CONSULT_LIMITS.maxConsultations }),
    ).toEqual({ consult: false, reason: "too-many-consultations" });
  });

  it("weakens uncertainty: it needs a run that has room for it", () => {
    const run = { ...healthy(), uncertain: true };
    expect(decideConsultation(run)).toEqual({ consult: true, trigger: "uncertain" });
  });
});

describe("consultation shortlist", () => {
  it("keeps only useful, non-empty suggestions in score order", () => {
    const kept = shortlistConsultations([
      candidate("weak", 0.2),
      candidate("strong", 0.9),
      candidate("medium", 0.6),
      candidate("empty", 0.99, "   "),
    ]);
    expect(kept.map((item) => item.source)).toEqual(["strong", "medium"]);
  });

  it("cannot flood the context", () => {
    const candidates = Array.from({ length: 10 }, (_, index) =>
      candidate(`model-${index}`, 0.6 + index / 100),
    );
    expect(shortlistConsultations(candidates)).toHaveLength(CONSULT_LIMITS.maxKept);
  });

  it("is deterministic for equal scores", () => {
    const candidates = [candidate("b", 0.7), candidate("a", 0.7)];
    expect(shortlistConsultations(candidates).map((item) => item.source)).toEqual(["a", "b"]);
  });
});