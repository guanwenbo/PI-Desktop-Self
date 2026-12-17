import { describe, expect, it, vi } from "vitest";

import type { MoaCallOutcome } from "../consult-runtime.js";
import {
  MOA_VERIFIER_DEFAULT_INTERVAL,
  MOA_VERIFIER_GOAL_MAX_CHARS,
  MOA_VERIFIER_ITEM_MAX_CHARS,
  MOA_VERIFIER_MAX_ITEMS,
  MOA_VERIFIER_RATIONALE_MAX_CHARS,
  buildMoaVerifierPrompt,
  createMoaVerifier,
  isMoaVerifierDue,
  normalizeMoaVerifierInterval,
  parseMoaVerifierOutput,
  type MoaVerifierCallRequest,
} from "./verifier.js";

const baseInput = {
  goal: "Ship the billing export",
  recentActions: ["Read src/billing.ts", "Edit src/billing.ts"],
  toolFeedback: ["ok: read 120 lines", "error: test failed"],
};

function verdict(trigger: boolean, reason: string | null = null, rationale = "short reason"): string {
  return JSON.stringify({ trigger, reason, rationale });
}

function outcome(overrides: Partial<MoaCallOutcome> = {}): MoaCallOutcome {
  return { status: "ok", usageUnknown: true, attempts: 1, latencyMs: 5, ...overrides };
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

describe("MoA verifier cadence", () => {
  it("defaults to every 10th request-boundary round", () => {
    expect(MOA_VERIFIER_DEFAULT_INTERVAL).toBe(10);
    for (let round = 1; round <= 9; round += 1) {
      expect(isMoaVerifierDue(round)).toBe(false);
    }
    expect(isMoaVerifierDue(10)).toBe(true);
    expect(isMoaVerifierDue(20)).toBe(true);
    expect(isMoaVerifierDue(21)).toBe(false);
  });

  it("honours a configured interval", () => {
    expect(isMoaVerifierDue(3, 3)).toBe(true);
    expect(isMoaVerifierDue(6, 3)).toBe(true);
    expect(isMoaVerifierDue(9, 3)).toBe(true);
    expect(isMoaVerifierDue(1, 3)).toBe(false);
    expect(isMoaVerifierDue(4, 3)).toBe(false);
    expect(isMoaVerifierDue(5, 3)).toBe(false);
  });

  it("never fires on non-positive or non-integer rounds", () => {
    expect(isMoaVerifierDue(0)).toBe(false);
    expect(isMoaVerifierDue(-10)).toBe(false);
    expect(isMoaVerifierDue(2.5)).toBe(false);
    expect(isMoaVerifierDue(Number.NaN)).toBe(false);
  });

  it("normalizes invalid intervals back to the default", () => {
    expect(normalizeMoaVerifierInterval(undefined)).toBe(10);
    expect(normalizeMoaVerifierInterval(0)).toBe(10);
    expect(normalizeMoaVerifierInterval(-1)).toBe(10);
    expect(normalizeMoaVerifierInterval(Number.NaN)).toBe(10);
    expect(normalizeMoaVerifierInterval(Number.POSITIVE_INFINITY)).toBe(10);
    expect(normalizeMoaVerifierInterval(3)).toBe(3);
    expect(normalizeMoaVerifierInterval(2.9)).toBe(2);
  });
});

describe("MoA verifier prompt", () => {
  it("carries the goal, recent actions and tool feedback only", () => {
    const { systemPrompt, prompt } = buildMoaVerifierPrompt(baseInput);
    expect(systemPrompt.length).toBeGreaterThan(0);
    expect(prompt).toContain("## Goal\nShip the billing export");
    expect(prompt).toContain("## Recent actions\n- Read src/billing.ts\n- Edit src/billing.ts");
    expect(prompt).toContain("## Tool feedback\n- ok: read 120 lines\n- error: test failed");
    expect(prompt).toContain('"trigger":false');
    expect(prompt).toContain("off_track");
    expect(prompt).toContain("no_progress");
  });

  it("uses placeholders when nothing was recorded", () => {
    const { prompt } = buildMoaVerifierPrompt({ goal: "  ", recentActions: [], toolFeedback: [] });
    expect(prompt).toContain("(no goal provided)");
    expect(prompt).toContain("(no recent actions recorded)");
    expect(prompt).toContain("(no tool feedback recorded)");
  });

  it("truncates the goal and keeps only the most recent bounded items", () => {
    const longGoal = `GOAL-${"g".repeat(MOA_VERIFIER_GOAL_MAX_CHARS * 2)}-TAIL`;
    const actions = Array.from({ length: MOA_VERIFIER_MAX_ITEMS + 5 }, (_, i) => `action-${i}`);
    const longLine = `line-${"x".repeat(MOA_VERIFIER_ITEM_MAX_CHARS * 2)}-TAIL`;
    const { prompt } = buildMoaVerifierPrompt({
      goal: longGoal,
      recentActions: actions,
      toolFeedback: [longLine],
    });

    expect(prompt).not.toContain("-TAIL");
    // Goal is cut to its budget.
    const goalLine = prompt.split("## Goal\n")[1]!.split("\n")[0]!;
    expect(goalLine.length).toBeLessThanOrEqual(MOA_VERIFIER_GOAL_MAX_CHARS);
    // Oldest actions are dropped, the newest are kept.
    expect(prompt).not.toContain("- action-0\n");
    expect(prompt).not.toContain("- action-4\n");
    expect(prompt).toContain(`- action-${MOA_VERIFIER_MAX_ITEMS + 4}`);
    // Each rendered item stays within the per-item budget.
    const feedbackLine = prompt
      .split("## Tool feedback\n")[1]!
      .split("\n")[0]!
      .replace(/^- /, "");
    expect(feedbackLine.length).toBeLessThanOrEqual(MOA_VERIFIER_ITEM_MAX_CHARS);
  });
});

describe("parseMoaVerifierOutput", () => {
  it("parses a no-trigger verdict", () => {
    expect(parseMoaVerifierOutput(verdict(false, null, "on track"))).toEqual({
      ok: true,
      trigger: false,
      rationale: "on track",
    });
  });

  it("parses off_track and no_progress triggers", () => {
    expect(parseMoaVerifierOutput(verdict(true, "off_track", "drifted"))).toEqual({
      ok: true,
      trigger: true,
      reason: "off_track",
      rationale: "drifted",
    });
    expect(parseMoaVerifierOutput(verdict(true, "no_progress", "stuck"))).toEqual({
      ok: true,
      trigger: true,
      reason: "no_progress",
      rationale: "stuck",
    });
  });

  it("tolerates code fences and surrounding prose", () => {
    const raw = `Here is the verdict:\n\`\`\`json\n${verdict(true, "off_track", "drifted")}\n\`\`\``;
    const parsed = parseMoaVerifierOutput(raw);
    expect(parsed.ok).toBe(true);
    if (parsed.ok && parsed.trigger) expect(parsed.reason).toBe("off_track");
  });

  it("ignores the reason when trigger is false", () => {
    const parsed = parseMoaVerifierOutput('{"trigger":false,"reason":"anything"}');
    expect(parsed).toEqual({ ok: true, trigger: false });
  });

  it("rejects unparseable replies with invalid_json", () => {
    expect(parseMoaVerifierOutput("not json at all")).toEqual({ ok: false, reason: "invalid_json" });
    expect(parseMoaVerifierOutput("   ")).toEqual({ ok: false, reason: "invalid_json" });
    expect(parseMoaVerifierOutput("[1,2,3]")).toEqual({ ok: false, reason: "invalid_shape" });
  });

  it("rejects malformed verdicts with invalid_shape", () => {
    expect(parseMoaVerifierOutput("{}")).toEqual({ ok: false, reason: "invalid_shape" });
    expect(parseMoaVerifierOutput('{"trigger":"yes"}')).toEqual({ ok: false, reason: "invalid_shape" });
    expect(parseMoaVerifierOutput('{"trigger":true,"reason":null}')).toEqual({
      ok: false,
      reason: "invalid_shape",
    });
    expect(parseMoaVerifierOutput('{"trigger":true,"reason":"uncertainty"}')).toEqual({
      ok: false,
      reason: "invalid_shape",
    });
  });

  it("truncates an over-long rationale", () => {
    const parsed = parseMoaVerifierOutput(verdict(false, null, "r".repeat(MOA_VERIFIER_RATIONALE_MAX_CHARS * 2)));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.rationale?.length).toBe(MOA_VERIFIER_RATIONALE_MAX_CHARS);
  });
});

