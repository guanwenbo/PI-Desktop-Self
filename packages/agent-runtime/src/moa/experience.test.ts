import type {
  MoaExperienceFinalizeInput,
  MoaExperienceRecordInput,
} from "@pi-desktop/shared";
import { describe, expect, it, vi } from "vitest";

import {
  MoaExperienceReporter,
  classifyConsultationTimings,
  detectAdoption,
  type MoaExperienceRpc,
  type MoaExperienceTelemetry,
} from "./experience.js";
import type { MoaConsultationResult } from "./orchestrator.js";

const SESSION = "s1";

function makeResult(
  round: number,
  seq: number,
  over: Partial<MoaConsultationResult> = {},
): MoaConsultationResult {
  const injected = over.injected ?? true;
  return {
    consultationId: `${SESSION}:${round}:${seq}:verifier`,
    sessionId: SESSION,
    round,
    seq,
    trigger: { source: "verifier", reason: "no_progress" },
    status: injected ? "injected" : "skipped",
    injected,
    injection: null,
    keptRouteIds: injected ? ["r1", "r2"] : [],
    keptMarkers: injected ? ["[MoA#1]", "[MoA#2]"] : [],
    candidates: [
      {
        routeId: "r1",
        providerId: "p",
        modelId: "m1",
        status: "ok",
        latencyMs: 10,
        attempts: 1,
      },
      {
        routeId: "r2",
        providerId: "p",
        modelId: "m2",
        status: "failed",
        latencyMs: 10,
        attempts: 3,
      },
    ],
    scored: [],
    kept: [],
    tokensReference: 120,
    tokensDecision: 30,
    usageUnknown: false,
    latencyMs: 450,
    startedAt: 1_000 + round,
    endedAt: 1_450 + round,
    policyRevision: 2,
    ...over,
  };
}

function makeRpc(options: { failRecord?: (n: number) => Error | null; failFinalize?: (n: number) => Error | null } = {}) {
  const records: MoaExperienceRecordInput[] = [];
  const finalizes: MoaExperienceFinalizeInput[] = [];
  let recordCalls = 0;
  let finalizeCalls = 0;
  const rpc: MoaExperienceRpc = {
    async record(input) {
      recordCalls += 1;
      const error = options.failRecord?.(recordCalls);
      if (error) throw error;
      records.push(input);
      return { inserted: true };
    },
    async finalize(input) {
      finalizeCalls += 1;
      const error = options.failFinalize?.(finalizeCalls);
      if (error) throw error;
      finalizes.push(input);
      return { finalized: true };
    },
  };
  return { rpc, records, finalizes };
}

function makeReporter(
  rpc: MoaExperienceRpc,
  extra: Partial<ConstructorParameters<typeof MoaExperienceReporter>[0]> = {},
) {
  const delays: number[] = [];
  const warnings: string[] = [];
  const reporter = new MoaExperienceReporter({
    rpc,
    now: () => 50_000,
    sleep: async (ms) => {
      delays.push(ms);
    },
    warn: (message) => warnings.push(message),
    ...extra,
  });
  return { reporter, delays, warnings };
}

describe("detectAdoption", () => {
  it("is true when the text cites a kept marker", () => {
    expect(detectAdoption([1, 2], "I will follow [MoA#2] because it is safer.")).toBe(true);
    expect(detectAdoption(["[MoA#1]"], "Going with [MoA#1].")).toBe(true);
  });

  it("is false without a citation", () => {
    expect(detectAdoption([1, 2], "I decided on my own approach.")).toBe(false);
    expect(detectAdoption([1, 2], "")).toBe(false);
  });

  it("ignores markers that were not injected and malformed markers", () => {
    expect(detectAdoption([1, 2], "Using [MoA#3] and MoA#1 and [MoA#x].")).toBe(false);
    expect(detectAdoption([], "[MoA#1]")).toBe(false);
  });
});

