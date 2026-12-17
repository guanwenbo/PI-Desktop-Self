#!/usr/bin/env node
/**
 * Replay a real task from a production session on the real project.
 *
 * The workspace is a copy of the project with one committed feature removed
 * from its main sources (its tests stay behind), so the same request has to be
 * implemented again. Both arms run once; the reference model scores each
 * produced diff against the commit that originally shipped the feature.
 *
 * This project cannot be gated by its build here: a full Maven compile fails on
 * Lombok/MapStruct in this environment, so the score is the only judgement.
 *
 * Usage:
 *   node scripts/moa-eval-replay.mjs \
 *     --template <dir> --workspace <dir> --prompt-file <file> --gold <file> \
 *     --main "provider/model" --reference "provider/model" --judge "provider/model" \
 *     [--arm baseline|adaptive|both]
 */

import { execFileSync, execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { DesktopAgentRuntime } from "../packages/agent-runtime/dist/runtime.js";
import { ConsultationTracker } from "../packages/agent-runtime/dist/consult-session.js";
import { PROTOCOL_VERSION } from "../packages/shared/dist/protocol.js";
import { Host, resolveHostBinary } from "./e2e/host.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const ARGS = parseArgs(process.argv.slice(2));

/** Replay judge pass line (score >= 0.8), reused by the eval scripts (T-29). */
export const MOA_JUDGE_PASS_SCORE = 0.8;

function parseArgs(argv) {
  const out = { dataDir: join(process.env.HOME ?? "", ".pi-desktop"), arm: "both" };
  const valued = ["dataDir", "template", "workspace", "prompt-file", "gold", "main", "reference", "judge", "arm", "out"];
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index]?.replace(/^--/, "");
    const value = argv[index + 1];
    if (!valued.includes(key) || value === undefined) continue;
    out[key.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())] = value;
    index += 1;
  }
  return out;
}

function copyDataDir(source) {
  const target = mkdtempSync(join(tmpdir(), "pi-moa-replay-data-"));
  execFileSync("sqlite3", [join(source, "pi.sqlite"), `.backup ${join(target, "pi.sqlite")}`]);
  if (existsSync(join(source, "secrets"))) cpSync(join(source, "secrets"), join(target, "secrets"), { recursive: true });
  return target;
}

/** Restore the workspace sources from the template, leaving build output alone. */
function resetWorkspace(template, workspace) {
  mkdirSync(workspace, { recursive: true });
  execFileSync("rsync", ["-a", "--delete", "--exclude", "target", `${template}/`, `${workspace}/`]);
}

function providerConfig(provider, apiKey, modelId) {
  return {
    id: provider.id,
    name: provider.name,
    baseUrl: provider.baseUrl,
    modelId,
    apiKey,
    authKind: provider.authKind ?? "api_key_and_base_url",
    apiStyle: provider.apiStyle ?? "chat_completions",
    supportsReasoning: false,
    supportedThinkingLevels: ["off"],
  };
}

async function complete(provider, apiKey, modelId, prompt, maxTokens = 1200) {
  if ((provider.apiStyle ?? "") === "anthropic_messages") {
    const response = await fetch(`${provider.baseUrl}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: modelId, max_tokens: maxTokens, messages: [{ role: "user", content: prompt }] }),
    });
    const body = await response.json();
    return (body.content ?? []).map((part) => part.text ?? "").join("");
  }
  const response = await fetch(`${provider.baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model: modelId, max_tokens: maxTokens, messages: [{ role: "user", content: prompt }] }),
  });
  const body = await response.json();
  const text = body.choices?.[0]?.message?.content ?? "";
  return typeof text === "string" ? text : JSON.stringify(text);
}

async function resolveProvider(host, spec) {
  const [name] = spec.split("/");
  const listed = await host.call("providers.list", {});
  const provider = listed.providers.find((item) => item.name === name);
  if (!provider) throw new Error(`provider "${name}" is not configured`);
  const secret = await host.call("providers.getSecret", { id: provider.id });
  return { provider, apiKey: secret.value, modelId: spec.split("/")[1] ?? provider.defaultModelId };
}

async function runTurn({ host, sessionId, prompt, provider }) {
  const turn = await host.call("session.beginTurn", { sessionId });
  const userMessageId = randomUUID();
  await host.call("session.appendMessage", {
    sessionId,
    turnId: turn.turnId,
    message: { id: userMessageId, role: "user", content: prompt, createdAt: new Date().toISOString(), status: "complete" },
  });
  const events = [];
  const runtime = new DesktopAgentRuntime({
    host,
    sessionId,
    turnId: turn.turnId,
    mode: "agent",
    provider: providerConfig(provider.provider, provider.apiKey, provider.modelId),
    thinkingLevel: "off",
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    onEvent: (event) => events.push(event.event),
  });
  try {
    await runtime.prompt(prompt, userMessageId, turn.turnId);
    for (const event of events) {
      if (event.type === "message_end" && event.message.role === "assistant") {
        await host.call("session.appendMessage", { sessionId, turnId: turn.turnId, message: event.message });
      }
    }
  } finally {
    await runtime.dispose().catch(() => {});
    await host.call("session.endTurn", { turnId: turn.turnId, status: "completed", createNotification: false }).catch(() => {});
  }
  const toolCalls = events.filter((event) => event.type === "tool_start").length;
  const toolErrors = events.filter((event) => event.type === "tool_end" && event.isError).length;
  return { toolCalls, toolErrors };
}

