/** Shared public types grouped by the owning application domain. */
/**
 * MoA (Mixture of Agents) contracts for the `strategy` mode
 * (REQ-20261217-pi-moa-mode, design 6.3 / 5.2).
 *
 * This module carries contract types and contract-level defaults only. Runtime
 * orchestration, provider transports and JSONL writers live in
 * `@pi-desktop/agent-runtime`; persistence and SQLite live in host-core.
 */
import type { ThinkingLevel } from "./models.js";

// ---------------------------------------------------------------------------
// Model-group configuration (`settings.moa`)
// ---------------------------------------------------------------------------

/**
 * A route's job inside its model group. It is derived, never persisted: the
 * first enabled route of a group is the primary (aggregator) model, every other
 * enabled route is a reference model.
 */
export const MOA_ROUTE_ROLES = ["primary", "reference"] as const;
export type MoaRouteRole = (typeof MOA_ROUTE_ROLES)[number];

/** One model member of a model group. */
export type MoaRoute = {
  /** Unique inside its group; a duplicate id fails validation. */
  id: string;
  providerId: string;
  modelId: string;
  /**
   * Reasoning effort for this route's call. Absent means `off` (ADR 0350); the
   * resolver clamps it to the model's thinking ladder.
   */
  thinkingLevel?: ThinkingLevel;
  /** `false` excludes the route from resolution; absent means enabled. */
  enabled?: boolean;
};

/** A named set of routes: one primary model plus zero or more reference models. */
export type MoaModelGroup = {
  id: string;
  name: string;
  /** Filtered by `enabled`, then the first remaining route is the primary. */
  routes: MoaRoute[];
  /** `false` keeps the group as a stored draft that sessions cannot select. */
  enabled?: boolean;
  description?: string;
};

/**
 * `follow-primary` (the default) still issues an independent decision call
 * against the primary model; it never means "skip the decision step".
 */
export const MOA_DECISION_MODEL_MODES = ["follow-primary", "explicit"] as const;
export type MoaDecisionModelMode = (typeof MOA_DECISION_MODEL_MODES)[number];

/**
 * The model that scores candidates and runs periodic verifier checks.
 * `providerId` / `modelId` are only meaningful for `mode: "explicit"`; an
 * incomplete explicit binding is a validation failure.
 */
export type MoaDecisionModel = {
  mode: MoaDecisionModelMode;
  providerId?: string;
  modelId?: string;
  thinkingLevel?: ThinkingLevel;
};

/** Candidate filtering thresholds; boundary values are inclusive (`>=`). */
export type MoaThresholds = {
  /** Execution/adoption score floor; absent means 0.5. */
  executionScoreThreshold?: number;
  /** Proposal score floor; absent means 0.7. */
  proposalScoreThreshold?: number;
  /** Keep truncated reference summaries in telemetry; absent means true. */
  persistReferenceProposals?: boolean;
};

/** Periodic verifier check cadence, counted in request-boundary rounds. */
export type MoaVerifierConfig = {
  /** Every N rounds the decision model runs a check; absent means 10. */
  interval?: number;
};

/**
 * Reference/decision call limits. These mirror code constants that are not
 * runtime-tunable by design (design 6.4); the field exists so a launch resolver
 * can pass the effective values down to the runtime unchanged.
 */
export type MoaReferenceLimits = {
  /** Total per-call budget; absent means the runtime constant (600000). */
  totalTimeoutMs?: number;
  /** First-output budget; absent means the runtime constant (300000). */
  firstOutputTimeoutMs?: number;
  /** Stream idle watchdog; absent means the runtime constant (60000). */
  idleTimeoutMs?: number;
  /** Per-call output token cap; absent means the runtime constant (64000). */
  maxTokens?: number;
  /** Transient-error retry ceiling; absent means the runtime constant (3). */
  transientMaxAttempts?: number;
};

/** One-time record of migrating the legacy `strategyReference` setting. */
export type MoaLegacyMigration = {
  /** The setting the group was migrated from. */
  from: "strategyReference";
  /** Migration time, unix ms. */
  migratedAt: number;
  /** The group id the migration wrote. */
  groupId?: string;
};

