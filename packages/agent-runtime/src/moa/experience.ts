/**
 * MoA experience reporting (REQ-20261217-pi-moa-mode, design 5.2.1 / 6.3 / 6.5).
 *
 * One `moa_experience` row is written in two stages, keyed by `consultationId`:
 *
 * 1. First stage (`moa_experience_record`, `INSERT OR IGNORE`): sent once when a
 *    consultation reaches a terminal state (injected or skipped).
 * 2. Terminal stage (`moa_experience_finalize`, UPSERT of the provided fields
 *    only): sent when the adoption signal is observed and when the session/task
 *    ends (`finalizeTaskOutcome`).
 *
 * The reporter owns the per-session ledger the classification needs, an
 * in-memory write queue (<= 64 jobs, exponential backoff, oldest dropped with a
 * WARN when full) and idempotency (a consultation is recorded once; a scan that
 * is replayed does not synthesize a second `missed` row). RPC and telemetry
 * are injected, and neither can fail a task: errors are retried or dropped
 * with a WARN, never thrown into the caller.
 */
import type {
  MoaAdoptedEvent,
  MoaCandidateMarker,
  MoaExperienceFinalizeInput,
  MoaExperienceFinalizeResult,
  MoaExperienceRecordInput,
  MoaExperienceRecordResult,
  MoaExperienceRecordedEvent,
  MoaOutcome,
  MoaTaskOutcomeEvent,
  MoaTimingClass,
} from "@pi-desktop/shared";

import { MOA_RETRY_INITIAL_DELAY_MS, MOA_RETRY_MAX_DELAY_MS } from "./retry.js";
import type { MoaConsultationResult } from "./orchestrator.js";

/** Maximum queued experience writes; the oldest is dropped beyond this. */
export const MOA_EXPERIENCE_QUEUE_MAX = 64;
/** Attempts per queued write (first try included) before it is dropped. */
export const MOA_EXPERIENCE_MAX_ATTEMPTS = 6;
/** Verifier cadence used when the caller passes no valid interval (design 6.4). */
export const MOA_EXPERIENCE_DEFAULT_VERIFIER_INTERVAL = 10;

/** RPC errors that retrying cannot fix. */
const NON_RETRYABLE_CODES = new Set(["VALIDATION_FAILED"]);

// ---------------------------------------------------------------------------
// Injected surfaces
// ---------------------------------------------------------------------------

/** host-core experience RPCs (`moa_experience_record` / `moa_experience_finalize`). */
export type MoaExperienceRpc = {
  record(input: MoaExperienceRecordInput): Promise<MoaExperienceRecordResult>;
  finalize(input: MoaExperienceFinalizeInput): Promise<MoaExperienceFinalizeResult>;
};

type EventPayload<T extends { type: string; eventSeq: number; at?: number }> = Omit<
  T,
  "type" | "eventSeq" | "at"
>;

/** Telemetry surface; `MoaTelemetryWriter` satisfies it structurally. */
export type MoaExperienceTelemetry = {
  adopted?(input: EventPayload<MoaAdoptedEvent>): unknown;
  taskOutcome?(input: EventPayload<MoaTaskOutcomeEvent>): unknown;
  experienceRecorded?(input: EventPayload<MoaExperienceRecordedEvent>): unknown;
};

