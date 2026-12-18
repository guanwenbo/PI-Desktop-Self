#!/usr/bin/env node
/**
 * Pre-release 30-task three-arm comparison eval
 * (REQ-20261217-pi-moa-mode, T-30, design 6.1 / 6.4, AC-12).
 *
 * Three arms over the same real tasks:
 *   old-strategy  strategy mode with the legacy `strategyReference` heuristic
 *   moa           strategy mode with the new MoA model group (verifier + scoring)
 *   strong-ref    the strong reference model alone (single model, no consultation)
 *
 * Pass lines are hard gates (see `evaluateGates`):
 *   - 30 real tasks, 3 arms
 *   - MoA success rate not below old strategy (paired) and >= strong-ref * 0.95
 *   - MoA per-task cost <= old strategy * 1.2 and <= strong-ref * 0.50
 *   - MoA P95 latency <= old strategy * 1.5
 *   - experience loop: 70 trajectories -> 30 target tasks gains >= 5pp, cost not up
 *
 * There is NO spending cap (user decision 2026-12-17): `--budget-usd` is
 * accepted only for CLI compatibility and never blocks a run. `--dry-run`
 * prints the plan / cost estimate without sending any request; per-task token
 * and time ceilings still apply; results are cached by
 * (taskId, arm, configHash) so an interrupted run resumes where it stopped.
 *
 * Real paid calls happen only in a non-dry-run with explicit task file and
 * model parameters. This script never touches SQLite directly (it goes through
 * the same Host + DesktopAgentRuntime path as `scripts/moa-eval.mjs`) and
 * never writes credentials.
 *
 * Usage:
 *   node scripts/moa-eval-compare.mjs --dry-run --tasks-file <tasks.json>
 *   node scripts/moa-eval-compare.mjs --tasks-file <tasks.json> \
 *     --data-dir ~/.pi-desktop --main "provider/main" --reference "provider/ref" \
 *     --strong "provider/strong" --judge "provider/judge" [--decision "provider/dec"] \
 *     [--arms old-strategy,moa,strong-ref] [--cache-dir <dir>] [--out <report.json>] \
 *     [--pricing-file <prices.json>] [--experience-loop <loop.json>] \
 *     [--per-task-tokens N] [--per-task-timeout-ms N] [--json]
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { DesktopAgentRuntime } from "../packages/agent-runtime/dist/runtime.js";
import { PROTOCOL_VERSION } from "../packages/shared/dist/protocol.js";
import { Host, resolveHostBinary } from "./e2e/host.mjs";
import { MOA_JUDGE_PASS_SCORE, judgeScore } from "./moa-eval-replay.mjs";
import { buildRuntimeMoaConfig } from "./moa-eval-stub.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");

export const ARMS = ["old-strategy", "moa", "strong-ref"];
export const TARGET_TASK_COUNT = 30;

/** Hard pass lines from design 6.3 / 6.4 and AC-12. */
export const PASS_LINES = {
  judgePassScore: MOA_JUDGE_PASS_SCORE,
  strongRefSuccessRatio: 0.95,
  maxCostVsOld: 1.2,
  maxCostVsStrongRef: 0.5,
  maxP95LatencyVsOld: 1.5,
  experienceLoopTrajectories: 70,
  experienceLoopTargetTasks: 30,
  experienceLoopGainPp: 5,
};

/** Conservative per-task ceilings; override with MOA_EVAL_PER_TASK_* or flags. */
export const DEFAULT_PER_TASK_TOKENS = 2_000_000;
export const DEFAULT_PER_TASK_TIMEOUT_MS = 30 * 60 * 1000;
export const DEFAULT_ESTIMATE_TOKENS_PER_TASK = 200_000;

export const USAGE = `Usage: node scripts/moa-eval-compare.mjs [options]

Options:
  --tasks-file <path>             Real task set (JSON array, {"tasks":[...]} or JSONL)
  --arms <a,b,c>                  Arms to run (default: old-strategy,moa,strong-ref)
  --dry-run                       Print plan / cost estimate; send no requests
  --data-dir <dir>                App data directory (default: ~/.pi-desktop)
  --main <provider/model>         Primary model for old-strategy and moa arms
  --reference <provider/model>    Reference model (old strategy + MoA route)
  --decision <provider/model>     MoA decision model (default: --main)
  --strong <provider/model>       Strong reference model for the strong-ref arm
  --judge <provider/model>        Judge model (score >= 0.8 passes)
  --cache-dir <dir>               Cache directory (default: ~/.pi-desktop/eval-cache/moa-eval-compare)
  --out <path>                    Write the JSON report to this path
  --pricing-file <path>           JSON {"provider/model": {inputPerMTok, outputPerMTok}}
  --experience-loop <path>        JSON evidence for the 70 -> 30 experience-loop gate
  --per-task-tokens <n>           Per-task token ceiling (default ${DEFAULT_PER_TASK_TOKENS})
  --per-task-timeout-ms <n>       Per-task time ceiling in ms (default ${DEFAULT_PER_TASK_TIMEOUT_MS})
  --estimate-tokens-per-task <n>  Dry-run cost estimate input (default ${DEFAULT_ESTIMATE_TOKENS_PER_TASK})
  --budget-usd <n>                Accepted for compatibility only; spending is unlimited
  --only <taskId>                 Run a single task
  --json                          Emit JSON output
  --help                          Show this help
`;

class UsageError extends Error {}

function envInt(raw, fallback, name) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new UsageError(`invalid ${name}: ${raw}`);
  }
  return value;
}

function positiveInt(raw, flag) {
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new UsageError(`${flag} must be a positive integer (got ${raw})`);
  }
  return value;
}

