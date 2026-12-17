import { describe, expect, it } from "vitest";

import type {
  MoaProgressEvent,
  MoaThresholds,
} from "@pi-desktop/shared";

import { callMoaDecision, type MoaCallOutcome } from "../consult-runtime.js";
import type {
  MoaResolvedDecisionModel,
  MoaResolvedGroup,
  MoaResolvedRoute,
} from "./model-group.js";
import {
  MOA_PROGRESS_MIN_INTERVAL_MS,
  buildMoaReferencePrompt,
  createMoaOrchestrator,
  type MoaConsultRequest,
  type MoaOrchestratorDeps,
  type MoaOrchestratorTelemetry,
} from "./orchestrator.js";
import { DEFAULT_MOA_POLICY } from "./policy.js";

// ---------------------------------------------------------------------------
// Fixtures and helpers
// ---------------------------------------------------------------------------

const REF_A: MoaResolvedRoute = {
  id: "ref-a",
  providerId: "p-a",
  modelId: "m-a",
  role: "reference",
  thinkingLevel: "off",
};

const REF_B: MoaResolvedRoute = {
  id: "ref-b",
  providerId: "p-b",
  modelId: "m-b",
  role: "reference",
  thinkingLevel: "off",
};

const BASE_GROUP: MoaResolvedGroup = {
  id: "group-1",
  name: "Test group",
  primary: {
    id: "primary",
    providerId: "p-main",
    modelId: "m-main",
    role: "primary",
    thinkingLevel: "off",
  },
  references: [REF_A, REF_B],
};

const BASE_DECISION: MoaResolvedDecisionModel = {
  mode: "follow-primary",
  providerId: "p-main",
  modelId: "m-main",
  thinkingLevel: "off",
};

type RecordedEvent = { type: string; eventSeq: number; [key: string]: unknown };

function createTelemetry() {
  const events: RecordedEvent[] = [];
  let eventSeq = 0;
  const push = (type: string, input: unknown): RecordedEvent => {
    eventSeq += 1;
    const record = input as Record<string, unknown>;
    const event: RecordedEvent = { ...record, type, eventSeq };
    events.push(event);
    return event;
  };
  const telemetry: MoaOrchestratorTelemetry = {
    requested: (input) => push("moa.consultation.requested", input),
    progress: (input) => push("moa.progress", input),
    candidateCompleted: (input) => push("moa.candidate.completed", input),
    scored: (input) => push("moa.scored", input),
    injected: (input) => push("moa.injected", input),
    skipped: (input) => push("moa.skipped", input),
  };
  return {
    telemetry,
    events,
    ofType: (type: string) => events.filter((event) => event.type === type),
  };
}

function usage(totalTokens: number) {
  return { inputTokens: totalTokens - 5, outputTokens: 5, totalTokens };
}

function okOutcome(text: string, overrides: Partial<MoaCallOutcome> = {}): MoaCallOutcome {
  return {
    status: "ok",
    text,
    usage: usage(15),
    usageUnknown: false,
    attempts: 1,
    latencyMs: 20,
    ...overrides,
  };
}

function failedOutcome(
  status: "failed" | "timeout" | "aborted",
  overrides: Partial<MoaCallOutcome> = {},
): MoaCallOutcome {
  return {
    status,
    usageUnknown: true,
    attempts: 1,
    latencyMs: 10,
    ...overrides,
  };
}

function makeScores(...entries: Array<[string, number, number]>): string {
  return JSON.stringify({
    scores: entries.map(([routeId, executionScore, proposalScore]) => ({
      routeId,
      executionScore,
      proposalScore,
    })),
  });
}

const GOOD_SCORES = makeScores(["ref-a", 0.9, 0.9], ["ref-b", 0.8, 0.8]);

