#!/usr/bin/env node
/**
 * MoA consultation policy optimization / publish / rollback CLI
 * (REQ-20261217-pi-moa-mode, design 6.1 / 6.3 / 6.4).
 *
 * Usage:
 *   node scripts/moa-policy.mjs optimize --trajectories <dir|file> [--policy-key <key>] [--budget <usd>] [--dry-run]
 *   node scripts/moa-policy.mjs publish (--file <path> | --content <text>) [--policy-key <key>] [--revision <expected>] [--source manual|optimizer|import_approved] [--approved-by <who>] [--dry-run]
 *   node scripts/moa-policy.mjs rollback --revision <target> [--policy-key <key>] [--dry-run]
 *
 * `optimize` reads trajectories, sanitizes each one (thinking content,
 * identity fields, paths, and emails are removed and every entry is bounded
 * to 256 KiB) and produces a deterministic PolicyEdit. Publishing and
 * rolling back go only through host-core RPC (`moa_policy_get`,
 * `moa_policy_publish`, `moa_policy_rollback`, `moa_policy_import_approved`);
 * this script never opens SQLite and never writes credentials.
 */
import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";

/** Logical key of the consultation policy (design 6.4 `moa.policy.policyKey`). */
export const DEFAULT_POLICY_KEY = "consult-reference-models";
/** Upper bound on one trajectory entering optimization (`moa.trajectory.maxBytes`). */
export const MAX_TRAJECTORY_BYTES = 256 * 1024;
/** Upper bound on one policy body, matching host-core `MAX_POLICY_CONTENT_BYTES`. */
export const MAX_POLICY_CONTENT_BYTES = 256 * 1024;
export const LEARNED_GUIDANCE_HEADING = "Learned guidance";

/**
 * Built-in policy document. Mirrors `DEFAULT_MOA_POLICY_CONTENT` in
 * `packages/agent-runtime/src/moa/policy.ts`; a standalone script cannot
 * import the TypeScript source, and host-core owns the published revision.
 */
export const DEFAULT_MOA_POLICY_CONTENT = [
  "## Trigger criteria",
  "",
  "Consult the reference models only when one of these holds:",
  "- decision_choice: several viable approaches exist and the choice is costly to reverse.",
  "- evidence_conflict: tool results or sources contradict each other.",
  "- uncertainty: the next step depends on a fact or behavior you cannot verify.",
  "- off_track: recent actions drifted away from the user's goal.",
  "- no_progress: repeated attempts produced no new evidence or change.",
  "Do not consult for routine edits, simple lookups, or steps with an obvious next action.",
  "",
  "## Scoring prompt",
  "",
  "You score candidate proposals from reference models for the task below.",
  "For each candidate give two scores in [0, 1]:",
  "- executionScore: how likely the proposal can be carried out and adopted as written.",
  "- proposalScore: how sound, specific, and relevant the proposal is to the goal.",
  "Penalize proposals that ignore the goal, repeat failed attempts, or lack concrete steps.",
  "Agreement across candidates is supporting signal, not independent proof; disagreement is a reason to inspect the evidence, not to vote.",
  "",
].join("\n");

const USAGE = [
  "Usage:",
  "  node scripts/moa-policy.mjs optimize --trajectories <dir|file> [--policy-key <key>] [--budget <usd>] [--dry-run]",
  "  node scripts/moa-policy.mjs publish (--file <path> | --content <text>) [--policy-key <key>] [--revision <expected>] [--source manual|optimizer|import_approved] [--approved-by <who>] [--dry-run]",
  "  node scripts/moa-policy.mjs rollback --revision <target> [--policy-key <key>] [--dry-run]",
].join("\n");

class UsageError extends Error {}

function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function parseArgs(argv) {
  const out = {
    command: null,
    policyKey: DEFAULT_POLICY_KEY,
    trajectories: null,
    budget: null,
    dryRun: false,
    revision: null,
    file: null,
    content: null,
    source: null,
    approvedBy: null,
    help: false,
  };
  const args = [...argv];
  if (args[0] && !args[0].startsWith("-")) out.command = args.shift();
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    const eq = arg.indexOf("=");
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    const inline = eq > 0 ? arg.slice(eq + 1) : null;
    const takeValue = () => {
      if (inline !== null) return inline;
      const next = args[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new UsageError(`missing value for ${flag}`);
      }
      i += 1;
      return next;
    };
    switch (flag) {
      case "--policy-key":
        out.policyKey = takeValue();
        break;
      case "--trajectories":
        out.trajectories = takeValue();
        break;
      case "--budget":
        out.budget = Number(takeValue());
        break;
      case "--dry-run":
        out.dryRun = true;
        break;
      case "--revision":
        out.revision = takeValue();
        break;
      case "--file":
        out.file = takeValue();
        break;
      case "--content":
        out.content = takeValue();
        break;
      case "--source":
        out.source = takeValue();
        break;
      case "--approved-by":
        out.approvedBy = takeValue();
        break;
      case "-h":
      case "--help":
        out.help = true;
        break;
      default:
        throw new UsageError(`unknown option: ${arg}`);
    }
  }
  return out;
}

