import { describe, expect, it } from "vitest";

import type { MoaThresholds } from "@pi-desktop/shared";

import { callMoaDecision } from "../consult-runtime.js";
import { buildMoaReferencePrompt } from "./orchestrator.js";
import { DEFAULT_MOA_POLICY } from "./policy.js";
import {
  GOOD_SCORES,
  baseRequest,
  failedOutcome,
  makeScores,
  okOutcome,
  setup,
  usage,
} from "./orchestrator-test-fixtures.js";

// ---------------------------------------------------------------------------
// Tests: flow, candidate failures, scoring failures, threshold filtering
// ---------------------------------------------------------------------------

describe("MoaOrchestrator: full flow", () => {
  it("runs trigger -> candidates -> scoring -> injection and returns kept markers", async () => {
    const refCalls: Array<{ routeId: string; prompt: string; systemPrompt: string }> = [];
    const decisionCalls: Array<{ prompt: string; systemPrompt: string; modelId: string }> = [];
    const { orchestrator, telemetry } = setup({
      policy: {
        get: async () => ({
          ...DEFAULT_MOA_POLICY,
          revision: 4,
          scoringPrompt: "Custom scoring guidance.",
        }),
      },
      callReference: async (route, input) => {
        refCalls.push({ routeId: route.id, prompt: input.prompt, systemPrompt: input.systemPrompt });
        return okOutcome(`proposal from ${route.id}`, { latencyMs: 40 });
      },
      callDecision: async (decision, input) => {
        decisionCalls.push({
          prompt: input.prompt,
          systemPrompt: input.systemPrompt,
          modelId: decision.modelId,
        });
        return okOutcome(GOOD_SCORES, { usage: usage(21) });
      },
    });

    const result = await orchestrator.consult(baseRequest({ round: 3 }));

    expect(result.consultationId).toBe("s1:3:1:main_requested");
    expect(result.sessionId).toBe("s1");
    expect(result.round).toBe(3);
    expect(result.seq).toBe(1);
    expect(result.status).toBe("injected");
    expect(result.injected).toBe(true);
    expect(result.skipReason).toBeUndefined();
    expect(result.keptRouteIds).toEqual(["ref-a", "ref-b"]);
    expect(result.keptMarkers).toEqual(["[MoA#1]", "[MoA#2]"]);
    expect(result.kept).toHaveLength(2);
    expect(result.injection?.consultationId).toBe("s1:3:1:main_requested");
    expect(result.injection?.text).toContain("[MoA#1] proposal from ref-a");
    expect(result.injection?.text).toContain("[MoA#2] proposal from ref-b");
    expect(result.policyRevision).toBe(4);
    expect(result.tokensReference).toBe(30);
    expect(result.tokensDecision).toBe(21);
    expect(result.usageUnknown).toBe(false);
    expect(result.candidates).toHaveLength(2);
    expect(result.scored).toHaveLength(2);

    // Both reference routes were called concurrently with the goal + activity.
    expect(refCalls.map((call) => call.routeId).sort()).toEqual(["ref-a", "ref-b"]);
    expect(refCalls[0]!.prompt).toContain("Fix the failing test");
    expect(refCalls[0]!.prompt).toContain("ran pnpm test");
    // Decision model is an independent call with policy guidance.
    expect(decisionCalls).toHaveLength(1);
    expect(decisionCalls[0]!.modelId).toBe("m-main");
    expect(decisionCalls[0]!.prompt).toContain("Custom scoring guidance.");
    expect(decisionCalls[0]!.prompt).toContain("proposal from ref-a");

    // Telemetry: requested -> candidate.completed x2 -> scored x2 -> injected.
    expect(telemetry.ofType("moa.consultation.requested")).toHaveLength(1);
    expect(telemetry.ofType("moa.consultation.requested")[0]).toMatchObject({
      consultationId: "s1:3:1:main_requested",
      sessionId: "s1",
      round: 3,
      trigger: "main_requested",
      reason: "decision_choice",
      policyRevision: 4,
    });
    const candidates = telemetry.ofType("moa.candidate.completed");
    expect(candidates).toHaveLength(2);
    expect(candidates[0]).toMatchObject({
      consultationId: "s1:3:1:main_requested",
      routeId: "ref-a",
      modelId: "m-a",
      status: "ok",
      attempts: 1,
      latencyMs: 40,
      summaryLength: "proposal from ref-a".length,
    });
    expect(candidates[0]!.usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
    });
    const scored = telemetry.ofType("moa.scored");
    expect(scored).toHaveLength(2);
    expect(scored[0]).toMatchObject({
      consultationId: "s1:3:1:main_requested",
      routeId: "ref-a",
      executionScore: 0.9,
      proposalScore: 0.9,
      kept: true,
      rank: 1,
    });
    const injected = telemetry.ofType("moa.injected");
    expect(injected).toHaveLength(1);
    expect(injected[0]).toMatchObject({
      consultationId: "s1:3:1:main_requested",
      keptRouteIds: ["ref-a", "ref-b"],
      markers: ["[MoA#1]", "[MoA#2]"],
    });
    expect(telemetry.ofType("moa.skipped")).toHaveLength(0);
    expect(orchestrator.isInFlight).toBe(false);
  });

  it("builds a reference prompt with goal, recent activity and trigger", () => {
    const prompt = buildMoaReferencePrompt({
      goal: "  Ship the fix  ",
      recentActivity: "tests failed",
      trigger: { source: "verifier", reason: "no_progress" },
    });
    expect(prompt).toContain("Trigger: verifier (no_progress)");
    expect(prompt).toContain("Ship the fix");
    expect(prompt).toContain("tests failed");
  });
});