function collectDiff(workspace) {
  const diff = execSync("git add -A -- . && git diff --cached --stat && git diff --cached", { cwd: workspace, maxBuffer: 64 * 1024 * 1024, encoding: "utf8" });
  execSync("git reset", { cwd: workspace });
  return diff;
}

export async function judgeScore({ models, prompt, gold, candidate }) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const text = await complete(
      models.judge.provider,
      models.judge.apiKey,
      models.judge.modelId,
      `Score 0..1 how completely the candidate implements the requirement, judged against the reference implementation. Reply with one number only.\n\n` +
        `REQUIREMENT:\n${prompt}\n\nREFERENCE IMPLEMENTATION (gold, may be reformatted):\n${gold.slice(0, 12000)}\n\nCANDIDATE:\n${candidate.slice(0, 12000)}`,
      30,
    );
    const value = Number.parseFloat(text.match(/\d*\.?\d+/)?.[0] ?? "");
    if (Number.isFinite(value)) return Math.min(1, Math.max(0, value));
  }
  return null;
}

async function runArm({ host, arm, models, prompt, gold, outDir }) {
  resetWorkspace(ARGS.template, ARGS.workspace);
  const session = await host.call("session.create", { title: `moa replay ${arm}`, mode: "agent", projectPath: ARGS.workspace });
  const metrics = { arm, ok: false, consults: 0, ms: 0, score: null, toolCalls: 0, toolErrors: 0, diffLines: 0 };
  const started = Date.now();
  try {
    const turn = await runTurn({ host, sessionId: session.session.id, prompt, provider: models.main });
    metrics.toolCalls = turn.toolCalls;
    metrics.toolErrors = turn.toolErrors;
    const diff = collectDiff(ARGS.workspace);
    writeFileSync(join(outDir, `${arm}.diff`), diff);
    metrics.diffLines = diff.split("\n").filter((line) => /^[+-][^+-]/.test(line)).length;
    metrics.score = await judgeScore({ models, prompt, gold, candidate: diff });
    metrics.ok = (metrics.score ?? 0) >= MOA_JUDGE_PASS_SCORE;
  } finally {
    metrics.ms = Date.now() - started;
    await host.call("session.delete", { sessionId: session.session.id }).catch(() => {});
  }
  return metrics;
}

async function main() {
  if (!ARGS.template || !ARGS.workspace || !ARGS.promptFile || !ARGS.main || !ARGS.reference || !ARGS.judge) {
    console.error("required: --template --workspace --prompt-file --main --reference --judge [--gold]");
    process.exit(2);
  }
  const prompt = readFileSync(ARGS.promptFile, "utf8");
  const gold = ARGS.gold && existsSync(ARGS.gold) ? readFileSync(ARGS.gold, "utf8") : "";
  const outDir = ARGS.out ?? mkdtempSync(join(tmpdir(), "pi-moa-replay-out-"));
  mkdirSync(outDir, { recursive: true });
  const dataDir = copyDataDir(ARGS.dataDir);
  const host = new Host(resolveHostBinary(repo), dataDir);
  const results = [];
  try {
    await host.start(PROTOCOL_VERSION);
    const models = {
      main: await resolveProvider(host, ARGS.main),
      // The adaptive arm never consults here — there is no gate to fail — but the
      // pair is resolved anyway so both arms run under identical conditions.
      reference: await resolveProvider(host, ARGS.reference),
      judge: await resolveProvider(host, ARGS.judge),
    };
    for (const arm of ARGS.arm === "both" ? ["baseline", "adaptive"] : [ARGS.arm]) {
      const metrics = await runArm({ host, arm, models, prompt, gold, outDir });
      results.push(metrics);
      console.log(
        `${arm.padEnd(8)} score=${metrics.score ?? "n/a"} diff=${metrics.diffLines} lines tool=${metrics.toolCalls} errors=${metrics.toolErrors} ${(metrics.ms / 1000).toFixed(0)}s`,
      );
    }
  } finally {
    await host.stop().catch(() => {});
    rmSync(dataDir, { recursive: true, force: true });
  }
  console.log(`diffs written to ${outDir}`);
}

export { main };

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    console.error(`eval failed: ${error.message}`);
    process.exit(1);
  });
}