function baseRequest(overrides: Partial<MoaConsultRequest> = {}): MoaConsultRequest {
  return {
    round: 1,
    trigger: { source: "main_requested", reason: "decision_choice" },
    goal: "Fix the failing test",
    recentActivity: "ran pnpm test",
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function tick(times = 10): Promise<void> {
  for (let i = 0; i < times; i += 1) await Promise.resolve();
}

type SetupOverrides = Partial<MoaOrchestratorDeps> & { references?: MoaResolvedRoute[] };

function setup(overrides: SetupOverrides = {}) {
  const { references, ...rest } = overrides;
  const telemetry = createTelemetry();
  const deps: MoaOrchestratorDeps = {
    sessionId: "s1",
    group: { ...BASE_GROUP, references: references ?? BASE_GROUP.references },
    decisionModel: BASE_DECISION,
    telemetry: telemetry.telemetry,
    callReference: async (route) => okOutcome(`proposal from ${route.id}`),
    callDecision: async () => okOutcome(GOOD_SCORES),
    now: () => 1_000,
    ...rest,
  };
  const orchestrator = createMoaOrchestrator(deps);
  return { orchestrator, telemetry, deps };
}

// ---------------------------------------------------------------------------
// Tests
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

describe("MoaOrchestrator: single flight and dedupe", () => {
  it("merges duplicate triggers into the in-flight consultation", async () => {
    const refA = deferred<MoaCallOutcome>();
    const refB = deferred<MoaCallOutcome>();
    const decision = deferred<MoaCallOutcome>();
    const decisionStarted = deferred<void>();
    let refCalls = 0;
    let decisionCalls = 0;
    const { orchestrator, telemetry } = setup({
      callReference: (route) => {
        refCalls += 1;
        return route.id === "ref-a" ? refA.promise : refB.promise;
      },
      callDecision: () => {
        decisionCalls += 1;
        decisionStarted.resolve();
        return decision.promise;
      },
    });

    const first = orchestrator.consult(baseRequest({ round: 2 }));
    const second = orchestrator.consult(baseRequest({ round: 2 }));
    const third = orchestrator.consult(
      baseRequest({ round: 3, trigger: { source: "verifier", reason: "off_track" } }),
    );

    expect(orchestrator.isInFlight).toBe(true);
    expect(orchestrator.inFlightConsultationId).toBe("s1:2:1:main_requested");
    expect(orchestrator.currentSeq).toBe(1);
    expect(refCalls).toBe(2);
    expect(decisionCalls).toBe(0);

    refA.resolve(okOutcome("proposal from ref-a"));
    refB.resolve(okOutcome("proposal from ref-b"));
    await decisionStarted.promise;
    expect(decisionCalls).toBe(1);
    decision.resolve(okOutcome(GOOD_SCORES));

    const [r1, r2, r3] = await Promise.all([first, second, third]);

    expect(r1.consultationId).toBe("s1:2:1:main_requested");
    expect(r2.consultationId).toBe("s1:2:1:main_requested");
    expect(r3.consultationId).toBe("s1:2:1:main_requested");
    expect(r1.merged).toBeUndefined();
    expect(r2.merged).toBe(true);
    expect(r3.merged).toBe(true);
    expect(r1.status).toBe("injected");
    expect(orchestrator.currentSeq).toBe(1);
    expect(orchestrator.mergedTriggerCount).toBe(2);
    expect(orchestrator.isInFlight).toBe(false);
    expect(telemetry.ofType("moa.consultation.requested")).toHaveLength(1);
    expect(telemetry.ofType("moa.candidate.completed")).toHaveLength(2);
    expect(telemetry.ofType("moa.injected")).toHaveLength(1);
  });

  it("dedupes a repeated requestKey after completion", async () => {
    let refCalls = 0;
    const { orchestrator, telemetry } = setup({
      callReference: async (route) => {
        refCalls += 1;
        return okOutcome(`proposal from ${route.id}`);
      },
    });

    const first = await orchestrator.consult(baseRequest({ round: 5, requestKey: "req-1" }));
    const second = await orchestrator.consult(baseRequest({ round: 5, requestKey: "req-1" }));

    expect(first.merged).toBeUndefined();
    expect(second.merged).toBe(true);
    expect(second.consultationId).toBe(first.consultationId);
    expect(second.keptMarkers).toEqual(first.keptMarkers);
    expect(refCalls).toBe(2);
    expect(orchestrator.currentSeq).toBe(1);
    expect(orchestrator.mergedTriggerCount).toBe(1);
    expect(telemetry.ofType("moa.consultation.requested")).toHaveLength(1);
  });
});

describe("MoaOrchestrator: abort and late results", () => {
  it("aborts in-flight reference calls, records aborted and never injects", async () => {
    const refA = deferred<MoaCallOutcome>();
    const refB = deferred<MoaCallOutcome>();
    const signals: Array<AbortSignal | undefined> = [];
    let decisionCalls = 0;
    const { orchestrator, telemetry } = setup({
      callReference: (route, _input, options) => {
        signals.push(options.signal);
        return route.id === "ref-a" ? refA.promise : refB.promise;
      },
      callDecision: async () => {
        decisionCalls += 1;
        return okOutcome(GOOD_SCORES);
      },
    });

    const pending = orchestrator.consult(baseRequest({ round: 2 }));
    expect(signals).toHaveLength(2);
    expect(signals.every((signal) => signal !== undefined && !signal.aborted)).toBe(true);

    orchestrator.abort();
    expect(signals.every((signal) => signal?.aborted)).toBe(true);

    const result = await pending;
    expect(result.status).toBe("aborted");
    expect(result.skipReason).toBe("aborted");
    expect(result.injected).toBe(false);
    expect(result.injection).toBeNull();
    expect(result.keptMarkers).toEqual([]);
    expect(result.keptRouteIds).toEqual([]);
    expect(decisionCalls).toBe(0);

    const skipped = telemetry.ofType("moa.skipped");
    expect(skipped).toHaveLength(1);
    expect(skipped[0]).toMatchObject({
      consultationId: "s1:2:1:main_requested",
      reason: "aborted",
    });
    expect(telemetry.ofType("moa.candidate.completed")).toHaveLength(0);
    expect(telemetry.ofType("moa.scored")).toHaveLength(0);
    expect(telemetry.ofType("moa.injected")).toHaveLength(0);

    // Late reference results are discarded by consultationId.
    refA.resolve(okOutcome("late a"));
    refB.resolve(okOutcome("late b"));
    await tick();
    expect(telemetry.ofType("moa.candidate.completed")).toHaveLength(0);
    expect(telemetry.ofType("moa.scored")).toHaveLength(0);
    expect(telemetry.ofType("moa.injected")).toHaveLength(0);
    expect(orchestrator.lateResultsDiscardedCount).toBe(2);
    expect(orchestrator.isInFlight).toBe(false);
  });

  it("starts a fresh consultation with the next seq after an abort", async () => {
    const refA = deferred<MoaCallOutcome>();
    const refB = deferred<MoaCallOutcome>();
    let first = true;
    const { orchestrator } = setup({
      callReference: (route) => {
        if (first) return route.id === "ref-a" ? refA.promise : refB.promise;
        return Promise.resolve(okOutcome(`proposal from ${route.id}`));
      },
    });

    const abortedRun = orchestrator.consult(baseRequest({ round: 2 }));
    orchestrator.abort();
    const abortedResult = await abortedRun;
    expect(abortedResult.status).toBe("aborted");

    first = false;
    const next = await orchestrator.consult(baseRequest({ round: 2 }));
    expect(next.status).toBe("injected");
    expect(next.seq).toBe(2);
    expect(next.consultationId).toBe("s1:2:2:main_requested");
  });

  it("aborts during decision scoring and discards the late decision result", async () => {
    const decision = deferred<MoaCallOutcome>();
    const decisionStarted = deferred<void>();
    const { orchestrator, telemetry } = setup({
      callDecision: () => {
        decisionStarted.resolve();
        return decision.promise;
      },
    });

    const pending = orchestrator.consult(baseRequest({ round: 1 }));
    await decisionStarted.promise;
    orchestrator.abort();

    const result = await pending;
    expect(result.status).toBe("aborted");
    expect(result.skipReason).toBe("aborted");
    expect(result.injected).toBe(false);
    expect(result.injection).toBeNull();
    expect(telemetry.ofType("moa.candidate.completed")).toHaveLength(2);
    expect(telemetry.ofType("moa.scored")).toHaveLength(0);
    expect(telemetry.ofType("moa.injected")).toHaveLength(0);
    expect(telemetry.ofType("moa.skipped").map((event) => event.reason)).toEqual(["aborted"]);

    decision.resolve(okOutcome(GOOD_SCORES));
    await tick();
    expect(telemetry.ofType("moa.scored")).toHaveLength(0);
    expect(telemetry.ofType("moa.injected")).toHaveLength(0);
    expect(orchestrator.lateResultsDiscardedCount).toBe(1);
  });

  it("aborts through the caller's AbortSignal and drops results for that consultationId", async () => {
    const caller = new AbortController();
    const refA = deferred<MoaCallOutcome>();
    const refB = deferred<MoaCallOutcome>();
    let phase = 1;
    const { orchestrator, telemetry } = setup({
      callReference: (route) => {
        if (phase === 1) return route.id === "ref-a" ? refA.promise : refB.promise;
        return Promise.resolve(okOutcome(`proposal from ${route.id}`));
      },
    });

    const pending = orchestrator.consult(baseRequest({ round: 1, signal: caller.signal }));
    caller.abort();
    const result = await pending;
    expect(result.status).toBe("aborted");
    expect(result.injected).toBe(false);
    expect(telemetry.ofType("moa.skipped").map((event) => event.reason)).toEqual(["aborted"]);

    refA.resolve(okOutcome("late a"));
    refB.resolve(okOutcome("late b"));
    await tick();
    expect(telemetry.ofType("moa.candidate.completed")).toHaveLength(0);
    expect(telemetry.ofType("moa.injected")).toHaveLength(0);

    phase = 2;
    const next = await orchestrator.consult(baseRequest({ round: 2 }));
    expect(next.status).toBe("injected");
    expect(next.consultationId).toBe("s1:2:2:main_requested");
    const ids = new Set(telemetry.events.map((event) => event.consultationId));
    expect(ids.has("s1:1:1:main_requested")).toBe(true);
    expect(ids.has("s1:2:2:main_requested")).toBe(true);
    // The aborted consultation never received candidate/scored/injected events.
    const abortedEvents = telemetry.events.filter(
      (event) => event.consultationId === "s1:1:1:main_requested",
    );
    expect(abortedEvents.map((event) => event.type)).toEqual([
      "moa.consultation.requested",
      "moa.progress",
      "moa.skipped",
    ]);
  });

  it("dispose aborts the in-flight consultation and refuses later ones without seq or telemetry", async () => {
    const refA = deferred<MoaCallOutcome>();
    const refB = deferred<MoaCallOutcome>();
    const { orchestrator, telemetry } = setup({
      callReference: (route) => (route.id === "ref-a" ? refA.promise : refB.promise),
    });

    const pending = orchestrator.consult(baseRequest({ round: 1 }));
    orchestrator.dispose();
    const result = await pending;
    expect(result.status).toBe("aborted");
    expect(result.skipReason).toBe("aborted");
    expect(orchestrator.currentSeq).toBe(1);
    const eventsBefore = telemetry.events.length;
    const seqBefore = orchestrator.currentSeq;

    const after = await orchestrator.consult(baseRequest({ round: 2 }));
    expect(after.status).toBe("aborted");
    expect(after.skipReason).toBe("aborted");
    expect(after.injected).toBe(false);
    expect(after.injection).toBeNull();
    // No seq allocated and no telemetry written after dispose.
    expect(after.seq).toBe(seqBefore);
    expect(orchestrator.currentSeq).toBe(seqBefore);
    expect(telemetry.events.length).toBe(eventsBefore);
    expect(orchestrator.isInFlight).toBe(false);
  });
});

describe("MoaOrchestrator: consultation id sequencing", () => {
  it("increments seq for multiple consultations in the same round", async () => {
    const { orchestrator, telemetry } = setup();

    const first = await orchestrator.consult(
      baseRequest({ round: 7, trigger: { source: "verifier", reason: "off_track" } }),
    );
    const second = await orchestrator.consult(
      baseRequest({ round: 7, trigger: { source: "main_requested", reason: "uncertainty" } }),
    );
    const third = await orchestrator.consult(
      baseRequest({ round: 7, trigger: { source: "main_requested", reason: "uncertainty" } }),
    );

    expect(first.consultationId).toBe("s1:7:1:verifier");
    expect(second.consultationId).toBe("s1:7:2:main_requested");
    expect(third.consultationId).toBe("s1:7:3:main_requested");
    expect([first.seq, second.seq, third.seq]).toEqual([1, 2, 3]);
    expect(orchestrator.currentSeq).toBe(3);
    expect(
      telemetry.ofType("moa.consultation.requested").map((event) => event.consultationId),
    ).toEqual(["s1:7:1:verifier", "s1:7:2:main_requested", "s1:7:3:main_requested"]);
  });
});

describe("MoaOrchestrator: progress throttling", () => {
  it("emits progress events at most once per second and forwards them to onProgress", async () => {
    let clock = 0;
    const progressEvents: MoaProgressEvent[] = [];
    const { orchestrator, telemetry } = setup({
      now: () => clock,
      callReference: async (route) => {
        if (route.id === "ref-a") clock += 300;
        return okOutcome(`proposal from ${route.id}`);
      },
      callDecision: async () => {
        clock += 1_000;
        return okOutcome(GOOD_SCORES);
      },
      onProgress: (event) => progressEvents.push(event),
    });

    const result = await orchestrator.consult(baseRequest({ round: 1 }));

    expect(result.status).toBe("injected");
    const progress = telemetry.ofType("moa.progress");
    expect(progress.map((event) => event.stage)).toEqual(["triggered", "injected"]);
    expect(progress.map((event) => event.elapsedMs)).toEqual([0, 1_300]);
    expect(progressEvents.map((event) => event.stage)).toEqual(["triggered", "injected"]);
    const elapsed = progress.map((event) => event.elapsedMs as number);
    expect(elapsed[1]! - elapsed[0]!).toBeGreaterThanOrEqual(MOA_PROGRESS_MIN_INTERVAL_MS);
    // Other telemetry events are not throttled by progress throttling.
    expect(telemetry.ofType("moa.candidate.completed")).toHaveLength(2);
    expect(telemetry.ofType("moa.scored")).toHaveLength(2);
    expect(telemetry.ofType("moa.injected")).toHaveLength(1);
  });

  it("emits each progress stage when enough time has passed", async () => {
    let clock = 0;
    const { orchestrator, telemetry } = setup({
      now: () => clock,
      progressIntervalMs: 0,
      callReference: async (route) => {
        if (route.id === "ref-a") clock += 10;
        return okOutcome(`proposal from ${route.id}`);
      },
      callDecision: async () => {
        clock += 10;
        return okOutcome(GOOD_SCORES);
      },
    });

    await orchestrator.consult(baseRequest({ round: 1 }));

    expect(telemetry.ofType("moa.progress").map((event) => event.stage)).toEqual([
      "triggered",
      "references_running",
      "scoring",
      "injected",
    ]);
  });
});
