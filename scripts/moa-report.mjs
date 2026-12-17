#!/usr/bin/env node
/**
 * MoA experience report (REQ-20261217-pi-moa-mode, design 6.1 / 6.3, T-27).
 *
 * Merges two read-only sources:
 *   1. local JSONL telemetry `<dataDir>/logs/moa-*.jsonl` (and rotated
 *      `*.jsonl.<n>` siblings) — parsed locally, never written;
 *   2. host-core RPC `moa_experience_summary` / `moa_experience_list` — the
 *      CLI never opens SQLite; it spawns the host binary the same way the
 *      existing scripts do (`scripts/e2e/host.mjs`).
 *
 * Usage:
 *   node scripts/moa-report.mjs [--data-dir <dir>] [--since <iso|ms>]
 *     [--until <iso|ms>] [--session <id>] [--json]
 *
 * Output: text or JSON report with success rate, cost, latency and timing
 * classes (tooEarly / tooLate / missed / duplicate / normal). Exit code 1 when
 * any data source is unreadable or the arguments are invalid. Read-only and
 * idempotent; never writes prompts or credentials.
 *
 * The RPC caller and telemetry loader are injectable (`runCli(argv, deps)`) so
 * the report logic is unit-testable without a host binary.
 */
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const USAGE = `Usage: node scripts/moa-report.mjs [options]

Options:
  --data-dir <dir>   Data directory (default: ~/.pi-desktop)
  --since <iso|ms>   Inclusive lower bound on event/experience time
  --until <iso|ms>   Inclusive upper bound on event/experience time
  --session <id>     Only include one session
  --json             Emit the report as JSON
  --help             Show this help
`;

const TIMING_BY_WIRE = {
  too_early: "tooEarly",
  too_late: "tooLate",
  missed: "missed",
  duplicate: "duplicate",
  normal: "normal",
};

const MAX_LIST_PAGES = 100;
const LIST_PAGE_LIMIT = 200;

function emptyTiming() {
  return { tooEarly: 0, tooLate: 0, missed: 0, duplicate: 0, normal: 0 };
}

function finiteNumber(value, fallback = 0) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/** Parses `--since` / `--until`: unix ms integer or ISO-8601 date string. */
export function parseTimeArg(value, label) {
  const trimmed = String(value ?? "").trim();
  if (trimmed.length === 0) throw new Error(`invalid ${label}: empty`);
  if (/^-?\d+$/.test(trimmed)) {
    const ms = Number(trimmed);
    if (!Number.isSafeInteger(ms)) throw new Error(`invalid ${label}: ${value}`);
    return ms;
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) throw new Error(`invalid ${label}: ${value}`);
  return ms;
}

/** Parses CLI argv. Throws on unknown or malformed options. */
export function parseArgs(argv) {
  const out = {
    dataDir: join(homedir(), ".pi-desktop"),
    since: undefined,
    until: undefined,
    sessionId: undefined,
    json: false,
    help: false,
  };
  const takeValue = (index, flag) => {
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`missing value for ${flag}`);
    }
    return value;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    switch (arg) {
      case "--data-dir":
      case "--dataDir":
        out.dataDir = takeValue(index, arg);
        index += 1;
        break;
      case "--since":
        out.since = parseTimeArg(takeValue(index, arg), "--since");
        index += 1;
        break;
      case "--until":
        out.until = parseTimeArg(takeValue(index, arg), "--until");
        index += 1;
        break;
      case "--session":
        out.sessionId = takeValue(index, arg);
        index += 1;
        break;
      case "--json":
        out.json = true;
        break;
      case "--help":
      case "-h":
        out.help = true;
        break;
      default:
        throw new Error(`unknown option: ${arg}`);
    }
  }
  if (out.since !== undefined && out.until !== undefined && out.since > out.until) {
    throw new Error("--since must not be after --until");
  }
  return out;
}

const TELEMETRY_FILE_RE = /^moa-.*\.jsonl(\.\d+)?$/;

