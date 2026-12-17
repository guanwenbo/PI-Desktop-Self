/**
 * Periodic decision-model verifier for MoA (REQ-20261217-pi-moa-mode, T-12,
 * design 6.1 / 6.2 / 6.3 / AC-03).
 *
 * Every `interval` request-boundary rounds (`round % interval === 0`, default
 * 10, first round is 1) the verifier asks the decision model one independent
 * short call: does the run need a second opinion from the reference models?
 * The prompt carries only the goal, a bounded digest of recent actions and a
 * bounded digest of tool feedback — never the full conversation history.
 *
 * Failure rules (AC-03 / TC-011 / TC-042):
 * - A decision call that throws/fails skips this check: no trigger, no
 *   injection, and it does NOT count toward `consecutiveFailures`; the next
 *   interval boundary runs as usual.
 * - A reply that cannot be parsed degrades safely to "do not trigger" and is
 *   counted as a parse failure (`consecutiveFailures` += 1).
 * - An abort (Stop / teardown) never triggers and never calls the model when
 *   the signal is already aborted.
 *
 * The module is pure logic with an injected decision call (`decide`); it does
 * no I/O, owns no timers and starts no background work.
 */
import {
  MOA_DEFAULT_VERIFIER_INTERVAL,
} from "@pi-desktop/shared";

import type { MoaCallOutcome } from "../consult-runtime.js";
import { isMoaAbortError } from "./retry.js";

// ---------------------------------------------------------------------------
// Constants and small types
// ---------------------------------------------------------------------------

/** Default cadence, counted in request-boundary rounds (`round % interval === 0`). */
export const MOA_VERIFIER_DEFAULT_INTERVAL = MOA_DEFAULT_VERIFIER_INTERVAL;

/** Triggers the verifier is allowed to raise (a subset of `MoaTriggerReason`). */
export const MOA_VERIFIER_REASONS = ["off_track", "no_progress"] as const;
export type MoaVerifierReason = (typeof MOA_VERIFIER_REASONS)[number];

/** Upper bound applied to the goal in the check prompt. */
export const MOA_VERIFIER_GOAL_MAX_CHARS = 2_000;
/** Upper bound applied to one action / tool-feedback line in the prompt. */
export const MOA_VERIFIER_ITEM_MAX_CHARS = 400;
/** How many of the most recent actions and tool-feedback lines are kept. */
export const MOA_VERIFIER_MAX_ITEMS = 12;
/** Upper bound applied to the decision model's `rationale`. */
export const MOA_VERIFIER_RATIONALE_MAX_CHARS = 200;

/** Shape the decision model must return (also described inside the prompt). */
export const MOA_VERIFIER_OUTPUT_SHAPE =
  '{"trigger":false,"reason":null,"rationale":"<short reason>"}';

/** System prompt of the verifier's independent short call. */
export const MOA_VERIFIER_SYSTEM_PROMPT = [
  "You are the MoA verifier. You read a bounded summary of an agent run and decide whether it needs a second opinion from the reference models.",
  "You never solve the task yourself and you never call tools; you only return the JSON verdict requested by the user message.",
].join("\n");

// ---------------------------------------------------------------------------
// Cadence
// ---------------------------------------------------------------------------

/** Clamp a configured interval to a usable cadence; invalid values mean 10. */
export function normalizeMoaVerifierInterval(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return MOA_VERIFIER_DEFAULT_INTERVAL;
  }
  const floored = Math.floor(value);
  return floored < 1 ? MOA_VERIFIER_DEFAULT_INTERVAL : floored;
}

/**
 * Whether `round` (1-based request-boundary round) sits on a check boundary.
 * Non-positive / non-integer rounds never trigger a check.
 */
export function isMoaVerifierDue(
  round: number,
  interval: number = MOA_VERIFIER_DEFAULT_INTERVAL,
): boolean {
  if (!Number.isInteger(round) || round < 1) return false;
  return round % normalizeMoaVerifierInterval(interval) === 0;
}

