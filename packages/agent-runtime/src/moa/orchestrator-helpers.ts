/**
 * MoA consultation orchestrator helpers (REQ-20261217-pi-moa-mode, T-14).
 *
 * Pure prompt/outcome transformation helpers extracted from `orchestrator.ts`
 * so the orchestrator lifecycle module stays below the new-file LOC ratchet.
 * `orchestrator.ts` re-exports `buildMoaReferencePrompt` for existing callers.
 */
import type { MoaCallOutcome } from "../consult-runtime.js";
import type { MoaResolvedRoute } from "./model-group.js";
import { isMoaAbortError } from "./retry.js";
import { truncateProposalSummary } from "./telemetry.js";
import type {
  MoaCandidate,
  MoaCandidateStatus,
  MoaConsultationTrigger,
  MoaProgressEvent,
  MoaTokenUsage,
} from "@pi-desktop/shared";

/** Bound applied to each prompt section (goal / recent activity). */
const MOA_PROMPT_SECTION_MAX_CHARS = 8_000;

export function abortError(): Error {
  return Object.assign(new Error("MoA consultation aborted"), {
    name: "AbortError",
    errorCode: "TURN_ABORTED",
  });
}

export function errorCodeOf(error: unknown): string | undefined {
  if (error === null || typeof error !== "object") return undefined;
  const record = error as Record<string, unknown>;
  if (typeof record.errorCode === "string" && record.errorCode.length > 0) return record.errorCode;
  if (typeof record.code === "string" && record.code.length > 0) return record.code;
  return undefined;
}

export function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Resolve with `promise`, or reject with an abort error as soon as `signal` aborts. */
export function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.reject(abortError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      promise.catch(() => undefined);
      reject(abortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export function clampPromptSection(text: string, maxChars = MOA_PROMPT_SECTION_MAX_CHARS): string {
  const normalized = typeof text === "string" ? text.trim() : "";
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(0, maxChars - 1))}…`;
}

/** Build the reference-model prompt (goal + recent execution record + trigger). */
export function buildMoaReferencePrompt(input: {
  goal: string;
  recentActivity: string;
  trigger: MoaConsultationTrigger;
}): string {
  const goal = clampPromptSection(input.goal) || "(no goal provided)";
  const recentActivity = clampPromptSection(input.recentActivity) || "(no recent activity recorded)";
  return [
    `Trigger: ${input.trigger.source} (${input.trigger.reason})`,
    "",
    "## Goal",
    goal,
    "",
    "## Recent execution record",
    recentActivity,
    "",
    "## Task",
    "Propose the most promising next step for the goal above. Be specific and concise; explain why it is likely to work. Do not repeat approaches that already failed.",
  ].join("\n");
}

export function usageTokens(outcome: MoaCallOutcome): number {
  const usage = outcome.usage;
  if (!usage) return 0;
  if (typeof usage.totalTokens === "number" && Number.isFinite(usage.totalTokens)) {
    return usage.totalTokens;
  }
  const input = typeof usage.inputTokens === "number" ? usage.inputTokens : 0;
  const output = typeof usage.outputTokens === "number" ? usage.outputTokens : 0;
  return input + output;
}

export function toTokenUsage(outcome: MoaCallOutcome): MoaTokenUsage | undefined {
  if (!outcome.usage) return outcome.usageUnknown ? { usageUnknown: true } : undefined;
  const usage: MoaTokenUsage = {};
  if (typeof outcome.usage.inputTokens === "number") usage.inputTokens = outcome.usage.inputTokens;
  if (typeof outcome.usage.outputTokens === "number") usage.outputTokens = outcome.usage.outputTokens;
  if (typeof outcome.usage.totalTokens === "number") usage.totalTokens = outcome.usage.totalTokens;
  if (outcome.usageUnknown) usage.usageUnknown = true;
  return Object.keys(usage).length > 0 ? usage : undefined;
}

export function toCandidate(route: MoaResolvedRoute, outcome: MoaCallOutcome): MoaCandidate {
  const status: MoaCandidateStatus = outcome.status;
  const text = typeof outcome.text === "string" ? outcome.text : "";
  const trimmed = text.trim();
  const usage = toTokenUsage(outcome);
  const candidate: MoaCandidate = {
    routeId: route.id,
    providerId: route.providerId,
    modelId: route.modelId,
    status,
    latencyMs: Math.max(0, outcome.latencyMs),
    attempts: Math.max(0, outcome.attempts),
  };
  if (status === "ok" && trimmed.length > 0) {
    candidate.summary = truncateProposalSummary(trimmed);
    candidate.summaryLength = text.length;
  }
  if (usage) candidate.usage = usage;
  if (outcome.errorCode) candidate.errorCode = outcome.errorCode;
  if (outcome.errorMessage) candidate.errorMessage = outcome.errorMessage;
  return candidate;
}

export function outcomeFromError(error: unknown): MoaCallOutcome {
  const aborted = isMoaAbortError(error);
  return {
    status: aborted ? "aborted" : "failed",
    usageUnknown: true,
    attempts: 1,
    latencyMs: 0,
    errorCode: errorCodeOf(error) ?? (aborted ? "TURN_ABORTED" : "INTERNAL"),
    errorMessage: errorMessageOf(error),
  };
}

export function isProgressEvent(value: unknown): value is MoaProgressEvent {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { type?: unknown }).type === "moa.progress"
  );
}
