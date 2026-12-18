/**
 * Shared fixtures for the MoA orchestrator tests (REQ-20261217-pi-moa-mode, T-14).
 *
 * Extracted from `orchestrator.test.ts` so the suite can be split across two
 * test files without duplicating setup or weakening any case.
 */
import type { MoaCallOutcome } from "../consult-runtime.js";
import type {
  MoaResolvedDecisionModel,
  MoaResolvedGroup,
  MoaResolvedRoute,
} from "./model-group.js";
import {
  createMoaOrchestrator,
  type MoaConsultRequest,
  type MoaOrchestratorDeps,
  type MoaOrchestratorTelemetry,
} from "./orchestrator.js";

export const REF_A: MoaResolvedRoute = {
  id: "ref-a",
  providerId: "p-a",
  modelId: "m-a",
  role: "reference",
  thinkingLevel: "off",
};

export const REF_B: MoaResolvedRoute = {
  id: "ref-b",
  providerId: "p-b",
  modelId: "m-b",
  role: "reference",
  thinkingLevel: "off",
};

export const BASE_GROUP: MoaResolvedGroup = {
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

export const BASE_DECISION: MoaResolvedDecisionModel = {
  mode: "follow-primary",
  providerId: "p-main",
  modelId: "m-main",
  thinkingLevel: "off",
};

export type RecordedEvent = { type: string; eventSeq: number; [key: string]: unknown };

export function createTelemetry() {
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

export function usage(totalTokens: number) {
  return { inputTokens: totalTokens - 5, outputTokens: 5, totalTokens };
}

export function okOutcome(text: string, overrides: Partial<MoaCallOutcome> = {}): MoaCallOutcome {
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

export function failedOutcome(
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

export function makeScores(...entries: Array<[string, number, number]>): string {
  return JSON.stringify({
    scores: entries.map(([routeId, executionScore, proposalScore]) => ({
      routeId,
      executionScore,
      proposalScore,
    })),
  });
}

export const GOOD_SCORES = makeScores(["ref-a", 0.9, 0.9], ["ref-b", 0.8, 0.8]);

export function baseRequest(overrides: Partial<MoaConsultRequest> = {}): MoaConsultRequest {
  return {
    round: 1,
    trigger: { source: "main_requested", reason: "decision_choice" },
    goal: "Fix the failing test",
    recentActivity: "ran pnpm test",
    ...overrides,
  };
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export async function tick(times = 10): Promise<void> {
  for (let i = 0; i < times; i += 1) await Promise.resolve();
}

export type SetupOverrides = Partial<MoaOrchestratorDeps> & { references?: MoaResolvedRoute[] };

export function setup(overrides: SetupOverrides = {}) {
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