/** Lists `<dataDir>/logs/moa-*.jsonl` (including rotated `.jsonl.<n>`). */
export async function listTelemetryFiles(dataDir, readdirImpl = readdir) {
  const dir = join(dataDir, "logs");
  const entries = await readdirImpl(dir);
  return entries
    .filter((name) => TELEMETRY_FILE_RE.test(name))
    .sort()
    .map((name) => join(dir, name));
}

/**
 * Reads and parses all MoA telemetry JSONL files.
 * Duplicate lines are de-duplicated by `(sessionId, eventSeq)`; malformed
 * lines are counted and skipped.
 */
export async function loadTelemetry(dataDir, deps = {}) {
  const readdirImpl = deps.readdir ?? readdir;
  const readFileImpl = deps.readFile ?? readFile;
  const files = await listTelemetryFiles(dataDir, readdirImpl);
  const parsed = [];
  let malformed = 0;
  for (const file of files) {
    const text = await readFileImpl(file, "utf8");
    for (const line of String(text).split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      let value;
      try {
        value = JSON.parse(trimmed);
      } catch {
        malformed += 1;
        continue;
      }
      if (value && typeof value === "object" && !Array.isArray(value)) parsed.push(value);
      else malformed += 1;
    }
  }
  const seen = new Set();
  const events = [];
  let duplicates = 0;
  for (const event of parsed) {
    if (typeof event.sessionId === "string" && typeof event.eventSeq === "number") {
      const key = `${event.sessionId}\u0000${event.eventSeq}`;
      if (seen.has(key)) {
        duplicates += 1;
        continue;
      }
      seen.add(key);
    }
    events.push(event);
  }
  return { files, events, malformed, duplicates };
}

/** Applies `--since` / `--until` / `--session` to telemetry events. */
export function filterEvents(events, filters = {}) {
  const { since, until, sessionId } = filters;
  return events.filter((event) => {
    if (sessionId !== undefined && event.sessionId !== sessionId) return false;
    if (since !== undefined || until !== undefined) {
      if (typeof event.at !== "number" || !Number.isFinite(event.at)) return false;
      if (since !== undefined && event.at < since) return false;
      if (until !== undefined && event.at > until) return false;
    }
    return true;
  });
}

/** Aggregates runtime JSONL events into consultation / task counters. */
export function aggregateTelemetry(events) {
  const requested = new Set();
  const injected = new Set();
  const policyRevisions = new Set();
  let adopted = 0;
  let notAdopted = 0;
  let skipped = 0;
  let experienceRecorded = 0;
  let unclassifiedTiming = 0;
  const tasks = {
    total: 0,
    outcomes: {},
    timing: emptyTiming(),
    costUsd: 0,
    costSamples: 0,
    tokensMain: 0,
    tokensReference: 0,
    tokensDecision: 0,
  };
  for (const event of events) {
    switch (event.type) {
      case "moa.consultation.requested":
        if (typeof event.consultationId === "string") requested.add(event.consultationId);
        if (typeof event.policyRevision === "number") policyRevisions.add(event.policyRevision);
        break;
      case "moa.injected":
        if (typeof event.consultationId === "string") injected.add(event.consultationId);
        break;
      case "moa.adopted":
        if (event.adopted === true) adopted += 1;
        else if (event.adopted === false) notAdopted += 1;
        break;
      case "moa.skipped":
        skipped += 1;
        break;
      case "moa.experience.recorded":
        experienceRecorded += 1;
        break;
      case "moa.task.outcome": {
        tasks.total += 1;
        const outcome = typeof event.outcome === "string" ? event.outcome : "unknown";
        tasks.outcomes[outcome] = (tasks.outcomes[outcome] ?? 0) + 1;
        const timingKey = TIMING_BY_WIRE[event.timingClass];
        if (timingKey) tasks.timing[timingKey] += 1;
        else if (event.timingClass === null || event.timingClass === undefined) unclassifiedTiming += 1;
        if (typeof event.costUsd === "number" && Number.isFinite(event.costUsd)) {
          tasks.costUsd += event.costUsd;
          tasks.costSamples += 1;
        }
        for (const field of ["tokensMain", "tokensReference", "tokensDecision"]) {
          if (typeof event[field] === "number" && Number.isFinite(event[field])) {
            tasks[field] += event[field];
          }
        }
        break;
      }
      default:
        break;
    }
  }
  return {
    consultations: requested.size,
    injected: injected.size,
    adopted,
    notAdopted,
    skipped,
    experienceRecorded,
    policyRevisions: [...policyRevisions].sort((a, b) => a - b),
    tasks: { ...tasks, unclassifiedTiming },
  };
}