/**
 * Root MoA configuration persisted at `settings.moa`.
 *
 * `revision` is the optimistic-lock counter: only `moa_config_update` may write
 * this blob, and a successful write increments it by one. The generic
 * `settings.set` path strips the `moa` key instead of writing it.
 */
export type MoaConfig = {
  modelGroups: MoaModelGroup[];
  /** Group used when a session has no override; absent means none. */
  defaultGroupId?: string | null;
  /** Absent means `{ mode: "follow-primary" }`. */
  decisionModel?: MoaDecisionModel;
  thresholds?: MoaThresholds;
  /**
   * Custom scoring guidance for the decision model. When non-empty it
   * overrides the active consultation policy's `scoringPrompt`; absent or
   * blank keeps using the policy (built-in default when no policy exists).
   */
  scoringGuidance?: string;
  verifier?: MoaVerifierConfig;
  referenceLimits?: MoaReferenceLimits;
  legacyMigration?: MoaLegacyMigration | null;
  revision: number;
};

/** Defaults for the absent/partial `settings.moa.*` fields (design 6.4). */
export const MOA_DEFAULT_VERIFIER_INTERVAL = 10;
export const MOA_DEFAULT_EXECUTION_SCORE_THRESHOLD = 0.5;
export const MOA_DEFAULT_PROPOSAL_SCORE_THRESHOLD = 0.7;
export const MOA_DEFAULT_DECISION_MODEL: MoaDecisionModel = { mode: "follow-primary" };

/** Per-session model-group override; `groupId: null` follows the default. */
export type MoaSessionSelection = {
  sessionId: string;
  groupId: string | null;
};

// ---------------------------------------------------------------------------
// Consultation (one trigger -> candidates -> scoring -> injection -> adoption)
// ---------------------------------------------------------------------------

/**
 * `main_requested` = the primary model asked for a consultation, `verifier` =
 * the periodic check decided to consult, `missed_scan` = synthetic record for a
 * task that failed without ever consulting.
 */
export const MOA_TRIGGER_SOURCES = ["main_requested", "verifier", "missed_scan"] as const;
export type MoaTriggerSource = (typeof MOA_TRIGGER_SOURCES)[number];

export const MOA_TRIGGER_REASONS = [
  "decision_choice",
  "evidence_conflict",
  "uncertainty",
  "off_track",
  "no_progress",
] as const;
export type MoaTriggerReason = (typeof MOA_TRIGGER_REASONS)[number];

/** Why a consultation started. */
export type MoaConsultationTrigger = {
  source: MoaTriggerSource;
  reason: MoaTriggerReason;
};

/**
 * Consultation lifecycle. `skipped` and `aborted` never reach the primary
 * model's context; see `MoaSkipReason` for the cause.
 */
export const MOA_CONSULTATION_STATUSES = [
  "running",
  "injected",
  "skipped",
  "aborted",
] as const;
export type MoaConsultationStatus = (typeof MOA_CONSULTATION_STATUSES)[number];

/**
 * Why a consultation produced no injection. `failed_all_routes` = every
 * reference call failed, `decision_failed` = scoring failed, `aborted` = Stop
 * or session teardown, `budget` = call budget exhausted.
 */
export const MOA_SKIP_REASONS = ["failed_all_routes", "decision_failed", "aborted", "budget"] as const;
export type MoaSkipReason = (typeof MOA_SKIP_REASONS)[number];

/**
 * One consultation.
 *
 * `consultationId` is `<sessionId>:<round>:<seq>:<triggerSource>` where `round`
 * is the request-boundary round (`prepareNextTurn` count, 1-based) and `seq` is
 * the session-scoped monotonic consultation sequence. The id is the
 * deduplication key for retries, late results and experience writes.
 */
