import { describe, expect, it, vi } from "vitest";

import type { MoaCallOutcome, MoaCallInput, MoaCallOptions } from "./consult-runtime.js";
import { CONSULT_LIMITS } from "./consult.js";
import {
  ConsultationTracker,
  MoaConsultSession,
  hasSecondOpinionMarker,
  type MoaConsultSessionOptions,
} from "./consult-session.js";
import type {
  MoaExperienceReporter,
  MoaExperienceRpc,
} from "./moa/experience.js";
import type {
  MoaResolvedDecisionModel,
  MoaResolvedGroup,
} from "./moa/model-group.js";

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

// ---------------------------------------------------------------------------
// MoA session state (T-16)
// ---------------------------------------------------------------------------

const GROUP: MoaResolvedGroup = {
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
    { id: "ref-b", providerId: "p-b", modelId: "m-b", role: "reference", thinkingLevel: "off" },
  ],
};

const DECISION: MoaResolvedDecisionModel = {
  mode: "follow-primary",
  providerId: "p-main",
  modelId: "m-main",
  thinkingLevel: "off",
};

const GOOD_SCORES = JSON.stringify({
  scores: [
    { routeId: "ref-a", executionScore: 0.9, proposalScore: 0.9 },
    { routeId: "ref-b", executionScore: 0.8, proposalScore: 0.8 },
  ],
});

const VERIFIER_TRIGGER = JSON.stringify({
  trigger: true,
  reason: "off_track",
  rationale: "drifted",
});

