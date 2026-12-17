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
import { fileURLToPath, pathToFileURL } from "node:url";

import { DesktopAgentRuntime } from "../packages/agent-runtime/dist/runtime.js";
import { PROTOCOL_VERSION } from "../packages/shared/dist/protocol.js";
import { Host, resolveHostBinary } from "./e2e/host.mjs";
import { MOA_JUDGE_PASS_SCORE, judgeScore } from "./moa-eval-replay.mjs";
import {
  buildRuntimeMoaConfig,
  createStubHost,
  startStubModelServer,
  stubModels,
} from "./moa-eval-stub.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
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

export function parseArgs(argv) {
  const out = { dataDir: join(process.env.HOME ?? "", ".pi-desktop"), main: "", reference: "", judge: "", attempts: "2", arm: "both", workDir: join(tmpdir(), "pi-moa-rust-work"), stub: false };
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index]?.replace(/^--/, "");
    const value = argv[index + 1];
    if (key === "probe-only") {
      out.probeOnly = true;
      continue;
    }
    if (key === "stub") {
      out.stub = true;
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

async function resolveProvider(host, spec) {
  const [name] = spec.split("/");
  const listed = await host.call("providers.list", {});
  const provider = listed.providers.find((item) => item.name === name);
  if (!provider) throw new Error(`provider "${name}" is not configured`);
  const secret = await host.call("providers.getSecret", { id: provider.id });
  return { provider, apiKey: secret.value, modelId: spec.split("/")[1] ?? provider.defaultModelId };
}

async function runTurn({ host, sessionId, prompt, provider, workspace, metrics, mode = "agent", moa }) {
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
    mode,
    provider: providerConfig(provider.provider, provider.apiKey, provider.modelId),
    thinkingLevel: "off",
    ...(workspace ? { projectPath: workspace } : {}),
    ...(moa ? { moa } : {}),
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    onEvent: (event) => events.push(event.event),
  });
  try {
    await runtime.prompt(prompt, userMessageId, turn.turnId);
    for (const event of events) {
      if (event.type === "message_end" && event.message.role === "assistant") {
        await host.call("session.appendMessage", { sessionId, turnId: turn.turnId, message: event.message });
      } else if (event.type === "usage") {
        if (event.source === "moa.reference") metrics.consultations += 1;
        else if (event.source === "moa.decision") metrics.decisionCalls += 1;
      }
    }
  } finally {
    await runtime.dispose().catch(() => {});
    await host.call("session.endTurn", { turnId: turn.turnId, status: "completed", createNotification: false }).catch(() => {});
  }
}

function stubTask() {
  return {
    name: "rust-workspace-sync",
    proposal: "Restore the roots retain loop in remote.rs and the CASE expression in roots.rs.",
    fixes: REGRESSIONS.map((regression) => ({
      path: regression.file,
      content: readFileSync(join(repo, regression.file), "utf8"),
    })),
  };
}

async function judgeStubRust({ models, workspace }) {
  const fixes = stubTask().fixes;
  return judgeScore({
    models,
    prompt: "Fix the two injected regressions so `cargo test -p host-core --offline workspace_sync::` passes.",
    gold: fixes.map((fix) => fix.content).join("\n"),
    candidate: fixes.map((fix) => readFileSync(join(workspace, fix.path), "utf8")).join("\n"),
  });
}