export type MoaConsultation = {
  consultationId: string;
  sessionId: string;
  /** Request-boundary round; 1-based, monotonic per session. */
  round: number;
  /** Consultation sequence; 1-based, monotonic per session. */
  seq: number;
  trigger: MoaConsultationTrigger;
  status: MoaConsultationStatus;
  /** Whether ranked candidates reached the primary model's next request. */
  injected: boolean;
  /** Model group used for this consultation. */
  groupId?: string;
  /** Skip cause when `status` is `skipped` or `aborted`. */
  skipReason?: MoaSkipReason;
  /** Active consultation-policy revision at trigger time. */
  policyRevision?: number | null;
  startedAt?: number;
  endedAt?: number;
};

/** Token usage reported by one MoA call. */
export type MoaTokenUsage = {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  /** True when the provider reported no usage; counts as unknown, not zero. */
  usageUnknown?: boolean;
};

export const MOA_CANDIDATE_STATUSES = ["ok", "failed", "timeout", "aborted"] as const;
export type MoaCandidateStatus = (typeof MOA_CANDIDATE_STATUSES)[number];

/** What one reference route returned for a consultation. */
export type MoaCandidate = {
  routeId: string;
  providerId: string;
  modelId: string;
  status: MoaCandidateStatus;
  /** Truncated, redacted proposal text; absent when not persisted or not ok. */
  summary?: string;
  /** Length of the proposal before truncation, for telemetry without text. */
  summaryLength?: number;
  usage?: MoaTokenUsage;
  latencyMs: number;
  /** Attempts made for this route, including the first try. */
  attempts: number;
  /** Error code when the route failed; never carries credentials. */
  errorCode?: string;
  errorMessage?: string;
};

/** Decision-model score for one candidate. */
export type MoaScore = {
  routeId: string;
  /** Execution/adoption-side score in [0, 1]. */
  executionScore: number;
  /** Proposal-quality score in [0, 1]. */
  proposalScore: number;
  /** True when both thresholds passed (`>=`). */
  kept: boolean;
  /** 1-based rank among kept candidates; absent for dropped candidates. */
  rank?: number;
};

/** A candidate together with its score. */
export type MoaScoredCandidate = MoaScore & {
  candidate: MoaCandidate;
};

/** Request-only reference marker: `[MoA#1]` … `[MoA#k]`. */
export type MoaCandidateMarker = `[MoA#${number}]`;

/**
 * One injected candidate block. Injection is request-only: it never enters the
 * transcript and is consumed by the next request exactly once.
 */
export type MoaInjectionEntry = {
  marker: MoaCandidateMarker;
  routeId: string;
  text: string;
};

/** The ranked candidate block handed to the primary model's next request. */
export type MoaInjection = {
  consultationId: string;
  entries: MoaInjectionEntry[];
  /** Rendered injection text; request-only, never persisted. */
  text: string;
};

// ---------------------------------------------------------------------------
// Experience facts (`moa_experience` table, design 5.2)
// ---------------------------------------------------------------------------

export const MOA_OUTCOMES = ["success", "failure", "abandoned", "unknown", "pending"] as const;
export type MoaOutcome = (typeof MOA_OUTCOMES)[number];

/** How good the moment of asking was (design 5.2.1). */
export const MOA_TIMING_CLASSES = [
  "too_early",
  "too_late",
  "missed",
  "duplicate",
  "normal",
] as const;
export type MoaTimingClass = (typeof MOA_TIMING_CLASSES)[number];

/**
 * One `moa_experience` row.
 *
 * Writes are two-staged: `moa_experience_record` inserts the first stage
 * (`adopted: null`, `outcome: "pending"`, `timingClass: null`) with
 * `INSERT OR IGNORE`, then `moa_experience_finalize` upserts the terminal
 * fields without overwriting already-written values.
 */
