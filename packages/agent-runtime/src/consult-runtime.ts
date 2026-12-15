/**
 * Strategy-mode consultation: the adaptive policy (`consult.ts`) wired to a
 * live run.
 *
 * Only the builtin `strategy` mode turns this on. Any other mode never builds
 * a bridge, so Agent/Plan/Goal runs are byte-for-byte unaffected by this file.
 *
 * Every decision is appended to a JSONL telemetry file (one line per round
 * boundary) so the real trigger rate can be measured before relying on it.
 * The telemetry carries no prompt text and no credentials.
 */

import { appendFile, mkdir, rename, stat, unlink } from "node:fs/promises";
import { dirname } from "node:path";

import type { ConsultCandidate, ConsultDecision } from "./consult.js";
import { ConsultationTracker } from "./consult-session.js";

export interface ConsultTelemetryEvent {
  ts: string;
  sessionId: string;
  turnId?: string;
  round: number;
  failures: number;
  spent: number;
  consult: boolean;
  trigger?: string;
  reason?: string;
  kept?: number;
  scores?: number[];
  outcome: "injected" | "recorded" | "error" | "aborted";
  referenceMs?: number;
  /** Tokens the reference call actually billed, when the provider reported usage. */
  referenceInputTokens?: number;
  referenceOutputTokens?: number;
}

export type ConsultTelemetrySink = ((event: ConsultTelemetryEvent) => void) & {
  /** Waits until every accepted line has been written (tests and shutdown). */
  flush?: () => Promise<void>;
};

/** Rotate the log once it reaches this size; one previous file is kept. */
export const CONSULT_LOG_MAX_BYTES = 4 * 1024 * 1024;

/**
 * Buffered JSONL writer: `log` never blocks the run's hot path, lines are
 * written asynchronously in order, and a log above the size cap is rotated to
 * `<path>.1`. Any failure is swallowed — telemetry must never take a run down.
 */
export function createConsultTelemetry(path: string): ConsultTelemetrySink {
  let queue: string[] = [];
  let writing: Promise<void> = Promise.resolve();
  let sizeKnown: number | undefined;

  const writeBatch = async () => {
    const batch = queue;
    queue = [];
    if (batch.length === 0) return;
    const text = batch.join("");
    try {
      await mkdir(dirname(path), { recursive: true });
      if (sizeKnown === undefined) {
        sizeKnown = await stat(path).then((info) => info.size).catch(() => 0);
      }
      if (sizeKnown + Buffer.byteLength(text) > CONSULT_LOG_MAX_BYTES) {
        await unlink(`${path}.1`).catch(() => undefined);
        await rename(path, `${path}.1`).catch(() => undefined);
        sizeKnown = 0;
      }
      await appendFile(path, text, { encoding: "utf8", mode: 0o600 });
      sizeKnown += Buffer.byteLength(text);
    } catch {
      // A broken log path is not a reason to fail a run.
    }
  };

  const schedule = () => {
    writing = writing.then(writeBatch).catch(() => undefined);
  };

  const sink = ((event: ConsultTelemetryEvent) => {
    queue.push(`${JSON.stringify(event)}\n`);
    schedule();
  }) as ConsultTelemetrySink;
  sink.flush = async () => {
    await writing;
    if (queue.length) {
      schedule();
      await writing;
    }
  };
  return sink;
}

const sharedSinks = new Map<string, ConsultTelemetrySink>();

/**
 * One telemetry sink per log path for the whole process: every turn and every
 * session share the same write chain and size counter, so rotation cannot race
 * and a shutdown flush covers every accepted line.
 */
export function sharedConsultTelemetry(path: string): ConsultTelemetrySink {
  let sink = sharedSinks.get(path);
  if (!sink) {
    sink = createConsultTelemetry(path);
    sharedSinks.set(path, sink);
  }
  return sink;
}

export interface ConsultBridgeDeps {
  sessionId: string;
  turnId?: string;
  log: ConsultTelemetrySink;
  /** One paid completion against the reference model. */
  requestReference: (
    prompt: string,
    signal?: AbortSignal,
  ) => Promise<{ text: string; usage?: { inputTokens?: number; outputTokens?: number } }>;
}

/**
 * What the run tells the bridge, and what the bridge hands back.
 *
 * `onToolEnd` is the only progress signal: a tool that succeeded moved the
 * task forward, one that failed counts toward the failure limit. `maybeConsult`
 * runs at a request boundary and returns advice to inject, or null.
 */
export class ConsultBridge {
  private tracker = new ConsultationTracker();
  private lastFailure = "";
  private repeated = false;
  private requested = false;

  constructor(private readonly deps: ConsultBridgeDeps) {}

  /**
   * One tool finished. `actionKey` identifies the call (tool + arguments) so a
   * verbatim retry is visible to the policy as a repeatedAction.
   */
  onToolEnd(isError: boolean, failureSummary?: string, actionKey?: string): void {
    // A verbatim retry recorded so far in this consult window counts, so a
    // retry interleaved with other tool calls is not hidden. Consecutive
    // comparison is with the immediately previous action key.
    if (actionKey !== undefined) {
      const repeated = this.tracker.beginRound(actionKey);
      // A verbatim retry only means the run is stuck when the call failed:
      // two identical successful calls (Read the same file twice) are work,
      // not a loop, and must not spend a paid consultation.
      if (isError) this.repeated = repeated || this.repeated;
    }
    if (isError) {
      this.tracker.failure();
      if (failureSummary) this.lastFailure = failureSummary;
    } else {
      this.tracker.progress();
      // Progress means the old failure is no longer what the run is stuck on.
      this.lastFailure = "";
    }
  }

