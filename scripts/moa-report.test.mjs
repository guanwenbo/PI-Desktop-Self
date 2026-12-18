import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { parseArgs, parseTimeArg, runCli } from "./moa-report.mjs";

const MAIN_EVENTS = [
  {
    type: "moa.consultation.requested",
    sessionId: "s1",
    round: 1,
    eventSeq: 1,
    at: 1000,
    consultationId: "s1:1:1:main_requested",
    trigger: "main_requested",
    policyRevision: 3,
  },
  // Duplicate of eventSeq 1 in the same session (rotation replay): must be dropped.
  {
    type: "moa.consultation.requested",
    sessionId: "s1",
    round: 1,
    eventSeq: 1,
    at: 1000,
    consultationId: "s1:1:1:main_requested",
    policyRevision: 3,
  },
  {
    type: "moa.injected",
    sessionId: "s1",
    round: 1,
    eventSeq: 2,
    at: 1100,
    consultationId: "s1:1:1:main_requested",
  },
  {
    type: "moa.adopted",
    sessionId: "s1",
    round: 1,
    eventSeq: 3,
    at: 1200,
    consultationId: "s1:1:1:main_requested",
    adopted: true,
  },
  {
    type: "moa.adopted",
    sessionId: "s1",
    round: 1,
    eventSeq: 4,
    at: 1300,
    consultationId: "s1:1:2:verifier",
    adopted: false,
  },
  {
    type: "moa.skipped",
    sessionId: "s1",
    round: 1,
    eventSeq: 5,
    at: 1400,
    consultationId: "s1:1:2:verifier",
    reason: "budget",
  },
  {
    type: "moa.experience.recorded",
    sessionId: "s1",
    round: 1,
    eventSeq: 6,
    at: 1500,
    consultationId: "s1:1:1:main_requested",
    inserted: true,
  },
  {
    type: "moa.task.outcome",
    sessionId: "s1",
    round: 1,
    eventSeq: 7,
    at: 2000,
    outcome: "success",
    tokensMain: 100,
    tokensReference: 200,
    tokensDecision: 50,
    costUsd: 0.25,
    latencyMs: 400,
    timingClass: "normal",
  },
  {
    type: "moa.task.outcome",
    sessionId: "s1",
    round: 2,
    eventSeq: 8,
    at: 3000,
    outcome: "failure",
    tokensMain: 10,
    tokensReference: 20,
    tokensDecision: 5,
    costUsd: 0.5,
    latencyMs: 900,
    timingClass: "too_early",
  },
  {
    type: "moa.task.outcome",
    sessionId: "s2",
    round: 1,
    eventSeq: 1,
    at: 2500,
    outcome: "success",
    tokensMain: 0,
    tokensReference: 0,
    tokensDecision: 0,
    costUsd: null,
    latencyMs: 100,
    timingClass: null,
  },
];

const ROTATED_EVENTS = [
  {
    type: "moa.task.outcome",
    sessionId: "s2",
    round: 2,
    eventSeq: 2,
    at: 5000,
    outcome: "success",
    tokensMain: 5,
    tokensReference: 5,
    tokensDecision: 5,
    costUsd: null,
    latencyMs: 100,
    timingClass: "missed",
  },
];

function makeDataDir() {
  const dataDir = mkdtempSync(join(tmpdir(), "moa-report-"));
  const logs = join(dataDir, "logs");
  mkdirSync(logs, { recursive: true });
  writeFileSync(
    join(logs, "moa-telemetry.jsonl"),
    `${MAIN_EVENTS.map((e) => JSON.stringify(e)).join("\n")}\n{not json\n`,
  );
  writeFileSync(
    join(logs, "moa-telemetry.jsonl.1"),
    `${ROTATED_EVENTS.map((e) => JSON.stringify(e)).join("\n")}\n`,
  );
  // Unrelated log file must be ignored.
  writeFileSync(join(logs, "other.jsonl"), JSON.stringify({ type: "other" }) + "\n");
  return dataDir;
}

const SUMMARY = {
  total: 5,
  successRate: 0.8,
  avgCostUsd: 0.12,
  p95LatencyMs: 900,
  timing: { tooEarly: 1, tooLate: 0, missed: 1, duplicate: 0, normal: 3 },
};