export function parseArgs(argv, env = process.env) {
  const out = {
    tasksFile: null,
    arms: [...ARMS],
    dryRun: false,
    json: false,
    help: false,
    dataDir: join(homedir(), ".pi-desktop"),
    main: null,
    reference: null,
    decision: null,
    strong: null,
    judge: null,
    cacheDir: join(homedir(), ".pi-desktop", "eval-cache", "moa-eval-compare"),
    out: null,
    pricingFile: null,
    experienceLoop: null,
    only: null,
    perTaskTokens: envInt(env.MOA_EVAL_PER_TASK_TOKENS, DEFAULT_PER_TASK_TOKENS, "MOA_EVAL_PER_TASK_TOKENS"),
    perTaskTimeoutMs: envInt(
      env.MOA_EVAL_PER_TASK_TIMEOUT_MS,
      DEFAULT_PER_TASK_TIMEOUT_MS,
      "MOA_EVAL_PER_TASK_TIMEOUT_MS",
    ),
    estimateTokensPerTask: DEFAULT_ESTIMATE_TOKENS_PER_TASK,
    budgetUsd: null,
  };
  const withValue = new Set([
    "tasks-file",
    "arms",
    "data-dir",
    "main",
    "reference",
    "decision",
    "strong",
    "judge",
    "cache-dir",
    "out",
    "pricing-file",
    "experience-loop",
    "per-task-tokens",
    "per-task-timeout-ms",
    "estimate-tokens-per-task",
    "budget-usd",
    "only",
  ]);
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) throw new UsageError(`unexpected argument: ${arg}`);
    const eq = arg.indexOf("=");
    const flag = eq > 0 ? arg.slice(2, eq) : arg.slice(2);
    const inline = eq > 0 ? arg.slice(eq + 1) : null;
    const takeValue = () => {
      if (inline !== null) return inline;
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new UsageError(`missing value for --${flag}`);
      }
      index += 1;
      return next;
    };
    switch (flag) {
      case "dry-run":
        out.dryRun = true;
        break;
      case "json":
        out.json = true;
        break;
      case "help":
        out.help = true;
        break;
      case "tasks-file":
        out.tasksFile = takeValue();
        break;
      case "arms": {
        const requested = takeValue()
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean);
        if (requested.length === 0) throw new UsageError("--arms requires at least one arm");
        for (const arm of requested) {
          if (!ARMS.includes(arm)) {
            throw new UsageError(`invalid --arms entry "${arm}" (expected ${ARMS.join("|")})`);
          }
        }
        out.arms = [...new Set(requested)];
        break;
      }
      case "data-dir":
        out.dataDir = takeValue();
        break;
      case "main":
        out.main = takeValue();
        break;
      case "reference":
        out.reference = takeValue();
        break;
      case "decision":
        out.decision = takeValue();
        break;
      case "strong":
        out.strong = takeValue();
        break;
      case "judge":
        out.judge = takeValue();
        break;
      case "cache-dir":
        out.cacheDir = takeValue();
        break;
      case "out":
        out.out = takeValue();
        break;
      case "pricing-file":
        out.pricingFile = takeValue();
        break;
      case "experience-loop":
        out.experienceLoop = takeValue();
        break;
      case "per-task-tokens":
        out.perTaskTokens = positiveInt(takeValue(), "--per-task-tokens");
        break;
      case "per-task-timeout-ms":
        out.perTaskTimeoutMs = positiveInt(takeValue(), "--per-task-timeout-ms");
        break;
      case "estimate-tokens-per-task":
        out.estimateTokensPerTask = positiveInt(takeValue(), "--estimate-tokens-per-task");
        break;
      case "budget-usd": {
        // Unlimited quota: parsed for compatibility and reported, never enforced.
        const value = Number(takeValue());
        if (!Number.isFinite(value) || value < 0) throw new UsageError("--budget-usd must be a non-negative number");
        out.budgetUsd = value;
        break;
      }
      case "only":
        out.only = takeValue();
        break;
      default:
        if (withValue.has(flag)) throw new UsageError(`missing value for --${flag}`);
        throw new UsageError(`unknown option: ${arg}`);
    }
  }
  return out;
}

/** Deterministic JSON so config hashes are stable across key orderings. */
export function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
}

function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Hash of the arm configuration; part of the cache key. */
export function configHashForArm(arm, config) {
  return sha256(
    stableStringify({
      schema: 1,
      arm,
      main: config.main ?? null,
      reference: config.reference ?? null,
      decision: config.decision ?? config.main ?? null,
      strong: config.strong ?? null,
      judge: config.judge ?? null,
      perTaskTokens: config.perTaskTokens,
      perTaskTimeoutMs: config.perTaskTimeoutMs,
      judgePassScore: config.judgePassScore ?? PASS_LINES.judgePassScore,
      pricing: config.pricing ?? null,
    }),
  );
}

/** Cache key: (taskId, arm, configHash). */
export function cacheKey(taskId, arm, configHash) {
  return `${taskId}\u0000${arm}\u0000${configHash}`;
}