export type MoaExperienceRecord = {
  /** Auto-increment primary key; absent before insert. */
  id?: number;
  /** `<sessionId>:<round>:<seq>:<triggerSource>`; unique. */
  consultationId: string;
  sessionId: string;
  /** Task/stage identifier when known. */
  taskId?: string | null;
  /** Request-boundary round (`round`); stored as `turn_index`. */
  turnIndex: number;
  /** Session-scoped consultation sequence (`seq`). */
  consultationSeq: number;
  triggerSource: MoaTriggerSource;
  triggerReason: MoaTriggerReason;
  /** Candidates that returned successfully. */
  candidateCount: number;
  injected: boolean;
  /**
   * Whether the primary model referenced an injected marker. `null` = not
   * injected or not yet observed (the database stores 0/1/NULL).
   */
  adopted: boolean | null;
  outcome: MoaOutcome;
  /** `null` until the terminal scan classifies the timing. */
  timingClass: MoaTimingClass | null;
  tokensReference: number;
  tokensDecision: number;
  /** Estimated cost; `null` when no price table is available. */
  costUsd: number | null;
  latencyMs: number;
  /** Active consultation-policy revision at trigger time. */
  policyRevision: number | null;
  /** Creation time, unix ms. */
  createdAt: number;
  /** Terminal upsert time, unix ms; `null` while unconverged. */
  finalizedAt: number | null;
};

/** First-stage experience write (`moa_experience_record`). */
export type MoaExperienceRecordInput = {
  consultationId: string;
  sessionId: string;
  taskId?: string | null;
  round: number;
  seq: number;
  triggerSource: MoaTriggerSource;
  triggerReason: MoaTriggerReason;
  candidateCount: number;
  injected: boolean;
  tokensReference: number;
  tokensDecision: number;
  costUsd?: number | null;
  latencyMs: number;
  policyRevision?: number | null;
  createdAt?: number;
};

export type MoaExperienceRecordResult = {
  /** False when the row already existed (idempotent replay). */
  inserted: boolean;
};

/**
 * Terminal experience write (`moa_experience_finalize`). Only the provided
 * fields are updated; the first-stage fields are used when no first-stage row
 * exists (synthetic `missed` record).
 */
export type MoaExperienceFinalizeInput = {
  consultationId: string;
  adopted?: boolean | null;
  outcome?: MoaOutcome;
  timingClass?: MoaTimingClass | null;
  tokensReference?: number;
  tokensDecision?: number;
  costUsd?: number | null;
  /** Terminal upsert time, unix ms; defaults to the server clock. */
  finalizedAt?: number;
  // First-stage fields, required only for a synthetic insert.
  sessionId?: string;
  taskId?: string | null;
  round?: number;
  seq?: number;
  triggerSource?: MoaTriggerSource;
  triggerReason?: MoaTriggerReason;
  candidateCount?: number;
  injected?: boolean;
  latencyMs?: number;
  policyRevision?: number | null;
  createdAt?: number;
};

export type MoaExperienceFinalizeResult = {
  finalized: boolean;
};

/** Timing-class counts used by the panel and the report script. */
export type MoaTimingBreakdown = {
  tooEarly: number;
  tooLate: number;
  missed: number;
  duplicate: number;
  normal: number;
};

/** Aggregate returned by `moa_experience_summary`. */
export type MoaExperienceSummary = {
  total: number;
  successRate: number;
  avgCostUsd: number | null;
  p95LatencyMs: number;
  timing: MoaTimingBreakdown;
};

/** Query input for both experience RPCs. */
export type MoaExperienceQuery = {
  /** Inclusive lower bound, unix ms. */
  since?: number;
  /** Inclusive upper bound, unix ms. */
  until?: number;
  sessionId?: string;
};

export type MoaExperienceSummaryQuery = MoaExperienceQuery;

/** Page input for `moa_experience_list`; `limit` is capped at 200. */
export type MoaExperienceListQuery = {
  limit?: number;
  cursor?: string;
  sessionId?: string;
};

export type MoaExperienceListResult = {
  rows: MoaExperienceRecord[];
  nextCursor: string | null;
};

// ---------------------------------------------------------------------------
// Consultation policy revisions
// ---------------------------------------------------------------------------

export const MOA_POLICY_STATUSES = ["draft", "active", "archived"] as const;
export type MoaPolicyStatus = (typeof MOA_POLICY_STATUSES)[number];

