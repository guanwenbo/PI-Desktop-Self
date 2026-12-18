import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  ARMS,
  PASS_LINES,
  TARGET_TASK_COUNT,
  applyPerTaskCaps,
  buildPlan,
  cacheKey,
  configHashForArm,
  createFileCache,
  createMemoryCache,
  evaluateGates,
  formatPlan,
  loadTasksFile,
  parseArgs,
  parseTasks,
  runCli,
  summarizeArm,
} from "./moa-eval-compare.mjs";

function makeTasks(count = TARGET_TASK_COUNT) {
  return Array.from({ length: count }, (_, index) => ({
    id: `task-${index + 1}`,
    prompt: `Do task ${index + 1}`,
  }));
}

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), `moa-compare-${prefix}-`));
}

function writeJson(dir, name, value) {
  const path = join(dir, name);
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
  return path;
}

function passingExperienceLoop() {
  return {
    trajectories: 70,
    targetTasks: 30,
    baselinePassRate: 0.7,
    optimizedPassRate: 0.76,
    baselineCostUsd: 5,
    optimizedCostUsd: 5,
  };
}

const MODEL_ARGS = [
  "--main",
  "prov/main",
  "--reference",
  "prov/ref",
  "--strong",
  "prov/strong",
  "--judge",
  "prov/judge",
];

function baseSummaries() {
  return {
    "old-strategy": { successRate: 0.9, avgCostUsd: 1.0, p95LatencyMs: 1000 },
    moa: { successRate: 0.92, avgCostUsd: 1.0, p95LatencyMs: 1200 },
    "strong-ref": { successRate: 0.95, avgCostUsd: 4.0, p95LatencyMs: 2000 },
  };
}

function baseGateInput(overrides = {}) {
  return {
    summaries: { ...baseSummaries(), ...(overrides.summaries ?? {}) },
    results: overrides.results ?? [],
    taskCount: overrides.taskCount ?? 30,
    experienceLoop: "experienceLoop" in overrides ? overrides.experienceLoop : passingExperienceLoop(),
  };
}

function gateCheck(result, id) {
  return result.gates.checks.find((check) => check.id === id);
}

function isGatePassed(gates, id) {
  return gates.checks.find((check) => check.id === id)?.passed === true;
}

function runnerSpy(impl) {
  const calls = [];
  return {
    calls,
    runTask: async (input) => {
      calls.push(input);
      return impl(input);
    },
  };
}

function passingResult({ arm }) {
  return {
    ok: true,
    tokens: 1000,
    costUsd: arm === "moa" ? 0.4 : 1,
    latencyMs: 1000,
    judgeScore: 0.95,
  };
}

test("pass lines match design 6.3 / 6.4 and AC-12", () => {
  assert.deepEqual(ARMS, ["old-strategy", "moa", "strong-ref"]);
  assert.equal(TARGET_TASK_COUNT, 30);
  assert.equal(PASS_LINES.judgePassScore, 0.8);
  assert.equal(PASS_LINES.strongRefSuccessRatio, 0.95);
  assert.equal(PASS_LINES.maxCostVsOld, 1.2);
  assert.equal(PASS_LINES.maxCostVsStrongRef, 0.5);
  assert.equal(PASS_LINES.maxP95LatencyVsOld, 1.5);
  assert.equal(PASS_LINES.experienceLoopTrajectories, 70);
  assert.equal(PASS_LINES.experienceLoopTargetTasks, 30);
  assert.equal(PASS_LINES.experienceLoopGainPp, 5);
});

