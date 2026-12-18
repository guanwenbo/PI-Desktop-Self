/**
 * MoA JSONL telemetry writer (REQ-20261217-pi-moa-mode, design 6.5).
 *
 * Every MoA runtime event is appended to `<dataDir>/logs/moa-*.jsonl` as one
 * JSON line. The writer is the single owner of the file: appends are serialized
 * through one promise chain, the log rotates to `<path>.1` at the size cap, and
 * the per-session `eventSeq` counter is allocated here so it stays monotonic
 * across consultations and across file rotation.
 *
 * Telemetry must never take a run down and must never leak user data:
 * - only contract fields are written (unknown fields such as `prompt` or
 *   `content` are stripped);
 * - string fields are secret-redacted and length-capped; proposals are carried
 *   as `summaryLength` / truncated summary / hash, never as full text;
 * - a write failure WARNs, retries once, then drops the batch and counts it.
 */
import { createHash } from "node:crypto";
import { appendFile, mkdir, rename, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";

import type {
  MoaAdoptedEvent,
  MoaCandidateCompletedEvent,
  MoaConsultationRequestedEvent,
  MoaExperienceRecordedEvent,
  MoaInjectedEvent,
  MoaPolicyAuditEvent,
  MoaProgressEvent,
  MoaScoredEvent,
  MoaSkippedEvent,
  MoaTaskOutcomeEvent,
  MoaTelemetryEvent,
  MoaTokenUsage,
} from "@pi-desktop/shared";

/** Rotate the log once it reaches this size; one previous file (`.1`) is kept. */
export const MOA_LOG_MAX_BYTES = 4 * 1024 * 1024;

/** File name of the MoA event log inside `<dataDir>/logs/`. */
export const MOA_TELEMETRY_FILE_NAME = "moa-telemetry.jsonl";

/** `<dataDir>/logs/moa-telemetry.jsonl`. */
export function moaTelemetryPath(dataDir: string): string {
  return join(dataDir, "logs", MOA_TELEMETRY_FILE_NAME);
}

/**
 * Events written by the runtime writer. `MoaPolicyAuditEvent` is excluded: it
 * carries no session/round/eventSeq and is written on the host-core side.
 */
type MoaRuntimeEvent = Exclude<MoaTelemetryEvent, MoaPolicyAuditEvent>;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** An event before the writer stamps `eventSeq` and `at`. */
export type MoaTelemetryEventInput = DistributiveOmit<MoaRuntimeEvent, "eventSeq" | "at">;

type EventPayload<T extends MoaRuntimeEvent> = Omit<T, "type" | "eventSeq" | "at">;

/** Only these keys of each event type ever reach the JSONL file. */
const EVENT_FIELDS: Record<MoaRuntimeEvent["type"], readonly string[]> = {
  "moa.consultation.requested": ["consultationId", "trigger", "reason", "policyRevision"],
  "moa.progress": ["consultationId", "stage", "elapsedMs"],
  "moa.candidate.completed": [
    "consultationId",
    "routeId",
    "modelId",
    "status",
    "attempts",
    "usage",
    "latencyMs",
    "summaryLength",
    "summary",
    "errorCode",
  ],
  "moa.scored": ["consultationId", "routeId", "executionScore", "proposalScore", "kept", "rank"],
  "moa.injected": ["consultationId", "keptRouteIds", "markers"],
  "moa.adopted": ["consultationId", "adopted"],
  "moa.task.outcome": [
    "outcome",
    "tokensMain",
    "tokensReference",
    "tokensDecision",
    "costUsd",
    "latencyMs",
    "timingClass",
    "usageUnknown",
  ],
  "moa.skipped": ["consultationId", "reason", "attempt"],
  "moa.experience.recorded": ["consultationId", "inserted"],
};

const USAGE_FIELDS = ["inputTokens", "outputTokens", "totalTokens"] as const;

/** Fields where `null` is a meaningful contract value, not an absent field. */
const NULLABLE_FIELDS: ReadonlySet<string> = new Set(["policyRevision", "rank", "costUsd", "timingClass"]);

const MAX_STRING_LENGTH = 512;
const MAX_ARRAY_LENGTH = 64;

/** Truncation length for proposal summaries kept in telemetry. */
export const MOA_TELEMETRY_SUMMARY_MAX_CHARS = 280;

const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [redacted]"],
  [/\b(sk|pk|rk|ghp|gho|ghu|ghs|github_pat|xox[baprs]|AKIA)[-_A-Za-z0-9]{8,}\b/g, "[redacted]"],
  [
    /(api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|authorization)(\s*[:=]\s*)\S+/gi,
    "$1$2[redacted]",
  ],
];