function okOutcome(text: string): MoaCallOutcome {
  return {
    status: "ok",
    text,
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    usageUnknown: false,
    attempts: 1,
    latencyMs: 10,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function recordingRpc() {
  const recorded: unknown[] = [];
  const finalized: unknown[] = [];
  const rpc: MoaExperienceRpc = {
    async record(input) {
      recorded.push(input);
      return { inserted: true };
    },
    async finalize(input) {
      finalized.push(input);
      return { finalized: true };
    },
  };
  return { rpc, recorded, finalized };
}

function fakeExperience() {
  const experience = {
    recordConsultation: vi.fn(
      (_result: Parameters<MoaExperienceReporter["recordConsultation"]>[0]) => true,
    ),
    observeAssistantMessage: vi.fn(
      (_sessionId: string, _text: string, _round?: number) => undefined,
    ),
    finalizeTaskOutcome: vi.fn(
      (_input: Parameters<MoaExperienceReporter["finalizeTaskOutcome"]>[0]) => ({
        classified: [],
      }),
    ),
    disposeSession: vi.fn((_sessionId: string) => undefined),
  };
  return { experience: experience as unknown as MoaExperienceReporter, spy: experience };
}

function setup(overrides: Partial<MoaConsultSessionOptions> = {}) {
  const rpc = recordingRpc();
  const referenceCalls: string[] = [];
  const decisionInputs: MoaCallInput[] = [];
  const session = new MoaConsultSession({
    mode: "strategy",
    sessionId: "s1",
    group: GROUP,
    decisionModel: DECISION,
    experienceRpc: rpc.rpc,
    now: () => 1_000,
    verifierInterval: 10,
    callReference: async (route) => {
      referenceCalls.push(route.id);
      return okOutcome(`proposal from ${route.id}`);
    },
    callDecision: async (_decision, input: MoaCallInput, _options: MoaCallOptions) => {
      decisionInputs.push(input);
      if (input.systemPrompt.includes("verifier")) return okOutcome(VERIFIER_TRIGGER);
      return okOutcome(GOOD_SCORES);
    },
    ...overrides,
  });
  return { session, rpc, referenceCalls, decisionInputs };
}

describe("MoA consult session", () => {
  it("builds a bridge only in strategy mode (zero difference otherwise)", async () => {
    const strategy = setup();
    expect(strategy.session.enabled).toBe(true);
    expect(strategy.session.currentBridge).not.toBeNull();

    for (const mode of ["agent", "plan", "goal"]) {
      const other = setup({ mode });
      expect(other.session.enabled).toBe(false);
      expect(other.session.currentBridge).toBeNull();
      expect(other.session.observeAssistantMessage("need [[second-opinion]]")).toEqual({
        marker: false,
      });
      expect(other.session.hasPendingSecondOpinion).toBe(false);
      const outcome = await other.session.prepareNextTurn({ goal: "g" });
      expect(outcome).toEqual({ round: 0, injection: null, consultation: null });
      expect(other.session.currentRound).toBe(0);
      expect(other.session.currentSeq).toBe(0);
      expect(other.referenceCalls).toEqual([]);
      expect(other.decisionInputs).toEqual([]);
      other.session.setMode("strategy");
      expect(other.session.enabled).toBe(true);
    }
  });

  it("detects the [[second-opinion]] marker with regex variants", () => {
    expect(hasSecondOpinionMarker("please [[second-opinion]] now")).toBe(true);
    expect(hasSecondOpinionMarker("[[ SECOND-OPINION ]]")).toBe(true);
    expect(hasSecondOpinionMarker("[[second opinion]]")).toBe(true);
    expect(hasSecondOpinionMarker("no marker here")).toBe(false);
  });

  it("counts rounds, consumes the marker once and assigns a monotonic seq", async () => {
    const { session, rpc, referenceCalls } = setup();
    expect(session.observeAssistantMessage("I am unsure [[second-opinion]]")).toEqual({
      marker: true,
    });
    expect(session.hasPendingSecondOpinion).toBe(true);

    const first = await session.prepareNextTurn({ goal: "Fix the test", recentActivity: "ran tests" });
    expect(first.round).toBe(1);
    expect(first.trigger).toEqual({ source: "main_requested", reason: "uncertainty" });
    expect(first.consultation?.consultationId).toBe("s1:1:1:main_requested");
    expect(first.consultation?.status).toBe("injected");
    expect(first.injection?.entries.length).toBeGreaterThan(0);
    expect(referenceCalls).toEqual(["ref-a", "ref-b"]);
    expect(session.hasPendingSecondOpinion).toBe(false);
    expect(session.currentSeq).toBe(1);
    expect(session.currentRound).toBe(1);

    await flush();
    expect(rpc.recorded).toHaveLength(1);
    expect(rpc.recorded[0]).toMatchObject({
      consultationId: "s1:1:1:main_requested",
      round: 1,
      seq: 1,
      triggerSource: "main_requested",
      injected: true,
    });

    // The marker was consumed: the next boundary (not a verifier boundary)
    // starts no second consultation even though the marker text stays in the
    // transcript.
    const second = await session.prepareNextTurn({ goal: "Fix the test" });
    expect(second.round).toBe(2);
    expect(second.consultation).toBeNull();
    expect(second.injection).toBeNull();
    expect(referenceCalls).toEqual(["ref-a", "ref-b"]);

    // A new marker starts the next consultation with the next session seq.
    expect(session.observeAssistantMessage("still stuck [[second-opinion]]").marker).toBe(true);
    const third = await session.prepareNextTurn({ goal: "Fix the test" });
    expect(third.round).toBe(3);
    expect(third.consultation?.consultationId).toBe("s1:3:2:main_requested");
    expect(session.currentSeq).toBe(2);
  });

  it("runs the periodic verifier on interval boundaries and consults on its trigger", async () => {
    const { session, decisionInputs, referenceCalls } = setup({ verifierInterval: 2 });
    const first = await session.prepareNextTurn({
      goal: "Fix the test",
      recentActions: ["read a.ts"],
      toolFeedback: ["ok"],
    });
    expect(first.consultation).toBeNull();
    expect(decisionInputs).toHaveLength(0);

    const second = await session.prepareNextTurn({
      goal: "Fix the test",
      recentActions: ["edited b.ts"],
      toolFeedback: ["test failed"],
    });
    expect(decisionInputs).toHaveLength(2); // one verifier check + one scoring call
    expect(second.trigger).toEqual({ source: "verifier", reason: "off_track" });
    expect(second.consultation?.consultationId).toBe("s1:2:1:verifier");
    expect(second.consultation?.status).toBe("injected");
    expect(second.injection).not.toBeNull();
    expect(referenceCalls).toEqual(["ref-a", "ref-b"]);
  });

  it("keeps single flight: concurrent boundaries start no second paid call", async () => {
    const gate = deferred<MoaCallOutcome>();
    const referenceCalls: string[] = [];
    const { session } = setup({
      callReference: async (route) => {
        referenceCalls.push(route.id);
        return gate.promise;
      },
    });
    session.observeAssistantMessage("[[second-opinion]]");
    const first = session.prepareNextTurn({ goal: "g" });
    expect(session.isInFlight).toBe(true);
    expect(session.inFlightConsultationId).toBe("s1:1:1:main_requested");
    const second = session.prepareNextTurn({ goal: "g" });
    expect(referenceCalls).toEqual(["ref-a", "ref-b"]);
    gate.resolve(okOutcome("proposal"));
    const [firstOutcome, secondOutcome] = await Promise.all([first, second]);
    expect(firstOutcome.injection).not.toBeNull();
    expect(firstOutcome.consultation?.seq).toBe(1);
    expect(secondOutcome.merged).toBe(true);
    expect(secondOutcome.injection).toBeNull();
    expect(secondOutcome.consultation?.seq).toBe(1);
    expect(referenceCalls).toEqual(["ref-a", "ref-b"]);
    expect(session.currentSeq).toBe(1);
  });

  it("Stop aborts the in-flight consultation and never injects", async () => {
    const gate = deferred<MoaCallOutcome>();
    let calls = 0;
    const { session } = setup({
      callReference: async (route) => {
        calls += 1;
        return gate.promise.then(() => okOutcome(`proposal from ${route.id}`));
      },
    });
    session.observeAssistantMessage("[[second-opinion]]");
    const pending = session.prepareNextTurn({ goal: "g" });
    expect(session.isInFlight).toBe(true);
    session.stop();
    const outcome = await pending;
    expect(outcome.injection).toBeNull();
    expect(outcome.consultation?.status).toBe("aborted");
    expect(outcome.consultation?.injected).toBe(false);
    gate.resolve(okOutcome("late"));
    await flush();
    expect(outcome.injection).toBeNull();

    // Stop drops a pending marker and the session keeps working (round/seq
    // stay monotonic; no state leaks from the aborted consultation).
    session.observeAssistantMessage("[[second-opinion]]");
    session.stop();
    expect(session.hasPendingSecondOpinion).toBe(false);
    session.observeAssistantMessage("[[second-opinion]]");
    const next = await session.prepareNextTurn({ goal: "g" });
    expect(next.injection).not.toBeNull();
    expect(next.consultation?.seq).toBe(2);
    expect(calls).toBe(4);
  });

  it("switching away from strategy aborts, destroys the bridge and finalizes", async () => {
    const { experience, spy } = fakeExperience();
    const gate = deferred<MoaCallOutcome>();
    const { session } = setup({
      experience,
      callReference: async () => gate.promise,
    });
    const bridge = session.currentBridge!;
    session.observeAssistantMessage("[[second-opinion]]");
    const pending = session.prepareNextTurn({ goal: "g" });
    expect(session.isInFlight).toBe(true);

    session.setMode("agent");
    const outcome = await pending;
    expect(outcome.injection).toBeNull();
    expect(bridge.disposed).toBe(true);
    expect(session.enabled).toBe(false);
    expect(session.currentBridge).toBeNull();
    expect(spy.finalizeTaskOutcome).toHaveBeenCalledTimes(1);
    expect(spy.finalizeTaskOutcome.mock.calls[0]![0]).toMatchObject({
      sessionId: "s1",
      outcome: "abandoned",
      endRound: 1,
    });
    expect(spy.disposeSession).toHaveBeenCalledWith("s1");

    // Non-strategy after the switch stays a no-op; the marker is not consumed.
    expect(session.observeAssistantMessage("[[second-opinion]]")).toEqual({ marker: false });
    const noop = await session.prepareNextTurn({ goal: "g" });
    expect(noop.consultation).toBeNull();
    expect(noop.injection).toBeNull();
    expect(session.currentRound).toBe(1);

    // Switching back to strategy builds a fresh bridge.
    session.setMode("strategy");
    expect(session.enabled).toBe(true);
    expect(session.currentBridge).not.toBe(bridge);
    gate.resolve(okOutcome("late"));
  });

  it("finalizes the task outcome on terminal state, dispose and mode switch", async () => {
    const { experience, spy } = fakeExperience();
    const { session } = setup({ experience });
    session.observeAssistantMessage("[[second-opinion]]");
    const boundary = await session.prepareNextTurn({ goal: "g", recentActivity: "ran tests" });
    expect(boundary.injection).not.toBeNull();
    expect(spy.recordConsultation).toHaveBeenCalledTimes(1);

    // Assistant message after injection feeds the adoption observation once.
    session.observeAssistantMessage("Adopting [MoA#1] as the next step");
    expect(spy.observeAssistantMessage).toHaveBeenCalledWith("s1", "Adopting [MoA#1] as the next step", 1);

    const finalized = session.finalizeTaskOutcome("success", { taskId: "t-1", tokensMain: 42 });
    expect(finalized).toEqual({ classified: [] });
    expect(spy.finalizeTaskOutcome).toHaveBeenCalledTimes(1);
    expect(spy.finalizeTaskOutcome.mock.calls[0]![0]).toMatchObject({
      sessionId: "s1",
      outcome: "success",
      endRound: 1,
      taskId: "t-1",
      tokensMain: 42,
      verifierInterval: 10,
    });

    session.dispose("abandoned");
    expect(session.isDisposed).toBe(true);
    expect(spy.finalizeTaskOutcome).toHaveBeenCalledTimes(2);
    expect(spy.finalizeTaskOutcome.mock.calls[1]![0]).toMatchObject({
      sessionId: "s1",
      outcome: "abandoned",
      endRound: 1,
      verifierInterval: 10,
    });
    expect(spy.disposeSession).toHaveBeenCalledWith("s1");
    // Disposed sessions ignore further boundaries and markers.
    expect(await session.prepareNextTurn({ goal: "g" })).toEqual({
      round: 1,
      injection: null,
      consultation: null,
    });
    expect(session.observeAssistantMessage("[[second-opinion]]")).toEqual({ marker: false });
  });

  it("records adoption for an injected consultation via the experience reporter", async () => {
    const { session, rpc } = setup();
    session.observeAssistantMessage("[[second-opinion]]");
    const boundary = await session.prepareNextTurn({ goal: "g" });
    expect(boundary.injection).not.toBeNull();
    await flush();
    expect(rpc.recorded).toHaveLength(1);

    session.observeAssistantMessage("Using [MoA#1] to fix the cache");
    await flush();
    expect(rpc.finalized.some((entry) => (entry as { adopted?: boolean }).adopted === true)).toBe(
      true,
    );
  });
});