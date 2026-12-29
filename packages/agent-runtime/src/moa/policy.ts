/**
 * Active consultation-policy reader for MoA (REQ-20261217-pi-moa-mode, design
 * 6.1 / 6.3 / 6.4).
 *
 * Read-only. The policy store (SQLite revisions, publish, rollback) is owned by
 * host-core; this module only asks for the active revision through an injected
 * reader (`moa_policy_get` in production), caches the parsed result per
 * revision, and falls back to a built-in default policy when none is published.
 * It performs no I/O of its own.
 */
import { createHash } from "node:crypto";
import type { MoaPolicySnapshot } from "@pi-desktop/shared";
import { readMoaErrorCode } from "./retry.js";

/** Logical key of the consultation policy (design 6.4 `moa.policy.policyKey`). */
export const MOA_POLICY_KEY = "consult-reference-models";

const TRIGGER_CRITERIA_HEADING = "Trigger criteria";
const SCORING_PROMPT_HEADING = "Scoring prompt";

/** Built-in trigger criteria, used when no policy (or no such section) exists. */
export const DEFAULT_MOA_TRIGGER_CRITERIA = [
  "Consult the reference models only when one of these holds:",
  "- decision_choice: several viable approaches exist and the choice is costly to reverse.",
  "- evidence_conflict: tool results or sources contradict each other.",
  "- uncertainty: the next step depends on a fact or behavior you cannot verify.",
  "- off_track: recent actions drifted away from the user's goal.",
  "- no_progress: repeated attempts produced no new evidence or change.",
  "Do not consult for routine edits, simple lookups, or steps with an obvious next action.",
].join("\n");

/** Built-in decision-model scoring prompt, used when no policy exists. */
export const DEFAULT_MOA_SCORING_PROMPT = [
  "You score candidate proposals from reference models for the task below.",
  "For each candidate give two scores in [0, 1]:",
  "- executionScore: how likely the proposal can be carried out and adopted as written.",
  "- proposalScore: how sound, specific, and relevant the proposal is to the goal.",
  "Penalize proposals that ignore the goal, repeat failed attempts, or lack concrete steps.",
  "Agreement across candidates is supporting signal, not independent proof; disagreement is a reason to inspect the evidence, not to vote.",
].join("\n");

/** Built-in policy document (SKILL.md-style sections). */
export const DEFAULT_MOA_POLICY_CONTENT = [
  `## ${TRIGGER_CRITERIA_HEADING}`,
  "",
  DEFAULT_MOA_TRIGGER_CRITERIA,
  "",
  `## ${SCORING_PROMPT_HEADING}`,
  "",
  DEFAULT_MOA_SCORING_PROMPT,
  "",
].join("\n");

/** Where the effective policy came from. */
export type MoaPolicySource = "active" | "default";

/** The policy a consultation runs under. */
export type MoaActivePolicy = {
  source: MoaPolicySource;
  /** Active revision; `null` for the built-in default (telemetry `policyRevision`). */
  revision: number | null;
  contentHash: string;
  /** Full policy document. */
  content: string;
  /** Trigger criteria text (section of `content`, default text if absent). */
  triggerCriteria: string;
  /** Decision-model scoring prompt (section of `content`, default text if absent). */
  scoringPrompt: string;
  /** Switch-to-active time, unix ms; `null` for the default. */
  publishedAt: number | null;
};

/**
 * Reads the active policy. Returns `null` (or throws an error whose `code` is
 * `NOT_FOUND`) when none is published. Any other failure is treated as a
 * transient read error.
 */
export type MoaPolicyReader = (request: {
  policyKey: string;
}) => Promise<MoaPolicySnapshot | null>;

export type MoaPolicyProviderOptions = {
  read: MoaPolicyReader;
  /** Defaults to `MOA_POLICY_KEY`. */
  policyKey?: string;
  /** Receives read/validation problems; never carries policy content. */
  onWarn?: (message: string, details?: Record<string, unknown>) => void;
};