function redactSecrets(value: string): string {
  let out = value;
  for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

/** Redacts credential-shaped substrings and caps the string length. */
export function redactTelemetryString(value: string, maxLength = MAX_STRING_LENGTH): string {
  const redacted = redactSecrets(value);
  return redacted.length > maxLength ? redacted.slice(0, maxLength) : redacted;
}

/** Truncated, redacted proposal summary — never the full text. */
export function truncateProposalSummary(
  text: string,
  maxLength = MOA_TELEMETRY_SUMMARY_MAX_CHARS,
): string {
  const redacted = redactSecrets(text);
  return redacted.length > maxLength ? redacted.slice(0, maxLength) : redacted;
}

/** SHA-256 of a proposal text, for telemetry dedup without storing the text. */
export function hashTelemetryText(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function sanitizeUsage(value: unknown): MoaTokenUsage | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const usage: Record<string, unknown> = {};
  for (const key of USAGE_FIELDS) {
    const n = raw[key];
    if (typeof n === "number" && Number.isFinite(n)) usage[key] = n;
  }
  if (typeof raw.usageUnknown === "boolean") usage.usageUnknown = raw.usageUnknown;
  return Object.keys(usage).length > 0 ? (usage as MoaTokenUsage) : undefined;
}

function sanitizeField(key: string, value: unknown): unknown {
  if (value === null) return NULLABLE_FIELDS.has(key) ? null : undefined;
  if (value === undefined) return undefined;
  if (key === "usage") return sanitizeUsage(value);
  // Proposal summaries are always truncated and redacted, never raw text.
  if (key === "summary" && typeof value === "string") return truncateProposalSummary(value);
  if (typeof value === "string") return redactTelemetryString(value);
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "boolean") return value;
  if (Array.isArray(value)) {
    const items = value
      .slice(0, MAX_ARRAY_LENGTH)
      .filter((item): item is string => typeof item === "string")
      .map((item) => redactTelemetryString(item));
    return items.length > 0 ? items : undefined;
  }
  return undefined;
}

function sanitizeEvent(
  input: MoaRuntimeEvent,
  eventSeq: number,
  at: number,
): MoaRuntimeEvent | null {
  const raw = input as unknown as Record<string, unknown>;
  const type = raw.type as MoaRuntimeEvent["type"];
  const sessionId = raw.sessionId;
  const round = raw.round;
  if (typeof sessionId !== "string" || sessionId.length === 0) return null;
  if (typeof round !== "number" || !Number.isFinite(round)) return null;
  const event: Record<string, unknown> = {
    type,
    sessionId: redactTelemetryString(sessionId),
    round,
    eventSeq,
    at,
  };
  for (const key of EVENT_FIELDS[type]) {
    const value = sanitizeField(key, raw[key]);
    if (value !== undefined) event[key] = value;
  }
  return event as unknown as MoaRuntimeEvent;
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return redactTelemetryString(message, 256);
}

export interface MoaTelemetryOptions {
  /** Rotation threshold in bytes; defaults to {@link MOA_LOG_MAX_BYTES}. */
  maxBytes?: number;
  /** WARN sink for write failures; defaults to `console.warn`. */
  warn?: (message: string) => void;
  /** Clock used for the `at` stamp; defaults to `Date.now`. */
  now?: () => number;
}