describe("MoaOrchestrator: candidate failures", () => {
  it("drops only the failed route and scores the remaining candidates", async () => {
    const { orchestrator, telemetry } = setup({
      callReference: async (route) => {
        if (route.id === "ref-b") {
          return failedOutcome("failed", {
            attempts: 2,
            latencyMs: 55,
            errorCode: "PROVIDER_ERROR",
            errorMessage: "upstream failed",
          });
        }
        return okOutcome("proposal from ref-a");
      },
    });

    const result = await orchestrator.consult(baseRequest({ round: 2 }));

    expect(result.status).toBe("injected");
    expect(result.injected).toBe(true);
    expect(result.keptRouteIds).toEqual(["ref-a"]);
    expect(result.keptMarkers).toEqual(["[MoA#1]"]);
    expect(result.candidates.map((candidate) => candidate.status)).toEqual(["ok", "failed"]);
    expect(result.candidates[1]?.errorCode).toBe("PROVIDER_ERROR");
    expect(result.candidates[1]?.summary).toBeUndefined();
    expect(result.tokensReference).toBe(15);
    expect(result.tokensDecision).toBe(15);
    expect(result.usageUnknown).toBe(true);

    const candidates = telemetry.ofType("moa.candidate.completed");
    expect(candidates).toHaveLength(2);
    expect(candidates[1]).toMatchObject({
      routeId: "ref-b",
      status: "failed",
      attempts: 2,
      errorCode: "PROVIDER_ERROR",
    });
    expect(telemetry.ofType("moa.scored")).toHaveLength(1);
    expect(telemetry.ofType("moa.injected")[0]).toMatchObject({ keptRouteIds: ["ref-a"] });
  });

  it("treats a timed-out route as a dropped candidate", async () => {
    const { orchestrator } = setup({
      callReference: async (route) =>
        route.id === "ref-b"
          ? failedOutcome("timeout", {
              attempts: 3,
              latencyMs: 600_000,
              errorCode: "TIMEOUT",
              errorMessage: "timed out",
            })
          : okOutcome("proposal from ref-a"),
    });

    const result = await orchestrator.consult(baseRequest({ round: 1 }));

    expect(result.status).toBe("injected");
    expect(result.candidates.map((candidate) => candidate.status)).toEqual(["ok", "timeout"]);
    expect(result.keptRouteIds).toEqual(["ref-a"]);
  });

  it("skips with failed_all_routes when every reference route fails", async () => {
    let decisionCalls = 0;
    const { orchestrator, telemetry } = setup({
      callReference: async (route) =>
        route.id === "ref-a"
          ? failedOutcome("failed", { errorCode: "PROVIDER_ERROR" })
          : failedOutcome("timeout", { attempts: 3, latencyMs: 600_000, errorCode: "TIMEOUT" }),
      callDecision: async () => {
        decisionCalls += 1;
        return okOutcome(GOOD_SCORES);
      },
    });

    const result = await orchestrator.consult(baseRequest({ round: 4 }));

    expect(result.status).toBe("skipped");
    expect(result.skipReason).toBe("failed_all_routes");
    expect(result.injected).toBe(false);
    expect(result.injection).toBeNull();
    expect(result.kept).toEqual([]);
    expect(result.keptRouteIds).toEqual([]);
    expect(result.keptMarkers).toEqual([]);
    expect(result.candidates).toHaveLength(2);
    expect(decisionCalls).toBe(0);
    expect(telemetry.ofType("moa.candidate.completed")).toHaveLength(2);
    expect(telemetry.ofType("moa.scored")).toHaveLength(0);
    expect(telemetry.ofType("moa.injected")).toHaveLength(0);
    const skipped = telemetry.ofType("moa.skipped");
    expect(skipped).toHaveLength(1);
    expect(skipped[0]).toMatchObject({
      consultationId: "s1:4:1:main_requested",
      reason: "failed_all_routes",
    });
  });

  it("treats empty reference proposals as failed_all_routes", async () => {
    let decisionCalls = 0;
    const { orchestrator } = setup({
      callReference: async () => okOutcome("   "),
      callDecision: async () => {
        decisionCalls += 1;
        return okOutcome(GOOD_SCORES);
      },
    });

    const result = await orchestrator.consult(baseRequest({ round: 1 }));

    expect(result.skipReason).toBe("failed_all_routes");
    expect(result.injected).toBe(false);
    expect(decisionCalls).toBe(0);
  });

  it("skips with failed_all_routes when the group has no reference routes", async () => {
    let refCalls = 0;
    const { orchestrator, telemetry } = setup({
      references: [],
      callReference: async (route) => {
        refCalls += 1;
        return okOutcome(`proposal from ${route.id}`);
      },
    });

    const result = await orchestrator.consult(baseRequest({ round: 1 }));

    expect(result.status).toBe("skipped");
    expect(result.skipReason).toBe("failed_all_routes");
    expect(result.injected).toBe(false);
    expect(refCalls).toBe(0);
    expect(telemetry.ofType("moa.skipped")[0]).toMatchObject({ reason: "failed_all_routes" });
  });
});