test("parseArgs defaults, explicit flags and validation", () => {
  const parsed = parseArgs([], {});
  assert.deepEqual(parsed.arms, ARMS);
  assert.equal(parsed.dryRun, false);
  assert.equal(parsed.perTaskTokens, 2_000_000);
  assert.equal(parsed.perTaskTimeoutMs, 1_800_000);
  const custom = parseArgs(
    [
      "--dry-run",
      "--tasks-file",
      "tasks.json",
      "--arms=old-strategy,strong-ref",
      "--per-task-tokens",
      "5000",
      "--budget-usd",
      "0.01",
      "--only",
      "task-1",
    ],
    {},
  );
  assert.equal(custom.dryRun, true);
  assert.equal(custom.tasksFile, "tasks.json");
  assert.deepEqual(custom.arms, ["old-strategy", "strong-ref"]);
  assert.equal(custom.perTaskTokens, 5000);
  assert.equal(custom.budgetUsd, 0.01);
  assert.equal(custom.only, "task-1");
  assert.equal(parseArgs([], { MOA_EVAL_PER_TASK_TOKENS: "42" }).perTaskTokens, 42);
  assert.throws(() => parseArgs(["--arms", "moa,nope"], {}), /invalid --arms/);
  assert.throws(() => parseArgs(["--per-task-tokens", "0"], {}), /positive integer/);
  assert.throws(() => parseArgs(["--wat"], {}), /unknown option/);
});

test("parseTasks and loadTasksFile accept arrays, wrapped objects and JSONL", () => {
  const tasks = makeTasks(2);
  assert.deepEqual(parseTasks(JSON.stringify(tasks)).map((task) => task.id), ["task-1", "task-2"]);
  assert.deepEqual(
    parseTasks(JSON.stringify({ tasks })).map((task) => task.id),
    ["task-1", "task-2"],
  );
  assert.deepEqual(
    parseTasks(tasks.map((task) => JSON.stringify(task)).join("\n")).map((task) => task.id),
    ["task-1", "task-2"],
  );
  assert.throws(() => parseTasks("[]"), /no task set/);
  assert.throws(() => parseTasks(JSON.stringify([{ id: "a", prompt: "p" }, { id: "a", prompt: "q" }])), /duplicate task id/);
  assert.throws(() => parseTasks(JSON.stringify([{ id: "a" }])), /missing "prompt"/);
  assert.throws(() => loadTasksFile(join(tmpdir(), "definitely-missing-moa-tasks.json")), /no task set/);
  assert.throws(() => loadTasksFile(""), /no task set/);
});