/** Normalizes the host-core `moa_experience_summary` + list rows. */
export function aggregateExperience(summary, rows) {
  const timing = summary?.timing ?? {};
  const revisions = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (typeof row?.policyRevision === "number") revisions.add(row.policyRevision);
  }
  return {
    total: finiteNumber(summary?.total),
    successRate: finiteNumber(summary?.successRate),
    avgCostUsd:
      typeof summary?.avgCostUsd === "number" && Number.isFinite(summary.avgCostUsd)
        ? summary.avgCostUsd
        : null,
    p95LatencyMs: finiteNumber(summary?.p95LatencyMs),
    timing: {
      tooEarly: finiteNumber(timing.tooEarly),
      tooLate: finiteNumber(timing.tooLate),
      missed: finiteNumber(timing.missed),
      duplicate: finiteNumber(timing.duplicate),
      normal: finiteNumber(timing.normal),
    },
    policyRevisions: [...revisions].sort((a, b) => a - b),
  };
}

/** Builds the merged report object (the `--json` payload). */
export function buildReport({ telemetry, experience, filters, generatedAt = new Date().toISOString() }) {
  const events = filterEvents(telemetry.events, filters);
  const summary = aggregateTelemetry(events);
  return {
    generatedAt,
    filters: {
      since: filters.since ?? null,
      until: filters.until ?? null,
      sessionId: filters.sessionId ?? null,
    },
    sources: {
      telemetryFiles: telemetry.files.map((file) => resolve(file)),
      telemetryEventsRead: telemetry.events.length,
      telemetryEventsIncluded: events.length,
      telemetryDuplicatesRemoved: telemetry.duplicates,
      telemetryMalformedLines: telemetry.malformed,
      experienceRows: experience.rows.length,
    },
    experience: aggregateExperience(experience.summary, experience.rows),
    telemetry: summary,
  };
}

function formatPercent(rate) {
  return `${(finiteNumber(rate) * 100).toFixed(1)}%`;
}

function formatTiming(timing) {
  return [
    `tooEarly=${timing.tooEarly}`,
    `tooLate=${timing.tooLate}`,
    `missed=${timing.missed}`,
    `duplicate=${timing.duplicate}`,
    `normal=${timing.normal}`,
  ].join(" ");
}

/** Renders the report as human-readable text. */
export function formatReport(report) {
  const { filters, sources, experience, telemetry } = report;
  const outcomes = Object.entries(telemetry.tasks.outcomes)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, count]) => `${key}=${count}`)
    .join(" ");
  const revisions = (list) => (list.length > 0 ? list.join(", ") : "none");
  const avgCost =
    experience.avgCostUsd === null ? "n/a" : `$${experience.avgCostUsd.toFixed(4)}`;
  return [
    "MoA experience report",
    `Filters: since=${filters.since ?? "-"} until=${filters.until ?? "-"} session=${filters.sessionId ?? "-"}`,
    `Telemetry: ${sources.telemetryFiles.length} file(s), ${sources.telemetryEventsIncluded}/${sources.telemetryEventsRead} event(s), ${sources.telemetryDuplicatesRemoved} duplicate(s), ${sources.telemetryMalformedLines} malformed line(s)`,
    `Experience: ${sources.experienceRows} row(s) via host-core RPC`,
    "",
    "Experience",
    `  total=${experience.total} successRate=${formatPercent(experience.successRate)} avgCostUsd=${avgCost} p95LatencyMs=${experience.p95LatencyMs}`,
    `  timing: ${formatTiming(experience.timing)}`,
    `  policyRevisions: ${revisions(experience.policyRevisions)}`,
    "",
    "Telemetry",
    `  consultations=${telemetry.consultations} injected=${telemetry.injected} adopted=${telemetry.adopted} notAdopted=${telemetry.notAdopted} skipped=${telemetry.skipped} experienceRecorded=${telemetry.experienceRecorded}`,
    `  tasks=${telemetry.tasks.total} outcomes: ${outcomes || "none"}`,
    `  taskTiming: ${formatTiming(telemetry.tasks.timing)} (unclassified=${telemetry.tasks.unclassifiedTiming})`,
    `  taskCost: $${telemetry.tasks.costUsd.toFixed(4)} (${telemetry.tasks.costSamples} sample(s))`,
    `  tokens: main=${telemetry.tasks.tokensMain} reference=${telemetry.tasks.tokensReference} decision=${telemetry.tasks.tokensDecision}`,
    `  policyRevisions: ${revisions(telemetry.policyRevisions)}`,
  ].join("\n");
}