export const MOA_POLICY_SOURCES = ["manual", "import_approved", "optimizer"] as const;
export type MoaPolicySource = (typeof MOA_POLICY_SOURCES)[number];

/** The active consultation policy (`moa_policy_get`). */
export type MoaPolicySnapshot = {
  revision: number;
  contentHash: string;
  content: string;
  /** Switch-to-active time, unix ms; `null` while draft. */
  publishedAt: number | null;
};

// ---------------------------------------------------------------------------
// Telemetry (`<dataDir>/logs/moa-*.jsonl`, design 6.5)
// ---------------------------------------------------------------------------

export const MOA_PROGRESS_STAGES = [
  "triggered",
  "references_running",
  "scoring",
  "injected",
] as const;
export type MoaProgressStage = (typeof MOA_PROGRESS_STAGES)[number];

/** Fields every MoA telemetry line carries. */
export type MoaTelemetryEventBase = {
  sessionId: string;
  /** Request-boundary round. */
  round: number;
  /** Session-scoped monotonic event counter; never resets per consultation. */
  eventSeq: number;
  /** Event time, unix ms. */
  at?: number;
};

export type MoaConsultationRequestedEvent = MoaTelemetryEventBase & {
  type: "moa.consultation.requested";
  consultationId: string;
  trigger: MoaTriggerSource;
  reason: MoaTriggerReason;
  policyRevision: number | null;
};

export type MoaProgressEvent = MoaTelemetryEventBase & {
  type: "moa.progress";
  consultationId: string;
  stage: MoaProgressStage;
  elapsedMs: number;
};

export type MoaCandidateCompletedEvent = MoaTelemetryEventBase & {
  type: "moa.candidate.completed";
  consultationId: string;
  routeId: string;
  modelId: string;
  status: MoaCandidateStatus;
  attempts: number;
  usage?: MoaTokenUsage;
  latencyMs: number;
  summaryLength?: number;
  /**
   * Truncated, redacted proposal summary. Only present when
   * `settings.moa.thresholds.persistReferenceProposals` is enabled (default);
   * disabled runs keep only scores and `summaryLength`.
   */
  summary?: string;
  errorCode?: string;
};

export type MoaScoredEvent = MoaTelemetryEventBase & {
  type: "moa.scored";
  consultationId: string;
} & MoaScore;

export type MoaInjectedEvent = MoaTelemetryEventBase & {
  type: "moa.injected";
  consultationId: string;
  /** Route ids whose candidates were injected, in rank order. */
  keptRouteIds: string[];
  /** Markers assigned to the injected candidates. */
  markers: MoaCandidateMarker[];
};

export type MoaAdoptedEvent = MoaTelemetryEventBase & {
  type: "moa.adopted";
  consultationId: string;
  adopted: boolean;
};

export type MoaTaskOutcomeEvent = MoaTelemetryEventBase & {
  type: "moa.task.outcome";
  outcome: MoaOutcome;
  tokensMain: number;
  tokensReference: number;
  tokensDecision: number;
  costUsd: number | null;
  latencyMs: number;
  timingClass: MoaTimingClass | null;
  usageUnknown?: boolean;
};

export type MoaSkippedEvent = MoaTelemetryEventBase & {
  type: "moa.skipped";
  consultationId: string;
  reason: MoaSkipReason;
  /** Attempt number for a retried call; 1 on the first try. */
  attempt?: number;
};

export type MoaExperienceRecordedEvent = MoaTelemetryEventBase & {
  type: "moa.experience.recorded";
  consultationId: string;
  inserted: boolean;
};

export type MoaPolicyAuditEvent = {
  type: "moa.policy.published" | "moa.policy.rolled_back";
  policyKey: string;
  revision: number;
  contentHash: string;
  source: MoaPolicySource;
  at?: number;
};

/** Every telemetry line the MoA runtime or host-core writes. */
export type MoaTelemetryEvent =
  | MoaConsultationRequestedEvent
  | MoaProgressEvent
  | MoaCandidateCompletedEvent
  | MoaScoredEvent
  | MoaInjectedEvent
  | MoaAdoptedEvent
  | MoaTaskOutcomeEvent
  | MoaSkippedEvent
  | MoaExperienceRecordedEvent
  | MoaPolicyAuditEvent;