test("dry-run plans every arm/task combo without sending any request", async () => {
  const dir = tempDir("dry");
  try {
    const tasksFile = writeJson(dir, "tasks.json", makeTasks());
    const cacheDir = join(dir, "cache");
    const events = { calls: [] };
    const out = [];
    const err = [];
    const code = await runCli(
      ["--dry-run", "--tasks-file", tasksFile, "--cache-dir", cacheDir],
      {
        write: (text) => out.push(text),
        writeError: (text) => err.push(text),
        runTask: async () => {
          events.calls.push("called");
          throw new Error("dry-run must not call the runner");
        },
      },
    );
    assert.equal(code, 0);
    assert.equal(events.calls.length, 0);
    assert.equal(err.join(""), "");
    assert.equal(existsSync(join(cacheDir, "cache.json")), false);
    const text = out.join("");
    assert.match(text, /dry run/);
    assert.match(text, /combos: 90 \(cached=0 pending=90\)/);
    assert.match(text, /perTaskTokens=2000000 perTaskTimeoutMs=1800000/);
    assert.match(text, /budget: unlimited/);
    assert.match(text, /estimatedCostUsd: n\/a/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("dry-run estimates cost from a pricing file", async () => {
  const dir = tempDir("dry-price");
  try {
    const tasksFile = writeJson(dir, "tasks.json", makeTasks());
    const pricingFile = writeJson(dir, "pricing.json", {
      "prov/main": { inputPerMTok: 1, outputPerMTok: 1 },
      "prov/ref": { inputPerMTok: 1, outputPerMTok: 1 },
      "prov/strong": { inputPerMTok: 10, outputPerMTok: 10 },
    });
    const out = [];
    const code = await runCli(
      [
        "--dry-run",
        "--tasks-file",
        tasksFile,
        "--cache-dir",
        join(dir, "cache"),
        "--pricing-file",
        pricingFile,
        ...MODEL_ARGS,
        "--estimate-tokens-per-task",
        "100000",
      ],
      { write: (text) => out.push(text), writeError: (text) => out.push(text) },
    );
    assert.equal(code, 0);
    // 30 tasks * (old:1 + moa:1 + strong:10) perMTok * 0.1 MTok = 36
    assert.match(out.join(""), /estimatedCostUsd: \$36/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("missing or invalid task set errors clearly and sends nothing", async () => {
  const dir = tempDir("notasks");
  try {
    const out = [];
    const err = [];
    const runner = runnerSpy(passingResult);
    const codeMissingFlag = await runCli(["--dry-run"], {
      write: (text) => out.push(text),
      writeError: (text) => err.push(text),
      runTask: runner.runTask,
    });
    assert.notEqual(codeMissingFlag, 0);
    assert.match(err.join(""), /no task set: --tasks-file <path> is required/);
    assert.equal(runner.calls.length, 0);

    err.length = 0;
    const codeMissingFile = await runCli(["--dry-run", "--tasks-file", join(dir, "nope.json")], {
      write: (text) => out.push(text),
      writeError: (text) => err.push(text),
      runTask: runner.runTask,
    });
    assert.notEqual(codeMissingFile, 0);
    assert.match(err.join(""), /no task set: cannot read/);

    const emptyFile = join(dir, "empty.json");
    writeFileSync(emptyFile, "[]");
    err.length = 0;
    const codeEmpty = await runCli(["--dry-run", "--tasks-file", emptyFile], {
      write: (text) => out.push(text),
      writeError: (text) => err.push(text),
      runTask: runner.runTask,
    });
    assert.notEqual(codeEmpty, 0);
    assert.match(err.join(""), /no task set/);
    assert.equal(runner.calls.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("real run refuses without explicit model parameters and makes no request", async () => {
  const dir = tempDir("nomodels");
  try {
    const tasksFile = writeJson(dir, "tasks.json", makeTasks());
    const runner = runnerSpy(passingResult);
    const err = [];
    const code = await runCli(["--tasks-file", tasksFile, "--cache-dir", join(dir, "cache")], {
      write: () => {},
      writeError: (text) => err.push(text),
      runTask: runner.runTask,
    });
    assert.equal(code, 2);
    assert.match(err.join(""), /requires explicit model parameters; missing --main, --reference, --strong, --judge/);
    assert.equal(runner.calls.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("hard gates pass on the release threshold", () => {
  const gates = evaluateGates(baseGateInput());
  assert.equal(gates.passed, true, JSON.stringify(gates.checks, null, 2));
  for (const id of [
    "task-set",
    "success-not-regressed-vs-old",
    "success-vs-strong-ref",
    "cost-vs-old",
    "cost-vs-strong-ref",
    "p95-vs-old",
    "experience-loop",
  ]) {
    assert.equal(isGatePassed(gates, id), true, id);
  }
});

test("each gate metric fails independently when violated", () => {
  const cases = [
    {
      name: "too few tasks",
      input: baseGateInput({ taskCount: 29 }),
      id: "task-set",
    },
    {
      name: "moa success regresses vs old",
      input: baseGateInput({
        summaries: { "old-strategy": { successRate: 0.95, avgCostUsd: 1.0, p95LatencyMs: 1000 } },
      }),
      id: "success-not-regressed-vs-old",
    },
    {
      name: "moa success below strong-ref * 0.95",
      input: baseGateInput({
        summaries: { "strong-ref": { successRate: 0.98, avgCostUsd: 4.0, p95LatencyMs: 2000 } },
      }),
      id: "success-vs-strong-ref",
    },
    {
      name: "moa cost above old * 1.2",
      input: baseGateInput({
        summaries: { moa: { successRate: 0.92, avgCostUsd: 1.21, p95LatencyMs: 1200 } },
      }),
      id: "cost-vs-old",
    },
    {
      name: "moa cost above strong-ref * 0.50",
      input: baseGateInput({
        summaries: {
          "old-strategy": { successRate: 0.9, avgCostUsd: 10.0, p95LatencyMs: 1000 },
          moa: { successRate: 0.92, avgCostUsd: 2.01, p95LatencyMs: 1200 },
          "strong-ref": { successRate: 0.95, avgCostUsd: 4.0, p95LatencyMs: 2000 },
        },
      }),
      id: "cost-vs-strong-ref",
    },
    {
      name: "moa p95 above old * 1.5",
      input: baseGateInput({
        summaries: {
          "old-strategy": { successRate: 0.9, avgCostUsd: 1.0, p95LatencyMs: 700 },
          moa: { successRate: 0.92, avgCostUsd: 1.0, p95LatencyMs: 1200 },
        },
      }),
      id: "p95-vs-old",
    },
    {
      name: "experience loop gain below 5pp",
      input: baseGateInput({
        experienceLoop: { ...passingExperienceLoop(), optimizedPassRate: 0.74 },
      }),
      id: "experience-loop",
    },
    {
      name: "experience loop cost increased",
      input: baseGateInput({
        experienceLoop: { ...passingExperienceLoop(), optimizedCostUsd: 6 },
      }),
      id: "experience-loop",
    },
    {
      name: "experience loop needs 70 trajectories",
      input: baseGateInput({
        experienceLoop: { ...passingExperienceLoop(), trajectories: 69 },
      }),
      id: "experience-loop",
    },
    {
      name: "experience loop evidence missing",
      input: baseGateInput({ experienceLoop: null }),
      id: "experience-loop",
    },
  ];
  for (const item of cases) {
    const gates = evaluateGates(item.input);
    assert.equal(gates.passed, false, `${item.name} should fail overall`);
    assert.equal(isGatePassed(gates, item.id), false, `${item.name} should fail ${item.id}`);
  }
});

test("paired comparison uses per-task results when supplied", () => {
  const base = baseGateInput();
  // Old passes task-1, MoA passes task-2: paired pass counts equal -> no regression.
  const equal = [
    { taskId: "task-1", arm: "old-strategy", ok: true },
    { taskId: "task-2", arm: "old-strategy", ok: false },
    { taskId: "task-1", arm: "moa", ok: false },
    { taskId: "task-2", arm: "moa", ok: true },
  ];
  assert.equal(isGatePassed(evaluateGates({ ...base, results: equal }), "success-not-regressed-vs-old"), true);

  const regressed = [
    { taskId: "task-1", arm: "old-strategy", ok: true },
    { taskId: "task-1", arm: "moa", ok: false },
  ];
  const gates = evaluateGates({ ...base, results: regressed });
  const check = gateCheck({ gates }, "success-not-regressed-vs-old");
  assert.equal(check.passed, false);
  assert.deepEqual(check.actual.regressions, ["task-1"]);
});

test("cache hits skip the runner and config hash invalidates the cache", async () => {
  const dir = tempDir("cache");
  try {
    const tasksFile = writeJson(dir, "tasks.json", makeTasks());
    const looppFile = writeJson(dir, "loop.json", passingExperienceLoop());
    const cacheDir = join(dir, "cache");
    const args = [
      "--tasks-file",
      tasksFile,
      "--cache-dir",
      cacheDir,
      "--experience-loop",
      looppFile,
      ...MODEL_ARGS,
    ];
    const first = runnerSpy(passingResult);
    const code1 = await runCli(args, { write: () => {}, writeError: () => {}, runTask: first.runTask });
    assert.equal(code1, 0, "passing run should exit 0");
    assert.equal(first.calls.length, 90);
    assert.ok(existsSync(join(cacheDir, "cache.json")));

    const second = runnerSpy(passingResult);
    const out = [];
    const code2 = await runCli(args, {
      write: (text) => out.push(text),
      writeError: () => {},
      runTask: second.runTask,
    });
    assert.equal(code2, 0);
    assert.equal(second.calls.length, 0, "cached run must not call the runner");
    assert.match(out.join(""), /gates: PASS/);

    // Changing a model spec changes the config hash and misses the cache.
    const third = runnerSpy(passingResult);
    const changedArgs = args.map((arg) => (arg === "prov/judge" ? "prov/judge-2" : arg));
    await runCli(changedArgs, { write: () => {}, writeError: () => {}, runTask: third.runTask });
    assert.equal(third.calls.length, 90);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cache key is (taskId, arm, configHash) and file cache reloads", () => {
  const dir = tempDir("cachefile");
  try {
    const config = {
      main: "p/main",
      reference: "p/ref",
      decision: "p/main",
      strong: "p/strong",
      judge: "p/judge",
      perTaskTokens: 1000,
      perTaskTimeoutMs: 5000,
      judgePassScore: 0.8,
      pricing: null,
    };
    const oldHash = configHashForArm("old-strategy", config);
    const moaHash = configHashForArm("moa", config);
    assert.notEqual(oldHash, moaHash);
    assert.notEqual(cacheKey("t1", "old-strategy", oldHash), cacheKey("t1", "moa", oldHash));
    assert.notEqual(cacheKey("t1", "moa", oldHash), cacheKey("t1", "moa", moaHash));

    const config2 = { ...config, judge: "p/judge2" };
    assert.notEqual(configHashForArm("moa", config), configHashForArm("moa", config2));

    const file = join(dir, "cache.json");
    const cache = createFileCache(file);
    const key = cacheKey("t1", "moa", moaHash);
    cache.set(key, { ok: true, tokens: 10, costUsd: 0.1, latencyMs: 100 });
    const reloaded = createFileCache(file);
    assert.deepEqual(reloaded.get(key), { ok: true, tokens: 10, costUsd: 0.1, latencyMs: 100 });
    assert.equal(reloaded.has(key), true);
    assert.equal(JSON.parse(readFileSync(file, "utf8"))[key].ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("arm switching runs only selected arms and reports missing-arm failure", async () => {
  const dir = tempDir("arms");
  try {
    const tasksFile = writeJson(dir, "tasks.json", makeTasks(4));
    const cacheDir = join(dir, "cache");
    const runner = runnerSpy(passingResult);
    const err = [];
    const code = await runCli(
      [
        "--tasks-file",
        tasksFile,
        "--cache-dir",
        cacheDir,
        "--arms",
        "old-strategy,strong-ref",
        ...MODEL_ARGS,
      ],
      { write: () => {}, writeError: (text) => err.push(text), runTask: runner.runTask },
    );
    assert.equal(code, 1, "missing moa arm must fail the gate");
    assert.equal(runner.calls.length, 8);
    assert.deepEqual(
      [...new Set(runner.calls.map((call) => call.arm))].sort(),
      ["old-strategy", "strong-ref"],
    );
    assert.equal(err.join(""), "");

    const onlyMoa = runnerSpy(passingResult);
    await runCli(
      ["--tasks-file", tasksFile, "--cache-dir", join(dir, "cache2"), "--arms", "moa", ...MODEL_ARGS],
      { write: () => {}, writeError: () => {}, runTask: onlyMoa.runTask },
    );
    assert.equal(onlyMoa.calls.length, 4);
    assert.ok(onlyMoa.calls.every((call) => call.arm === "moa"));

    const noMatch = await runCli(
      ["--dry-run", "--tasks-file", tasksFile, "--arms", "nope"],
      { write: () => {}, writeError: () => {} },
    );
    assert.equal(noMatch, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("no spending cap blocks the run: tiny --budget-usd and env are ignored", async () => {
  const dir = tempDir("budget");
  try {
    const tasksFile = writeJson(dir, "tasks.json", makeTasks());
    const loopFile = writeJson(dir, "loop.json", passingExperienceLoop());
    const runner = runnerSpy(passingResult);
    const out = [];
    const code = await runCli(
      [
        "--tasks-file",
        tasksFile,
        "--cache-dir",
        join(dir, "cache"),
        "--experience-loop",
        loopFile,
        "--budget-usd",
        "0.0001",
        ...MODEL_ARGS,
      ],
      {
        env: { ...process.env, MOA_EVAL_BUDGET_USD: "0" },
        write: (text) => out.push(text),
        writeError: () => {},
        runTask: runner.runTask,
      },
    );
    assert.equal(code, 0, "budget must never block the release run");
    assert.equal(runner.calls.length, 90);
    assert.match(out.join(""), /budget: unlimited/);
    assert.doesNotMatch(out.join(""), /budget exceeded|budget.*abort/i);

    // Without --budget-usd at all the run is still allowed.
    const second = runnerSpy(passingResult);
    const code2 = await runCli(
      [
        "--tasks-file",
        tasksFile,
        "--cache-dir",
        join(dir, "cache2"),
        "--experience-loop",
        loopFile,
        ...MODEL_ARGS,
      ],
      { write: () => {}, writeError: () => {}, runTask: second.runTask },
    );
    assert.equal(code2, 0);
    assert.equal(second.calls.length, 90);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("per-task token and time caps fail the task and are recorded", () => {
  const caps = { perTaskTokens: 1000, perTaskTimeoutMs: 5000 };
  assert.equal(applyPerTaskCaps({ ok: true, tokens: 1000, latencyMs: 5000 }, caps).ok, true);

  const overTokens = applyPerTaskCaps({ ok: true, tokens: 1001, latencyMs: 100 }, caps);
  assert.equal(overTokens.ok, false);
  assert.equal(overTokens.failureReason, "token-cap");

  const overTime = applyPerTaskCaps({ ok: true, tokens: 10, latencyMs: 5001 }, caps);
  assert.equal(overTime.ok, false);
  assert.equal(overTime.failureReason, "timeout");

  const timedOut = applyPerTaskCaps({ ok: true, tokens: 10, latencyMs: 10, timedOut: true }, caps);
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.failureReason, "timeout");
  assert.equal(applyPerTaskCaps({ ok: false, tokens: 10, latencyMs: 10 }, caps).ok, false);
});

test("runCli caps over-limit tasks, caches the capped failure, and fails gates", async () => {
  const dir = tempDir("caps");
  try {
    const tasksFile = writeJson(dir, "tasks.json", makeTasks(3));
    const loopFile = writeJson(dir, "loop.json", passingExperienceLoop());
    const cacheDir = join(dir, "cache");
    const runner = runnerSpy(({ arm }) => ({
      ...passingResult({ arm }),
      tokens: arm === "moa" ? 500 : 1000,
    }));
    const code = await runCli(
      [
        "--tasks-file",
        tasksFile,
        "--cache-dir",
        cacheDir,
        "--experience-loop",
        loopFile,
        "--per-task-tokens",
        "600",
        ...MODEL_ARGS,
      ],
      { write: () => {}, writeError: () => {}, runTask: runner.runTask },
    );
    assert.equal(code, 1);
    assert.equal(runner.calls.length, 9);
    const cache = createFileCache(join(cacheDir, "cache.json"));
    const entries = Object.values(JSON.parse(readFileSync(join(cacheDir, "cache.json"), "utf8")));
    assert.equal(entries.length, 9);
    assert.ok(cache);
    const oldRows = entries.filter((row) => row.arm === "old-strategy");
    assert.ok(oldRows.every((row) => row.ok === false && row.failureReason === "token-cap"));
    const moaRows = entries.filter((row) => row.arm === "moa");
    assert.ok(moaRows.every((row) => row.ok === true));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("interrupted run resumes from cached results without repeating work", async () => {
  const dir = tempDir("resume");
  try {
    const tasksFile = writeJson(dir, "tasks.json", makeTasks(4));
    const cacheDir = join(dir, "cache");
    const args = [
      "--tasks-file",
      tasksFile,
      "--cache-dir",
      cacheDir,
      "--arms",
      "moa",
      ...MODEL_ARGS,
    ];
    let calls = 0;
    const first = await runCli(args, {
      write: () => {},
      writeError: () => {},
      runTask: async (input) => {
        calls += 1;
        return passingResult(input);
      },
      isInterrupted: () => calls >= 2,
    });
    assert.equal(first, 130);
    assert.equal(calls, 2);
    const cacheAfterInterrupt = JSON.parse(readFileSync(join(cacheDir, "cache.json"), "utf8"));
    assert.equal(Object.keys(cacheAfterInterrupt).length, 2);

    const resumed = runnerSpy(passingResult);
    const code = await runCli(args, {
      write: () => {},
      writeError: () => {},
      runTask: resumed.runTask,
    });
    assert.equal(resumed.calls.length, 2, "already-cached combos must not run again");
    assert.equal(calls + resumed.calls.length, 4);
    assert.equal(code, 1, "only the moa arm was run so gates fail");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("summarizeArm computes success rate, avg cost and nearest-rank P95", () => {
  const results = [];
  for (let index = 1; index <= 20; index += 1) {
    results.push({
      taskId: `t${index}`,
      arm: "moa",
      ok: index <= 10,
      tokens: 100,
      costUsd: index,
      latencyMs: index * 10,
    });
  }
  const summary = summarizeArm(results, "moa");
  assert.equal(summary.total, 20);
  assert.equal(summary.passed, 10);
  assert.equal(summary.successRate, 0.5);
  assert.equal(summary.avgCostUsd, 10.5);
  assert.equal(summary.p95LatencyMs, 190);
  assert.equal(summary.totalTokens, 2000);

  const unknownCost = summarizeArm(
    [{ taskId: "t1", arm: "moa", ok: true, tokens: 1, costUsd: null, latencyMs: 5 }],
    "moa",
  );
  assert.equal(unknownCost.avgCostUsd, null);
  const gates = evaluateGates({
    summaries: {
      "old-strategy": { successRate: 0.9, avgCostUsd: 1, p95LatencyMs: 10 },
      moa: { successRate: 1, avgCostUsd: null, p95LatencyMs: 10 },
      "strong-ref": { successRate: 1, avgCostUsd: 1, p95LatencyMs: 10 },
    },
    taskCount: 30,
    experienceLoop: passingExperienceLoop(),
  });
  assert.equal(isGatePassed(gates, "cost-vs-old"), false);
  assert.equal(isGatePassed(gates, "cost-vs-strong-ref"), false);
});

test("buildPlan counts cache hits and formatPlan explains the limits", () => {
  const config = {
    main: "p/main",
    reference: "p/ref",
    decision: "p/main",
    strong: "p/strong",
    judge: "p/judge",
    perTaskTokens: 100,
    perTaskTimeoutMs: 1000,
    pricing: null,
  };
  const tasks = makeTasks(2);
  const cache = createMemoryCache();
  const plan = buildPlan({ tasks, arms: ARMS, config, cache, pricing: null, estimateTokensPerTask: 10 });
  assert.equal(plan.combos, 6);
  assert.equal(plan.cached, 0);
  plan.items.slice(0, 2).forEach((item) => cache.set(item.key, { ok: true }));
  const cachedPlan = buildPlan({ tasks, arms: ARMS, config, cache, pricing: null, estimateTokensPerTask: 10 });
  assert.equal(cachedPlan.cached, 2);
  assert.equal(cachedPlan.pending, 4);
  assert.equal(cachedPlan.maxTokensRemaining, 400);
  assert.equal(cachedPlan.budget.enforced, false);
  const text = formatPlan({ plan: cachedPlan, tasksFile: "/tmp/tasks.json" });
  assert.match(text, /MoA compare plan \(dry run/);
  assert.match(text, /cached=2 pending=4/);
  assert.match(text, /budget: unlimited/);
});