/**
 * Single-writer JSONL telemetry sink for MoA events.
 *
 * `emit` (and the typed `requested` / `progress` / ... helpers) allocate the
 * session-scoped `eventSeq` synchronously and enqueue the line; disk I/O runs
 * asynchronously in order and never throws into the caller. `flush` waits until
 * every accepted line has been written.
 */
export class MoaTelemetryWriter {
  private readonly path: string;
  private readonly maxBytes: number;
  private readonly warn: (message: string) => void;
  private readonly now: () => number;
  private queue: string[] = [];
  private writing: Promise<void> = Promise.resolve();
  private sizeKnown: number | undefined;
  private readonly sessionSeq = new Map<string, number>();
  private dropped = 0;

  constructor(path: string, options: MoaTelemetryOptions = {}) {
    this.path = path;
    this.maxBytes = options.maxBytes ?? MOA_LOG_MAX_BYTES;
    this.warn = options.warn ?? ((message) => console.warn(message));
    this.now = options.now ?? (() => Date.now());
  }

  get logPath(): string {
    return this.path;
  }

  /** Events dropped after a failed retry or rejected as malformed. */
  get droppedEvents(): number {
    return this.dropped;
  }

  /** Last `eventSeq` allocated for a session (0 when none yet). */
  lastEventSeq(sessionId: string): number {
    return this.sessionSeq.get(sessionId) ?? 0;
  }

  /**
   * Stamps `eventSeq` + `at`, sanitizes to contract fields and enqueues one
   * line. Returns the written event, or `null` when the event was malformed
   * and dropped. Never throws.
   */
  emit(input: MoaTelemetryEventInput): MoaRuntimeEvent | null {
    const raw = input as unknown as Record<string, unknown> | null | undefined;
    const type = raw?.type;
    const sessionId = raw?.sessionId;
    if (
      !raw ||
      typeof type !== "string" ||
      !(type in EVENT_FIELDS) ||
      typeof sessionId !== "string" ||
      sessionId.length === 0
    ) {
      this.dropped += 1;
      this.warn(
        `[moa-telemetry] dropped malformed event${typeof type === "string" ? ` (type=${redactTelemetryString(type, 64)})` : ""}`,
      );
      return null;
    }
    const eventSeq = (this.sessionSeq.get(sessionId) ?? 0) + 1;
    const event = sanitizeEvent(input as MoaRuntimeEvent, eventSeq, Math.trunc(this.now()));
    if (!event) {
      this.dropped += 1;
      this.warn(`[moa-telemetry] dropped malformed event (type=${type})`);
      return null;
    }
    this.sessionSeq.set(sessionId, eventSeq);
    this.queue.push(`${JSON.stringify(event)}\n`);
    this.schedule();
    return event;
  }

  requested(input: EventPayload<MoaConsultationRequestedEvent>): MoaConsultationRequestedEvent {
    return this.emitTyped<MoaConsultationRequestedEvent>({ ...input, type: "moa.consultation.requested" });
  }

  progress(input: EventPayload<MoaProgressEvent>): MoaProgressEvent {
    return this.emitTyped<MoaProgressEvent>({ ...input, type: "moa.progress" });
  }

  candidateCompleted(input: EventPayload<MoaCandidateCompletedEvent>): MoaCandidateCompletedEvent {
    return this.emitTyped<MoaCandidateCompletedEvent>({ ...input, type: "moa.candidate.completed" });
  }

  scored(input: EventPayload<MoaScoredEvent>): MoaScoredEvent {
    return this.emitTyped<MoaScoredEvent>({ ...input, type: "moa.scored" });
  }

  injected(input: EventPayload<MoaInjectedEvent>): MoaInjectedEvent {
    return this.emitTyped<MoaInjectedEvent>({ ...input, type: "moa.injected" });
  }

  adopted(input: EventPayload<MoaAdoptedEvent>): MoaAdoptedEvent {
    return this.emitTyped<MoaAdoptedEvent>({ ...input, type: "moa.adopted" });
  }

