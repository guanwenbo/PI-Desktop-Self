#!/usr/bin/env node
/**
 * The hard arm of the consultation evaluation: one real, multi-file Rust task,
 * gated by the tests that already ship with the crate.
 *
 * The workspace is a copy of this repository with two independent regressions
 * injected — the vault index stops merging what another device listed, and
 * adoption stops surviving a later re-enable. A model has to find both, change
 * code in two files, and get `cargo test -p host-core workspace_sync::` green.
 *
 * Everything runs on a copy of the caller's data directory, and every build
 * shares one CARGO_TARGET_DIR so dependencies compile once.
 *
 * Usage:
 *   node scripts/moa-eval-rust.mjs \
 *     --main "oxygen-deepseek/DeepSeek-V4.1-Flash-A-joybuilder" \
 *     --reference "oxygen-opus/Claude-Opus-5.5-joybuilder" \
 *     --judge "oxygen-deepseek/DeepSeek-V4.1-Flash-A-joybuilder" \
 *     [--attempts 2] [--arm baseline|adaptive|both]
 */

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { DesktopAgentRuntime } from "../packages/agent-runtime/dist/runtime.js";
import { ConsultationTracker } from "../packages/agent-runtime/dist/consult-session.js";
import { PROTOCOL_VERSION } from "../packages/shared/dist/protocol.js";
import { Host, resolveHostBinary } from "./e2e/host.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const ARGS = parseArgs(process.argv.slice(2));
// The eval shell may not have cargo on PATH even though the agent's login shell does.
const CARGO = process.env.CARGO_BIN?.trim() || (existsSync(join(process.env.HOME ?? "", ".cargo/bin/cargo")) ? join(process.env.HOME ?? "", ".cargo/bin/cargo") : "cargo");
const CHECK = [CARGO, "test", "-p", "host-core", "--offline", "workspace_sync::"];

/** Two independent regressions in two files, each caught by existing tests. */
const REGRESSIONS = [
  {
    file: "crates/host-core/src/workspace_sync/remote.rs",
    find: `        self.roots.retain(|held| held.remote_id != entry.remote_id);\n        self.roots.push(entry);`,
    replace: `        self.roots.clear();\n        self.roots.push(entry);`,
  },
  {
    file: "crates/host-core/src/workspace_sync/roots.rs",
    find: `           remote_id = CASE\n             WHEN sync_workspace_roots.remote_id = '' THEN excluded.remote_id\n             ELSE sync_workspace_roots.remote_id\n           END,`,
    replace: `           remote_id = excluded.remote_id,`,
  },
];

function parseArgs(argv) {
  const out = { dataDir: join(process.env.HOME ?? "", ".pi-desktop"), main: "", reference: "", judge: "", attempts: "2", arm: "both", workDir: join(tmpdir(), "pi-moa-rust-work") };
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index]?.replace(/^--/, "");
    const value = argv[index + 1];
    if (key === "probe-only") {
      out.probeOnly = true;
      continue;
    }
    if (!key || value === undefined) continue;
    if (["dataDir", "main", "reference", "judge", "attempts", "arm"].includes(key)) {
      out[key] = value;
      index += 1;
    }
    if (key === "work-dir") {
      out.workDir = value;
      index += 1;
    }
  }
  return out;
}

function copyDataDir(source) {
  const target = mkdtempSync(join(tmpdir(), "pi-moa-rust-data-"));
  execFileSync("sqlite3", [join(source, "pi.sqlite"), `.backup ${join(target, "pi.sqlite")}`]);
  if (existsSync(join(source, "secrets"))) cpSync(join(source, "secrets"), join(target, "secrets"), { recursive: true });
  return target;
}