/** File-backed cache; flushed on every `set` so an interrupted run resumes. */
export function createFileCache(file, deps = {}) {
  const readFileSyncImpl = deps.readFileSync ?? readFileSync;
  const writeFileSyncImpl = deps.writeFileSync ?? writeFileSync;
  const mkdirSyncImpl = deps.mkdirSync ?? mkdirSync;
  let entries = {};
  let loaded = false;
  try {
    const parsed = JSON.parse(readFileSyncImpl(file, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) entries = parsed;
    loaded = true;
  } catch (error) {
    if (error?.code !== "ENOENT") {
      throw new Error(`eval cache unreadable: ${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  let writes = 0;
  return {
    get(key) {
      return Object.prototype.hasOwnProperty.call(entries, key) ? entries[key] : undefined;
    },
    set(key, value) {
      entries[key] = value;
      mkdirSyncImpl(dirname(file), { recursive: true });
      writeFileSyncImpl(file, `${JSON.stringify(entries, null, 2)}\n`, "utf8");
      writes += 1;
    },
    has(key) {
      return Object.prototype.hasOwnProperty.call(entries, key);
    },
    get writeCount() {
      return writes;
    },
    get loaded() {
      return loaded;
    },
  };
}

export function createMemoryCache() {
  const entries = new Map();
  return {
    get: (key) => entries.get(key),
    set: (key, value) => {
      entries.set(key, value);
    },
    has: (key) => entries.has(key),
  };
}

function parseTasksText(text, source) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) throw new Error(`no task set: ${source} is empty`);
  let raw = null;
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) raw = parsed;
    else if (parsed && typeof parsed === "object" && Array.isArray(parsed.tasks)) raw = parsed.tasks;
    else throw new Error('expected a JSON array of tasks or {"tasks":[...]}');
  } catch (error) {
    if (!trimmed.includes("\n")) {
      throw new Error(`invalid task set in ${source}: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      raw = trimmed
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    } catch (lineError) {
      throw new Error(
        `invalid task set in ${source}: ${lineError instanceof Error ? lineError.message : String(lineError)}`,
      );
    }
  }
  if (raw.length === 0) throw new Error(`no task set: ${source} contains no tasks`);
  const tasks = [];
  const seen = new Set();
  raw.forEach((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`invalid task at index ${index} in ${source}: expected an object`);
    }
    const id = typeof entry.id === "string" ? entry.id : typeof entry.name === "string" ? entry.name : "";
    if (!id.trim()) throw new Error(`invalid task at index ${index} in ${source}: missing "id"`);
    if (seen.has(id)) throw new Error(`duplicate task id "${id}" in ${source}`);
    seen.add(id);
    if (typeof entry.prompt !== "string" || !entry.prompt.trim()) {
      throw new Error(`invalid task "${id}" in ${source}: missing "prompt"`);
    }
    tasks.push({ ...entry, id });
  });
  return tasks;
}

/** Parses a task set (JSON array, {"tasks":[...]} or JSONL). */
export function parseTasks(text, source = "tasks") {
  return parseTasksText(text, source);
}

export function loadTasksFile(path, deps = {}) {
  if (!path) {
    throw new Error("no task set: --tasks-file <path> is required (the 30 real tasks)");
  }
  const readFileSyncImpl = deps.readFileSync ?? readFileSync;
  let text;
  try {
    text = readFileSyncImpl(path, "utf8");
  } catch (error) {
    throw new Error(
      `no task set: cannot read ${path} (${error?.code ?? (error instanceof Error ? error.message : String(error))})`,
    );
  }
  return parseTasksText(text, path);
}

export function loadPricingFile(path, deps = {}) {
  const readFileSyncImpl = deps.readFileSync ?? readFileSync;
  let parsed;
  try {
    parsed = JSON.parse(readFileSyncImpl(path, "utf8"));
  } catch (error) {
    throw new Error(`pricing file unreadable (${path}): ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`pricing file must be a JSON object: ${path}`);
  }
  for (const [key, value] of Object.entries(parsed)) {
    if (
      !value ||
      typeof value !== "object" ||
      !Number.isFinite(value.inputPerMTok) ||
      !Number.isFinite(value.outputPerMTok)
    ) {
      throw new Error(`pricing entry "${key}" must have numeric inputPerMTok and outputPerMTok`);
    }
  }
  return parsed;
}

export function loadExperienceLoopFile(path, deps = {}) {
  const readFileSyncImpl = deps.readFileSync ?? readFileSync;
  let parsed;
  try {
    parsed = JSON.parse(readFileSyncImpl(path, "utf8"));
  } catch (error) {
    throw new Error(
      `experience loop file unreadable (${path}): ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`experience loop file must be a JSON object: ${path}`);
  }
  return parsed;
}

function priceForSpec(pricing, spec) {
  if (!pricing || !spec) return null;
  if (pricing[spec]) return pricing[spec];
  const parts = spec.split("/");
  if (parts.length > 1 && pricing[parts.slice(1).join("/")]) return pricing[parts.slice(1).join("/")];
  if (pricing[parts[parts.length - 1]]) return pricing[parts[parts.length - 1]];
  return pricing.default ?? null;
}

/** Which model (provider/model spec) paid for a usage event of this arm. */
export function modelSpecForSource(source, arm, config) {
  if (arm === "strong-ref") return config.strong ?? null;
  if (source === "moa.reference") return config.reference ?? null;
  if (source === "moa.decision") return config.decision ?? config.main ?? null;
  return config.main ?? null;
}

function usageTokens(usage) {
  if (!usage || typeof usage !== "object") return 0;
  const input = Number.isFinite(usage.inputTokens) ? usage.inputTokens : Number.isFinite(usage.input) ? usage.input : 0;
  const output = Number.isFinite(usage.outputTokens)
    ? usage.outputTokens
    : Number.isFinite(usage.output)
      ? usage.output
      : 0;
  return input + output;
}

/** Cost of one task from its usage events; null when pricing is unavailable. */
export function computeTaskCost({ usage, pricing, arm, config }) {
  if (!pricing) return null;
  let total = 0;
  let known = usage.length > 0;
  for (const item of usage) {
    const price = priceForSpec(pricing, modelSpecForSource(item.source, arm, config));
    if (!price) {
      known = false;
      continue;
    }
    const input = Number.isFinite(item.usage?.inputTokens)
      ? item.usage.inputTokens
      : Number.isFinite(item.usage?.input)
        ? item.usage.input
        : 0;
    const output = Number.isFinite(item.usage?.outputTokens)
      ? item.usage.outputTokens
      : Number.isFinite(item.usage?.output)
        ? item.usage.output
        : 0;
    total += (input * price.inputPerMTok + output * price.outputPerMTok) / 1e6;
  }
  return known ? Number(total.toFixed(6)) : null;
}