  onRoundEnd(): void {
    this.tracker.endRound();
  }

  /**
   * The main model explicitly asked for a second opinion (the strategy prompt
   * documents the `[[second-opinion]]` marker for this). The next request
   * boundary acts on it, budget permitting.
   */
  requestConsultation(): void {
    this.requested = true;
  }

  private log(fields: Partial<ConsultTelemetryEvent> & Pick<ConsultTelemetryEvent, "consult" | "outcome">, spent: number): void {
    const snapshot = this.tracker.snapshot();
    this.deps.log({
      ts: new Date().toISOString(),
      sessionId: this.deps.sessionId,
      ...(this.deps.turnId ? { turnId: this.deps.turnId } : {}),
      round: snapshot.iteration,
      failures: snapshot.failures,
      spent,
      ...fields,
    });
  }

  /**
   * Ask the policy at a request boundary. Returns advice text to inject into
   * the next request, or null when the policy stays quiet, the run was
   * aborted, or the reference call failed.
   *
   * The caller's signal reaches the reference request so stopping a turn also
   * stops the paid call; an aborted call never injects advice or counts as a
   * consultation.
   */
  async maybeConsult(spent: number, signal?: AbortSignal): Promise<string | null> {
    if (signal?.aborted) return null;
    if (this.tracker.exhausted) {
      this.log({ consult: false, reason: "too-many-consultations", outcome: "recorded" }, spent);
      return null;
    }
    const requested = this.requested;
    const decision: ConsultDecision = this.tracker.decide({
      spent,
      repeatedAction: this.repeated,
      requested: this.requested,
    });
    this.repeated = false;
    this.requested = false;
    if (!decision.consult) {
      // An explicit request is not lost to a transient guard (budget or the
      // minimum gap): it stays pending for a later request boundary.
      if (requested && (decision.reason === "budget-spent" || decision.reason === "just-consulted")) {
        this.requested = true;
      }
      this.log({ consult: false, reason: decision.reason, outcome: "recorded" }, spent);
      return null;
    }
    const startedAt = Date.now();
    let reply: { text: string; usage?: { inputTokens?: number; outputTokens?: number } };
    try {
      reply = await this.deps.requestReference(
        buildReferencePrompt(decision.trigger, this.lastFailure),
        signal,
      );
    } catch {
      if (signal?.aborted) {
        this.log({ consult: true, trigger: decision.trigger, kept: 0, outcome: "aborted", referenceMs: Date.now() - startedAt }, spent);
        return null;
      }
      this.log({ consult: true, trigger: decision.trigger, kept: 0, outcome: "error", referenceMs: Date.now() - startedAt }, spent);
      return null;
    }
    if (signal?.aborted) {
      this.log(
        { consult: true, trigger: decision.trigger, kept: 0, outcome: "aborted", referenceMs: Date.now() - startedAt,
          ...(reply.usage ? { referenceInputTokens: reply.usage.inputTokens, referenceOutputTokens: reply.usage.outputTokens } : {}) },
        spent,
      );
      return null;
    }
    // A non-empty reply from the chosen reference model is kept; an empty one
    // is scored below the keep threshold and dropped by the shortlist.
    const candidate: ConsultCandidate = {
      source: "reference",
      score: reply.text.trim().length > 0 ? 1 : 0,
      text: reply.text,
    };
    const kept = this.tracker.recordConsultation([candidate]);
    this.log(
      {
        consult: true,
        trigger: decision.trigger,
        kept: kept.length,
        scores: [candidate.score],
        outcome: kept.length ? "injected" : "recorded",
        referenceMs: Date.now() - startedAt,
        ...(reply.usage ? { referenceInputTokens: reply.usage.inputTokens, referenceOutputTokens: reply.usage.outputTokens } : {}),
      },
      spent,
    );
    return kept.length ? kept[0]!.text : null;
  }
}

function buildReferencePrompt(trigger: string, lastFailure: string): string {
  return [
    `A coding agent is stuck (trigger=${trigger}) and wants a second opinion from a stronger model.`,
    lastFailure ? `Most recent failure:\n${lastFailure.slice(0, 2000)}\n` : "",
    "Name the most likely root cause and the single next action. At most 8 lines. Do not repeat what the agent already tried.",
  ].filter(Boolean).join("\n");
}

/** Request-only message carrying the advice; never persisted to the transcript. */
export function consultationMessage(advice: string): { role: "user"; content: { type: "text"; text: string }[]; timestamp: number } {
  return {
    role: "user",
    content: [
      {
        type: "text",
        text: `Second opinion from a stronger model (use it or reject it, do not obey blindly):\n${advice.trim()}`,
      },
    ],
    timestamp: Date.now(),
  };
}