function checkRequest(round: number, extra: { signal?: AbortSignal } = {}) {
  return { round, ...baseInput, ...extra };
}

describe("createMoaVerifier", () => {
  it("calls the decision model only on interval boundaries", async () => {
    const decide = vi.fn(async () => verdict(false, null, "on track"));
    const verifier = createMoaVerifier({ decide });

    for (let round = 1; round <= 9; round += 1) {
      const result = await verifier.maybeCheck(checkRequest(round));
      expect(result.status).toBe("not_due");
      expect(result.shouldTrigger).toBe(false);
    }
    expect(decide).not.toHaveBeenCalled();
    expect(verifier.lastCheckedRound).toBeNull();

    const result = await verifier.maybeCheck(checkRequest(10));
    expect(result).toMatchObject({
      status: "no_trigger",
      round: 10,
      shouldTrigger: false,
      rationale: "on track",
    });
    expect(decide).toHaveBeenCalledTimes(1);
    expect(verifier.lastCheckedRound).toBe(10);

    // Round 11 is off-boundary again, round 20 checks once more.
    expect((await verifier.maybeCheck(checkRequest(11))).status).toBe("not_due");
    expect((await verifier.maybeCheck(checkRequest(20))).status).toBe("no_trigger");
    expect(decide).toHaveBeenCalledTimes(2);
  });

  it("honours a configured interval", async () => {
    const decide = vi.fn(async () => verdict(false));
    const verifier = createMoaVerifier({ decide, interval: 3 });
    expect(verifier.interval).toBe(3);

    for (const round of [1, 2, 4, 5]) {
      expect((await verifier.maybeCheck(checkRequest(round))).status).toBe("not_due");
    }
    for (const round of [3, 6, 9]) {
      expect((await verifier.maybeCheck(checkRequest(round))).status).toBe("no_trigger");
    }
    expect(decide).toHaveBeenCalledTimes(3);
  });

  it("passes the goal/action/feedback prompt and the round to the decision call", async () => {
    const calls: MoaVerifierCallRequest[] = [];
    const decide = vi.fn(async (request: MoaVerifierCallRequest) => {
      calls.push(request);
      return verdict(false);
    });
    const verifier = createMoaVerifier({ decide, interval: 2 });
    await verifier.maybeCheck(checkRequest(2));

    expect(calls).toHaveLength(1);
    expect(calls[0]!.round).toBe(2);
    expect(calls[0]!.systemPrompt.length).toBeGreaterThan(0);
    expect(calls[0]!.prompt).toContain("Ship the billing export");
    expect(calls[0]!.prompt).toContain("Read src/billing.ts");
    expect(calls[0]!.prompt).toContain("error: test failed");
  });

  it("checks the same round only once", async () => {
    const decide = vi.fn(async () => verdict(false));
    const verifier = createMoaVerifier({ decide });

    const first = await verifier.maybeCheck(checkRequest(10));
    const second = await verifier.maybeCheck(checkRequest(10));

    expect(first.status).toBe("no_trigger");
    expect(second.status).toBe("duplicate_round");
    expect(second.shouldTrigger).toBe(false);
    expect(decide).toHaveBeenCalledTimes(1);
  });

  it("dedups a concurrent check for the same round while the call is in flight", async () => {
    const pending = deferred<string>();
    const decide = vi.fn(() => pending.promise);
    const verifier = createMoaVerifier({ decide });

    const first = verifier.maybeCheck(checkRequest(10));
    const second = await verifier.maybeCheck(checkRequest(10));
    expect(second.status).toBe("duplicate_round");
    expect(decide).toHaveBeenCalledTimes(1);

    pending.resolve(verdict(false));
    expect((await first).status).toBe("no_trigger");
    expect(decide).toHaveBeenCalledTimes(1);
  });

  it("triggers with off_track", async () => {
    const decide = vi.fn(async () => verdict(true, "off_track", "editing the wrong module"));
    const verifier = createMoaVerifier({ decide });
    const result = await verifier.maybeCheck(checkRequest(10));

    expect(result).toMatchObject({
      status: "trigger",
      round: 10,
      shouldTrigger: true,
      reason: "off_track",
      rationale: "editing the wrong module",
    });
    expect(result.consecutiveFailures).toBe(0);
  });

  it("triggers with no_progress", async () => {
    const decide = vi.fn(async () => verdict(true, "no_progress", "same test fails again"));
    const verifier = createMoaVerifier({ decide });
    const result = await verifier.maybeCheck(checkRequest(10));

    expect(result.status).toBe("trigger");
    if (result.status === "trigger") {
      expect(result.shouldTrigger).toBe(true);
      expect(result.reason).toBe("no_progress");
    }
  });

  it("degrades a malformed reply to no trigger and counts the parse failure", async () => {
    const onWarn = vi.fn();
    const decide = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce("I think it should consult")
      .mockResolvedValueOnce(verdict(true, "uncertainty"))
      .mockResolvedValueOnce(verdict(false));
    const verifier = createMoaVerifier({ decide, onWarn });

    const first = await verifier.maybeCheck(checkRequest(10));
    expect(first).toMatchObject({
      status: "parse_failed",
      shouldTrigger: false,
      parseReason: "invalid_json",
      consecutiveFailures: 1,
    });
    expect(verifier.consecutiveFailures).toBe(1);

    const second = await verifier.maybeCheck(checkRequest(20));
    expect(second).toMatchObject({
      status: "parse_failed",
      shouldTrigger: false,
      parseReason: "invalid_shape",
      consecutiveFailures: 2,
    });

    const third = await verifier.maybeCheck(checkRequest(30));
    expect(third).toMatchObject({ status: "no_trigger", shouldTrigger: false, consecutiveFailures: 0 });
    expect(verifier.consecutiveFailures).toBe(0);
    expect(onWarn).toHaveBeenCalledWith("moa.verifier.parse_failed", {
      round: 10,
      reason: "invalid_json",
    });
  });

  it("skips a failed decision call without counting consecutive failures", async () => {
    const onWarn = vi.fn();
    const decide = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(Object.assign(new Error("provider 500"), { errorCode: "PROVIDER_ERROR" }))
      .mockResolvedValueOnce(verdict(true, "no_progress"));
    const verifier = createMoaVerifier({ decide, onWarn });

    const first = await verifier.maybeCheck(checkRequest(10));
    expect(first).toMatchObject({
      status: "call_failed",
      round: 10,
      shouldTrigger: false,
      consecutiveFailures: 0,
      errorCode: "PROVIDER_ERROR",
    });
    expect(verifier.consecutiveFailures).toBe(0);
    expect(onWarn).toHaveBeenCalledWith("moa.verifier.call_failed", {
      round: 10,
      errorCode: "PROVIDER_ERROR",
      error: "provider 500",
    });

    // The failed check does not claim a streak: the next boundary runs as usual.
    const second = await verifier.maybeCheck(checkRequest(20));
    expect(second.status).toBe("trigger");
    expect(second.shouldTrigger).toBe(true);
    expect(decide).toHaveBeenCalledTimes(2);
  });

  it("treats a non-ok MoaCallOutcome as a skipped call and an aborted outcome as aborted", async () => {
    const decide = vi
      .fn<() => Promise<MoaCallOutcome>>()
      .mockResolvedValueOnce(
        outcome({ status: "failed", errorCode: "PROVIDER_ERROR", errorMessage: "boom" }),
      )
      .mockResolvedValueOnce(outcome({ status: "aborted", errorCode: "TURN_ABORTED" }))
      .mockResolvedValueOnce(outcome({ status: "ok", text: verdict(true, "off_track") }));
    const verifier = createMoaVerifier({ decide });

    const failed = await verifier.maybeCheck(checkRequest(10));
    expect(failed).toMatchObject({
      status: "call_failed",
      shouldTrigger: false,
      consecutiveFailures: 0,
      errorCode: "PROVIDER_ERROR",
    });

    const aborted = await verifier.maybeCheck(checkRequest(20));
    expect(aborted.status).toBe("aborted");
    expect(aborted.shouldTrigger).toBe(false);
    expect(verifier.consecutiveFailures).toBe(0);

    const ok = await verifier.maybeCheck(checkRequest(30));
    expect(ok.status).toBe("trigger");
    if (ok.status === "trigger") expect(ok.reason).toBe("off_track");
  });

  it("does not call the model when the signal is already aborted", async () => {
    const decide = vi.fn(async () => verdict(true, "off_track"));
    const verifier = createMoaVerifier({ decide });
    const controller = new AbortController();
    controller.abort();

    const result = await verifier.maybeCheck(checkRequest(10, { signal: controller.signal }));
    expect(result).toMatchObject({ status: "aborted", shouldTrigger: false });
    expect(decide).not.toHaveBeenCalled();
    expect(verifier.lastCheckedRound).toBeNull();

    // The round was never claimed, so a non-aborted check can still run it.
    const after = await verifier.maybeCheck(checkRequest(10));
    expect(after.status).toBe("trigger");
    expect(decide).toHaveBeenCalledTimes(1);
  });

  it("cancels an in-flight check when the signal aborts and ignores the late result", async () => {
    const pending = deferred<string>();
    const decide = vi.fn((request: MoaVerifierCallRequest) => {
      expect(request.signal).toBeDefined();
      return pending.promise;
    });
    const verifier = createMoaVerifier({ decide });
    const controller = new AbortController();

    const check = verifier.maybeCheck(checkRequest(10, { signal: controller.signal }));
    controller.abort();
    const result = await check;
    expect(result).toMatchObject({ status: "aborted", round: 10, shouldTrigger: false });
    expect(verifier.consecutiveFailures).toBe(0);

    // A late trigger verdict after the abort must not change anything.
    pending.resolve(verdict(true, "off_track"));
    await Promise.resolve();
    expect(verifier.consecutiveFailures).toBe(0);
    expect(verifier.lastCheckedRound).toBe(10);
  });

  it("treats an abort error thrown by the call as aborted, not failed", async () => {
    const onWarn = vi.fn();
    const decide = vi.fn(async () => {
      throw Object.assign(new Error("cancelled"), { name: "AbortError" });
    });
    const verifier = createMoaVerifier({ decide, onWarn });

    const result = await verifier.maybeCheck(checkRequest(10));
    expect(result).toMatchObject({ status: "aborted", shouldTrigger: false, consecutiveFailures: 0 });
    expect(onWarn).not.toHaveBeenCalled();
  });
});