export function estimateCostUsd({ tasks, arms, config, pricing, estimateTokensPerTask }) {
  if (!pricing) return null;
  let total = 0;
  let known = false;
  for (const arm of arms) {
    const specs =
      arm === "strong-ref"
        ? [config.strong]
        : arm === "moa"
          ? [config.main, config.reference, config.decision ?? config.main]
          : [config.main, config.reference];
    const prices = specs.map((spec) => priceForSpec(pricing, spec));
    if (prices.some((price) => !price)) continue;
    const avgPerMTok =
      prices.reduce((sum, price) => sum + (price.inputPerMTok + price.outputPerMTok) / 2, 0) / prices.length;
    total += (tasks * estimateTokensPerTask * avgPerMTok) / 1e6;
    known = true;
  }
  return known ? Number(total.toFixed(6)) : null;
}

/** Builds the dry-run plan; reads cache hits only, never sends requests. */
export function buildPlan({ tasks, arms, config, cache, pricing, estimateTokensPerTask }) {
  const configHashes = Object.fromEntries(arms.map((arm) => [arm, configHashForArm(arm, config)]));
  const items = [];
  let cached = 0;
  for (const task of tasks) {
    for (const arm of arms) {
      const key = cacheKey(task.id, arm, configHashes[arm]);
      const hit = cache?.get(key) !== undefined;
      if (hit) cached += 1;
      items.push({ taskId: task.id, arm, key, cached: hit });
    }
  }
  const pending = items.length - cached;
  return {
    tasksFileCount: tasks.length,
    targetTaskCount: TARGET_TASK_COUNT,
    arms,
    configHashes,
    combos: items.length,
    cached,
    pending,
    limits: {
      perTaskTokens: config.perTaskTokens,
      perTaskTimeoutMs: config.perTaskTimeoutMs,
    },
    budget: { enforced: false, note: "unlimited" },
    maxTokensRemaining: pending * config.perTaskTokens,
    estimatedCostUsd: estimateCostUsd({ tasks: tasks.length, arms, config, pricing, estimateTokensPerTask }),
    items,
  };
}

/** Per-task ceilings: over-limit tasks count as failures and are recorded. */
export function applyPerTaskCaps(result, caps) {
  const tokens = Number.isFinite(result?.tokens) ? result.tokens : 0;
  const latencyMs = Number.isFinite(result?.latencyMs) ? result.latencyMs : 0;
  let ok = result?.ok === true;
  let failureReason = typeof result?.failureReason === "string" ? result.failureReason : null;
  if (result?.timedOut || latencyMs > caps.perTaskTimeoutMs) {
    ok = false;
    failureReason = "timeout";
  }
  if (tokens > caps.perTaskTokens) {
    ok = false;
    failureReason = "token-cap";
  }
  return { ...result, tokens, latencyMs, ok, failureReason };
}

function percentileNearestRank(values, p) {
  const sorted = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (sorted.length === 0) return 0;
  const rank = Math.max(1, Math.min(sorted.length, Math.ceil(p * sorted.length)));
  return sorted[rank - 1];
}

export function summarizeArm(results, arm) {
  const rows = results.filter((row) => row.arm === arm);
  const total = rows.length;
  const passed = rows.filter((row) => row.ok === true).length;
  const costKnown = total > 0 && rows.every((row) => Number.isFinite(row.costUsd));
  const totalCostUsd = costKnown ? rows.reduce((sum, row) => sum + row.costUsd, 0) : null;
  return {
    arm,
    total,
    passed,
    successRate: total > 0 ? passed / total : 0,
    avgCostUsd: costKnown ? totalCostUsd / total : null,
    totalCostUsd,
    p95LatencyMs: percentileNearestRank(rows.map((row) => row.latencyMs), 0.95),
    totalTokens: rows.reduce((sum, row) => sum + (Number.isFinite(row.tokens) ? row.tokens : 0), 0),
  };
}

function checkTaskCount(taskCount, expectedTasks) {
  return { passed: taskCount >= expectedTasks, actual: taskCount, expected: `>= ${expectedTasks}` };
}

