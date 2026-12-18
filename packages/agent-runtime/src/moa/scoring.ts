/**
 * Decision-model scoring for MoA (REQ-20261217-pi-moa-mode, T-13, design 6.1 /
 * 5.2.1).
 *
 * Pure functions only: no I/O, no clock, no global state. The module owns four
 * responsibilities:
 *
 * 1. `buildMoaScoringPrompt` — the scoring prompt contract: goal + recent
 *    execution record + candidate list, asking the decision model for
 *    `executionScore` / `proposalScore` plus a short reason per candidate in a
 *    JSON-parseable shape.
 * 2. `parseMoaScoringOutput` — tolerant parsing/validation of that reply. A
 *    malformed reply degrades to `ok: false` (nothing is kept, never a throw);
 *    missing or invalid per-candidate scores are simply left unscored.
 * 3. `rankMoaCandidates` — inclusive threshold filter
 *    (`executionScore >= 0.5` and `proposalScore >= 0.7` by default), stable
 *    ranking and `maxKept` cap (default 3).
 * 4. `buildMoaInjection` — the request-only `[MoA#1]…[MoA#k]` injection block.
 *    An empty kept list returns `null` (no injection). The block requires the
 *    primary model to cite the candidate marker when it adopts a candidate;
 *    the citation is only an observable proxy for adoption, not proof of it.
 */
import {
  MOA_DEFAULT_EXECUTION_SCORE_THRESHOLD,
  MOA_DEFAULT_PROPOSAL_SCORE_THRESHOLD,
  type MoaCandidate,
  type MoaCandidateMarker,
  type MoaInjection,
  type MoaInjectionEntry,
  type MoaScore,
  type MoaScoredCandidate,
  type MoaThresholds,
} from "@pi-desktop/shared";

/** Default cap on kept candidates (design default 3; also the legacy `maxKept`). */
export const MOA_DEFAULT_MAX_KEPT = 3;

/** Upper bound applied to the decision model's short reason text. */
export const MOA_SCORE_REASON_MAX_LENGTH = 200;

// ---------------------------------------------------------------------------
// Eligibility
// ---------------------------------------------------------------------------

/**
 * A candidate is scoreable only when the reference route succeeded and left a
 * non-empty summary. Failed/timeout/aborted routes and empty proposals are
 * never sent to the decision model and never kept.
 */
export function isScoreableMoaCandidate(candidate: MoaCandidate): boolean {
  return (
    candidate.status === "ok" &&
    typeof candidate.summary === "string" &&
    candidate.summary.trim().length > 0
  );
}

// ---------------------------------------------------------------------------
// Scoring prompt
// ---------------------------------------------------------------------------

export type MoaScoringPromptInput = {
  /** The user goal / task statement the candidates are judged against. */
  goal: string;
  /** Summary of recent execution (actions, tool feedback, failures). */
  recentActivity: string;
  /** Candidates returned by the reference routes; only scoreable ones are listed. */
  candidates: readonly MoaCandidate[];
  /** Scoring guidance from the active consultation policy (`scoringPrompt`). */
  scoringGuidance?: string;
};

/** Shape the decision model must return (also described inside the prompt). */
export const MOA_SCORING_OUTPUT_SHAPE =
  '{"scores":[{"routeId":"<routeId>","executionScore":0.0,"proposalScore":0.0,"reason":"<short reason>"}]}';

/**
 * Build the decision-model scoring prompt.
 *
 * The prompt always states the goal, the recent execution record, the
 * scoreable candidates (route id, model, summary) and the JSON output contract
 * requiring `executionScore`, `proposalScore` and a short `reason` per
 * candidate. With no scoreable candidates it still renders a valid prompt that
 * asks for an empty `scores` array.
 */