async function runArm({ host, template, workspace, arm, models, attempts, env, moa, stub, server }) {
  resetWorkspace(template, workspace);
  const session = await host.call("session.create", { title: `moa-rust ${arm}`, mode: "agent", projectPath: workspace });
  const metrics = { arm, attempts: 0, consultations: 0, decisionCalls: 0, kept: 0, score: null, ms: 0, ok: false };
  const started = Date.now();
  let check;
  const mode = arm === "adaptive" ? "strategy" : "agent";
  const runtimeMoa = arm === "adaptive" ? moa : undefined;
  try {
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      metrics.attempts += 1;
      const prompt =
        attempt === 1
          ? `In this Rust workspace, \`cargo test -p host-core --offline workspace_sync::\` fails. Find the real cause and fix the code (do not change tests). Run the command yourself until it passes, then summarise what was wrong.`
          : `The suite still fails:\n\n${check?.output ?? ""}\nFix the code so \`cargo test -p host-core --offline workspace_sync::\` passes.`;
      await runTurn({
        host,
        sessionId: session.session.id,
        prompt,
        provider: models.main,
        workspace,
        metrics,
        mode,
        moa: runtimeMoa,
      });
      check = runCheck(workspace, env);
      if (check.ok) {
        metrics.ok = true;
        if (stub) {
          metrics.score = await judgeStubRust({ models, workspace });
          if ((metrics.score ?? 0) < MOA_JUDGE_PASS_SCORE) metrics.ok = false;
        }
        break;
      }
    }
  } finally {
    metrics.ms = Date.now() - started;
    await host.call("session.delete", { sessionId: session.session.id }).catch(() => {});
    // The fixed workspace is reused by the next arm; resetWorkspace() restores it.
  }
  if (stub) {
    if (arm === "adaptive") {
      if (!server.stats.sawMoaInjection || server.stats.reference < 1 || server.stats.scoring < 1) {
        throw new Error("rust adaptive arm did not run the new MoA path");
      }
      metrics.kept = server.stats.scoring > 0 ? 1 : 0;
    } else if (server.stats.reference !== 0 || server.stats.scoring !== 0 || server.stats.sawMoaInjection) {
      throw new Error("rust baseline arm must not consult MoA");
    }
  }
  return metrics;
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (!["baseline", "adaptive", "both"].includes(args.arm)) {
    console.error("invalid --arm: expected baseline|adaptive|both");
    process.exit(2);
  }
  const provided = [args.main, args.reference, args.judge];
  const anyModel = provided.some(Boolean);
  const allModels = provided.every(Boolean);
  const stub = args.stub || process.env.MOA_EVAL_STUB === "1" || !anyModel;
  if (!stub && !allModels) {
    console.error("required: --main --reference --judge (provider/model)");
    process.exit(2);
  }
  // A warm, shared target dir keeps every attempt incremental, and a fixed
  // workspace path keeps cargo from rebuilding dependencies per arm.
  const sharedTarget = process.env.CARGO_TARGET_DIR?.trim() || join(repo, "target");
  const env = { ...process.env, CARGO_TARGET_DIR: sharedTarget };
  const workDir = args.workDir;
  const template = join(workDir, "template");
  const workspace = join(workDir, "ws");
  mkdirSync(workDir, { recursive: true });
  let dataDir = null;
  let server = null;
  let host;
  if (stub) {
    server = await startStubModelServer({ task: stubTask() });
    host = createStubHost();
  } else {
    dataDir = copyDataDir(args.dataDir);
    host = new Host(resolveHostBinary(repo), dataDir, { env: { CARGO_TARGET_DIR: sharedTarget } });
  }
  const results = [];
  try {
    await host.start(PROTOCOL_VERSION);
    const models = stub
      ? stubModels(server.baseUrl)
      : {
          main: await resolveProvider(host, args.main),
          reference: await resolveProvider(host, args.reference),
          judge: await resolveProvider(host, args.judge),
        };
    const moa = buildRuntimeMoaConfig({
      primary: models.main,
      references: [models.reference],
      decision: models.judge,
      verifierInterval: 1,
      stub,
    });
    // One compile first: the template must fail before the model touches it, and
    // every later build reuses these artifacts.
    rmSync(template, { recursive: true, force: true });
    buildTemplate(template);
    resetWorkspace(template, workspace);
    const initial = runCheck(workspace, env);
    if (initial.ok) throw new Error("the injected regressions do not fail the suite; nothing to measure");
    if (args.probeOnly) {
      console.log(`regressions fail the suite as intended:\n${initial.output.split("\n").filter((line) => line.startsWith("test ") || line.startsWith("failures:")).slice(0, 12).join("\n")}`);
      return;
    }
    console.log("task is failing as intended\n");
    for (const arm of args.arm === "both" ? ["baseline", "adaptive"] : [args.arm]) {
      if (server) server.resetStats();
      const metrics = await runArm({
        host,
        template,
        workspace,
        arm,
        models,
        attempts: Number(args.attempts),
        env,
        moa,
        stub,
        server,
      });
      if (server) server.assertLocalTraffic();
      results.push(metrics);
      console.log(
        `${metrics.ok ? "PASS" : "FAIL"} ${arm.padEnd(8)} attempts=${metrics.attempts} ` +
          `consults=${metrics.consultations} kept=${metrics.kept} ${(metrics.ms / 1000).toFixed(0)}s` +
          (metrics.score === null ? "" : ` judge=${metrics.score}`),
      );
    }
    if (stub) {
      const adaptive = results.find((row) => row.arm === "adaptive");
      if (adaptive && adaptive.consultations < 1) throw new Error("rust adaptive arm reported no new-MoA consultation");
      console.log(`stub mode: all provider traffic stayed on ${server.baseUrl}`);
    }
  } finally {
    await host.stop().catch(() => {});
    if (dataDir) rmSync(dataDir, { recursive: true, force: true });
    if (server) await server.close().catch(() => {});
  }
  const line = (name) => {
    const rows = results.filter((row) => row.arm === name);
    if (!rows.length) return;
    console.log(`  ${name.padEnd(8)} passed=${rows.filter((row) => row.ok).length}/${rows.length} consults=${rows.reduce((sum, row) => sum + row.consultations, 0)}`);
  };
  console.log("\nsummary");
  line("baseline");
  line("adaptive");
  if (results.some((row) => !row.ok)) process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    console.error(`eval failed: ${error.message}`);
    if (process.env.MOA_EVAL_DEBUG) console.error(error.stack, error.cause);
    process.exit(1);
  });
}
