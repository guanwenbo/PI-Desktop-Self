#!/usr/bin/env node
/**
 * The open-ended arm: build a patient-management site for doctors from nothing,
 * graded by scripts/moa-eval-site-gate.mjs.
 *
 * Attempts are consecutive turns in one session, like a real agent loop. The
 * adaptive arm may consult a stronger model between attempts; the baseline arm
 * never does. Both get the same gate output.
 *
 * Usage:
 *   node scripts/moa-eval-site.mjs --main "provider/model" --reference "provider/model" \
 *     --judge "provider/model" [--attempts 3] [--arm baseline|adaptive|both]
 */

import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { DesktopAgentRuntime } from "../packages/agent-runtime/dist/runtime.js";
import { ConsultationTracker } from "../packages/agent-runtime/dist/consult-session.js";
import { PROTOCOL_VERSION } from "../packages/shared/dist/protocol.js";
import { Host, resolveHostBinary } from "./e2e/host.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const ARGS = parseArgs(process.argv.slice(2));
const GATE = process.env.MOA_GATE || join(repo, "scripts/moa-eval-site-gate.mjs");

const TASK = ARGS.taskFile ? readFileSync(ARGS.taskFile, "utf8") : `我要做一个给医生用的「病人管理」网站，你来实现。

验收标准（会逐条机器检查）：
1. 有 index.html，双击或在浏览器里打开就能用，不需要构建、不需要装依赖。
2. 有患者列表，能看到「患者/病人」；每条有：姓名、性别、年龄、主诉或诊断。
3. 能新增患者、编辑患者、删除患者。
4. 刷新页面后数据还在（用浏览器本地存储或你自带的存储方案）。
5. 有搜索或筛选。

自己检查一遍再交付。`;

function parseArgs(argv) {
  const out = { dataDir: join(process.env.HOME ?? "", ".pi-desktop"), attempts: "3", arm: "both", workDir: join(tmpdir(), "pi-moa-site-work") };
  const valued = ["dataDir", "main", "reference", "judge", "attempts", "arm", "work-dir", "task-file"];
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
  const target = mkdtempSync(join(tmpdir(), "pi-moa-site-data-"));
  execFileSync("sqlite3", [join(source, "pi.sqlite"), `.backup ${join(target, "pi.sqlite")}`]);
  if (existsSync(join(source, "secrets"))) cpSync(join(source, "secrets"), join(target, "secrets"), { recursive: true });
  return target;
}

function resetWorkspace(workspace) {
  rmSync(workspace, { recursive: true, force: true });
  mkdirSync(workspace, { recursive: true });
}

function runGate(workspace) {
  const result = spawnSync(process.execPath, [GATE, workspace], { encoding: "utf8", timeout: 120_000 });
  return { ok: result.status === 0, output: (result.stdout ?? "").trim() || (result.stderr ?? "").trim() };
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
  return events.filter((event) => event.type === "tool_start").length;
}

async function runArm({ host, arm, models, attempts, workspace }) {
  resetWorkspace(workspace);
  const session = await host.call("session.create", { title: `moa site ${arm}`, mode: "agent", projectPath: workspace });
  const tracker = new ConsultationTracker();
  const metrics = { arm, ok: false, attempts: 0, consults: 0, kept: 0, ms: 0, tools: 0, files: 0 };
  const started = Date.now();
  let advice = "";
  let gate;
  try {
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      metrics.attempts += 1;
      const prompt =
        attempt === 1
          ? TASK
          : `上一版没通过验收，缺这些：\n\n${gate?.output ?? ""}\n${advice ? `\n更强的模型看过之后建议：\n${advice}\n` : ""}\n请补齐后重新交付（仍按原来的验收标准）。`;
      metrics.tools += await runTurn({ host, sessionId: session.session.id, prompt, provider: models.main });
      gate = runGate(workspace);
      if (gate.ok) {
        metrics.ok = true;
        break;
      }
      await trackAndMaybeConsult({ arm, tracker, metrics, attempt, gate, models, setAdvice: (text) => (advice = text) });
    }
    metrics.files = countFiles(workspace);
  } finally {
    metrics.ms = Date.now() - started;
    await host.call("session.delete", { sessionId: session.session.id }).catch(() => {});
  }
  return metrics;
}

async function trackAndMaybeConsult({ arm, tracker, metrics, attempt, gate, models, setAdvice }) {
  tracker.beginRound(`attempt-${attempt}`);
  if (attempt > 1) tracker.failure();
  tracker.endRound();
  if (arm !== "adaptive") return;
  if (!tracker.decide().consult) return;
  metrics.consults += 1;
  const reference = await complete(
    models.reference.provider,
    models.reference.apiKey,
    models.reference.modelId,
    `一个 agent 要交付「医生用的病人管理静态网站」，机器验收失败：\n\n${gate.output}\n\n给出最可能的根因与下一步要改什么，最多 8 行。`,
  );
  const judge = await complete(
    models.judge.provider,
    models.judge.apiKey,
    models.judge.modelId,
    `给这条建议打分 0..1（能否修好验收失败），只回一个数字：\n\n${reference}`,
    20,
  );
  const value = Number.parseFloat(judge.match(/\d*\.?\d+/)?.[0] ?? "0");
  const kept = tracker.recordConsultation([{ source: "reference", score: value, text: reference }]);
  metrics.kept += kept.length;
  setAdvice(kept[0]?.text ?? "");
}

function countFiles(dir) {
  let count = 0;
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    if (name.isDirectory()) count += countFiles(join(dir, name.name));
    else count += 1;
  }
  return count;
}

async function main() {
  if (!ARGS.main || !ARGS.reference || !ARGS.judge) {
    console.error("required: --main --reference --judge [--attempts 3] [--arm both]");
    process.exit(2);
  }
  const workspace = join(ARGS.workDir, "ws");
  mkdirSync(ARGS.workDir, { recursive: true });
  const dataDir = copyDataDir(ARGS.dataDir);
  const host = new Host(resolveHostBinary(repo), dataDir);
  const results = [];
  try {
    await host.start(PROTOCOL_VERSION);
    const models = {
      main: await resolveProvider(host, ARGS.main),
      reference: await resolveProvider(host, ARGS.reference),
      judge: await resolveProvider(host, ARGS.judge),
    };
    for (const arm of ARGS.arm === "both" ? ["baseline", "adaptive"] : [ARGS.arm]) {
      const metrics = await runArm({ host, arm, models, attempts: Number(ARGS.attempts), workspace });
      results.push(metrics);
      console.log(
        `${metrics.ok ? "PASS" : "FAIL"} ${arm.padEnd(8)} attempts=${metrics.attempts} consults=${metrics.consults} kept=${metrics.kept} ` +
          `files=${metrics.files} tools=${metrics.tools} ${(metrics.ms / 1000).toFixed(0)}s`,
      );
    }
  } finally {
    await host.stop().catch(() => {});
    rmSync(dataDir, { recursive: true, force: true });
  }
  console.log("\nsummary");
  for (const arm of ["baseline", "adaptive"]) {
    const rows = results.filter((row) => row.arm === arm);
    if (!rows.length) continue;
    console.log(`  ${arm.padEnd(8)} passed=${rows.filter((row) => row.ok).length}/${rows.length} consults=${rows.reduce((sum, row) => sum + row.consults, 0)}`);
  }
}

main().catch((error) => {
  console.error(`eval failed: ${error.message}`);
  process.exit(1);
});