// ---------------------------------------------------------------------------
// Prompt construction
// ---------------------------------------------------------------------------

export type MoaVerifierInput = {
  /** The user goal / task statement the run is judged against. */
  goal: string;
  /** Recent actions taken by the primary model, oldest first. */
  recentActions: readonly string[];
  /** Recent tool feedback summaries (results and failures), oldest first. */
  toolFeedback: readonly string[];
};

export type MoaVerifierCallInput = {
  systemPrompt: string;
  prompt: string;
};

function truncate(text: string, maxChars: number): string {
  const normalized = text.trim();
  if (normalized.length <= maxChars) return normalized;
  if (maxChars <= 1) return normalized.slice(0, Math.max(0, maxChars));
  return `${normalized.slice(0, maxChars - 1)}…`;
}

/** Keep only the most recent `limit` non-empty items, each truncated. */
function digestLines(
  items: readonly string[],
  maxItems: number,
  maxChars: number,
): string[] {
  const kept: string[] = [];
  for (let i = items.length - 1; i >= 0 && kept.length < maxItems; i -= 1) {
    const line = truncate(items[i] ?? "", maxChars);
    if (line.length > 0) kept.push(line);
  }
  return kept.reverse();
}

function formatDigest(lines: readonly string[], emptyText: string): string {
  if (lines.length === 0) return emptyText;
  return lines.map((line) => `- ${line}`).join("\n");
}

/**
 * Build the verifier's short-call prompt from the goal plus bounded digests of
 * recent actions and tool feedback. Full history, raw tool payloads and
 * anything beyond the digests never enter the prompt.
 */
export function buildMoaVerifierPrompt(input: MoaVerifierInput): MoaVerifierCallInput {
  const goal = truncate(input.goal ?? "", MOA_VERIFIER_GOAL_MAX_CHARS) || "(no goal provided)";
  const actions = digestLines(
    input.recentActions ?? [],
    MOA_VERIFIER_MAX_ITEMS,
    MOA_VERIFIER_ITEM_MAX_CHARS,
  );
  const feedback = digestLines(
    input.toolFeedback ?? [],
    MOA_VERIFIER_MAX_ITEMS,
    MOA_VERIFIER_ITEM_MAX_CHARS,
  );

  const lines: string[] = [
    "Decide whether the run below needs a second opinion from the reference models.",
    "",
    "## Goal",
    goal,
    "",
    "## Recent actions",
    formatDigest(actions, "(no recent actions recorded)"),
    "",
    "## Tool feedback",
    formatDigest(feedback, "(no tool feedback recorded)"),
    "",
    "## Required output",
    "Reply with one JSON object and nothing else, in this exact shape:",
    MOA_VERIFIER_OUTPUT_SHAPE,
    "",
    "Rules:",
    "- trigger: true only when the run needs help; false otherwise.",
    "- reason: \"off_track\" when recent actions drifted away from the goal, \"no_progress\" when attempts produced no new evidence or change; null when trigger is false.",
    "- rationale: one short sentence explaining the decision.",
    "- Routine edits, simple lookups, and steps with an obvious next action must not trigger.",
  ];

  return { systemPrompt: MOA_VERIFIER_SYSTEM_PROMPT, prompt: lines.join("\n") };
}

// ---------------------------------------------------------------------------
// Reply parsing
// ---------------------------------------------------------------------------

export type MoaVerifierParseFailure = "invalid_json" | "invalid_shape";

export type MoaVerifierParseResult =
  | { ok: true; trigger: false; rationale?: string }
  | { ok: true; trigger: true; reason: MoaVerifierReason; rationale?: string }
  | { ok: false; reason: MoaVerifierParseFailure };