const ROWS = [
  { consultationId: "s1:1:1:main_requested", sessionId: "s1", policyRevision: 4 },
  { consultationId: "s1:2:2:verifier", sessionId: "s1", policyRevision: 3 },
  { consultationId: "s2:1:1:main_requested", sessionId: "s2", policyRevision: null },
];

function stubRpc(calls) {
  return async ({ dataDir, query }) => {
    calls.push({ dataDir, query });
    return { summary: SUMMARY, rows: ROWS };
  };
}

function capture() {
  const out = { stdout: "", stderr: "" };
  return {
    out,
    deps: {
      write: (text) => {
        out.stdout += text;
      },
      writeError: (text) => {
        out.stderr += text;
      },
    },
  };
}

test("parseArgs parses flags and rejects bad input", () => {
  const parsed = parseArgs([
    "--data-dir",
    "/tmp/x",
    "--since",
    "2026-12-17T00:00:00.000Z",
    "--until",
    "2026-12-18T00:00:00.000Z",
    "--session",
    "s1",
    "--json",
  ]);
  assert.equal(parsed.dataDir, "/tmp/x");
  assert.equal(parsed.since, Date.parse("2026-12-17T00:00:00.000Z"));
  assert.equal(parsed.until, Date.parse("2026-12-18T00:00:00.000Z"));
  assert.equal(parsed.sessionId, "s1");
  assert.equal(parsed.json, true);

  assert.throws(() => parseArgs(["--bogus"]), /unknown option/);
  assert.throws(() => parseArgs(["--since"]), /missing value/);
  assert.throws(() => parseArgs(["--since", "not-a-date"]), /invalid --since/);
  assert.throws(() => parseArgs(["--since", "2000", "--until", "1000"]), /must not be after/);
  assert.equal(parseTimeArg("1000", "--since"), 1000);
});