function parseRevision(value, flag) {
  const text = String(value).trim();
  if (!/^-?\d+$/.test(text)) throw new UsageError(`${flag} must be an integer`);
  return Number.parseInt(text, 10);
}

// ---------------------------------------------------------------------------
// Sanitization (thinking content, identity, paths, emails; 256 KiB bound)
// ---------------------------------------------------------------------------

export function truncateUtf8(text, maxBytes) {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return { text, truncated: false };
  let end = maxBytes;
  // Do not split a multi-byte code point: step back over continuation bytes.
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return { text: buf.subarray(0, end).toString("utf8"), truncated: true };
}

function stripThinking(text) {
  return (
    text
      // Complete XML-ish thinking blocks, possibly multi-line.
      .replace(
        /<(think|thinking|reasoning|thought|internalReasoning)\b[^>]*>[\s\S]*?<\/\1>/gi,
        "",
      )
      // Unterminated thinking block (truncated stream): drop the remainder.
      .replace(/<(think|thinking|reasoning|thought|internalReasoning)\b[^>]*>[\s\S]*$/gi, "")
      // JSON string fields carrying hidden reasoning.
      .replace(
        /"(thinking|reasoning|reasoning_content|reasoningContent|thought|thoughts|chainOfThought)"\s*:\s*"(?:\\.|[^"\\])*"/g,
        '"$1":"<redacted>"',
      )
      // Non-string values for those fields.
      .replace(
        /"(thinking|reasoning|reasoning_content|reasoningContent|thoughts?)"\s*:\s*\{[^{}]*\}/g,
        '"$1":"<redacted>"',
      )
      .replace(
        /"(thinking|reasoning|reasoning_content|reasoningContent|thoughts?)"\s*:\s*\[[^\[\]]*\]/g,
        '"$1":"<redacted>"',
      )
  );
}

function redactIdentity(text) {
  return text
    .replace(
      /("(?:sessionId|session_id|consultationId|consultation_id|userId|user_id|userName|user_name|username|accountId|account_id|deviceId|device_id|email|apiKey|api_key|accessToken|access_token|refreshToken|refresh_token|authorization|token|secret|password|credential)"\s*:\s*)"(?:\\.|[^"\\])*"/g,
      '$1"<redacted>"',
    )
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer <redacted>")
    .replace(/\b(?:sk|pk|ghp|gho|ghs|xox[baprs])-?[A-Za-z0-9_-]{16,}\b/g, "<redacted>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<id>");
}

function redactEmails(text) {
  return text.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "<email>");
}