/** Whether `value` is a trigger reason the verifier may raise. */
export function isMoaVerifierReason(value: unknown): value is MoaVerifierReason {
  return value === "off_track" || value === "no_progress";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** End index of the balanced `{...}` / `[...]` span starting at `start`, or -1. */
function scanBalanced(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{" || ch === "[") depth += 1;
    else if (ch === "}" || ch === "]") {
      depth -= 1;
      if (depth === 0) return i;
      if (depth < 0) return -1;
    }
  }
  return -1;
}

/**
 * Extract the first JSON value from a model reply. Tolerates markdown code
 * fences and surrounding prose; returns `null` when nothing parses.
 */
function readJsonPayload(raw: string): { value: unknown } | null {
  const text = raw.trim();
  if (text.length === 0) return null;
  const tryParse = (candidate: string): { value: unknown } | null => {
    try {
      const value: unknown = JSON.parse(candidate);
      return typeof value === "object" && value !== null ? { value } : null;
    } catch {
      return null;
    }
  };
  const direct = tryParse(text);
  if (direct) return direct;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch !== "{" && ch !== "[") continue;
    const end = scanBalanced(text, i);
    if (end < 0) continue;
    const parsed = tryParse(text.slice(i, end + 1));
    if (parsed) return parsed;
  }
  return null;
}

function readRationale(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const rationale = truncate(value, MOA_VERIFIER_RATIONALE_MAX_CHARS);
  return rationale.length > 0 ? rationale : undefined;
}

/**
 * Parse and validate a verifier reply. Never throws.
 *
 * Contract: `{ "trigger": boolean, "reason": "off_track" | "no_progress" | null,
 * "rationale"?: string }`. `trigger: true` requires a valid reason; `trigger:
 * false` ignores `reason`. Anything else is a parse failure and the caller must
 * treat it as "do not trigger".
 */
export function parseMoaVerifierOutput(raw: string): MoaVerifierParseResult {
  const payload = typeof raw === "string" ? readJsonPayload(raw) : null;
  if (payload === null) return { ok: false, reason: "invalid_json" };
  const value = payload.value;
  if (!isRecord(value)) return { ok: false, reason: "invalid_shape" };
  const trigger = value.trigger;
  if (typeof trigger !== "boolean") return { ok: false, reason: "invalid_shape" };
  const rationale = readRationale(value.rationale);
  if (!trigger) {
    return rationale === undefined
      ? { ok: true, trigger: false }
      : { ok: true, trigger: false, rationale };
  }
  const reason = typeof value.reason === "string" ? value.reason.trim() : "";
  if (!isMoaVerifierReason(reason)) return { ok: false, reason: "invalid_shape" };
  return rationale === undefined
    ? { ok: true, trigger: true, reason }
    : { ok: true, trigger: true, reason, rationale };
}

// ---------------------------------------------------------------------------
// The periodic verifier
// ---------------------------------------------------------------------------

/** Request of one `maybeCheck` call at a request boundary. */
export type MoaVerifierCheckRequest = MoaVerifierInput & {
  /** Request-boundary round (1-based, monotonic per session). */
  round: number;
  /** Cancels the check; an aborted check never triggers a consultation. */
  signal?: AbortSignal;
};

export type MoaVerifierCallRequest = MoaVerifierCallInput & {
  round: number;
  signal?: AbortSignal;
};

/**
 * Injected decision call. Returning a plain string or a `MoaCallOutcome`
 * (`callMoaDecision` in production) are both accepted; a non-ok outcome is
 * treated as a call failure (skip this check), `aborted` as an abort.
 * Throwing is also treated as a call failure.
 */
export type MoaVerifierDecisionCall = (
  request: MoaVerifierCallRequest,
) => Promise<string | MoaCallOutcome>;