export type MoaExperienceReporterDeps = {
  rpc: MoaExperienceRpc;
  telemetry?: MoaExperienceTelemetry;
  /** WARN sink; defaults to `console.warn`. */
  warn?: (message: string) => void;
  /** Clock in unix ms; defaults to `Date.now`. */
  now?: () => number;
  /** Backoff wait; must reject or resolve promptly once `signal` aborts. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  maxQueue?: number;
  maxAttempts?: number;
  initialDelayMs?: number;
  maxDelayMs?: number;
};

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

const MARKER_PATTERN = /\[MoA#(\d+)\]/g;

function markerNumber(id: number | MoaCandidateMarker): number | null {
  if (typeof id === "number") return Number.isInteger(id) && id > 0 ? id : null;
  const match = /^\[MoA#(\d+)\]$/.exec(id);
  return match ? Number(match[1]) : null;
}

/**
 * Whether the primary model's completed assistant message cites any injected
 * candidate marker (`[MoA#n]`). Pure. Citation is an observable proxy for
 * adoption, not proof of it. Call it once per consultation, on the first
 * assistant message completed after the injection.
 */
export function detectAdoption(
  keptCandidateIds: ReadonlyArray<number | MoaCandidateMarker>,
  assistantText: string,
): boolean {
  const kept = new Set<number>();
  for (const id of keptCandidateIds) {
    const n = markerNumber(id);
    if (n !== null) kept.add(n);
  }
  if (kept.size === 0 || typeof assistantText !== "string" || assistantText.length === 0) {
    return false;
  }
  for (const match of assistantText.matchAll(MARKER_PATTERN)) {
    if (kept.has(Number(match[1]))) return true;
  }
  return false;
}

/** Terminal outcomes a task scan may assign; it never leaves `unknown`/`pending`. */
export type MoaTaskOutcome = Exclude<MoaOutcome, "unknown" | "pending">;

/** One consultation as the timing classifier sees it. */
export type MoaTimingEntry = {
  round: number;
  injected: boolean;
  /** Observed or converged adoption; `null` when not injected. */
  adopted: boolean | null;
};

function normalizeInterval(interval: number | undefined): number {
  return typeof interval === "number" && Number.isFinite(interval) && interval >= 1
    ? Math.floor(interval)
    : MOA_EXPERIENCE_DEFAULT_VERIFIER_INTERVAL;
}

/**
 * Deterministic timing classification for a task's consultations (design
 * 5.2.1). `entries` are in consultation order. Precedence when several rules
 * match: `duplicate`, `too_early`, `too_late`, then `normal`.
 *
 * - duplicate: starts within `ceil(interval / 2)` rounds of the previous
 *   consultation (round gap < window), so the later one is the duplicate;
 * - too_early: adopted is `false` and another consultation follows;
 * - too_late: injected, outcome failure/abandoned, task ended within 1 round;
 * - normal: everything else.
 */
export function classifyConsultationTimings(
  entries: readonly MoaTimingEntry[],
  outcome: MoaTaskOutcome,
  endRound: number,
  verifierInterval: number | undefined,
): MoaTimingClass[] {
  const window = Math.ceil(normalizeInterval(verifierInterval) / 2);
  return entries.map((entry, index) => {
    const previous = index > 0 ? entries[index - 1] : undefined;
    if (previous && entry.round - previous.round < window) return "duplicate";
    if (entry.adopted === false && index < entries.length - 1) return "too_early";
    if (
      entry.injected &&
      (outcome === "failure" || outcome === "abandoned") &&
      endRound - entry.round <= 1
    ) {
      return "too_late";
    }
    return "normal";
  });
}

// ---------------------------------------------------------------------------
// Reporter
// ---------------------------------------------------------------------------

type LedgerEntry = {
  consultationId: string;
  taskId: string | null | undefined;
  round: number;
  seq: number;
  injected: boolean;
  keptNumbers: number[];
  /** `undefined` until observed or converged. */
  adopted: boolean | undefined;
  tokensReference: number;
  tokensDecision: number;
  costUsd: number | null;
  latencyMs: number;
  usageUnknown: boolean;
};

type SessionState = {
  entries: LedgerEntry[];
  recorded: Set<string>;
  maxSeq: number;
  /** Round of the last task scan; default start of the next task. */
  lastScanRound: number;
  /** `<taskId>|<endRound>` -> synthetic missed consultation id. */
  missed: Map<string, string>;
};

type QueueJob =
  | {
      kind: "record";
      sessionId: string;
      round: number;
      consultationId: string;
      payload: MoaExperienceRecordInput;
      attempts: number;
    }
  | {
      kind: "finalize";
      sessionId: string;
      round: number;
      consultationId: string;
      payload: MoaExperienceFinalizeInput;
      attempts: number;
    };

export type MoaFinalizeTaskInput = {
  sessionId: string;
  outcome: MoaTaskOutcome;
  /** Request-boundary round at which the task ended. */
  endRound: number;
  /** Round the task started at; defaults to the previous scan's end round. */
  startRound?: number;
  /** Limits the scan to one task; omit to scan every pending consultation. */
  taskId?: string | null;
  /** `verifier.interval` in effect; defaults to 10. */
  verifierInterval?: number;
  /** Main-model tokens for the task outcome event. */
  tokensMain?: number;
};

export type MoaFinalizeTaskResult = {
  /** Consultations converged by this scan, with the class assigned. */
  classified: Array<{
    consultationId: string;
    timingClass: MoaTimingClass;
    adopted: boolean | null;
  }>;
  /** Synthetic `missed` consultation id when one was generated (or replayed). */
  missedConsultationId?: string;
};

function errorCodeOf(error: unknown): string | undefined {
  if (error === null || typeof error !== "object") return undefined;
  const record = error as Record<string, unknown>;
  if (typeof record.errorCode === "string") return record.errorCode;
  if (typeof record.code === "string") return record.code;
  return undefined;
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export class MoaExperienceReporter {
  private readonly rpc: MoaExperienceRpc;
  private readonly telemetry: MoaExperienceTelemetry | undefined;
  private readonly warn: (message: string) => void;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly maxQueue: number;
  private readonly maxAttempts: number;
  private readonly initialDelayMs: number;
  private readonly maxDelayMs: number;

  private readonly sessions = new Map<string, SessionState>();
  private readonly queue: QueueJob[] = [];
  private readonly shutdown = new AbortController();
  private inFlight: QueueJob | null = null;
  private draining: Promise<void> | null = null;
  private disposed = false;
  private dropped = 0;

  constructor(deps: MoaExperienceReporterDeps) {
    this.rpc = deps.rpc;
    this.telemetry = deps.telemetry;
    this.warn = deps.warn ?? ((message) => console.warn(message));
    this.now = deps.now ?? (() => Date.now());
    this.sleep = deps.sleep ?? abortableSleep;
    this.maxQueue = Math.max(1, Math.min(deps.maxQueue ?? MOA_EXPERIENCE_QUEUE_MAX, MOA_EXPERIENCE_QUEUE_MAX));
    this.maxAttempts = Math.max(1, deps.maxAttempts ?? MOA_EXPERIENCE_MAX_ATTEMPTS);
    this.initialDelayMs = deps.initialDelayMs ?? MOA_RETRY_INITIAL_DELAY_MS;
    this.maxDelayMs = deps.maxDelayMs ?? MOA_RETRY_MAX_DELAY_MS;
  }

  /** Queued writes not yet acknowledged by the RPC. */
  get pending(): number {
    return this.queue.length;
  }

  /** Writes dropped because the queue was full or retries were exhausted. */
  get droppedWrites(): number {
    return this.dropped;
  }

  /**
   * First stage: report a finished consultation (injected or skipped). Returns
   * `false` when it was already recorded (or is a merged duplicate result).
   */
  recordConsultation(
    result: MoaConsultationResult,
    options: { taskId?: string | null; costUsd?: number | null } = {},
  ): boolean {
    if (this.disposed || result.merged) return false;
    const session = this.session(result.sessionId);
    if (session.recorded.has(result.consultationId)) return false;
    session.recorded.add(result.consultationId);

    const keptNumbers = result.keptMarkers
      .map((marker) => markerNumber(marker))
      .filter((n): n is number => n !== null);
    session.entries.push({
      consultationId: result.consultationId,
      taskId: options.taskId,
      round: result.round,
      seq: result.seq,
      injected: result.injected,
      keptNumbers,
      adopted: undefined,
      tokensReference: result.tokensReference,
      tokensDecision: result.tokensDecision,
      costUsd: options.costUsd ?? null,
      latencyMs: result.latencyMs,
      usageUnknown: result.usageUnknown,
    });
    session.maxSeq = Math.max(session.maxSeq, result.seq);

    this.enqueue({
      kind: "record",
      sessionId: result.sessionId,
      round: result.round,
      consultationId: result.consultationId,
      attempts: 0,
      payload: {
        consultationId: result.consultationId,
        sessionId: result.sessionId,
        ...(options.taskId !== undefined ? { taskId: options.taskId } : {}),
        round: result.round,
        seq: result.seq,
        triggerSource: result.trigger.source,
        triggerReason: result.trigger.reason,
        candidateCount: result.candidates.filter((c) => c.status === "ok").length,
        injected: result.injected,
        tokensReference: result.tokensReference,
        tokensDecision: result.tokensDecision,
        costUsd: options.costUsd ?? null,
        latencyMs: result.latencyMs,
        policyRevision: result.policyRevision,
        createdAt: result.startedAt,
      },
    });
    return true;
  }

  /**
   * Adoption observation point: call when an assistant message completes.
   * Every injected consultation of the session that has not been judged yet is
   * judged exactly once (`adopted` true/false) and finalized. `round`, when
   * given, skips consultations created after that round.
   */
  observeAssistantMessage(sessionId: string, assistantText: string, round?: number): void {
    const session = this.sessions.get(sessionId);
    if (!session || this.disposed) return;
    for (const entry of session.entries) {
      if (!entry.injected || entry.adopted !== undefined) continue;
      if (round !== undefined && entry.round > round) continue;
      entry.adopted = detectAdoption(entry.keptNumbers, assistantText);
      this.enqueue({
        kind: "finalize",
        sessionId,
        round: entry.round,
        consultationId: entry.consultationId,
        attempts: 0,
        payload: { consultationId: entry.consultationId, adopted: entry.adopted },
      });
      this.emitAdopted(sessionId, entry);
    }
  }

  /**
   * Session/task end scan (design 5.2.1). Converges every pending consultation
   * of the scanned task with its outcome and timing class, then synthesizes a
   * `missed` record when a failed/abandoned task never had an injected
   * consultation and went at least `verifierInterval` rounds without any.
   * Replaying the same scan does not create a second row.
   */
  finalizeTaskOutcome(input: MoaFinalizeTaskInput): MoaFinalizeTaskResult {
    const result: MoaFinalizeTaskResult = { classified: [] };
    if (this.disposed) return result;
    const session = this.session(input.sessionId);
    const interval = normalizeInterval(input.verifierInterval);
    const finalizedAt = Math.trunc(this.now());

    const inTask = (entry: LedgerEntry) =>
      input.taskId === undefined || entry.taskId === input.taskId;
    const scanned = session.entries
      .filter(inTask)
      .sort((a, b) => a.seq - b.seq);
    const timings = classifyConsultationTimings(
      scanned.map((entry) => ({
        round: entry.round,
        injected: entry.injected,
        adopted: entry.injected ? (entry.adopted ?? false) : null,
      })),
      input.outcome,
      input.endRound,
      interval,
    );

    scanned.forEach((entry, index) => {
      const timingClass = timings[index] ?? "normal";
      const converged = entry.injected && entry.adopted === undefined;
      if (converged) {
        entry.adopted = false;
        this.emitAdopted(input.sessionId, entry);
      }
      this.enqueue({
        kind: "finalize",
        sessionId: input.sessionId,
        round: entry.round,
        consultationId: entry.consultationId,
        attempts: 0,
        payload: {
          consultationId: entry.consultationId,
          ...(converged ? { adopted: false } : {}),
          outcome: input.outcome,
          timingClass,
          finalizedAt,
        },
      });
      result.classified.push({
        consultationId: entry.consultationId,
        timingClass,
        adopted: entry.injected ? (entry.adopted ?? false) : null,
      });
    });

    const startRound = input.startRound ?? session.lastScanRound;
    const lastConsultRound = scanned.reduce((max, entry) => Math.max(max, entry.round), startRound);
    const neverInjected = scanned.every((entry) => !entry.injected);
    const failed = input.outcome === "failure" || input.outcome === "abandoned";
    const missedKey = `${input.taskId ?? ""}|${input.endRound}`;
    let missedId = session.missed.get(missedKey);
    if (missedId === undefined && failed && neverInjected && input.endRound - lastConsultRound >= interval) {
      session.maxSeq += 1;
      missedId = `${input.sessionId}:${input.endRound}:${session.maxSeq}:missed`;
      session.missed.set(missedKey, missedId);
      session.recorded.add(missedId);
      this.enqueue({
        kind: "finalize",
        sessionId: input.sessionId,
        round: input.endRound,
        consultationId: missedId,
        attempts: 0,
        payload: {
          consultationId: missedId,
          sessionId: input.sessionId,
          ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
          round: input.endRound,
          seq: session.maxSeq,
          triggerSource: "missed_scan",
          triggerReason: "no_progress",
          candidateCount: 0,
          injected: false,
          outcome: input.outcome,
          timingClass: "missed",
          tokensReference: 0,
          tokensDecision: 0,
          latencyMs: 0,
          createdAt: finalizedAt,
          finalizedAt,
        },
      });
    }
    if (missedId !== undefined) result.missedConsultationId = missedId;

    this.emitTaskOutcome(input, scanned, result, missedId !== undefined);

    // Scanned consultations are final; the next task starts from this round.
    const done = new Set(scanned);
    session.entries = session.entries.filter((entry) => !done.has(entry));
    session.lastScanRound = Math.max(session.lastScanRound, input.endRound);
    return result;
  }

  /** Drops the session ledger; queued writes still drain. */
  disposeSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  /** Resolves once the queue is empty (or the reporter is disposed). */
  async flush(): Promise<void> {
    for (;;) {
      if (this.queue.length > 0 && !this.draining && !this.disposed) this.kick();
      const draining = this.draining;
      if (!draining) return;
      await draining;
    }
  }

  /** Stops retrying; queued writes that were not sent are discarded. */
  dispose(): void {
    this.disposed = true;
    this.shutdown.abort();
    this.queue.length = 0;
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private session(sessionId: string): SessionState {
    let state = this.sessions.get(sessionId);
    if (!state) {
      state = { entries: [], recorded: new Set(), maxSeq: 0, lastScanRound: 0, missed: new Map() };
      this.sessions.set(sessionId, state);
    }
    return state;
  }

  private enqueue(job: QueueJob): void {
    if (job.kind === "finalize") {
      // Merge into a waiting finalize of the same consultation (not yet sent).
      const waiting = this.queue.find(
        (queued) =>
          queued.kind === "finalize" &&
          queued.consultationId === job.consultationId &&
          queued !== this.inFlight,
      );
      if (waiting && waiting.kind === "finalize") {
        waiting.payload = { ...waiting.payload, ...job.payload };
        return;
      }
    }
    while (this.queue.length >= this.maxQueue) {
      const oldest = this.queue.shift();
      if (!oldest) break;
      this.dropped += 1;
      this.warn(
        `[moa-experience] queue full (${this.maxQueue}); dropped oldest ${oldest.kind} write consultationId=${oldest.consultationId}`,
      );
    }
    this.queue.push(job);
    this.kick();
  }

  private kick(): void {
    if (this.draining || this.disposed) return;
    this.draining = this.drain().finally(() => {
      this.draining = null;
    });
  }

  private retryDelay(attempt: number): number {
    return Math.min(this.maxDelayMs, this.initialDelayMs * 2 ** Math.max(0, attempt - 1));
  }

  private async drain(): Promise<void> {
    while (!this.disposed) {
      const job = this.queue[0];
      if (!job) return;
      this.inFlight = job;
      try {
        await this.send(job);
        this.inFlight = null;
        if (this.queue[0] === job) this.queue.shift();
      } catch (error) {
        this.inFlight = null;
        // Dropped for capacity while in flight: nothing left to retry.
        if (this.queue[0] !== job) continue;
        job.attempts += 1;
        const code = errorCodeOf(error);
        const fatal = code !== undefined && NON_RETRYABLE_CODES.has(code);
        if (fatal || job.attempts >= this.maxAttempts) {
          this.queue.shift();
          this.dropped += 1;
          this.warn(
            `[moa-experience] dropped ${job.kind} write consultationId=${job.consultationId} after ${job.attempts} attempt(s): ${code ?? errorMessageOf(error)}`,
          );
          continue;
        }
        await this.sleep(this.retryDelay(job.attempts), this.shutdown.signal);
      }
    }
  }

  private async send(job: QueueJob): Promise<void> {
    if (job.kind === "record") {
      const outcome = await this.rpc.record(job.payload);
      this.safeEmit(() =>
        this.telemetry?.experienceRecorded?.({
          sessionId: job.sessionId,
          round: job.round,
          consultationId: job.consultationId,
          inserted: outcome.inserted,
        }),
      );
      return;
    }
    await this.rpc.finalize(job.payload);
  }

  private emitAdopted(sessionId: string, entry: LedgerEntry): void {
    this.safeEmit(() =>
      this.telemetry?.adopted?.({
        sessionId,
        round: entry.round,
        consultationId: entry.consultationId,
        adopted: entry.adopted === true,
      }),
    );
  }

  private emitTaskOutcome(
    input: MoaFinalizeTaskInput,
    scanned: readonly LedgerEntry[],
    result: MoaFinalizeTaskResult,
    missed: boolean,
  ): void {
    const classes = result.classified.map((c) => c.timingClass);
    const timingClass: MoaTimingClass | null = missed
      ? "missed"
      : (classes.find((c) => c !== "normal") ?? (classes.length > 0 ? "normal" : null));
    const costs = scanned.map((entry) => entry.costUsd);
    const costUsd = costs.every((c): c is number => c !== null)
      ? costs.reduce((sum, c) => sum + c, 0)
      : null;
    this.safeEmit(() =>
      this.telemetry?.taskOutcome?.({
        sessionId: input.sessionId,
        round: input.endRound,
        outcome: input.outcome,
        tokensMain: input.tokensMain ?? 0,
        tokensReference: scanned.reduce((sum, e) => sum + e.tokensReference, 0),
        tokensDecision: scanned.reduce((sum, e) => sum + e.tokensDecision, 0),
        costUsd: scanned.length === 0 ? null : costUsd,
        latencyMs: scanned.reduce((sum, e) => sum + e.latencyMs, 0),
        timingClass,
        ...(scanned.some((e) => e.usageUnknown) ? { usageUnknown: true } : {}),
      }),
    );
  }

  private safeEmit(emit: () => unknown): void {
    try {
      emit();
    } catch (error) {
      this.warn(`[moa-experience] telemetry failed: ${errorMessageOf(error)}`);
    }
  }
}

export function createMoaExperienceReporter(deps: MoaExperienceReporterDeps): MoaExperienceReporter {
  return new MoaExperienceReporter(deps);
}