describe("MoaOrchestrator: decision scoring failures", () => {
  it("skips with decision_failed when the decision call returns a non-ok outcome", async () => {
    const { orchestrator, telemetry } = setup({
      callDecision: async () =>
        failedOutcome("failed", { latencyMs: 30, errorCode: "PROVIDER_ERROR" }),
    });

    const result = await orchestrator.consult(baseRequest({ round: 1 }));

    expect(result.status).toBe("skipped");
    expect(result.skipReason).toBe("decision_failed");
    expect(result.injected).toBe(false);
    expect(result.injection).toBeNull();
    expect(result.keptMarkers).toEqual([]);
    expect(result.tokensReference).toBe(30);
    expect(telemetry.ofType("moa.skipped").map((event) => event.reason)).toEqual([
      "decision_failed",
    ]);
    expect(telemetry.ofType("moa.scored")).toHaveLength(0);
    expect(telemetry.ofType("moa.injected")).toHaveLength(0);
  });

  it("skips with decision_failed when the decision reply cannot be parsed", async () => {
    const { orchestrator, telemetry } = setup({
      callDecision: async () => okOutcome("not json at all"),
    });

    const result = await orchestrator.consult(baseRequest({ round: 1 }));

    expect(result.status).toBe("skipped");
    expect(result.skipReason).toBe("decision_failed");
    expect(result.injected).toBe(false);
    expect(result.injection).toBeNull();
    expect(telemetry.ofType("moa.scored")).toHaveLength(0);
    expect(telemetry.ofType("moa.injected")).toHaveLength(0);
  });

  it("skips with decision_failed when the decision call reports aborted without Stop", async () => {
    const { orchestrator } = setup({
      callDecision: async () => failedOutcome("aborted", { errorCode: "TURN_ABORTED" }),
    });

    const result = await orchestrator.consult(baseRequest({ round: 1 }));

    expect(result.status).toBe("skipped");
    expect(result.skipReason).toBe("decision_failed");
    expect(result.injected).toBe(false);
  });

  it("calls the decision model once per consultation; it does not stack a second retry layer", async () => {
    let attempts = 0;
    const { orchestrator, telemetry } = setup({
      callDecision: async () => {
        attempts += 1;
        throw Object.assign(new Error("rate limited"), { errorCode: "PROVIDER_RATE_LIMITED" });
      },
    });

    const result = await orchestrator.consult(baseRequest({ round: 1 }));

    // Transient retry is owned by `callMoaDecision` -> `callMoaModel`; the
    // orchestrator must not wrap another retry loop around it.
    expect(attempts).toBe(1);
    expect(result.status).toBe("skipped");
    expect(result.skipReason).toBe("decision_failed");
    expect(result.injected).toBe(false);
    expect(result.injection).toBeNull();
    expect(telemetry.ofType("moa.skipped").map((event) => event.reason)).toEqual([
      "decision_failed",
    ]);
    expect(telemetry.ofType("moa.injected")).toHaveLength(0);
  });

  it("does not retry a non-transient decision failure", async () => {
    let attempts = 0;
    const { orchestrator } = setup({
      callDecision: async () => {
        attempts += 1;
        throw Object.assign(new Error("unauthorized"), { errorCode: "PROVIDER_UNAUTHORIZED" });
      },
    });

    const result = await orchestrator.consult(baseRequest({ round: 1 }));

    expect(attempts).toBe(1);
    expect(result.skipReason).toBe("decision_failed");
  });

  it("never exceeds 3 paid decision calls when composed with callMoaDecision (CR1-02)", async () => {
    let paidCalls = 0;
    const provider = {
      id: "p-main",
      name: "Primary",
      modelId: "m-main",
      apiKey: "k",
      supportsReasoning: false,
      supportedThinkingLevels: ["off" as const],
    };
    const { orchestrator } = setup({
      limits: { transientMaxAttempts: 3 },
      callDecision: (decision, input, options) =>
        callMoaDecision(
          { provider, thinkingLevel: decision.thinkingLevel },
          input,
          {
            ...options,
            complete: async () => {
              paidCalls += 1;
              throw Object.assign(new Error("rate limited"), {
                errorCode: "PROVIDER_RATE_LIMITED",
              });
            },
            sleep: async () => undefined,
            random: () => 0,
          },
        ),
    });

    const result = await orchestrator.consult(baseRequest({ round: 1 }));

    expect(paidCalls).toBe(3);
    expect(result.status).toBe("skipped");
    expect(result.skipReason).toBe("decision_failed");
    expect(result.tokensDecision).toBe(0);
  });

  it("recovers when the transport's single retry layer succeeds on the third paid attempt", async () => {
    let paidCalls = 0;
    const provider = {
      id: "p-main",
      name: "Primary",
      modelId: "m-main",
      apiKey: "k",
      supportsReasoning: false,
      supportedThinkingLevels: ["off" as const],
    };
    const { orchestrator } = setup({
      limits: { transientMaxAttempts: 3 },
      callDecision: (decision, input, options) =>
        callMoaDecision(
          { provider, thinkingLevel: decision.thinkingLevel },
          input,
          {
            ...options,
            complete: async () => {
              paidCalls += 1;
              if (paidCalls < 3) {
                throw Object.assign(new Error("temporarily unavailable"), {
                  errorCode: "NETWORK_ERROR",
                });
              }
              return { text: GOOD_SCORES, usage: usage(15) };
            },
            sleep: async () => undefined,
            random: () => 0,
          },
        ),
    });

    const result = await orchestrator.consult(baseRequest({ round: 1 }));

    expect(paidCalls).toBe(3);
    expect(result.status).toBe("injected");
    expect(result.injected).toBe(true);
    expect(result.tokensDecision).toBe(15);
  });
});