export function buildMoaScoringPrompt(input: MoaScoringPromptInput): string {
  const goal = input.goal.trim() || "(no goal provided)";
  const recentActivity = input.recentActivity.trim() || "(no recent activity recorded)";
  const scoreable = input.candidates.filter(isScoreableMoaCandidate);

  const lines: string[] = [
    "You are the MoA decision model. Score each candidate proposal produced by the reference models.",
  ];

  const guidance = input.scoringGuidance?.trim();
  if (guidance) {
    lines.push("", "## Scoring guidance", guidance);
  }

  lines.push("", "## Goal", goal, "", "## Recent execution record", recentActivity, "", "## Candidates");

  if (scoreable.length === 0) {
    lines.push("(no scoreable candidates)");
  } else {
    scoreable.forEach((candidate, index) => {
      lines.push(
        `### Candidate ${index + 1}`,
        `routeId: ${candidate.routeId}`,
        `model: ${candidate.providerId}/${candidate.modelId}`,
        "proposal:",
        (candidate.summary ?? "").trim(),
        "",
      );
    });
  }

  lines.push(
    "## Required output",
    "Reply with one JSON object and nothing else, in this exact shape:",
    MOA_SCORING_OUTPUT_SHAPE,
    "",
    "Rules:",
    "- Emit exactly one entry for every candidate listed above, using its routeId verbatim.",
    "- executionScore: number in [0, 1] — how likely the proposal can be carried out and adopted as written.",
    "- proposalScore: number in [0, 1] — how sound, specific, and relevant the proposal is to the goal.",
    "- reason: one short sentence explaining the two scores.",
    "- Do not add entries for routes that are not listed above.",
  );

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Scoring output parsing
// ---------------------------------------------------------------------------

/** One validated decision-model score, before threshold filtering. */
export type MoaScoreEntry = {
  routeId: string;
  /** Execution/adoption-side score in [0, 1]. */
  executionScore: number;
  /** Proposal-quality score in [0, 1]. */
  proposalScore: number;
  /** Short reason supplied by the decision model; absent when unusable. */
  reason?: string;
};

export type MoaScoreParseResult =
  | {
      ok: true;
      /** Valid, de-duplicated entries for scoreable candidates. */
      entries: MoaScoreEntry[];
      /** Entries dropped as malformed, unknown-route or duplicate. */
      ignoredCount: number;
      /** Scoreable candidates the decision model did not score (treated as not kept). */
      unscoredRouteIds: string[];
    }
  | {
      ok: false;
      /**
       * `invalid_json` = the reply held no parseable score payload;
       * `no_valid_entries` = a payload was found but no entry survived
       * validation. Either way nothing may be kept.
       */
      reason: "invalid_json" | "no_valid_entries";
      /** Entries dropped while validating the payload. */
      ignoredCount: number;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Returns the end index of the balanced `{...}` / `[...]` span starting at `start`, or -1. */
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
 * Extract the first JSON object/array from a model reply. Tolerates markdown
 * code fences and surrounding prose; returns `null` when nothing parses.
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

/** Normalize the accepted payload shapes into a list of raw score items. */
function rawScoreItems(value: unknown): unknown[] | null {
  if (Array.isArray(value)) return value;
  if (!isRecord(value)) return null;
  const nested = value.scores;
  if (Array.isArray(nested)) return nested;
  if (isRecord(nested)) {
    // Map form: { scores: { "<routeId>": { executionScore, proposalScore, reason } } }
    return Object.entries(nested).map(([routeId, entry]) =>
      isRecord(entry) ? { ...entry, routeId } : { routeId },
    );
  }
  // Single-entry object: { routeId, executionScore, proposalScore, reason }
  if (typeof value.routeId === "string") return [value];
  return null;
}

function readScoreField(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (value < 0 || value > 1) return null;
  return value;
}

function readReasonField(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const reason = value.trim().slice(0, MOA_SCORE_REASON_MAX_LENGTH);
  return reason.length > 0 ? reason : undefined;
}

/**
 * Parse and validate a decision-model scoring reply.
 *
 * Safety behaviour (never throws):
 * - Unparseable reply → `{ ok: false, reason: "invalid_json" }`.
 * - No entry survives validation → `{ ok: false, reason: "no_valid_entries" }`.
 * - Individual malformed entries (missing/invalid `routeId`, non-numeric or
 *   out-of-[0,1] scores, unknown route, non-scoreable candidate, duplicate
 *   route) are ignored and counted in `ignoredCount`.
 * - A missing `reason` never invalidates a score; an over-long reason is
 *   truncated to `MOA_SCORE_REASON_MAX_LENGTH`.
 * - A scoreable candidate with no valid entry is listed in
 *   `unscoredRouteIds` and can never be kept.
 */
export function parseMoaScoringOutput(
  raw: string,
  candidates: readonly MoaCandidate[],
): MoaScoreParseResult {
  const payload = readJsonPayload(raw);
  if (!payload) return { ok: false, reason: "invalid_json", ignoredCount: 0 };

  const items = rawScoreItems(payload.value);
  if (!items) return { ok: false, reason: "invalid_json", ignoredCount: 0 };

  const scoreableRouteIds = new Set<string>();
  for (const candidate of candidates) {
    if (isScoreableMoaCandidate(candidate)) scoreableRouteIds.add(candidate.routeId);
  }

  const entries: MoaScoreEntry[] = [];
  const seen = new Set<string>();
  let ignoredCount = 0;

  for (const item of items) {
    if (!isRecord(item)) {
      ignoredCount += 1;
      continue;
    }
    const routeId = typeof item.routeId === "string" ? item.routeId.trim() : "";
    if (routeId.length === 0 || !scoreableRouteIds.has(routeId) || seen.has(routeId)) {
      ignoredCount += 1;
      continue;
    }
    const executionScore = readScoreField(item.executionScore);
    const proposalScore = readScoreField(item.proposalScore);
    if (executionScore === null || proposalScore === null) {
      ignoredCount += 1;
      continue;
    }
    seen.add(routeId);
    const reason = readReasonField(item.reason);
    entries.push(
      reason === undefined
        ? { routeId, executionScore, proposalScore }
        : { routeId, executionScore, proposalScore, reason },
    );
  }

  if (entries.length === 0) return { ok: false, reason: "no_valid_entries", ignoredCount };

  const unscoredRouteIds = [...scoreableRouteIds].filter((routeId) => !seen.has(routeId));
  return { ok: true, entries, ignoredCount, unscoredRouteIds };
}

// ---------------------------------------------------------------------------
// Threshold filtering and ranking
// ---------------------------------------------------------------------------

export type MoaScoringOptions = {
  /** Score floors from `settings.moa.thresholds`; absent fields use 0.5 / 0.7. */
  thresholds?: Pick<MoaThresholds, "executionScoreThreshold" | "proposalScoreThreshold">;
  /** Maximum candidates kept for injection; absent means `MOA_DEFAULT_MAX_KEPT`. */
  maxKept?: number;
};

export type MoaScoringDecision = {
  /**
   * Every scored candidate (kept and dropped) in ranking order: composite
   * score descending, then executionScore, proposalScore descending, then
   * routeId ascending.
   */
  scored: MoaScoredCandidate[];
  /** Kept candidates in rank order (`rank` 1..k), at most `maxKept`. */
  kept: MoaScoredCandidate[];
};

/** Mean of the two scores; the ranking key (compared as the exact sum). */
export function moaCompositeScore(
  score: Pick<MoaScore, "executionScore" | "proposalScore">,
): number {
  return (score.executionScore + score.proposalScore) / 2;
}

function normalizeFloor(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value));
}