describe("classifyConsultationTimings", () => {
  const entry = (round: number, adopted: boolean | null, injected = true) => ({
    round,
    adopted,
    injected,
  });

  it("marks a consultation inside half the verifier interval as duplicate", () => {
    // interval 10 -> window 5; gap 4 is a duplicate, gap 5 is not.
    expect(
      classifyConsultationTimings([entry(1, true), entry(5, true)], "success", 40, 10),
    ).toEqual(["normal", "duplicate"]);
    expect(
      classifyConsultationTimings([entry(1, true), entry(6, true)], "success", 40, 10),
    ).toEqual(["normal", "normal"]);
  });

  it("marks an unadopted consultation followed by another as too_early", () => {
    expect(
      classifyConsultationTimings([entry(1, false), entry(20, true)], "success", 40, 10),
    ).toEqual(["too_early", "normal"]);
    // The last consultation has nothing after it, so unadopted alone is normal.
    expect(classifyConsultationTimings([entry(1, false)], "success", 40, 10)).toEqual(["normal"]);
  });

  it("marks an injected consultation right before a failed end as too_late", () => {
    expect(classifyConsultationTimings([entry(9, true)], "failure", 10, 10)).toEqual(["too_late"]);
    expect(classifyConsultationTimings([entry(9, true)], "abandoned", 10, 10)).toEqual(["too_late"]);
    expect(classifyConsultationTimings([entry(9, true)], "failure", 11, 10)).toEqual(["normal"]);
    expect(classifyConsultationTimings([entry(9, true)], "success", 10, 10)).toEqual(["normal"]);
    expect(classifyConsultationTimings([entry(9, null, false)], "failure", 10, 10)).toEqual(["normal"]);
  });

  it("applies duplicate before too_early and too_late", () => {
    expect(
      classifyConsultationTimings([entry(8, false), entry(9, true)], "failure", 10, 10),
    ).toEqual(["too_early", "duplicate"]);
  });

  it("falls back to interval 10 for an invalid interval", () => {
    expect(
      classifyConsultationTimings([entry(1, true), entry(4, true)], "success", 40, 0),
    ).toEqual(["normal", "duplicate"]);
  });
});

describe("first stage record", () => {
  it("sends the shared DTO once per consultation", async () => {
    const { rpc, records } = makeRpc();
    const { reporter } = makeReporter(rpc);
    const result = makeResult(3, 1);

    expect(reporter.recordConsultation(result, { taskId: "t1", costUsd: 0.02 })).toBe(true);
    expect(reporter.recordConsultation(result, { taskId: "t1", costUsd: 0.02 })).toBe(false);
    expect(reporter.recordConsultation({ ...result, merged: true })).toBe(false);
    await reporter.flush();

    expect(records).toEqual([
      {
        consultationId: "s1:3:1:verifier",
        sessionId: "s1",
        taskId: "t1",
        round: 3,
        seq: 1,
        triggerSource: "verifier",
        triggerReason: "no_progress",
        candidateCount: 1,
        injected: true,
        tokensReference: 120,
        tokensDecision: 30,
        costUsd: 0.02,
        latencyMs: 450,
        policyRevision: 2,
        createdAt: 1_003,
      },
    ]);
  });

  it("records skipped consultations without a first-stage adoption", async () => {
    const { rpc, records, finalizes } = makeRpc();
    const { reporter } = makeReporter(rpc);
    reporter.recordConsultation(makeResult(2, 1, { injected: false, status: "skipped" }));
    reporter.observeAssistantMessage(SESSION, "text with [MoA#1]");
    await reporter.flush();

    expect(records).toHaveLength(1);
    expect(records[0]?.injected).toBe(false);
    expect(finalizes).toEqual([]);
  });

  it("reports the recorded event to telemetry", async () => {
    const { rpc } = makeRpc();
    const experienceRecorded = vi.fn();
    const { reporter } = makeReporter(rpc, { telemetry: { experienceRecorded } });
    reporter.recordConsultation(makeResult(3, 1));
    await reporter.flush();
    expect(experienceRecorded).toHaveBeenCalledWith({
      sessionId: "s1",
      round: 3,
      consultationId: "s1:3:1:verifier",
      inserted: true,
    });
  });
});