/**
 * Default RPC caller: starts host-core with the existing `Host` harness and
 * calls the read-only MoA experience RPCs. Never touches SQLite directly.
 */
async function defaultCallRpc({ dataDir, query }) {
  const [{ Host, resolveHostBinary }, { PROTOCOL_VERSION }] = await Promise.all([
    import("./e2e/host.mjs"),
    import("../packages/shared/dist/protocol.js"),
  ]);
  const host = new Host(resolveHostBinary(), dataDir, { quiet: true });
  await host.start(PROTOCOL_VERSION);
  try {
    const summary = await host.call("moa_experience_summary", query);
    const rows = [];
    let cursor = null;
    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      const params = { limit: LIST_PAGE_LIMIT, ...query };
      if (cursor) params.cursor = cursor;
      const result = await host.call("moa_experience_list", params);
      if (Array.isArray(result?.rows)) rows.push(...result.rows);
      cursor = result?.nextCursor ?? null;
      if (!cursor) break;
    }
    return { summary, rows };
  } finally {
    await host.stop();
  }
}

/**
 * Runs the CLI. Returns the process exit code (0 ok, 1 invalid args or
 * unreadable data source). `deps` allows injecting `readTelemetry`, `callRpc`,
 * `write`, `writeError` for tests.
 */
export async function runCli(argv, deps = {}) {
  const write = deps.write ?? ((text) => process.stdout.write(text));
  const writeError = deps.writeError ?? ((text) => process.stderr.write(text));
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    writeError(`moa-report: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  if (parsed.help) {
    write(USAGE);
    return 0;
  }

  const query = {};
  if (parsed.since !== undefined) query.since = parsed.since;
  if (parsed.until !== undefined) query.until = parsed.until;
  if (parsed.sessionId !== undefined) query.sessionId = parsed.sessionId;

  const loadTelemetryImpl = deps.readTelemetry ?? ((dataDir) => loadTelemetry(dataDir));
  const callRpcImpl = deps.callRpc ?? ((args) => defaultCallRpc(args));

  const errors = [];
  let telemetry = null;
  let experience = null;
  try {
    telemetry = await loadTelemetryImpl(parsed.dataDir);
  } catch (error) {
    errors.push(
      `telemetry source unreadable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  try {
    const result = await callRpcImpl({ dataDir: parsed.dataDir, query });
    experience = {
      summary: result?.summary ?? null,
      rows: Array.isArray(result?.rows) ? result.rows : [],
    };
  } catch (error) {
    errors.push(`host-core RPC failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (errors.length > 0) {
    for (const message of errors) writeError(`moa-report: ${message}\n`);
    return 1;
  }

  const report = buildReport({
    telemetry,
    experience,
    filters: { since: parsed.since, until: parsed.until, sessionId: parsed.sessionId },
  });
  if (parsed.json) write(`${JSON.stringify(report, null, 2)}\n`);
  else write(`${formatReport(report)}\n`);
  return 0;
}

const entry = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : null;
if (entry && entry === import.meta.url) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(`moa-report: ${error?.stack ?? String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