export type MoaVerifierResult =
  | { status: "not_due"; round: number; shouldTrigger: false; consecutiveFailures: number }
  | { status: "duplicate_round"; round: number; shouldTrigger: false; consecutiveFailures: number }
  | { status: "aborted"; round: number; shouldTrigger: false; consecutiveFailures: number }
  | {
      status: "call_failed";
      round: number;
      shouldTrigger: false;
      consecutiveFailures: number;
      errorCode?: string;
      errorMessage?: string;
    }
  | {
      status: "parse_failed";
      round: number;
      shouldTrigger: false;
      consecutiveFailures: number;
      parseReason: MoaVerifierParseFailure;
    }
  | {
      status: "no_trigger";
      round: number;
      shouldTrigger: false;
      consecutiveFailures: number;
      rationale?: string;
    }
  | {
      status: "trigger";
      round: number;
      shouldTrigger: true;
      consecutiveFailures: number;
      reason: MoaVerifierReason;
      rationale?: string;
    };

export type MoaVerifierOptions = {
  /** Decision-model short call; production passes `callMoaDecision` wrapped. */
  decide: MoaVerifierDecisionCall;
  /** Checks run at every `interval`-th request-boundary round; defaults to 10. */
  interval?: number;
  /** Observability hook for call/parse failures; never carries prompt text. */
  onWarn?: (message: string, details?: Record<string, unknown>) => void;
};

export type MoaVerifier = {
  /** Effective check interval in request-boundary rounds. */
  readonly interval: number;
  /** Last round that started a decision call; `null` before the first check. */
  readonly lastCheckedRound: number | null;
  /**
   * Consecutive parse failures. A failed decision call is skipped and does NOT
   * count here; a successful parse (triggered or not) resets the counter.
   */
  readonly consecutiveFailures: number;
  /**
   * Run the periodic check for `round`. Returns without calling the model when
   * the round is not on a check boundary or was already checked.
   */
  maybeCheck(request: MoaVerifierCheckRequest): Promise<MoaVerifierResult>;
};

type CallText =
  | { kind: "text"; text: string }
  | { kind: "failed"; errorCode?: string; errorMessage?: string }
  | { kind: "aborted" };

function readCallResult(result: string | MoaCallOutcome): CallText | null {
  if (typeof result === "string") return { kind: "text", text: result };
  if (result === null || typeof result !== "object" || typeof result.status !== "string") {
    return null;
  }
  if (result.status === "ok") {
    return { kind: "text", text: typeof result.text === "string" ? result.text : "" };
  }
  if (result.status === "aborted") return { kind: "aborted" };
  return { kind: "failed", errorCode: result.errorCode, errorMessage: result.errorMessage };
}

function readErrorCode(error: unknown): string | undefined {
  if (error === null || typeof error !== "object") return undefined;
  const record = error as Record<string, unknown>;
  if (typeof record.errorCode === "string" && record.errorCode.length > 0) return record.errorCode;
  if (typeof record.code === "string" && record.code.length > 0) return record.code;
  return undefined;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function abortError(): Error {
  return Object.assign(new Error("MoA verifier check aborted"), {
    name: "AbortError",
    errorCode: "TURN_ABORTED",
  });
}

/** Resolve with `operation`, or reject with an abort error as soon as `signal` aborts. */
function raceWithAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    operation.catch(() => undefined);
    return Promise.reject(abortError());
  }
  return new Promise<T>((resolve, reject) => {
    const handleAbort = () => {
      signal.removeEventListener("abort", handleAbort);
      operation.catch(() => undefined);
      reject(abortError());
    };
    signal.addEventListener("abort", handleAbort, { once: true });
    operation.then(
      (value) => {
        signal.removeEventListener("abort", handleAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", handleAbort);
        reject(error);
      },
    );
  });
}

/**
 * Create the session-scoped periodic verifier. State is only the last checked
 * round (same-round dedup) and the consecutive parse-failure counter.
 */