describe("adoption observation", () => {
  it("finalizes only adopted and judges each consultation once", async () => {
    const { rpc, finalizes } = makeRpc();
    const adopted = vi.fn();
    const telemetry: MoaExperienceTelemetry = { adopted };
    const { reporter } = makeReporter(rpc, { telemetry });
    reporter.recordConsultation(makeResult(3, 1));

    reporter.observeAssistantMessage(SESSION, "Following [MoA#1].", 3);
    reporter.observeAssistantMessage(SESSION, "No citation this time.", 4);
    await reporter.flush();

    expect(finalizes).toEqual([{ consultationId: "s1:3:1:verifier", adopted: true }]);
    expect(adopted).toHaveBeenCalledTimes(1);
    expect(adopted).toHaveBeenCalledWith({
      sessionId: "s1",
      round: 3,
      consultationId: "s1:3:1:verifier",
      adopted: true,
    });
  });

  it("records adopted=false when the message has no citation", async () => {
    const { rpc, finalizes } = makeRpc();
    const { reporter } = makeReporter(rpc);
    reporter.recordConsultation(makeResult(3, 1));
    reporter.observeAssistantMessage(SESSION, "My own plan.");
    await reporter.flush();
    expect(finalizes).toEqual([{ consultationId: "s1:3:1:verifier", adopted: false }]);
  });

  it("skips consultations created after the message round", async () => {
    const { rpc, finalizes } = makeRpc();
    const { reporter } = makeReporter(rpc);
    reporter.recordConsultation(makeResult(5, 1));
    reporter.observeAssistantMessage(SESSION, "Earlier message", 4);
    await reporter.flush();
    expect(finalizes).toEqual([]);
  });
});