/** Hard-gate evaluation for the release pass lines. */
export function evaluateGates({
  summaries,
  results = [],
  taskCount,
  experienceLoop = null,
  expectedTasks = TARGET_TASK_COUNT,
}) {
  const old = summaries?.["old-strategy"] ?? null;
  const moa = summaries?.moa ?? null;
  const strong = summaries?.["strong-ref"] ?? null;
  const checks = [];
  const add = (id, passed, actual, expected, detail) => {
    const check = { id, passed: Boolean(passed), actual, expected };
    if (detail) check.detail = detail;
    checks.push(check);
  };

  const taskSet = checkTaskCount(taskCount, expectedTasks);
  add("task-set", taskSet.passed, taskSet.actual, taskSet.expected, taskSet.passed ? undefined : "need 30 real tasks");

  if (!old || !moa) {
    add("success-not-regressed-vs-old", false, null, "moa >= old", "missing arm summary");
  } else if (results.length > 0) {
    const oldRows = new Map(results.filter((row) => row.arm === "old-strategy").map((row) => [row.taskId, row]));
    const moaRows = new Map(results.filter((row) => row.arm === "moa").map((row) => [row.taskId, row]));
    const pairedIds = [...oldRows.keys()].filter((id) => moaRows.has(id));
    if (pairedIds.length === 0) {
      add("success-not-regressed-vs-old", false, null, "moaPassed >= oldPassed", "no paired results");
    } else {
      let oldPassed = 0;
      let moaPassed = 0;
      const regressions = [];
      for (const id of pairedIds) {
        const oldOk = oldRows.get(id).ok === true;
        const moaOk = moaRows.get(id).ok === true;
        if (oldOk) oldPassed += 1;
        if (moaOk) moaPassed += 1;
        if (oldOk && !moaOk) regressions.push(id);
      }
      add(
        "success-not-regressed-vs-old",
        moaPassed >= oldPassed,
        { oldPassed, moaPassed, paired: pairedIds.length, regressions },
        "moaPassed >= oldPassed (paired)",
      );
    }
  } else {
    add(
      "success-not-regressed-vs-old",
      moa.successRate >= old.successRate,
      moa.successRate,
      `>= ${old.successRate}`,
    );
  }

  if (!moa || !strong) {
    add("success-vs-strong-ref", false, null, "moa >= strongRef * 0.95", "missing arm summary");
  } else {
    const threshold = strong.successRate * PASS_LINES.strongRefSuccessRatio;
    add("success-vs-strong-ref", moa.successRate >= threshold, moa.successRate, `>= ${threshold}`);
  }

  if (!old || !moa || moa.avgCostUsd === null || old.avgCostUsd === null) {
    add("cost-vs-old", false, moa?.avgCostUsd ?? null, "<= old * 1.2", "cost data missing");
  } else {
    const threshold = old.avgCostUsd * PASS_LINES.maxCostVsOld;
    add("cost-vs-old", moa.avgCostUsd <= threshold, moa.avgCostUsd, `<= ${threshold}`);
  }

  if (!strong || !moa || moa.avgCostUsd === null || strong.avgCostUsd === null) {
    add("cost-vs-strong-ref", false, moa?.avgCostUsd ?? null, "<= strongRef * 0.50", "cost data missing");
  } else {
    const threshold = strong.avgCostUsd * PASS_LINES.maxCostVsStrongRef;
    add("cost-vs-strong-ref", moa.avgCostUsd <= threshold, moa.avgCostUsd, `<= ${threshold}`);
  }

  if (!old || !moa) {
    add("p95-vs-old", false, null, "<= old * 1.5", "missing arm summary");
  } else {
    const threshold = old.p95LatencyMs * PASS_LINES.maxP95LatencyVsOld;
    add("p95-vs-old", moa.p95LatencyMs <= threshold, moa.p95LatencyMs, `<= ${threshold}`);
  }

  if (!experienceLoop || typeof experienceLoop !== "object") {
    add(
      "experience-loop",
      false,
      null,
      "70 trajectories -> 30 tasks: +5pp and cost not up",
      "missing experience loop evidence (--experience-loop <path>)",
    );
  } else {
    const trajectories = Number(experienceLoop.trajectories);
    const targetTasks = Number(experienceLoop.targetTasks);
    const baselinePassRate = Number(experienceLoop.baselinePassRate);
    const optimizedPassRate = Number(experienceLoop.optimizedPassRate);
    const baselineCostUsd = Number(experienceLoop.baselineCostUsd);
    const optimizedCostUsd = Number(experienceLoop.optimizedCostUsd);
    const gainPp =
      Number.isFinite(baselinePassRate) && Number.isFinite(optimizedPassRate)
        ? (optimizedPassRate - baselinePassRate) * 100
        : Number.NaN;
    const sizeOk =
      Number.isFinite(trajectories) &&
      Number.isFinite(targetTasks) &&
      trajectories >= PASS_LINES.experienceLoopTrajectories &&
      targetTasks >= PASS_LINES.experienceLoopTargetTasks;
    const gainOk =
      Number.isFinite(gainPp) && gainPp >= PASS_LINES.experienceLoopGainPp - 1e-6;
    const costOk =
      Number.isFinite(baselineCostUsd) && Number.isFinite(optimizedCostUsd) && optimizedCostUsd <= baselineCostUsd;
    const details = [];
    if (!sizeOk) details.push("need >= 70 trajectories and >= 30 target tasks");
    if (!gainOk) details.push(`need gain >= 5pp (got ${Number.isFinite(gainPp) ? gainPp.toFixed(2) : "n/a"}pp)`);
    if (!costOk) details.push("need optimizedCostUsd <= baselineCostUsd");
    add(
      "experience-loop",
      sizeOk && gainOk && costOk,
      {
        trajectories,
        targetTasks,
        gainPp: Number.isFinite(gainPp) ? Number(gainPp.toFixed(4)) : null,
        baselineCostUsd,
        optimizedCostUsd,
      },
      "trajectories>=70, targetTasks>=30, gainPp>=5, optimizedCost<=baselineCost",
      details.length > 0 ? details.join("; ") : undefined,
    );
  }

  return { passed: checks.every((check) => check.passed), checks };
}

export function formatPlan(payload) {
  const { plan, tasksFile } = payload;
  const estimated =
    plan.estimatedCostUsd === null
      ? "n/a (provide --pricing-file to estimate)"
      : `$${plan.estimatedCostUsd}`;
  return [
    "MoA compare plan (dry run — no model requests sent)",
    `tasks: ${plan.tasksFileCount} (target ${plan.targetTaskCount}) file=${tasksFile}`,
    `arms: ${plan.arms.join(", ")}`,
    `combos: ${plan.combos} (cached=${plan.cached} pending=${plan.pending})`,
    `limits: perTaskTokens=${plan.limits.perTaskTokens} perTaskTimeoutMs=${plan.limits.perTaskTimeoutMs}`,
    "budget: unlimited (no spending cap enforced)",
    `maxTokensForPending: ${plan.maxTokensRemaining}`,
    `estimatedCostUsd: ${estimated}`,
  ].join("\n");
}