// ---------------------------------------------------------------------------
// RPC / IPC contracts and error codes (design 6.3)
// ---------------------------------------------------------------------------

/**
 * Error codes surfaced by the MoA RPCs and their IPC/preload forwarders.
 *
 * - `VALIDATION_FAILED`: malformed config (duplicate route id, no primary
 *   route, illegal enum, incomplete explicit decision model).
 * - `CONFLICT`: stale `revision` on `moa_config_update` / `setMoaGroup`.
 * - `PARTIAL_FAILURE`: `setMoaGroup` wrote the session override but failed to
 *   write the global default; the session override is already effective.
 * - `PERSIST_FAILED`: the settings blob write failed.
 * - `DB_ERROR`: host-core database failure.
 * - `MOA_RPC_FAILED`: the IPC layer could not reach host-core.
 * - `SESSION_NOT_FOUND`, `GROUP_NOT_FOUND`, `GROUP_DISABLED`: session/group
 *   references that cannot be resolved.
 * - `NOT_FOUND`, `REVISION_CONFLICT`, `REVISION_NOT_FOUND`, `HASH_MISMATCH`,
 *   `ALREADY_ACTIVE`, `INVALID_CONTENT`: consultation-policy revisions.
 */
export const MOA_ERROR_CODES = [
  "VALIDATION_FAILED",
  "CONFLICT",
  "PARTIAL_FAILURE",
  "PERSIST_FAILED",
  "DB_ERROR",
  "MOA_RPC_FAILED",
  "SESSION_NOT_FOUND",
  "GROUP_NOT_FOUND",
  "GROUP_DISABLED",
  "NOT_FOUND",
  "REVISION_CONFLICT",
  "REVISION_NOT_FOUND",
  "HASH_MISMATCH",
  "ALREADY_ACTIVE",
  "INVALID_CONTENT",
] as const;
export type MoaErrorCode = (typeof MOA_ERROR_CODES)[number];

/** Structured MoA failure; `details` must never carry credentials. */
export type MoaError = {
  code: MoaErrorCode;
  message: string;
  details?: unknown;
};

/** `moa.getConfig` / `moa_config_get` result. */
export type MoaConfigGetResult = {
  config: MoaConfig | null;
  /** Persisted `settings.moa.revision`; 0 when no config is stored. */
  revision: number;
};

/** `moa.updateConfig` / `moa_config_update` input. */
export type MoaConfigUpdateInput = {
  config: MoaConfig;
  /** The revision the caller holds; a mismatch returns `CONFLICT`. */
  expectedRevision: number;
};

/** `moa.updateConfig` / `moa_config_update` result; `revision` has advanced. */
export type MoaConfigUpdateResult = {
  config: MoaConfig;
  revision: number;
};

/** `session.setMoaGroup` input; `groupId: null` follows the default group. */
export type MoaSessionGroupUpdateInput = {
  sessionId: string;
  groupId: string | null;
  /** Also write `settings.moa.defaultGroupId` for this group. */
  setAsGlobalDefault?: boolean;
};

/**
 * `session.setMoaGroup` result. On `PARTIAL_FAILURE`, `groupId` is the
 * effective session override and `defaultGroupId` still holds the old value.
 */
export type MoaSessionGroupUpdateResult = {
  sessionId: string;
  groupId: string | null;
  defaultGroupId?: string | null;
};

/** `moa_policy_publish` input (design 6.3). */
export type MoaPolicyPublishInput = {
  policyKey: string;
  content: string;
  expectedRevision: number;
  source: MoaPolicySource;
};

/** `moa_policy_rollback` input (design 6.3). */
export type MoaPolicyRollbackInput = {
  policyKey: string;
  targetRevision: number;
};

/** `moa_policy_publish` / `moa_policy_rollback` result (design 6.3). */
export type MoaPolicyRevisionResult = {
  revision: number;
  contentHash: string;
  status: MoaPolicyStatus;
};