describe("finalizeTaskOutcome", () => {
  it("sends only provided fields and converges unobserved adoption to false", async () => {
    const { rpc, finalizes } = makeRpc();
    const { reporter } = makeReporter(rpc);
    reporter.recordConsultation(makeResult(3, 1));
    reporter.recordConsultation(
      makeResult(20, 2, { injected: false, status: "skipped" }),
    );

    const result = reporter.finalizeTaskOutcome({
      sessionId: SESSION,
      outcome: "success",
      endRound: 30,
      verifierInterval: 10,
    });
    await reporter.flush();

    expect(result.classified).toEqual([
      { consultationId: "s1:3:1:verifier", timingClass: "too_early", adopted: false },
      { consultationId: "s1:20:2:verifier", timingClass: "normal", adopted: null },
    ]);
    expect(finalizes).toEqual([
      {
        consultationId: "s1:3:1:verifier",
        adopted: false,
        outcome: "success",
        timingClass: "too_early",
        finalizedAt: 50_000,
      },
      {
        consultationId: "s1:20:2:verifier",
        outcome: "success",
        timingClass: "normal",
        finalizedAt: 50_000,
      },
    ]);
  });

  it("does not resend an adoption that was already observed", async () => {
    const { rpc, finalizes } = makeRpc();
    const { reporter } = makeReporter(rpc);
    reporter.recordConsultation(makeResult(3, 1));
    reporter.observeAssistantMessage(SESSION, "Using [MoA#1]");
    await reporter.flush();
    finalizes.length = 0;

    reporter.finalizeTaskOutcome({ sessionId: SESSION, outcome: "success", endRound: 8 });
    await reporter.flush();

    expect(finalizes).toHaveLength(1);
    expect(finalizes[0]).not.toHaveProperty("adopted");
    expect(finalizes[0]).toMatchObject({ outcome: "success", timingClass: "normal" });
  });

  it("merges an unsent adoption finalize with the terminal finalize", async () => {
    const gate: { release?: () => void } = {};
    const blocker = new Promise<void>((resolve) => {
      gate.release = resolve;
    });
    const finalizes: MoaExperienceFinalizeInput[] = [];
    const rpc: MoaExperienceRpc = {
      async record() {
        await blocker;
        return { inserted: true };
      },
      async finalize(input) {
        finalizes.push(input);
        return { finalized: true };
      },
    };
    const { reporter } = makeReporter(rpc);
    reporter.recordConsultation(makeResult(3, 1));
    reporter.observeAssistantMessage(SESSION, "Using [MoA#2]");
    reporter.finalizeTaskOutcome({ sessionId: SESSION, outcome: "success", endRound: 8 });
    gate.release?.();
    await reporter.flush();

    expect(finalizes).toEqual([
      {
        consultationId: "s1:3:1:verifier",
        adopted: true,
        outcome: "success",
        timingClass: "normal",
        finalizedAt: 50_000,
      },
    ]);
  });

  it("classifies too_early, duplicate and too_late in one scan", async () => {
    const { rpc, finalizes } = makeRpc();
    const { reporter } = makeReporter(rpc);
    reporter.recordConsultation(makeResult(1, 1));
    reporter.observeAssistantMessage(SESSION, "no refs", 1); // adopted=false, then followed
    reporter.recordConsultation(makeResult(3, 2)); // 2 rounds after the previous one
    reporter.recordConsultation(makeResult(20, 3)); // ends within 1 round of the failure
    const result = reporter.finalizeTaskOutcome({
      sessionId: SESSION,
      outcome: "failure",
      endRound: 21,
      verifierInterval: 10,
    });
    await reporter.flush();

    expect(result.classified.map((c) => [c.consultationId, c.timingClass])).toEqual([
      ["s1:1:1:verifier", "too_early"],
      ["s1:3:2:verifier", "duplicate"],
      ["s1:20:3:verifier", "too_late"],
    ]);
    expect(result.missedConsultationId).toBeUndefined();
    expect(finalizes.map((f) => f.timingClass)).toEqual(["too_early", "duplicate", "too_late"]);
  });

  it("classifies a clean success as normal", async () => {
    const { rpc, finalizes } = makeRpc();
    const { reporter } = makeReporter(rpc);
    reporter.recordConsultation(makeResult(3, 1));
    reporter.observeAssistantMessage(SESSION, "Using [MoA#1]");
    reporter.finalizeTaskOutcome({ sessionId: SESSION, outcome: "success", endRound: 30 });
    await reporter.flush();
    expect(finalizes.at(-1)?.timingClass).toBe("normal");
  });

  it("emits a task outcome event with summed usage", async () => {
    const { rpc } = makeRpc();
    const taskOutcome = vi.fn();
    const { reporter } = makeReporter(rpc, { telemetry: { taskOutcome } });
    reporter.recordConsultation(makeResult(3, 1), { costUsd: 0.01 });
    reporter.recordConsultation(makeResult(30, 2), { costUsd: 0.02 });
    reporter.finalizeTaskOutcome({
      sessionId: SESSION,
      outcome: "success",
      endRound: 40,
      tokensMain: 900,
    });
    await reporter.flush();
    expect(taskOutcome).toHaveBeenCalledTimes(1);
    const event = taskOutcome.mock.calls[0]?.[0];
    expect(event).toMatchObject({
      sessionId: "s1",
      round: 40,
      outcome: "success",
      tokensMain: 900,
      tokensReference: 240,
      tokensDecision: 60,
      latencyMs: 900,
      timingClass: "too_early",
    });
    expect(event.costUsd).toBeCloseTo(0.03);
  });
});

