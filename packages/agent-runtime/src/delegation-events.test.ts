import { describe, expect, it } from "vitest";

import {
  MAX_DELEGATION_STEPS,
  appendDelegationStep,
  recentDelegationSteps,
  type DelegationStep,
} from "./delegation-events.js";

const step = (index: number): DelegationStep => ({
  toolCallId: `call-${index}`,
  toolName: `Tool${index}`,
  phase: "start",
  at: 1_000 + index,
});

describe("delegation steps", () => {
  it("keeps only the newest bounded tail", () => {
    const steps: DelegationStep[] = [];
    for (let index = 0; index < MAX_DELEGATION_STEPS + 20; index += 1) {
      appendDelegationStep(steps, step(index));
    }
    expect(steps).toHaveLength(MAX_DELEGATION_STEPS);
    // A twenty-minute delegation must not pin its whole call history.
    expect(steps[0].toolCallId).toBe("call-20");
    expect(steps.at(-1)?.toolCallId).toBe(`call-${MAX_DELEGATION_STEPS + 19}`);
  });

  it("reports the newest steps oldest-first", () => {
    const steps = [step(0), step(1), step(2), step(3)];
    expect(recentDelegationSteps(steps, 2).map((entry) => entry.toolCallId)).toEqual([
      "call-2",
      "call-3",
    ]);
  });

  it("returns everything when the limit already covers the log", () => {
    const steps = [step(0), step(1)];
    expect(recentDelegationSteps(steps, 10)).toHaveLength(2);
    expect(recentDelegationSteps(undefined, 5)).toEqual([]);
  });
});