test("text report aggregates telemetry and host-core experience", async () => {
  const dataDir = makeDataDir();
  try {
    const calls = [];
    const { out, deps } = capture();
    const code = await runCli(["--data-dir", dataDir], { ...deps, callRpc: stubRpc(calls) });
    assert.equal(code, 0);
    assert.deepEqual(calls[0].query, {});
    assert.match(out.stdout, /MoA experience report/);
    assert.match(out.stdout, /total=5 successRate=80\.0% avgCostUsd=\$0\.1200 p95LatencyMs=900/);
    assert.match(out.stdout, /timing: tooEarly=1 tooLate=0 missed=1 duplicate=0 normal=3/);
    assert.match(out.stdout, /consultations=1 injected=1 adopted=1 notAdopted=1 skipped=1 experienceRecorded=1/);
    assert.match(out.stdout, /tasks=4 outcomes: failure=1 success=3/);
    assert.match(out.stdout, /taskTiming: tooEarly=1 tooLate=0 missed=1 duplicate=0 normal=1/);
    assert.match(out.stdout, /taskCost: \$0\.7500/);
    assert.match(out.stdout, /tokens: main=115 reference=225 decision=60/);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("--json emits the merged report with source counters", async () => {
  const dataDir = makeDataDir();
  try {
    const calls = [];
    const { out, deps } = capture();
    const code = await runCli(["--data-dir", dataDir, "--json"], {
      ...deps,
      callRpc: stubRpc(calls),
    });
    assert.equal(code, 0);
    const report = JSON.parse(out.stdout);
    assert.deepEqual(report.filters, { since: null, until: null, sessionId: null });
    assert.equal(report.sources.telemetryFiles.length, 2);
    assert.ok(report.sources.telemetryFiles.every((file) => !file.endsWith("other.jsonl")));
    assert.equal(report.sources.telemetryEventsRead, 10);
    assert.equal(report.sources.telemetryEventsIncluded, 10);
    assert.equal(report.sources.telemetryDuplicatesRemoved, 1);
    assert.equal(report.sources.telemetryMalformedLines, 1);
    assert.equal(report.sources.experienceRows, 3);
    assert.deepEqual(report.experience, {
      total: 5,
      successRate: 0.8,
      avgCostUsd: 0.12,
      p95LatencyMs: 900,
      timing: { tooEarly: 1, tooLate: 0, missed: 1, duplicate: 0, normal: 3 },
      policyRevisions: [3, 4],
    });
    assert.equal(report.telemetry.consultations, 1);
    assert.equal(report.telemetry.injected, 1);
    assert.equal(report.telemetry.adopted, 1);
    assert.equal(report.telemetry.notAdopted, 1);
    assert.equal(report.telemetry.skipped, 1);
    assert.equal(report.telemetry.experienceRecorded, 1);
    assert.deepEqual(report.telemetry.policyRevisions, [3]);
    assert.equal(report.telemetry.tasks.total, 4);
    assert.deepEqual(report.telemetry.tasks.outcomes, { success: 3, failure: 1 });
    assert.deepEqual(report.telemetry.tasks.timing, {
      tooEarly: 1,
      tooLate: 0,
      missed: 1,
      duplicate: 0,
      normal: 1,
    });
    assert.equal(report.telemetry.tasks.unclassifiedTiming, 1);
    assert.equal(report.telemetry.tasks.costUsd, 0.75);
    assert.equal(report.telemetry.tasks.costSamples, 2);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("--since/--until/--session filter telemetry and forward the query to RPC", async () => {
  const dataDir = makeDataDir();
  try {
    const calls = [];
    const { out, deps } = capture();
    const code = await runCli(
      [
        "--data-dir",
        dataDir,
        "--since",
        "1500",
        "--until",
        "2600",
        "--session",
        "s1",
        "--json",
      ],
      { ...deps, callRpc: stubRpc(calls) },
    );
    assert.equal(code, 0);
    assert.deepEqual(calls[0].query, { since: 1500, until: 2600, sessionId: "s1" });
    const report = JSON.parse(out.stdout);
    assert.deepEqual(report.filters, { since: 1500, until: 2600, sessionId: "s1" });
    assert.equal(report.sources.telemetryEventsIncluded, 2);
    assert.equal(report.telemetry.consultations, 0);
    assert.equal(report.telemetry.tasks.total, 1);
    assert.deepEqual(report.telemetry.tasks.outcomes, { success: 1 });
    assert.equal(report.telemetry.tasks.costUsd, 0.25);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("--session only includes that session across rotated files", async () => {
  const dataDir = makeDataDir();
  try {
    const calls = [];
    const { out, deps } = capture();
    const code = await runCli(["--data-dir", dataDir, "--session", "s2", "--json"], {
      ...deps,
      callRpc: stubRpc(calls),
    });
    assert.equal(code, 0);
    assert.deepEqual(calls[0].query, { sessionId: "s2" });
    const report = JSON.parse(out.stdout);
    assert.equal(report.telemetry.consultations, 0);
    assert.equal(report.telemetry.tasks.total, 2);
    assert.deepEqual(report.telemetry.tasks.outcomes, { success: 2 });
    assert.equal(report.telemetry.tasks.timing.missed, 1);
    assert.equal(report.telemetry.tasks.unclassifiedTiming, 1);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("RPC failure exits 1 with a diagnostic on stderr", async () => {
  const dataDir = makeDataDir();
  try {
    const { out, deps } = capture();
    const code = await runCli(["--data-dir", dataDir, "--json"], {
      ...deps,
      callRpc: async () => {
        throw new Error("host exited code=1");
      },
    });
    assert.equal(code, 1);
    assert.equal(out.stdout, "");
    assert.match(out.stderr, /host-core RPC failed: host exited code=1/);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("unreadable telemetry source exits 1", async () => {
  const emptyDir = mkdtempSync(join(tmpdir(), "moa-report-empty-"));
  try {
    const calls = [];
    const { out, deps } = capture();
    const code = await runCli(["--data-dir", emptyDir], {
      ...deps,
      callRpc: stubRpc(calls),
    });
    assert.equal(code, 1);
    assert.equal(out.stdout, "");
    assert.match(out.stderr, /telemetry source unreadable/);
  } finally {
    rmSync(emptyDir, { recursive: true, force: true });
  }
});

test("invalid arguments exit 1 without touching sources", async () => {
  let rpcCalled = false;
  const { out, deps } = capture();
  const code = await runCli(["--nope"], {
    ...deps,
    callRpc: async () => {
      rpcCalled = true;
      return { summary: SUMMARY, rows: [] };
    },
  });
  assert.equal(code, 1);
  assert.equal(rpcCalled, false);
  assert.match(out.stderr, /unknown option: --nope/);
});