describe("missed synthesis", () => {
  const scan = (
    reporter: MoaExperienceReporter,
    over: Partial<Parameters<MoaExperienceReporter["finalizeTaskOutcome"]>[0]> = {},
  ) =>
    reporter.finalizeTaskOutcome({
      sessionId: SESSION,
      outcome: "failure",
      endRound: 12,
      verifierInterval: 10,
      taskId: "t1",
      ...over,
    });

  it("synthesizes one missed record for a failed task that never consulted", async () => {
    const { rpc, finalizes } = makeRpc();
    const { reporter } = makeReporter(rpc);

    const result = scan(reporter);
    await reporter.flush();

    expect(result.missedConsultationId).toBe("s1:12:1:missed");
    expect(finalizes).toEqual([
      {
        consultationId: "s1:12:1:missed",
        sessionId: "s1",
        taskId: "t1",
        round: 12,
        seq: 1,
        triggerSource: "missed_scan",
        triggerReason: "no_progress",
        candidateCount: 0,
        injected: false,
        outcome: "failure",
        timingClass: "missed",
        tokensReference: 0,
        tokensDecision: 0,
        latencyMs: 0,
        createdAt: 50_000,
        finalizedAt: 50_000,
      },
    ]);
  });

  it("does not duplicate the missed record when the scan is replayed", async () => {
    const { rpc, finalizes } = makeRpc();
    const { reporter } = makeReporter(rpc);

    const first = scan(reporter, { outcome: "abandoned" });
    await reporter.flush();
    const second = scan(reporter, { outcome: "abandoned" });
    await reporter.flush();

    expect(second.missedConsultationId).toBe(first.missedConsultationId);
    expect(finalizes.filter((f) => f.timingClass === "missed")).toHaveLength(1);
  });

  it("takes the next session sequence number", async () => {
    const { rpc } = makeRpc();
    const { reporter } = makeReporter(rpc);
    reporter.recordConsultation(
      makeResult(1, 3, { injected: false, status: "skipped" }),
      { taskId: "t1" },
    );
    const result = scan(reporter);
    expect(result.missedConsultationId).toBe("s1:12:4:missed");
    await reporter.flush();
  });

  it("does not synthesize when the task succeeded", async () => {
    const { rpc, finalizes } = makeRpc();
    const { reporter } = makeReporter(rpc);
    const result = scan(reporter, { outcome: "success" });
    await reporter.flush();
    expect(result.missedConsultationId).toBeUndefined();
    expect(finalizes).toEqual([]);
  });

  it("does not synthesize when a consultation was injected", async () => {
    const { rpc } = makeRpc();
    const { reporter } = makeReporter(rpc);
    reporter.recordConsultation(makeResult(1, 1), { taskId: "t1" });
    const result = scan(reporter, { endRound: 50 });
    await reporter.flush();
    expect(result.missedConsultationId).toBeUndefined();
  });

  it("does not synthesize before verifier.interval silent rounds", async () => {
    const { rpc } = makeRpc();
    const { reporter } = makeReporter(rpc);
    reporter.recordConsultation(
      makeResult(5, 1, { injected: false, status: "skipped" }),
      { taskId: "t1" },
    );
    // Last consultation at round 5; ending at 14 leaves 9 silent rounds < 10.
    expect(scan(reporter, { endRound: 14 }).missedConsultationId).toBeUndefined();
    await reporter.flush();
  });

  it("synthesizes at exactly verifier.interval silent rounds", async () => {
    const { rpc } = makeRpc();
    const { reporter } = makeReporter(rpc);
    reporter.recordConsultation(
      makeResult(5, 1, { injected: false, status: "skipped" }),
      { taskId: "t1" },
    );
    expect(scan(reporter, { endRound: 15 }).missedConsultationId).toBe("s1:15:2:missed");
    await reporter.flush();
  });
});