export function formatRunReport(report) {
  const lines = ["MoA compare report", `tasks: ${report.taskCount} arms: ${report.arms.join(", ")}`];
  lines.push("arm            passed/total  successRate  avgCostUsd  p95LatencyMs");
  for (const [arm, summary] of Object.entries(report.summaries ?? {})) {
    const cost = summary.avgCostUsd === null ? "n/a" : summary.avgCostUsd.toFixed(4);
    lines.push(
      `${arm.padEnd(14)} ${`${summary.passed}/${summary.total}`.padEnd(13)} ` +
        `${(summary.successRate * 100).toFixed(1).padStart(10)}%  ${cost.padStart(10)}  ${summary.p95LatencyMs}`,
    );
  }
  lines.push("budget: unlimited (no spending cap enforced)");
  lines.push(`gates: ${report.gates.passed ? "PASS" : "FAIL"}`);
  for (const check of report.gates.checks) {
    lines.push(
      `  [${check.passed ? "PASS" : "FAIL"}] ${check.id} actual=${JSON.stringify(check.actual)} expected=${check.expected}` +
        (check.detail ? ` (${check.detail})` : ""),
    );
  }
  return lines.join("\n");
}

export async function runCli(argv, deps = {}) {
  const write = deps.write ?? ((text) => process.stdout.write(text));
  const writeError = deps.writeError ?? ((text) => process.stderr.write(text));
  const now = deps.now ?? (() => new Date().toISOString());
  const readFileSyncImpl = deps.readFileSync ?? readFileSync;
  const writeFileSyncImpl = deps.writeFileSync ?? writeFileSync;
  const mkdirSyncImpl = deps.mkdirSync ?? mkdirSync;

  let args;
  try {
    args = parseArgs(argv, deps.env ?? process.env);
  } catch (error) {
    writeError(`moa-eval-compare: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  if (args.help) {
    write(USAGE);
    return 0;
  }
  if (!args.tasksFile) {
    writeError("moa-eval-compare: no task set: --tasks-file <path> is required (the 30 real tasks)\n");
    return 2;
  }

  let tasks;
  try {
    const loader = deps.loadTasks ?? ((path) => loadTasksFile(path, { readFileSync: readFileSyncImpl }));
    tasks = loader(args.tasksFile);
  } catch (error) {
    writeError(`moa-eval-compare: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  if (args.only) {
    tasks = tasks.filter((task) => task.id === args.only);
    if (tasks.length === 0) {
      writeError(`moa-eval-compare: no task with id "${args.only}" in ${args.tasksFile}\n`);
      return 1;
    }
  }

  let pricing = null;
  try {
    if (args.pricingFile) pricing = loadPricingFile(args.pricingFile, { readFileSync: readFileSyncImpl });
  } catch (error) {
    writeError(`moa-eval-compare: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }

  let experienceLoop = null;
  if (args.experienceLoop) {
    try {
      experienceLoop = loadExperienceLoopFile(args.experienceLoop, { readFileSync: readFileSyncImpl });
    } catch (error) {
      writeError(`moa-eval-compare: ${error instanceof Error ? error.message : String(error)}\n`);
      return 1;
    }
  }

  const config = {
    main: args.main,
    reference: args.reference,
    decision: args.decision ?? args.main,
    strong: args.strong,
    judge: args.judge,
    perTaskTokens: args.perTaskTokens,
    perTaskTimeoutMs: args.perTaskTimeoutMs,
    judgePassScore: PASS_LINES.judgePassScore,
    pricing,
  };
  const arms = args.arms;
  let cache;
  try {
    cache = deps.cache ?? createFileCache(join(args.cacheDir, "cache.json"));
  } catch (error) {
    writeError(`moa-eval-compare: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }

  const plan = buildPlan({
    tasks,
    arms,
    config,
    cache,
    pricing,
    estimateTokensPerTask: args.estimateTokensPerTask,
  });

  if (args.dryRun) {
    const payload = {
      mode: "dry-run",
      generatedAt: now(),
      tasksFile: resolve(args.tasksFile),
      plan,
      budget: { enforced: false, note: "unlimited", requestedBudgetUsd: args.budgetUsd },
    };
    if (args.json) write(`${JSON.stringify(payload, null, 2)}\n`);
    else write(`${formatPlan(payload)}\n`);
    return 0;
  }

  const missingFlags = [
    ["main", "--main"],
    ["reference", "--reference"],
    ["strong", "--strong"],
    ["judge", "--judge"],
  ]
    .filter(([key]) => !args[key])
    .map(([, flag]) => flag);
  if (missingFlags.length > 0) {
    writeError(
      `moa-eval-compare: real paid run requires explicit model parameters; missing ${missingFlags.join(", ")} ` +
        "(use --dry-run to plan without sending requests)\n",
    );
    return 2;
  }

  const results = [];
  let runner = null;
  let interrupted = false;
  const provisionRunner = async () => {
    if (!runner) {
      const createRunner = deps.createRunner ?? createRuntimeRunner;
      runner = await createRunner({ config, dataDir: args.dataDir, repo });
    }
    return runner;
  };
  const invoke = deps.runTask
    ? (input) => deps.runTask(input)
    : async (input) => {
        const active = await provisionRunner();
        return active.runTask(input);
      };

  try {
    for (const task of tasks) {
      for (const arm of arms) {
        if (deps.isInterrupted?.()) {
          interrupted = true;
          break;
        }
        const configHash = plan.configHashes[arm];
        const key = cacheKey(task.id, arm, configHash);
        const cachedResult = cache.get(key);
        if (cachedResult !== undefined) {
          results.push({ ...cachedResult, cached: true });
          continue;
        }
        let result;
        try {
          const raw = await invoke({
            task,
            arm,
            config,
            caps: { perTaskTokens: config.perTaskTokens, perTaskTimeoutMs: config.perTaskTimeoutMs },
          });
          result = applyPerTaskCaps({ ...raw, taskId: task.id, arm }, {
            perTaskTokens: config.perTaskTokens,
            perTaskTimeoutMs: config.perTaskTimeoutMs,
          });
        } catch (error) {
          // Infrastructure failure: record the failure but do not poison the cache.
          const message = error instanceof Error ? error.message : String(error);
          result = {
            taskId: task.id,
            arm,
            ok: false,
            tokens: 0,
            costUsd: null,
            latencyMs: 0,
            failureReason: `error: ${message}`,
          };
          results.push(result);
          writeError(`FAIL ${arm} ${task.id}: ${message}\n`);
          continue;
        }
        cache.set(key, result);
        results.push(result);
        write(
          `${result.ok ? "PASS" : "FAIL"} ${arm.padEnd(12)} ${task.id} tokens=${result.tokens} ` +
            `costUsd=${result.costUsd ?? "n/a"} ${result.latencyMs}ms` +
            `${result.failureReason ? ` (${result.failureReason})` : ""}\n`,
        );
      }
      if (interrupted) break;
    }
  } finally {
    if (runner?.dispose) await Promise.resolve(runner.dispose()).catch(() => {});
  }

  const summaries = {};
  for (const arm of arms) summaries[arm] = summarizeArm(results, arm);
  const gates = evaluateGates({
    summaries,
    results,
    taskCount: tasks.length,
    experienceLoop,
  });
  const report = {
    generatedAt: now(),
    mode: "run",
    tasksFile: resolve(args.tasksFile),
    taskCount: tasks.length,
    arms,
    configHashes: plan.configHashes,
    limits: plan.limits,
    budget: { enforced: false, note: "unlimited", requestedBudgetUsd: args.budgetUsd },
    interrupted,
    results,
    summaries,
    gates,
  };
  if (args.out) {
    try {
      mkdirSyncImpl(dirname(resolve(args.out)), { recursive: true });
      writeFileSyncImpl(resolve(args.out), `${JSON.stringify(report, null, 2)}\n`, "utf8");
    } catch (error) {
      writeError(
        `moa-eval-compare: cannot write report ${args.out}: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
  }
  if (args.json) write(`${JSON.stringify(report, null, 2)}\n`);
  else write(`${formatRunReport(report)}\n`);
  if (interrupted) {
    writeError("moa-eval-compare: interrupted; progress is cached and rerunning resumes\n");
    return 130;
  }
  return gates.passed ? 0 : 1;
}

// ---------------------------------------------------------------------------
// Real (paid) runner: same Host + DesktopAgentRuntime path as moa-eval.mjs.
// Only reached in a non-dry-run after explicit model/task parameters pass.
// ---------------------------------------------------------------------------

function copyDataDir(source) {
  if (!existsSync(join(source, "pi.sqlite"))) throw new Error(`no pi.sqlite in ${source}`);
  const target = mkdtempSync(join(tmpdir(), "pi-moa-compare-data-"));
  execFileSync("sqlite3", [join(source, "pi.sqlite"), `.backup ${join(target, "pi.sqlite")}`]);
  if (existsSync(join(source, "secrets"))) cpSync(join(source, "secrets"), join(target, "secrets"), { recursive: true });
  return target;
}

function runtimeProviderConfig(resolved) {
  const provider = resolved.provider;
  return {
    id: provider.id,
    name: provider.name,
    baseUrl: provider.baseUrl,
    modelId: resolved.modelId,
    apiKey: resolved.apiKey,
    authKind: provider.authKind ?? "api_key_and_base_url",
    apiStyle: provider.apiStyle ?? "chat_completions",
    supportsReasoning: provider.supportsReasoning ?? false,
    supportedThinkingLevels: provider.supportedThinkingLevels ?? ["off"],
    ...(provider.modelConfig ? { modelConfig: provider.modelConfig } : {}),
    ...(provider.headers ? { headers: provider.headers } : {}),
  };
}

async function resolveProvider(host, spec) {
  const [name] = spec.split("/");
  const listed = await host.call("providers.list", {});
  const provider = listed.providers.find((item) => item.name === name);
  if (!provider) throw new Error(`provider "${name}" is not configured`);
  const secret = await host.call("providers.getSecret", { id: provider.id });
  if (!secret.value) throw new Error(`provider "${name}" has no stored key`);
  return { provider, apiKey: secret.value, modelId: spec.split("/")[1] ?? provider.defaultModelId };
}

function messageText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (typeof part === "string" ? part : typeof part?.text === "string" ? part.text : ""))
    .join("");
}

function sanitizePrefix(value) {
  return String(value).replace(/[^a-zA-Z0-9_-]+/g, "-").slice(0, 40) || "task";
}

function createWorkspace(task) {
  const workspace = mkdtempSync(join(tmpdir(), `pi-moa-compare-${sanitizePrefix(task.id)}-`));
  if (task.workspace) cpSync(resolve(task.workspace), workspace, { recursive: true });
  if (task.files && typeof task.files === "object" && !Array.isArray(task.files)) {
    for (const [relative, content] of Object.entries(task.files)) {
      const target = join(workspace, relative);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, String(content), "utf8");
    }
  }
  return workspace;
}

async function runRealTask({ host, models, moaConfig, config, task, arm, caps }) {
  const workspace = createWorkspace(task);
  const started = Date.now();
  const metrics = { ok: false, tokens: 0, costUsd: null, latencyMs: 0, judgeScore: null, failureReason: null };
  let sessionId = null;
  let turnId = null;
  let runtime = null;
  const usage = [];
  const events = [];
  let timedOut = false;
  let tokenCapExceeded = false;

  try {
    const session = await host.call("session.create", {
      title: `moa-compare ${arm} ${task.id}`,
      mode: "agent",
      projectPath: workspace,
    });
    sessionId = session.session.id;
    const turn = await host.call("session.beginTurn", { sessionId });
    turnId = turn.turnId;
    const userMessageId = randomUUID();
    await host.call("session.appendMessage", {
      sessionId,
      turnId,
      message: {
        id: userMessageId,
        role: "user",
        content: task.prompt,
        createdAt: new Date().toISOString(),
        status: "complete",
      },
    });

    const providerResolved = arm === "strong-ref" ? models.strong : models.main;
    const options = {
      host,
      sessionId,
      turnId,
      mode: arm === "strong-ref" ? "agent" : "strategy",
      provider: runtimeProviderConfig(providerResolved),
      thinkingLevel: "off",
      projectPath: workspace,
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      onEvent: (envelope) => {
        const event = envelope?.event;
        if (!event) return;
        events.push(event);
        if (event.type === "usage" && event.usage) {
          const source = typeof event.source === "string" ? event.source : "main";
          usage.push({ source, usage: event.usage });
          metrics.tokens += usageTokens(event.usage);
          if (metrics.tokens > caps.perTaskTokens && !tokenCapExceeded) {
            tokenCapExceeded = true;
            void runtime?.abort();
          }
        }
      },
    };
    if (arm === "old-strategy") {
      // Legacy heuristic: bare strategyReference and no MoA config.
      options.strategyReference = runtimeProviderConfig(models.reference);
      options.strategyReferenceThinkingLevel = "off";
    } else if (arm === "moa") {
      options.moa = moaConfig;
    }
    runtime = new DesktopAgentRuntime(options);
    const timer = setTimeout(() => {
      timedOut = true;
      void runtime?.abort();
    }, Math.max(1, caps.perTaskTimeoutMs));
    try {
      await runtime.prompt(task.prompt, userMessageId, turnId);
    } catch (error) {
      if (!timedOut && !tokenCapExceeded) {
        metrics.failureReason = `error: ${error instanceof Error ? error.message : String(error)}`;
      }
    } finally {
      clearTimeout(timer);
    }

    let assistantText = "";
    for (const event of events) {
      if (event.type === "message_end" && event.message?.role === "assistant") {
        assistantText = messageText(event.message.content);
        await host.call("session.appendMessage", { sessionId, turnId, message: event.message }).catch(() => {});
      }
    }

    metrics.latencyMs = Date.now() - started;
    if (timedOut) metrics.failureReason = "timeout";
    else if (tokenCapExceeded) metrics.failureReason = "token-cap";
    else if (metrics.failureReason) {
      // already an error message
    } else if (task.check) {
      if (typeof task.check === "string") {
        const result = spawnSync(task.check, {
          cwd: workspace,
          shell: true,
          timeout: 120_000,
          encoding: "utf8",
        });
        metrics.ok = result.status === 0;
      } else {
        const result = spawnSync(task.check.command, task.check.args ?? [], {
          cwd: workspace,
          timeout: task.check.timeoutMs ?? 120_000,
          encoding: "utf8",
        });
        metrics.ok = result.status === 0;
      }
      if (!metrics.ok) metrics.failureReason = "check-failed";
    } else if (typeof task.gold === "string" && task.gold.length > 0) {
      const score = await judgeScore({
        models: { judge: models.judge },
        prompt: task.prompt,
        gold: task.gold,
        candidate: assistantText,
      });
      metrics.judgeScore = score;
      metrics.ok = score !== null && score >= MOA_JUDGE_PASS_SCORE;
      if (!metrics.ok) metrics.failureReason = "judge-below-threshold";
    } else {
      metrics.failureReason = "task has neither check nor gold";
    }
    metrics.costUsd = computeTaskCost({ usage, pricing: config.pricing ?? null, arm, config });
  } finally {
    metrics.latencyMs = metrics.latencyMs || Date.now() - started;
    if (runtime) await runtime.dispose().catch(() => {});
    if (turnId) {
      await host
        .call("session.endTurn", { turnId, status: "completed", createNotification: false })
        .catch(() => {});
    }
    if (sessionId) await host.call("session.delete", { sessionId }).catch(() => {});
    rmSync(workspace, { recursive: true, force: true });
  }
  return metrics;
}

async function createRuntimeRunner({ config, dataDir }) {
  const tmpData = copyDataDir(dataDir);
  const host = new Host(resolveHostBinary(repo), tmpData);
  let stopped = false;
  const dispose = async () => {
    if (stopped) return;
    stopped = true;
    await host.stop().catch(() => {});
    rmSync(tmpData, { recursive: true, force: true });
  };
  try {
    await host.start(PROTOCOL_VERSION);
    const models = {
      main: await resolveProvider(host, config.main),
      reference: await resolveProvider(host, config.reference),
      decision: await resolveProvider(host, config.decision ?? config.main),
      strong: await resolveProvider(host, config.strong),
      judge: await resolveProvider(host, config.judge),
    };
    const moaConfig = buildRuntimeMoaConfig({
      primary: models.main,
      references: [models.reference],
      decision: models.decision,
      verifierInterval: 10,
      stub: false,
    });
    return {
      runTask: (input) => runRealTask({ host, models, moaConfig, config, ...input }),
      dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}

const entry = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : null;
if (entry && entry === import.meta.url) {
  let interrupted = false;
  const onSigint = () => {
    if (!interrupted) {
      interrupted = true;
      process.stderr.write("moa-eval-compare: interrupted; progress is cached and rerunning resumes\n");
    }
  };
  process.once("SIGINT", onSigint);
  runCli(process.argv.slice(2), { isInterrupted: () => interrupted }).then(
    (code) => {
      process.removeListener("SIGINT", onSigint);
      process.exitCode = code;
    },
    (error) => {
      process.removeListener("SIGINT", onSigint);
      process.stderr.write(`moa-eval-compare: ${error?.stack ?? String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