/** A repository copy with the regressions injected; `target` is excluded. */
function buildTemplate(dir) {
  mkdirSync(dir, { recursive: true });
  const entries = ["Cargo.toml", "Cargo.lock", ".cargo", "crates", "packages", "AGENTS.md", "README.md"];
  for (const entry of entries) {
    const source = join(repo, entry);
    if (existsSync(source)) cpSync(source, join(dir, entry), { recursive: true });
  }
  for (const { file, find, replace } of REGRESSIONS) {
    const path = join(dir, file);
    const text = readFileSync(path, "utf8");
    if (!text.includes(find)) throw new Error(`regression anchor missing in ${file}`);
    writeFileSync(path, text.replace(find, replace));
  }
  return dir;
}
/** Reset the fixed workspace to the injected template; the build cache lives elsewhere. */
function resetWorkspace(template, workspace) {
  rmSync(join(workspace, "target"), { recursive: true, force: true });
  execFileSync("rsync", ["-a", "--delete", `${template}/`, `${workspace}/`]);
  return workspace;
}

function runCheck(dir, env) {
  try {
    execFileSync(CHECK[0], CHECK.slice(1), { cwd: dir, stdio: "pipe", timeout: 900_000, env });
    return { ok: true, output: "" };
  } catch (error) {
    // A missing toolchain is not a failing test; never let it look like one.
    if (error.code === "ENOENT") throw new Error(`cannot run ${CHECK[0]}; set CARGO_BIN`);
    const text = `${error.stdout ?? ""}${error.stderr ?? ""}`;
    // Keep the failing test names and the first assertions; the whole log is huge.
    const lines = text.split("\n").filter((line) => /^test .* FAILED|panicked at|assertion|^failures:/.test(line));
    return { ok: false, output: (lines.slice(0, 40).join("\n") || text.slice(-2000)).slice(0, 4000) };
  }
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

async function complete(provider, apiKey, modelId, prompt, maxTokens = 900) {
  if ((provider.apiStyle ?? "") === "anthropic_messages") {
    const response = await fetch(`${provider.baseUrl}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: modelId, max_tokens: maxTokens, messages: [{ role: "user", content: prompt }] }),
    });
    const body = await response.json();
    return { text: (body.content ?? []).map((part) => part.text ?? "").join("") };
  }
  const response = await fetch(`${provider.baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model: modelId, max_tokens: maxTokens, messages: [{ role: "user", content: prompt }] }),
  });
  const body = await response.json();
  const text = body.choices?.[0]?.message?.content ?? "";
  return { text: typeof text === "string" ? text : JSON.stringify(text) };
}

async function resolveProvider(host, spec) {
  const [name] = spec.split("/");
  const listed = await host.call("providers.list", {});
  const provider = listed.providers.find((item) => item.name === name);
  if (!provider) throw new Error(`provider "${name}" is not configured`);
  const secret = await host.call("providers.getSecret", { id: provider.id });
  return { provider, apiKey: secret.value, modelId: spec.split("/")[1] ?? provider.defaultModelId };
}

async function runTurn({ host, sessionId, prompt, provider, metrics }) {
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
}

async function runArm({ host, template, workspace, arm, models, attempts, env }) {
  resetWorkspace(template, workspace);
  const session = await host.call("session.create", { title: `moa-rust ${arm}`, mode: "agent", projectPath: workspace });
  const tracker = new ConsultationTracker();
  const metrics = { arm, attempts: 0, consultations: 0, kept: 0, ms: 0, ok: false };
  const started = Date.now();
  let advice = "";
  let check;
  try {
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      metrics.attempts += 1;
      const prompt =
        attempt === 1
          ? `In this Rust workspace, \`cargo test -p host-core --offline workspace_sync::\` fails. Find the real cause and fix the code (do not change tests). Run the command yourself until it passes, then summarise what was wrong.`
          : `The suite still fails:\n\n${check?.output ?? ""}\n${advice ? `\nA stronger model reviewed the failure and suggested:\n${advice}\n` : ""}\nFix the code so \`cargo test -p host-core --offline workspace_sync::\` passes.`;
      await runTurn({ host, sessionId: session.session.id, prompt, provider: models.main, metrics });
      check = runCheck(workspace, env);
      if (check.ok) {
        metrics.ok = true;
        break;
      }
      tracker.beginRound(`attempt-${attempt}`);
      if (attempt > 1) tracker.failure();
      tracker.endRound();
      if (arm === "adaptive") {
        const decision = tracker.decide();
        if (decision.consult) {
          metrics.consultations += 1;
          const reference = await complete(
            models.reference.provider,
            models.reference.apiKey,
            models.reference.modelId,
            `A Rust agent is stuck on host-core workspace-sync tests.\n\nFailing output:\n${check.output}\n\nName the most likely root cause and the exact next change, at most 8 lines.`,
          );
          const judge = await complete(
            models.judge.provider,
            models.judge.apiKey,
            models.judge.modelId,
            `Score 0..1 how likely this advice fixes the failing tests. Reply with one number.\n\n${reference.text}`,
            20,
          );
          const score = Number.parseFloat(judge.text.match(/\d*\.?\d+/)?.[0] ?? "0");
          const kept = tracker.recordConsultation([{ source: "reference", score, text: reference.text }]);
          metrics.kept += kept.length;
          advice = kept[0]?.text ?? "";
        }
      }
    }
  } finally {
    metrics.ms = Date.now() - started;
    await host.call("session.delete", { sessionId: session.session.id }).catch(() => {});
    // The fixed workspace is reused by the next arm; resetWorkspace() restores it.
  }
  return metrics;
}