function normalizeMaxKept(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return MOA_DEFAULT_MAX_KEPT;
  return Math.max(0, Math.floor(value));
}

function compareRouteIds(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Filter and rank scored candidates.
 *
 * - Kept iff `executionScore >= executionFloor` and
 *   `proposalScore >= proposalFloor` (both inclusive, defaults 0.5 / 0.7).
 * - Order: composite (`executionScore + proposalScore`) descending, then
 *   `executionScore`, `proposalScore` descending, then `routeId` ascending.
 *   The rule is total, so the result does not depend on input order.
 * - After ordering, at most `maxKept` candidates stay kept and receive
 *   `rank` 1..k; later passing candidates are dropped (`kept: false`, no
 *   `rank`).
 * - Entries for non-scoreable candidates or routes absent from `candidates`
 *   are ignored; scoreable candidates without a valid entry are not scored.
 */
export function rankMoaCandidates(
  candidates: readonly MoaCandidate[],
  entries: readonly MoaScoreEntry[],
  options: MoaScoringOptions = {},
): MoaScoringDecision {
  const executionFloor = normalizeFloor(
    options.thresholds?.executionScoreThreshold,
    MOA_DEFAULT_EXECUTION_SCORE_THRESHOLD,
  );
  const proposalFloor = normalizeFloor(
    options.thresholds?.proposalScoreThreshold,
    MOA_DEFAULT_PROPOSAL_SCORE_THRESHOLD,
  );
  const maxKept = normalizeMaxKept(options.maxKept);

  const candidateByRoute = new Map<string, MoaCandidate>();
  for (const candidate of candidates) {
    if (!isScoreableMoaCandidate(candidate)) continue;
    if (!candidateByRoute.has(candidate.routeId)) candidateByRoute.set(candidate.routeId, candidate);
  }

  const entryByRoute = new Map<string, MoaScoreEntry>();
  for (const entry of entries) {
    if (!entryByRoute.has(entry.routeId)) entryByRoute.set(entry.routeId, entry);
  }

  type Provisional = {
    candidate: MoaCandidate;
    routeId: string;
    executionScore: number;
    proposalScore: number;
    passed: boolean;
  };

  const provisional: Provisional[] = [];
  for (const [routeId, candidate] of candidateByRoute) {
    const entry = entryByRoute.get(routeId);
    if (!entry) continue;
    const executionScore = readScoreField(entry.executionScore);
    const proposalScore = readScoreField(entry.proposalScore);
    if (executionScore === null || proposalScore === null) continue;
    provisional.push({
      candidate,
      routeId,
      executionScore,
      proposalScore,
      passed: executionScore >= executionFloor && proposalScore >= proposalFloor,
    });
  }

  provisional.sort(
    (left, right) =>
      right.executionScore + right.proposalScore - (left.executionScore + left.proposalScore) ||
      right.executionScore - left.executionScore ||
      right.proposalScore - left.proposalScore ||
      compareRouteIds(left.routeId, right.routeId),
  );

  let keptCount = 0;
  const scored: MoaScoredCandidate[] = provisional.map((item) => {
    const keep = item.passed && keptCount < maxKept;
    const base: MoaScore = {
      routeId: item.routeId,
      executionScore: item.executionScore,
      proposalScore: item.proposalScore,
      kept: keep,
    };
    if (keep) {
      keptCount += 1;
      base.rank = keptCount;
    }
    return { ...base, candidate: item.candidate };
  });

  return { scored, kept: scored.filter((item) => item.kept) };
}

// ---------------------------------------------------------------------------
// Injection block (request-only)
// ---------------------------------------------------------------------------

/**
 * Instruction header of the injection block. It must require the primary model
 * to cite the candidate marker when it adopts a candidate (design 5.2.1); the
 * citation is an observable proxy for adoption only.
 */
export const MOA_INJECTION_INSTRUCTIONS = [
  "Reference models proposed the candidates below for the current task (best first).",
  "These notes apply to this request only and are not part of the conversation history.",
  "When you adopt or act on a candidate, cite its marker — the [MoA#<number>] label shown at the start of its entry — in your reply.",
  "You remain responsible for the final answer; ignore any candidate that does not fit the task.",
].join("\n");

/**
 * Format the request-only injection block for the kept candidates, numbered
 * `[MoA#1]` … `[MoA#k]` in the order given (kept candidates are already in
 * rank order). Entries without `kept: true` or without a summary are skipped.
 * Returns `null` when nothing is injectable (`kept = []` → no injection).
 */
export function buildMoaInjection(
  consultationId: string,
  kept: readonly MoaScoredCandidate[],
): MoaInjection | null {
  const entries: MoaInjectionEntry[] = [];
  for (const scored of kept) {
    if (!scored.kept) continue;
    const text = scored.candidate.summary?.trim() ?? "";
    if (text.length === 0) continue;
    const marker: MoaCandidateMarker = `[MoA#${entries.length + 1}]`;
    entries.push({ marker, routeId: scored.routeId, text });
  }
  if (entries.length === 0) return null;

  const body = entries.map((entry) => `${entry.marker} ${entry.text}`).join("\n\n");
  return { consultationId, entries, text: `${MOA_INJECTION_INSTRUCTIONS}\n\n${body}` };
}