export function createMoaVerifier(options: MoaVerifierOptions): MoaVerifier {
  const interval = normalizeMoaVerifierInterval(options.interval);
  const warn = options.onWarn ?? (() => {});
  let lastCheckedRound: number | null = null;
  let consecutiveFailures = 0;

  const maybeCheck = async (
    request: MoaVerifierCheckRequest,
  ): Promise<MoaVerifierResult> => {
    const { round, signal } = request;
    if (!isMoaVerifierDue(round, interval)) {
      return { status: "not_due", round, shouldTrigger: false, consecutiveFailures };
    }
    if (lastCheckedRound === round) {
      return { status: "duplicate_round", round, shouldTrigger: false, consecutiveFailures };
    }
    if (signal?.aborted) {
      return { status: "aborted", round, shouldTrigger: false, consecutiveFailures };
    }
    // Claim the round before awaiting so a concurrent call for the same round
    // dedups, and so a failed check is not retried inside the same round.
    lastCheckedRound = round;

    const callInput = buildMoaVerifierPrompt(request);
    let raw: string | MoaCallOutcome;
    try {
      const pending = options.decide({
        ...callInput,
        round,
        ...(signal ? { signal } : {}),
      });
      raw = signal ? await raceWithAbort(pending, signal) : await pending;
    } catch (error) {
      if (signal?.aborted || isMoaAbortError(error)) {
        return { status: "aborted", round, shouldTrigger: false, consecutiveFailures };
      }
      const errorCode = readErrorCode(error);
      const errorMessage = truncate(describeError(error), MOA_VERIFIER_ITEM_MAX_CHARS);
      // A failed check is skipped: no trigger, and no consecutive-failure count.
      warn("moa.verifier.call_failed", {
        round,
        ...(errorCode ? { errorCode } : {}),
        error: errorMessage,
      });
      return {
        status: "call_failed",
        round,
        shouldTrigger: false,
        consecutiveFailures,
        ...(errorCode ? { errorCode } : {}),
        errorMessage,
      };
    }

    if (signal?.aborted) {
      return { status: "aborted", round, shouldTrigger: false, consecutiveFailures };
    }

    const callResult = readCallResult(raw);
    if (callResult === null) {
      warn("moa.verifier.call_failed", { round, error: "unexpected decision call result" });
      return {
        status: "call_failed",
        round,
        shouldTrigger: false,
        consecutiveFailures,
        errorMessage: "Verifier decision call returned an unexpected value.",
      };
    }
    if (callResult.kind === "aborted") {
      return { status: "aborted", round, shouldTrigger: false, consecutiveFailures };
    }
    if (callResult.kind === "failed") {
      warn("moa.verifier.call_failed", {
        round,
        ...(callResult.errorCode ? { errorCode: callResult.errorCode } : {}),
        ...(callResult.errorMessage ? { error: callResult.errorMessage } : {}),
      });
      return {
        status: "call_failed",
        round,
        shouldTrigger: false,
        consecutiveFailures,
        ...(callResult.errorCode ? { errorCode: callResult.errorCode } : {}),
        ...(callResult.errorMessage ? { errorMessage: callResult.errorMessage } : {}),
      };
    }

    const parsed = parseMoaVerifierOutput(callResult.text);
    if (!parsed.ok) {
      consecutiveFailures += 1;
      warn("moa.verifier.parse_failed", { round, reason: parsed.reason });
      return {
        status: "parse_failed",
        round,
        shouldTrigger: false,
        consecutiveFailures,
        parseReason: parsed.reason,
      };
    }

    consecutiveFailures = 0;
    if (!parsed.trigger) {
      return {
        status: "no_trigger",
        round,
        shouldTrigger: false,
        consecutiveFailures,
        ...(parsed.rationale ? { rationale: parsed.rationale } : {}),
      };
    }
    return {
      status: "trigger",
      round,
      shouldTrigger: true,
      consecutiveFailures,
      reason: parsed.reason,
      ...(parsed.rationale ? { rationale: parsed.rationale } : {}),
    };
  };

  return {
    get interval() {
      return interval;
    },
    get lastCheckedRound() {
      return lastCheckedRound;
    },
    get consecutiveFailures() {
      return consecutiveFailures;
    },
    maybeCheck,
  };
}