function redactPaths(text) {
  return text
    // JSON-escaped Windows paths ("C:\\Users\\...").
    .replace(/\b[A-Za-z]:\\\\[^\s"'`<>|)\]},;]*/g, "<path>")
    // Plain Windows paths (C:\Users\...).
    .replace(/\b[A-Za-z]:\\(?:[^\\\s"'`<>|)\]}]+\\?)+/g, "<path>")
    // Common POSIX absolute path roots.
    .replace(
      /(?<![\w:])\/(?:Users|home|root|tmp|var|etc|opt|mnt|private|workspace|Volumes)\/[^\s"'`<>)\]},;]*/g,
      "<path>",
    )
    // Home-relative paths.
    .replace(/(?<![\w])~\/[^\s"'`<>)\]},;]*/g, "<path>");
}

/**
 * Sanitize one trajectory before it enters optimization.
 * Removes thinking content, identity fields, paths, and emails, then bounds
 * the result to `MAX_TRAJECTORY_BYTES` (256 KiB).
 */
export function sanitizeTrajectory(raw) {
  const input = typeof raw === "string" ? raw : String(raw ?? "");
  let text = stripThinking(input);
  text = redactIdentity(text);
  text = redactEmails(text);
  text = redactPaths(text);
  return truncateUtf8(text, MAX_TRAJECTORY_BYTES);
}

// ---------------------------------------------------------------------------
// PolicyEdit
// ---------------------------------------------------------------------------

const SIGNAL_PATTERNS = {
  success: /"outcome"\s*:\s*"success"/g,
  failure: /"outcome"\s*:\s*"(?:failure|abandoned)"/g,
  adopted: /"adopted"\s*:\s*(?:1|true)\b/g,
  notAdopted: /"adopted"\s*:\s*(?:0|false)\b/g,
  tooEarly: /"timingClass"\s*:\s*"too_early"/g,
  tooLate: /"timingClass"\s*:\s*"too_late"/g,
  missed: /"timingClass"\s*:\s*"missed"/g,
  duplicate: /"timingClass"\s*:\s*"duplicate"/g,
};

function countSignals(texts) {
  const signals = Object.fromEntries(Object.keys(SIGNAL_PATTERNS).map((key) => [key, 0]));
  for (const text of texts) {
    for (const [key, pattern] of Object.entries(SIGNAL_PATTERNS)) {
      signals[key] += (text.match(pattern) ?? []).length;
    }
  }
  return signals;
}

function buildGuidance(stats) {
  const { signals } = stats;
  const lines = [
    `- Trajectories analyzed: ${stats.trajectories} (truncated: ${stats.truncated}).`,
  ];
  if (signals.success + signals.failure > 0) {
    lines.push(
      `- Observed outcomes: ${signals.success} successful, ${signals.failure} unsuccessful.`,
    );
  }
  if (signals.missed > 0) {
    lines.push(
      `- Consult earlier: ${signals.missed} missed opportunities had no consultation before failure; do not wait for repeated failures.`,
    );
  }
  if (signals.tooLate > 0) {
    lines.push(
      `- Trigger sooner: ${signals.tooLate} too-late consultations did not prevent failure.`,
    );
  }
  if (signals.tooEarly > 0) {
    lines.push(
      `- Avoid premature consultations: ${signals.tooEarly} too-early consultations were not adopted.`,
    );
  }
  if (signals.duplicate > 0) {
    lines.push(
      `- Avoid duplicate consultations within the same attempt window (${signals.duplicate} observed).`,
    );
  }
  if (signals.notAdopted > 0) {
    lines.push(
      `- Favor concrete, actionable proposals: ${signals.notAdopted} proposals were not adopted.`,
    );
  }
  if (signals.adopted > 0) {
    lines.push(
      `- Concrete proposals were adopted in ${signals.adopted} consultations; keep proposals specific and verifiable.`,
    );
  }
  return lines;
}

function stripSection(content, heading) {
  const lines = content.split(/\r?\n/);
  const kept = [];
  let skipping = false;
  for (const line of lines) {
    const match = /^##\s+(.+?)\s*$/.exec(line);
    if (match) skipping = match[1].toLowerCase() === heading.toLowerCase();
    if (!skipping) kept.push(line);
  }
  return kept.join("\n");
}

/**
 * Deterministic optimizer: derives a PolicyEdit from sanitized trajectories
 * and the base policy content. Returns the proposed content plus its stats.
 */
export function buildPolicyEdit({
  policyKey = DEFAULT_POLICY_KEY,
  baseRevision = 0,
  baseContent = DEFAULT_MOA_POLICY_CONTENT,
  trajectories = [],
  truncated = 0,
}) {
  const texts = trajectories.map((entry) => entry.content);
  const stats = {
    trajectories: trajectories.length,
    truncated,
    bytes: texts.reduce((total, text) => total + Buffer.byteLength(text, "utf8"), 0),
    signals: countSignals(texts),
  };
  const base = stripSection(baseContent, LEARNED_GUIDANCE_HEADING).trimEnd();
  const guidance = buildGuidance(stats);
  const assemble = (lines) =>
    `${base}\n\n## ${LEARNED_GUIDANCE_HEADING}\n\n${lines.join("\n")}\n`;
  let content = assemble(guidance);
  if (Buffer.byteLength(content, "utf8") > MAX_POLICY_CONTENT_BYTES) {
    const trimmed = [...guidance];
    while (
      trimmed.length > 1 &&
      Buffer.byteLength(assemble(trimmed), "utf8") > MAX_POLICY_CONTENT_BYTES
    ) {
      trimmed.pop();
    }
    content = assemble(trimmed);
    if (Buffer.byteLength(content, "utf8") > MAX_POLICY_CONTENT_BYTES) {
      throw new UsageError(
        `optimized policy exceeds ${MAX_POLICY_CONTENT_BYTES} bytes; shorten the base policy`,
      );
    }
  }
  return {
    policyKey,
    baseRevision,
    expectedRevision: baseRevision,
    source: "optimizer",
    content,
    contentHash: sha256(content),
    stats,
  };
}

// ---------------------------------------------------------------------------
// Default injectable dependencies
// ---------------------------------------------------------------------------

async function defaultReadTrajectories(target) {
  const { readFile, readdir, stat } = await import("node:fs/promises");
  const info = await stat(target);
  const files = info.isDirectory()
    ? (await readdir(target, { withFileTypes: true }))
        .filter((entry) => entry.isFile())
        .map((entry) => join(target, entry.name))
        .sort()
    : [target];
  const entries = [];
  for (const file of files) {
    entries.push({ name: basename(file), content: await readFile(file, "utf8") });
  }
  return entries;
}

async function defaultReadFile(path) {
  const { readFile } = await import("node:fs/promises");
  return readFile(path, "utf8");
}

function errorCode(error) {
  if (!error || typeof error !== "object") return null;
  // Prefer the stable string code: host RPC wire errors carry a numeric
  // `code` (e.g. 1007) plus the string code in `errorCode` /
  // `rpc.data.errorCode`, so a bare numeric `code` must never shadow it.
  const strings = [
    error.errorCode,
    error.rpc?.data?.errorCode,
    error.rpc?.errorCode,
    error.data?.errorCode,
    error.code,
  ];
  for (const candidate of strings) {
    if (typeof candidate === "string" && candidate.length > 0) return candidate;
  }
  return error.code ?? null;
}

async function createHostRpc(env) {
  const { Host, resolveHostBinary } = await import("./e2e/host.mjs");
  const { homedir } = await import("node:os");
  const dataDir = env.PI_DESKTOP_DATA_DIR || join(homedir(), ".pi-desktop");
  const host = new Host(resolveHostBinary(), dataDir, { quiet: true });
  await host.start();
  return {
    call: (method, params) => host.call(method, params, 120_000),
    close: () => host.stop(),
  };
}

// ---------------------------------------------------------------------------
// Subcommands
// ---------------------------------------------------------------------------

async function runOptimize(args, ctx) {
  if (!args.trajectories) {
    throw new UsageError("optimize requires --trajectories <dir|file>");
  }
  if (args.budget !== null && (!Number.isFinite(args.budget) || args.budget < 0)) {
    throw new UsageError("--budget must be a non-negative number");
  }
  const rawEntries = await ctx.readTrajectories(args.trajectories);
  const trajectories = [];
  let truncated = 0;
  for (const entry of rawEntries) {
    const { text, truncated: wasTruncated } = sanitizeTrajectory(entry.content);
    if (!text.trim()) continue;
    if (wasTruncated) truncated += 1;
    trajectories.push({ name: sanitizeTrajectory(entry.name ?? "").text, content: text });
  }
  if (trajectories.length === 0) {
    throw new UsageError("no usable trajectories found");
  }
  let baseContent = DEFAULT_MOA_POLICY_CONTENT;
  let baseRevision = null;
  if (!args.dryRun) {
    const rpc = await ctx.rpc();
    try {
      const active = await rpc.call("moa_policy_get", { policyKey: args.policyKey });
      if (active && typeof active.content === "string") {
        baseContent = active.content;
        baseRevision = active.revision;
      }
    } catch (error) {
      if (errorCode(error) !== "NOT_FOUND") throw error;
      baseRevision = 0;
    }
  }
  const edit = buildPolicyEdit({
    policyKey: args.policyKey,
    baseRevision,
    baseContent,
    trajectories,
    truncated,
  });
  if (args.budget !== null) edit.stats.budget = args.budget;
  if (args.dryRun) {
    ctx.writeOut(
      JSON.stringify(
        {
          dryRun: true,
          command: "optimize",
          edit,
          wouldPublish: {
            method: "moa_policy_publish",
            params: {
              policyKey: args.policyKey,
              expectedRevision: baseRevision,
              source: "optimizer",
              contentHash: edit.contentHash,
              contentBytes: Buffer.byteLength(edit.content, "utf8"),
            },
          },
        },
        null,
        2,
      ),
    );
    return 0;
  }
  const rpc = await ctx.rpc();
  const published = await rpc.call("moa_policy_publish", {
    policyKey: args.policyKey,
    content: edit.content,
    expectedRevision: baseRevision ?? 0,
    source: "optimizer",
  });
  ctx.writeOut(JSON.stringify({ command: "optimize", edit, published }, null, 2));
  return 0;
}

async function runPublish(args, ctx) {
  let content = args.content;
  if (content === null && args.file) content = await ctx.readFile(args.file);
  if (content === null || content.trim() === "") {
    throw new UsageError("publish requires --content <text> or --file <path>");
  }
  const source = args.source ?? "manual";
  if (!["manual", "optimizer", "import_approved"].includes(source)) {
    throw new UsageError(`unsupported --source: ${source}`);
  }
  if (source === "import_approved" && !args.approvedBy) {
    throw new UsageError("--source import_approved requires --approved-by");
  }
  let expectedRevision =
    args.revision === null ? null : parseRevision(args.revision, "--revision");
  if (expectedRevision !== null && expectedRevision < 0) {
    throw new UsageError("--revision must not be negative");
  }
  if (expectedRevision === null && !args.dryRun) {
    const rpc = await ctx.rpc();
    try {
      const active = await rpc.call("moa_policy_get", { policyKey: args.policyKey });
      expectedRevision = active?.revision ?? 0;
    } catch (error) {
      if (errorCode(error) !== "NOT_FOUND") throw error;
      expectedRevision = 0;
    }
  }
  const contentHash = sha256(content);
  const method =
    source === "import_approved" ? "moa_policy_import_approved" : "moa_policy_publish";
  const params =
    source === "import_approved"
      ? {
          policyKey: args.policyKey,
          content,
          ...(expectedRevision === null ? {} : { expectedRevision }),
          approvedBy: args.approvedBy,
        }
      : {
          policyKey: args.policyKey,
          content,
          expectedRevision: expectedRevision ?? 0,
          source,
        };
  if (args.dryRun) {
    ctx.writeOut(
      JSON.stringify(
        {
          dryRun: true,
          command: "publish",
          wouldCall: {
            method,
            params: {
              ...params,
              content: undefined,
              contentHash,
              contentBytes: Buffer.byteLength(content, "utf8"),
            },
          },
        },
        null,
        2,
      ),
    );
    return 0;
  }
  const rpc = await ctx.rpc();
  const result = await rpc.call(method, params);
  ctx.writeOut(JSON.stringify({ command: "publish", method, result }, null, 2));
  return 0;
}

async function runRollback(args, ctx) {
  if (args.revision === null) {
    throw new UsageError("rollback requires --revision <target>");
  }
  const targetRevision = parseRevision(args.revision, "--revision");
  if (targetRevision < 1) {
    throw new UsageError("--revision must be >= 1");
  }
  const params = { policyKey: args.policyKey, targetRevision };
  if (args.dryRun) {
    ctx.writeOut(
      JSON.stringify(
        { dryRun: true, command: "rollback", wouldCall: { method: "moa_policy_rollback", params } },
        null,
        2,
      ),
    );
    return 0;
  }
  const rpc = await ctx.rpc();
  const result = await rpc.call("moa_policy_rollback", params);
  ctx.writeOut(JSON.stringify({ command: "rollback", method: "moa_policy_rollback", result }, null, 2));
  return 0;
}

/**
 * CLI entry point. `deps` injects I/O for tests:
 *   rpc(method, params), readTrajectories(target), readFile(path), stdout(line), stderr(line), env.
 */
export async function runMoaPolicy(argv, deps = {}) {
  const env = deps.env ?? process.env;
  const writeOut = deps.stdout ?? ((line) => process.stdout.write(`${line}\n`));
  const writeErr = deps.stderr ?? ((line) => process.stderr.write(`${line}\n`));
  const readTrajectories = deps.readTrajectories ?? defaultReadTrajectories;
  const readFile = deps.readFile ?? defaultReadFile;

  let rpcBundle = null;
  const getRpc = async () => {
    if (deps.rpc) return { call: deps.rpc, close: async () => {} };
    if (!rpcBundle) rpcBundle = await createHostRpc(env);
    return rpcBundle;
  };

  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    writeErr(`moa-policy: ${error.message}`);
    return 1;
  }
  if (args.help) {
    writeOut(USAGE);
    return 0;
  }
  if (!args.command) {
    writeErr(USAGE);
    return 1;
  }
  const ctx = { rpc: getRpc, readTrajectories, readFile, writeOut };
  try {
    switch (args.command) {
      case "optimize":
        return await runOptimize(args, ctx);
      case "publish":
        return await runPublish(args, ctx);
      case "rollback":
        return await runRollback(args, ctx);
      default:
        throw new UsageError(`unknown command: ${args.command}`);
    }
  } catch (error) {
    const code = errorCode(error);
    const message = error instanceof Error ? error.message : String(error);
    writeErr(`moa-policy: ${code ? `${code}: ` : ""}${message}`);
    return 1;
  } finally {
    if (rpcBundle) {
      await rpcBundle.close().catch(() => {});
    }
  }
}

const isEntry =
  process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isEntry) {
  process.exitCode = await runMoaPolicy(process.argv.slice(2));
}