export type MoaPolicyProvider = {
  /**
   * Returns the effective policy. Asks the reader on every call, so a publish
   * or rollback is seen immediately; the parsed result is reused while the
   * revision and hash are unchanged. Never rejects: a failing reader yields the
   * last known policy, or the default when there is none.
   */
  get(): Promise<MoaActivePolicy>;
  /** Drops the cached policy so the next `get()` re-parses. */
  invalidate(): void;
};

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Splits a policy document into `## ` sections keyed by lowercase heading. */
function parseSections(content: string): Map<string, string> {
  const sections = new Map<string, string>();
  let heading: string | null = null;
  let lines: string[] = [];
  const flush = () => {
    if (heading === null) return;
    const body = lines.join("\n").trim();
    if (body && !sections.has(heading)) sections.set(heading, body);
  };
  for (const line of content.split(/\r?\n/)) {
    const match = /^##\s+(.+?)\s*$/.exec(line);
    if (match) {
      flush();
      heading = match[1]!.toLowerCase();
      lines = [];
    } else if (heading !== null) {
      lines.push(line);
    }
  }
  flush();
  return sections;
}

function buildPolicy(
  source: MoaPolicySource,
  snapshot: Pick<MoaPolicySnapshot, "revision" | "contentHash" | "content" | "publishedAt">,
): MoaActivePolicy {
  const sections = parseSections(snapshot.content);
  return Object.freeze({
    source,
    revision: source === "active" ? snapshot.revision : null,
    contentHash: snapshot.contentHash,
    content: snapshot.content,
    triggerCriteria:
      sections.get(TRIGGER_CRITERIA_HEADING.toLowerCase()) ?? DEFAULT_MOA_TRIGGER_CRITERIA,
    scoringPrompt: sections.get(SCORING_PROMPT_HEADING.toLowerCase()) ?? DEFAULT_MOA_SCORING_PROMPT,
    publishedAt: snapshot.publishedAt,
  });
}

/** The built-in policy used when no active revision exists. */
export const DEFAULT_MOA_POLICY: MoaActivePolicy = buildPolicy("default", {
  revision: 0,
  contentHash: sha256(DEFAULT_MOA_POLICY_CONTENT),
  content: DEFAULT_MOA_POLICY_CONTENT,
  publishedAt: null,
});

function isNotFound(error: unknown): boolean {
  // Host RPC errors carry a numeric `code` (1007) plus the stable string code
  // in `errorCode` / `data.errorCode`; plain mocks use `code: "NOT_FOUND"`.
  return readMoaErrorCode(error) === "NOT_FOUND";
}

function isValidSnapshot(value: unknown): value is MoaPolicySnapshot {
  if (typeof value !== "object" || value === null) return false;
  const snapshot = value as Partial<MoaPolicySnapshot>;
  return (
    typeof snapshot.revision === "number" &&
    Number.isInteger(snapshot.revision) &&
    snapshot.revision > 0 &&
    typeof snapshot.contentHash === "string" &&
    snapshot.contentHash.length > 0 &&
    typeof snapshot.content === "string" &&
    snapshot.content.trim().length > 0
  );
}

export function createMoaPolicyProvider(options: MoaPolicyProviderOptions): MoaPolicyProvider {
  const policyKey = options.policyKey ?? MOA_POLICY_KEY;
  const warn = options.onWarn ?? (() => {});
  let cached: MoaActivePolicy | null = null;
  let inflight: Promise<MoaActivePolicy> | null = null;

  const fallback = (): MoaActivePolicy => cached ?? DEFAULT_MOA_POLICY;

  const load = async (): Promise<MoaActivePolicy> => {
    let snapshot: MoaPolicySnapshot | null;
    try {
      snapshot = await options.read({ policyKey });
    } catch (error) {
      if (isNotFound(error)) {
        snapshot = null;
      } else {
        warn("moa.policy.read_failed", {
          policyKey,
          error: error instanceof Error ? error.message : String(error),
        });
        return fallback();
      }
    }
    if (snapshot === null) {
      cached = null;
      return DEFAULT_MOA_POLICY;
    }
    if (!isValidSnapshot(snapshot)) {
      warn("moa.policy.invalid_snapshot", { policyKey });
      return fallback();
    }
    if (
      cached !== null &&
      cached.revision === snapshot.revision &&
      cached.contentHash === snapshot.contentHash
    ) {
      return cached;
    }
    cached = buildPolicy("active", snapshot);
    return cached;
  };

  return {
    get() {
      // Concurrent callers share one read.
      inflight ??= load().finally(() => {
        inflight = null;
      });
      return inflight;
    },
    invalidate() {
      cached = null;
    },
  };
}