  taskOutcome(input: EventPayload<MoaTaskOutcomeEvent>): MoaTaskOutcomeEvent {
    return this.emitTyped<MoaTaskOutcomeEvent>({ ...input, type: "moa.task.outcome" });
  }

  skipped(input: EventPayload<MoaSkippedEvent>): MoaSkippedEvent {
    return this.emitTyped<MoaSkippedEvent>({ ...input, type: "moa.skipped" });
  }

  experienceRecorded(input: EventPayload<MoaExperienceRecordedEvent>): MoaExperienceRecordedEvent {
    return this.emitTyped<MoaExperienceRecordedEvent>({ ...input, type: "moa.experience.recorded" });
  }

  /** Waits until every accepted line has been written (tests and shutdown). */
  async flush(): Promise<void> {
    await this.writing;
    if (this.queue.length > 0) {
      this.schedule();
      await this.writing;
    }
  }

  private emitTyped<T extends MoaRuntimeEvent>(event: DistributiveOmit<T, "eventSeq" | "at">): T {
    const written = this.emit(event as MoaTelemetryEventInput);
    return (written ?? event) as unknown as T;
  }

  private schedule(): void {
    this.writing = this.writing.then(() => this.writeBatch()).catch(() => undefined);
  }

  private async writeBatch(): Promise<void> {
    const batch = this.queue;
    this.queue = [];
    if (batch.length === 0) return;
    const text = batch.join("");
    const bytes = Buffer.byteLength(text, "utf8");
    try {
      await this.appendWithRotation(text, bytes);
    } catch (firstError) {
      this.warn(
        `[moa-telemetry] write to ${this.path} failed, retrying once: ${errorMessage(firstError)}`,
      );
      try {
        await this.appendWithRotation(text, bytes);
      } catch (retryError) {
        this.dropped += batch.length;
        this.warn(
          `[moa-telemetry] write to ${this.path} failed after retry, dropped ${batch.length} event(s): ${errorMessage(retryError)}`,
        );
      }
    }
  }

  private async appendWithRotation(text: string, bytes: number): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    if (this.sizeKnown === undefined) {
      this.sizeKnown = await stat(this.path)
        .then((info) => info.size)
        .catch(() => 0);
    }
    // A zero size means the log was just rotated (or does not exist yet);
    // rotating again would unlink the `.1` file the previous attempt kept.
    if (this.maxBytes > 0 && this.sizeKnown > 0 && this.sizeKnown + bytes > this.maxBytes) {
      await unlink(`${this.path}.1`).catch(() => undefined);
      await rename(this.path, `${this.path}.1`).catch(() => undefined);
      this.sizeKnown = 0;
    }
    await appendFile(this.path, text, { encoding: "utf8", mode: 0o600 });
    this.sizeKnown += bytes;
  }
}

/** Creates a writer for an explicit log path (see {@link moaTelemetryPath}). */
export function createMoaTelemetry(path: string, options: MoaTelemetryOptions = {}): MoaTelemetryWriter {
  return new MoaTelemetryWriter(path, options);
}

/** Creates a writer for `<dataDir>/logs/moa-telemetry.jsonl`. */
export function createMoaTelemetryForDataDir(
  dataDir: string,
  options: MoaTelemetryOptions = {},
): MoaTelemetryWriter {
  return new MoaTelemetryWriter(moaTelemetryPath(dataDir), options);
}

const sharedWriters = new Map<string, MoaTelemetryWriter>();

/**
 * One writer per log path for the whole process: every session shares the same
 * write chain, size counter and session counters, so rotation cannot race and
 * a shutdown flush covers every accepted line.
 */
export function sharedMoaTelemetry(
  path: string,
  options: MoaTelemetryOptions = {},
): MoaTelemetryWriter {
  let writer = sharedWriters.get(path);
  if (!writer) {
    writer = new MoaTelemetryWriter(path, options);
    sharedWriters.set(path, writer);
  }
  return writer;
}
