import { describe, expect, it } from "vitest";

import type { MoaProgressEvent } from "@pi-desktop/shared";

import type { MoaCallOutcome } from "../consult-runtime.js";
import { MOA_PROGRESS_MIN_INTERVAL_MS } from "./orchestrator.js";
import {
  GOOD_SCORES,
  baseRequest,
  deferred,
  okOutcome,
  setup,
  tick,
} from "./orchestrator-test-fixtures.js";

// ---------------------------------------------------------------------------
// Tests: single flight, dedupe, abort/late results, sequencing, progress
// ---------------------------------------------------------------------------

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