describe("MoaOrchestrator: threshold filtering", () => {
  it("does not inject when no candidate passes the thresholds (kept = [])", async () => {
    const { orchestrator, telemetry } = setup({
      callDecision: async () =>
        okOutcome(makeScores(["ref-a", 0.4, 0.9], ["ref-b", 0.9, 0.6])),
    });

    const result = await orchestrator.consult(baseRequest({ round: 1 }));

    expect(result.status).toBe("skipped");
    expect(result.injected).toBe(false);
    expect(result.injection).toBeNull();
    expect(result.skipReason).toBeUndefined();
    expect(result.kept).toEqual([]);
    expect(result.keptRouteIds).toEqual([]);
    expect(result.keptMarkers).toEqual([]);
    expect(result.scored).toHaveLength(2);
    expect(result.scored.every((item) => item.kept === false)).toBe(true);
    expect(telemetry.ofType("moa.scored")).toHaveLength(2);
    expect(telemetry.ofType("moa.scored").every((event) => event.kept === false)).toBe(true);
    expect(telemetry.ofType("moa.injected")).toHaveLength(0);
    expect(telemetry.ofType("moa.skipped")).toHaveLength(0);
  });

  it("keeps candidates on the inclusive thresholds and honors custom thresholds", async () => {
    const boundary = setup({
      callDecision: async () =>
        okOutcome(makeScores(["ref-a", 0.5, 0.7], ["ref-b", 0.499, 0.7])),
    });
    const boundaryResult = await boundary.orchestrator.consult(baseRequest({ round: 1 }));
    expect(boundaryResult.keptRouteIds).toEqual(["ref-a"]);

    const thresholds: MoaThresholds = {
      executionScoreThreshold: 0.9,
      proposalScoreThreshold: 0.9,
    };
    const strict = setup({
      thresholds,
      callDecision: async () =>
        okOutcome(makeScores(["ref-a", 0.9, 0.9], ["ref-b", 0.85, 0.95])),
    });
    const strictResult = await strict.orchestrator.consult(baseRequest({ round: 1 }));
    expect(strictResult.keptRouteIds).toEqual(["ref-a"]);
  });
});