describe("write queue", () => {
  it("retries with exponential backoff and keeps order", async () => {
    const { rpc, records } = makeRpc({
      failRecord: (n) => (n <= 2 ? new Error("db busy") : null),
    });
    const { reporter, delays, warnings } = makeReporter(rpc);
    reporter.recordConsultation(makeResult(1, 1));
    reporter.recordConsultation(makeResult(2, 2));
    await reporter.flush();

    expect(delays).toEqual([1_000, 2_000]);
    expect(records.map((r) => r.consultationId)).toEqual(["s1:1:1:verifier", "s1:2:2:verifier"]);
    expect(warnings).toEqual([]);
    expect(reporter.pending).toBe(0);
  });

  it("caps the backoff delay", async () => {
    const { rpc } = makeRpc({ failRecord: (n) => (n <= 5 ? new Error("down") : null) });
    const { reporter, delays } = makeReporter(rpc, {
      initialDelayMs: 1_000,
      maxDelayMs: 4_000,
      maxAttempts: 10,
    });
    reporter.recordConsultation(makeResult(1, 1));
    await reporter.flush();
    expect(delays).toEqual([1_000, 2_000, 4_000, 4_000, 4_000]);
  });

  it("drops a write after exhausting attempts and continues", async () => {
    const { rpc, records } = makeRpc({
      failRecord: (n) => (n <= 3 ? new Error("down") : null),
    });
    const { reporter, delays, warnings } = makeReporter(rpc, { maxAttempts: 3 });
    reporter.recordConsultation(makeResult(1, 1));
    reporter.recordConsultation(makeResult(2, 2));
    await reporter.flush();

    expect(delays).toEqual([1_000, 2_000]);
    expect(records.map((r) => r.consultationId)).toEqual(["s1:2:2:verifier"]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("s1:1:1:verifier");
    expect(reporter.droppedWrites).toBe(1);
  });

  it("does not retry a validation failure", async () => {
    const validation = Object.assign(new Error("bad"), { code: "VALIDATION_FAILED" });
    const { rpc, records } = makeRpc({ failRecord: (n) => (n === 1 ? validation : null) });
    const { reporter, delays, warnings } = makeReporter(rpc);
    reporter.recordConsultation(makeResult(1, 1));
    reporter.recordConsultation(makeResult(2, 2));
    await reporter.flush();

    expect(delays).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(records.map((r) => r.consultationId)).toEqual(["s1:2:2:verifier"]);
  });

  it("drops the oldest write with a WARN when the queue is full", async () => {
    const gate: { release?: () => void } = {};
    const blocker = new Promise<void>((resolve) => {
      gate.release = resolve;
    });
    const sent: string[] = [];
    const rpc: MoaExperienceRpc = {
      async record(input) {
        await blocker;
        sent.push(input.consultationId);
        return { inserted: true };
      },
      async finalize() {
        return { finalized: true };
      },
    };
    const { reporter, warnings } = makeReporter(rpc, { maxQueue: 3 });
    for (let seq = 1; seq <= 5; seq += 1) reporter.recordConsultation(makeResult(seq, seq));

    expect(reporter.pending).toBe(3);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain("s1:1:1:verifier");
    expect(warnings[1]).toContain("s1:2:2:verifier");
    expect(reporter.droppedWrites).toBe(2);

    gate.release?.();
    await reporter.flush();
    // Write 1 was already in flight when it was dropped; write 2 never goes out.
    expect(sent).toEqual(["s1:1:1:verifier", "s1:3:3:verifier", "s1:4:4:verifier", "s1:5:5:verifier"]);
  });

  it("never exceeds 64 queued writes by default", async () => {
    const gate: { release?: () => void } = {};
    const blocker = new Promise<void>((resolve) => {
      gate.release = resolve;
    });
    const rpc: MoaExperienceRpc = {
      async record() {
        await blocker;
        return { inserted: true };
      },
      async finalize() {
        return { finalized: true };
      },
    };
    const { reporter, warnings } = makeReporter(rpc, { maxQueue: 1_000 });
    for (let seq = 1; seq <= 70; seq += 1) reporter.recordConsultation(makeResult(seq, seq));
    expect(reporter.pending).toBe(64);
    expect(warnings).toHaveLength(6);
    gate.release?.();
    await reporter.flush();
  });

  it("stops retrying after dispose", async () => {
    const { rpc } = makeRpc({ failRecord: () => new Error("down") });
    const { reporter } = makeReporter(rpc, {
      maxAttempts: 100,
      sleep: async () => {
        reporter.dispose();
      },
    });
    reporter.recordConsultation(makeResult(1, 1));
    await reporter.flush();
    expect(reporter.pending).toBe(0);
  });
});
