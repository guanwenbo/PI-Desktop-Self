import { describe, expect, it } from "vitest";

import type { MoaCallOutcome } from "./consult-runtime.js";
import {
  CONSULT_LIMITS,
  buildMoaBridge,
  decideConsultation,
  isMoaModeEnabled,
  shortlistConsultations,
  type ConsultCandidate,
  type ConsultState,
} from "./consult.js";
import type { MoaResolvedGroup } from "./moa/model-group.js";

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

describe("MoA bridge entry (buildMoaBridge)", () => {
  const group: MoaResolvedGroup = {
    id: "group-1",
    name: "Test group",
    primary: {
      id: "primary",
      providerId: "p-main",
      modelId: "m-main",
      role: "primary",
      thinkingLevel: "off",
    },
    references: [
      { id: "ref-a", providerId: "p-a", modelId: "m-a", role: "reference", thinkingLevel: "off" },
    ],
  };
  const decisionModel = {
    mode: "follow-primary" as const,
    providerId: "p-main",
    modelId: "m-main",
    thinkingLevel: "off" as const,
  };
  const ok = (text: string): MoaCallOutcome => ({
    status: "ok",
    text,
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    usageUnknown: false,
    attempts: 1,
    latencyMs: 10,
  });
  const scores = JSON.stringify({
    scores: [{ routeId: "ref-a", executionScore: 0.9, proposalScore: 0.9 }],
  });

  function deps(mode: string) {
    const referenceCalls: string[] = [];
    return {
      referenceCalls,
      deps: {
        mode,
        sessionId: "s1",
        group,
        decisionModel,
        callReference: async (route: (typeof group.references)[number]) => {
          referenceCalls.push(route.id);
          return ok(`proposal from ${route.id}`);
        },
        callDecision: async () => ok(scores),
        now: () => 1_000,
      },
    };
  }

  it("only builds a bridge for strategy mode", () => {
    expect(isMoaModeEnabled("strategy")).toBe(true);
    expect(isMoaModeEnabled("agent")).toBe(false);
    expect(isMoaModeEnabled("plan")).toBe(false);
    for (const mode of ["agent", "plan", "goal", ""]) {
      expect(buildMoaBridge(deps(mode).deps)).toBeNull();
    }
    const bridge = buildMoaBridge(deps("strategy").deps);
    expect(bridge).not.toBeNull();
    expect(bridge!.sessionId).toBe("s1");
    expect(bridge!.interval).toBe(10);
    expect(bridge!.currentSeq).toBe(0);
    expect(bridge!.isInFlight).toBe(false);
  });

  it("consults only from explicit triggers (legacy thresholds are not the trigger)", async () => {
    const { deps: base, referenceCalls } = deps("strategy");
    const bridge = buildMoaBridge(base)!;
    // The bridge exposes no legacy threshold state: nothing runs until an
    // explicit main_requested / verifier trigger calls consult().
    expect(referenceCalls).toEqual([]);
    const first = await bridge.consult({
      round: 1,
      trigger: { source: "main_requested", reason: "uncertainty" },
      goal: "Fix the test",
      recentActivity: "ran tests",
    });
    expect(first.consultationId).toBe("s1:1:1:main_requested");
    expect(first.status).toBe("injected");
    expect(first.injected).toBe(true);
    expect(first.injection?.entries[0]?.marker).toBe("[MoA#1]");
    expect(referenceCalls).toEqual(["ref-a"]);

    const second = await bridge.consult({
      round: 2,
      trigger: { source: "verifier", reason: "no_progress" },
      goal: "Fix the test",
      recentActivity: "ran tests",
    });
    expect(second.consultationId).toBe("s1:2:2:verifier");
    expect(bridge.currentSeq).toBe(2);
  });
});