async function main() {
  if (!ARGS.main || !ARGS.reference || !ARGS.judge) {
    console.error("required: --main --reference --judge (provider/model)");
    process.exit(2);
  }
  // A warm, shared target dir keeps every attempt incremental, and a fixed
  // workspace path keeps cargo from rebuilding dependencies per arm.
  const sharedTarget = process.env.CARGO_TARGET_DIR?.trim() || join(repo, "target");
  const env = { ...process.env, CARGO_TARGET_DIR: sharedTarget };
  const workDir = ARGS.workDir;
  const template = join(workDir, "template");
  const workspace = join(workDir, "ws");
  mkdirSync(workDir, { recursive: true });
  const dataDir = copyDataDir(ARGS.dataDir);
  const host = new Host(resolveHostBinary(repo), dataDir, { env: { CARGO_TARGET_DIR: sharedTarget } });
  const results = [];
  try {
    await host.start(PROTOCOL_VERSION);
    const models = {
      main: await resolveProvider(host, ARGS.main),
      reference: await resolveProvider(host, ARGS.reference),
      judge: await resolveProvider(host, ARGS.judge),
    };
    // One compile first: the template must fail before the model touches it, and
    // every later build reuses these artifacts.
    rmSync(template, { recursive: true, force: true });
    buildTemplate(template);
    resetWorkspace(template, workspace);
    const initial = runCheck(workspace, env);
    if (initial.ok) throw new Error("the injected regressions do not fail the suite; nothing to measure");
    if (ARGS.probeOnly) {
      console.log(`regressions fail the suite as intended:\n${initial.output.split("\n").filter((line) => line.startsWith("test ") || line.startsWith("failures:")).slice(0, 12).join("\n")}`);
      return;
    }
    console.log("task is failing as intended\n");
    for (const arm of ARGS.arm === "both" ? ["baseline", "adaptive"] : [ARGS.arm]) {
      const metrics = await runArm({ host, template, workspace, arm, models, attempts: Number(ARGS.attempts), env });
      results.push(metrics);
      console.log(
        `${metrics.ok ? "PASS" : "FAIL"} ${arm.padEnd(8)} attempts=${metrics.attempts} ` +
          `consults=${metrics.consultations} kept=${metrics.kept} ${(metrics.ms / 1000).toFixed(0)}s`,
      );
    }
  } finally {
    await host.stop().catch(() => {});
    rmSync(dataDir, { recursive: true, force: true });
  }
  const line = (name) => {
    const rows = results.filter((row) => row.arm === name);
    if (!rows.length) return;
    console.log(`  ${name.padEnd(8)} passed=${rows.filter((row) => row.ok).length}/${rows.length} consults=${rows.reduce((sum, row) => sum + row.consultations, 0)}`);
  };
  console.log("\nsummary");
  line("baseline");
  line("adaptive");
}

main().catch((error) => {
  console.error(`eval failed: ${error.message}`);
  process.exit(1);
});