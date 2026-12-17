import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  createMoaTelemetry,
  createMoaTelemetryForDataDir,
  hashTelemetryText,
  MOA_LOG_MAX_BYTES,
  MOA_TELEMETRY_SUMMARY_MAX_CHARS,
  moaTelemetryPath,
  redactTelemetryString,
  sharedMoaTelemetry,
  truncateProposalSummary,
} from "./telemetry.js";

type Line = Record<string, unknown>;

function readLines(path: string): Line[] {
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Line);
}

function withTempDir<T>(run: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "pi-moa-telemetry-"));
  return Promise.resolve()
    .then(() => run(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

const CONSULT_ID = "s-1:1:1:main_requested";

describe("MoA JSONL telemetry writer", () => {
  it("places the log under <dataDir>/logs with the moa-*.jsonl naming", () => {
    const path = moaTelemetryPath("/data");
    expect(path).toBe(join("/data", "logs", "moa-telemetry.jsonl"));
    expect(basename(path)).toMatch(/^moa-.*\.jsonl$/);
    expect(MOA_LOG_MAX_BYTES).toBe(4 * 1024 * 1024);
  });

  it("writes every MoA event type with a session-scoped monotonic eventSeq", async () => {
    await withTempDir(async (dir) => {
      const path = moaTelemetryPath(dir);
      const writer = createMoaTelemetryForDataDir(dir, { now: () => 1_700_000_000_000 });
      expect(writer.logPath).toBe(path);

      writer.requested({
        sessionId: "s-1",
        round: 1,
        consultationId: CONSULT_ID,
        trigger: "main_requested",
        reason: "decision_choice",
        policyRevision: 3,
      });
      writer.progress({
        sessionId: "s-1",
        round: 1,
        consultationId: CONSULT_ID,
        stage: "references_running",
        elapsedMs: 120,
      });
      writer.candidateCompleted({
        sessionId: "s-1",
        round: 1,
        consultationId: CONSULT_ID,
        routeId: "r1",
        modelId: "m1",
        status: "ok",
        attempts: 1,
        usage: { inputTokens: 10, outputTokens: 5 },
        latencyMs: 50,
        summaryLength: 42,
      });
      writer.scored({
        sessionId: "s-1",
        round: 1,
        consultationId: CONSULT_ID,
        routeId: "r1",
        executionScore: 0.8,
        proposalScore: 0.9,
        kept: true,
        rank: 1,
      });
      writer.injected({
        sessionId: "s-1",
        round: 1,
        consultationId: CONSULT_ID,
        keptRouteIds: ["r1"],
        markers: ["[MoA#1]"],
      });
      writer.adopted({ sessionId: "s-1", round: 1, consultationId: CONSULT_ID, adopted: true });
      writer.taskOutcome({
        sessionId: "s-1",
        round: 1,
        outcome: "success",
        tokensMain: 100,
        tokensReference: 15,
        tokensDecision: 7,
        costUsd: 0.01,
        latencyMs: 500,
        timingClass: "normal",
      });
      writer.skipped({
        sessionId: "s-1",
        round: 1,
        consultationId: CONSULT_ID,
        reason: "budget",
        attempt: 2,
      });
      writer.experienceRecorded({
        sessionId: "s-1",
        round: 1,
        consultationId: CONSULT_ID,
        inserted: true,
      });
      await writer.flush();

      const lines = readLines(path);
      expect(lines).toHaveLength(9);
      expect(lines.map((line) => line.type)).toEqual([
        "moa.consultation.requested",
        "moa.progress",
        "moa.candidate.completed",
        "moa.scored",
        "moa.injected",
        "moa.adopted",
        "moa.task.outcome",
        "moa.skipped",
        "moa.experience.recorded",
      ]);
      expect(lines.map((line) => line.eventSeq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
      for (const line of lines) {
        expect(line.sessionId).toBe("s-1");
        expect(line.round).toBe(1);
        expect(line.at).toBe(1_700_000_000_000);
      }
      expect(lines[0]).toMatchObject({
        consultationId: CONSULT_ID,
        trigger: "main_requested",
        reason: "decision_choice",
        policyRevision: 3,
      });
      expect(lines[1]).toMatchObject({ stage: "references_running", elapsedMs: 120 });
      expect(lines[2]).toMatchObject({
        routeId: "r1",
        modelId: "m1",
        status: "ok",
        attempts: 1,
        usage: { inputTokens: 10, outputTokens: 5 },
        latencyMs: 50,
        summaryLength: 42,
      });
      expect(lines[3]).toMatchObject({
        routeId: "r1",
        executionScore: 0.8,
        proposalScore: 0.9,
        kept: true,
        rank: 1,
      });
      expect(lines[4]).toMatchObject({ keptRouteIds: ["r1"], markers: ["[MoA#1]"] });
      expect(lines[5]).toMatchObject({ adopted: true });
      expect(lines[6]).toMatchObject({
        outcome: "success",
        tokensMain: 100,
        tokensReference: 15,
        tokensDecision: 7,
        costUsd: 0.01,
        latencyMs: 500,
        timingClass: "normal",
      });
      expect(lines[7]).toMatchObject({ reason: "budget", attempt: 2 });
      expect(lines[8]).toMatchObject({ inserted: true });
      expect(writer.droppedEvents).toBe(0);
    });
  });

  it("keeps one monotonic eventSeq counter per session across interleaved events", async () => {
    await withTempDir(async (dir) => {
      const path = moaTelemetryPath(dir);
      const writer = createMoaTelemetry(path);
      const first = writer.requested({
        sessionId: "s-1",
        round: 1,
        consultationId: "s-1:1:1:main_requested",
        trigger: "main_requested",
        reason: "uncertainty",
        policyRevision: null,
      });
      const other = writer.requested({
        sessionId: "s-2",
        round: 4,
        consultationId: "s-2:4:1:verifier",
        trigger: "verifier",
        reason: "off_track",
        policyRevision: 1,
      });
      const second = writer.progress({
        sessionId: "s-1",
        round: 1,
        consultationId: "s-1:1:1:main_requested",
        stage: "scoring",
        elapsedMs: 200,
      });
      writer.progress({
        sessionId: "s-2",
        round: 4,
        consultationId: "s-2:4:1:verifier",
        stage: "triggered",
        elapsedMs: 1,
      });
      const third = writer.adopted({
        sessionId: "s-1",
        round: 2,
        consultationId: "s-1:1:1:main_requested",
        adopted: false,
      });
      expect(first.eventSeq).toBe(1);
      expect(other.eventSeq).toBe(1);
      expect(second.eventSeq).toBe(2);
      expect(third.eventSeq).toBe(3);
      expect(writer.lastEventSeq("s-1")).toBe(3);
      expect(writer.lastEventSeq("s-2")).toBe(2);
      expect(writer.lastEventSeq("s-3")).toBe(0);
      await writer.flush();

      const lines = readLines(path);
      expect(lines.filter((line) => line.sessionId === "s-1").map((l) => l.eventSeq)).toEqual([1, 2, 3]);
      expect(lines.filter((line) => line.sessionId === "s-2").map((l) => l.eventSeq)).toEqual([1, 2]);
      expect(lines.find((line) => line.sessionId === "s-1" && line.type === "moa.consultation.requested"))
        .toMatchObject({ policyRevision: null });
    });
  });

  it("serializes appends in order and keeps eventSeq strictly increasing in file order", async () => {
    await withTempDir(async (dir) => {
      const path = moaTelemetryPath(dir);
      const writer = createMoaTelemetry(path);
      for (let i = 0; i < 40; i += 1) {
        const sessionId = i % 2 === 0 ? "s-a" : "s-b";
        writer.progress({
          sessionId,
          round: Math.floor(i / 2) + 1,
          consultationId: `${sessionId}:1:1:verifier`,
          stage: "triggered",
          elapsedMs: i,
        });
      }
      await writer.flush();
      const lines = readLines(path);
      expect(lines).toHaveLength(40);
      for (const sessionId of ["s-a", "s-b"]) {
        const seqs = lines
          .filter((line) => line.sessionId === sessionId)
          .map((line) => line.eventSeq as number);
        expect(seqs).toHaveLength(20);
        expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
        expect(new Set(seqs).size).toBe(20);
      }
      // Synchronous emit returned before disk I/O; flush is what waited.
      expect(writer.droppedEvents).toBe(0);
    });
  });

  it("rotates to <path>.1 at the size cap without resetting eventSeq", async () => {
    await withTempDir(async (dir) => {
      const path = moaTelemetryPath(dir);
      const writer = createMoaTelemetry(path, { maxBytes: 220 });
      const emit = (elapsedMs: number) =>
        writer.progress({
          sessionId: "s-1",
          round: 1,
          consultationId: CONSULT_ID,
          stage: "references_running",
          elapsedMs,
        });
      const first = emit(1);
      await writer.flush();
      const second = emit(2);
      await writer.flush();
      const third = emit(3);
      await writer.flush();

      expect(first.eventSeq).toBe(1);
      expect(second.eventSeq).toBe(2);
      expect(third.eventSeq).toBe(3);

      const rotated = readLines(`${path}.1`);
      expect(rotated).toHaveLength(1);
      expect(rotated[0]).toMatchObject({ eventSeq: 2, elapsedMs: 2 });
      const fresh = readLines(path);
      expect(fresh).toHaveLength(1);
      expect(fresh[0]).toMatchObject({ eventSeq: 3, elapsedMs: 3 });
    });
  });

  it("rotates a pre-existing oversized file at the 4MiB default cap", async () => {
    await withTempDir(async (dir) => {
      const path = moaTelemetryPath(dir);
      mkdirSync(join(dir, "logs"), { recursive: true });
      writeFileSync(path, "x".repeat(MOA_LOG_MAX_BYTES + 10), "utf8");
      const writer = createMoaTelemetry(path);
      writer.adopted({ sessionId: "s-1", round: 1, consultationId: CONSULT_ID, adopted: true });
      await writer.flush();
      expect(readFileSync(`${path}.1`, "utf8").length).toBe(MOA_LOG_MAX_BYTES + 10);
      const fresh = readLines(path);
      expect(fresh).toHaveLength(1);
      expect(fresh[0]).toMatchObject({ eventSeq: 1, adopted: true });
    });
  });

  it("warns, retries once, then drops and counts when the write fails", async () => {
    await withTempDir(async (dir) => {
      const path = moaTelemetryPath(dir);
      // A directory at the log path makes every append fail with EISDIR.
      mkdirSync(path, { recursive: true });
      const warnings: string[] = [];
      const writer = createMoaTelemetry(path, { warn: (message) => warnings.push(message) });
      const first = writer.progress({
        sessionId: "s-1",
        round: 1,
        consultationId: CONSULT_ID,
        stage: "triggered",
        elapsedMs: 1,
      });
      const second = writer.progress({
        sessionId: "s-1",
        round: 1,
        consultationId: CONSULT_ID,
        stage: "scoring",
        elapsedMs: 2,
      });
      await writer.flush();

      expect(first.eventSeq).toBe(1);
      expect(second.eventSeq).toBe(2);
      expect(warnings).toHaveLength(2);
      expect(warnings[0]).toContain("retrying once");
      expect(warnings[1]).toContain("dropped 2 event(s)");
      expect(writer.droppedEvents).toBe(2);

      // The writer stays usable; eventSeq keeps counting after the dropped batch.
      const third = writer.adopted({
        sessionId: "s-1",
        round: 2,
        consultationId: CONSULT_ID,
        adopted: true,
      });
      expect(third.eventSeq).toBe(3);
      await writer.flush();
      expect(writer.droppedEvents).toBe(3);
    });
  });

  it("strips non-contract fields and never writes prompts, credentials or full content", async () => {
    await withTempDir(async (dir) => {
      const path = moaTelemetryPath(dir);
      const writer = createMoaTelemetry(path);
      const promptText = "PROMPT-RAW-TEXT-DO-NOT-LOG";
      const fileContent = "USER-FILE-CONTENT-FULL-TEXT";
      writer.candidateCompleted({
        sessionId: "s-1",
        round: 1,
        consultationId: CONSULT_ID,
        routeId: "r1",
        modelId: "sk-proj-abcdef1234567890",
        status: "failed",
        attempts: 2,
        usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7, secret: "nope" } as never,
        latencyMs: 9,
        summaryLength: fileContent.length,
        errorCode: "Bearer abcdef1234567890",
        prompt: promptText,
        content: fileContent,
        apiKey: "sk-1234567890abcdef",
        text: fileContent,
      } as never);
      writer.adopted({
        sessionId: "s-1",
        round: 1,
        consultationId: CONSULT_ID,
        adopted: true,
        prompt: promptText,
      } as never);
      await writer.flush();

      const raw = readFileSync(path, "utf8");
      expect(raw).not.toContain(promptText);
      expect(raw).not.toContain(fileContent);
      expect(raw).not.toContain("sk-1234567890abcdef");
      expect(raw).not.toContain("abcdef1234567890");
      expect(raw).not.toContain("apiKey");
      expect(raw).not.toContain("secret");

      const lines = readLines(path);
      expect(lines).toHaveLength(2);
      expect(Object.keys(lines[0]!).sort()).toEqual(
        [
          "type",
          "sessionId",
          "round",
          "eventSeq",
          "at",
          "consultationId",
          "routeId",
          "modelId",
          "status",
          "attempts",
          "usage",
          "latencyMs",
          "summaryLength",
          "errorCode",
        ].sort(),
      );
      expect(lines[0]!.modelId).toBe("[redacted]");
      expect(lines[0]!.errorCode).toBe("Bearer [redacted]");
      expect(lines[0]!.usage).toEqual({ inputTokens: 3, outputTokens: 4, totalTokens: 7 });
      expect(lines[0]!.summaryLength).toBe(fileContent.length);
      expect(Object.keys(lines[1]!).sort()).toEqual(
        ["type", "sessionId", "round", "eventSeq", "at", "consultationId", "adopted"].sort(),
      );
    });
  });

  it("caps overlong string fields and rejects malformed events", async () => {
    await withTempDir(async (dir) => {
      const path = moaTelemetryPath(dir);
      const warnings: string[] = [];
      const writer = createMoaTelemetry(path, { warn: (message) => warnings.push(message) });
      writer.adopted({
        sessionId: "s-1",
        round: 1,
        consultationId: "c".repeat(2000),
        adopted: false,
      });
      const rejected = writer.emit({
        type: "moa.not-a-real-event",
        sessionId: "s-1",
        round: 1,
      } as never);
      expect(rejected).toBeNull();
      const noSession = writer.emit({
        type: "moa.progress",
        sessionId: "",
        round: 1,
        consultationId: CONSULT_ID,
        stage: "triggered",
        elapsedMs: 1,
      } as never);
      expect(noSession).toBeNull();
      await writer.flush();

      const lines = readLines(path);
      expect(lines).toHaveLength(1);
      expect((lines[0]!.consultationId as string).length).toBe(512);
      expect(writer.droppedEvents).toBe(2);
      expect(warnings).toHaveLength(2);
      expect(warnings[0]).toContain("moa.not-a-real-event");
    });
  });

  it("truncates and hashes proposal summaries instead of storing the full text", () => {
    const text = `prefix token=supersecretvalue ${"x".repeat(1000)}`;
    const truncated = truncateProposalSummary(text);
    expect(truncated.length).toBe(MOA_TELEMETRY_SUMMARY_MAX_CHARS);
    expect(truncated).not.toContain("supersecretvalue");
    expect(truncated).toContain("[redacted]");
    expect(hashTelemetryText("abc")).toBe(
      createHash("sha256").update("abc", "utf8").digest("hex"),
    );
    expect(hashTelemetryText("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(redactTelemetryString("Authorization: Bearer abcdef123456")).not.toContain("abcdef123456");
    expect(redactTelemetryString("api_key=sk-1234567890abcdef")).not.toContain("1234567890abcdef");
    expect(redactTelemetryString("normal-id")).toBe("normal-id");
  });

  it("shares one writer per log path", () => {
    const path = join(tmpdir(), "pi-moa-shared-telemetry", "moa-telemetry.jsonl");
    expect(sharedMoaTelemetry(path)).toBe(sharedMoaTelemetry(path));
    expect(existsSync(path)).toBe(false);
  });

  it("writes to the default log path derived from dataDir", async () => {
    await withTempDir(async (dir) => {
      const writer = createMoaTelemetryForDataDir(dir);
      writer.requested({
        sessionId: "s-1",
        round: 1,
        consultationId: CONSULT_ID,
        trigger: "verifier",
        reason: "no_progress",
        policyRevision: null,
      });
      await writer.flush();
      const lines = readLines(moaTelemetryPath(dir));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ type: "moa.consultation.requested", eventSeq: 1 });
    });
  });

  it("truncates and redacts candidate proposal summaries before writing", async () => {
    await withTempDir(async (dir) => {
      const path = moaTelemetryPath(dir);
      const writer = createMoaTelemetry(path);
      const secret = "sk-proj-abcdef1234567890";
      writer.candidateCompleted({
        sessionId: "s-1",
        round: 1,
        consultationId: CONSULT_ID,
        routeId: "r1",
        modelId: "m1",
        status: "ok",
        attempts: 1,
        latencyMs: 50,
        summaryLength: 1_000,
        summary: `Bearer ${secret} ${"y".repeat(400)}`,
      });
      await writer.flush();

      const line = readLines(path)[0]!;
      expect(typeof line.summary).toBe("string");
      const written = line.summary as string;
      expect(written.length).toBeLessThanOrEqual(MOA_TELEMETRY_SUMMARY_MAX_CHARS);
      expect(written).not.toContain(secret);
      expect(line.summaryLength).toBe(1_000);
    });
  });
});