describe("MoaOrchestrator: persistReferenceProposals", () => {
  it("keeps a truncated, redacted summary in candidate telemetry by default", async () => {
    const longProposal = `Bearer sk-secret1234567890 ${"x".repeat(400)}`;
    const { orchestrator, telemetry } = setup({
      callReference: async (route) =>
        okOutcome(route.id === "ref-a" ? longProposal : "short proposal"),
    });
    await orchestrator.consult(baseRequest({ round: 1 }));

    const candidates = telemetry.ofType("moa.candidate.completed");
    expect(candidates).toHaveLength(2);
    const firstSummary = candidates[0]!.summary as string;
    expect(typeof firstSummary).toBe("string");
    expect(firstSummary.length).toBeLessThanOrEqual(280);
    expect(firstSummary).not.toContain("sk-secret1234567890");
    expect(candidates[0]!.summaryLength).toBe(longProposal.length);
    expect(candidates[1]!.summary).toBe("short proposal");
    expect(candidates[1]!.summaryLength).toBe("short proposal".length);
    expect(telemetry.ofType("moa.scored")).toHaveLength(2);
  });

  it("keeps summaries when persistReferenceProposals is explicitly true", async () => {
    const { orchestrator, telemetry } = setup({
      thresholds: { persistReferenceProposals: true },
    });
    await orchestrator.consult(baseRequest({ round: 1 }));
    const candidates = telemetry.ofType("moa.candidate.completed");
    expect(candidates[0]!.summary).toBe("proposal from ref-a");
    expect(candidates[1]!.summary).toBe("proposal from ref-b");
  });

  it("writes only scores and lengths when persistReferenceProposals is false", async () => {
    const { orchestrator, telemetry } = setup({
      thresholds: { persistReferenceProposals: false },
    });
    await orchestrator.consult(baseRequest({ round: 1 }));

    const candidates = telemetry.ofType("moa.candidate.completed");
    expect(candidates).toHaveLength(2);
    for (const candidate of candidates) {
      expect("summary" in candidate).toBe(false);
      expect(candidate.summary).toBeUndefined();
    }
    expect(candidates[0]!.summaryLength).toBe("proposal from ref-a".length);
    expect(candidates[1]!.summaryLength).toBe("proposal from ref-b".length);
    expect(telemetry.ofType("moa.scored")).toHaveLength(2);
  });
});

describe("MoaOrchestrator: custom scoring guidance", () => {
  it("prefers the config scoringGuidance over the policy scoringPrompt", async () => {
    let prompt = "";
    const { orchestrator } = setup({
      policy: {
        get: async () => ({
          ...DEFAULT_MOA_POLICY,
          revision: 2,
          scoringPrompt: "Policy guidance.",
        }),
      },
      scoringGuidance: "  Session guidance.  ",
      callDecision: async (_decision, input) => {
        prompt = input.prompt;
        return okOutcome(GOOD_SCORES);
      },
    });
    await orchestrator.consult(baseRequest({ round: 1 }));
    expect(prompt).toContain("Session guidance.");
    expect(prompt).not.toContain("Policy guidance.");
  });

  it("falls back to the policy scoringPrompt when the config guidance is blank", async () => {
    let prompt = "";
    const { orchestrator } = setup({
      policy: {
        get: async () => ({
          ...DEFAULT_MOA_POLICY,
          revision: 2,
          scoringPrompt: "Policy guidance.",
        }),
      },
      scoringGuidance: "   ",
      callDecision: async (_decision, input) => {
        prompt = input.prompt;
        return okOutcome(GOOD_SCORES);
      },
    });
    await orchestrator.consult(baseRequest({ round: 1 }));
    expect(prompt).toContain("Policy guidance.");
  });
});
