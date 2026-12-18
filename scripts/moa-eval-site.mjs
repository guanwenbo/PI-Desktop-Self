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

/** Deterministic site the stub primary model writes (fully static, gate-clean). */
export const SITE_SOLUTION = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>病人管理</title>
</head>
<body>
<h1>患者管理</h1>
<div>
  <input id="search" placeholder="搜索姓名或诊断" />
  <button id="add" type="button">新增患者</button>
</div>
<form id="editor" hidden>
  <label>姓名 <input name="name" required /></label>
  <label>性别 <select name="gender"><option>男</option><option>女</option></select></label>
  <label>年龄 <input name="age" type="number" min="0" required /></label>
  <label>诊断 <input name="diagnosis" required /></label>
  <button type="submit">保存</button>
  <button type="button" id="cancel">取消</button>
</form>
<table>
  <thead><tr><th>姓名</th><th>性别</th><th>年龄</th><th>诊断</th><th>操作</th></tr></thead>
  <tbody id="list"></tbody>
</table>
<script>
const KEY = "patients";
let patients = JSON.parse(localStorage.getItem(KEY) || "[]");
let editing = null;
const list = document.getElementById("list");
const editor = document.getElementById("editor");
const search = document.getElementById("search");
function save() { localStorage.setItem(KEY, JSON.stringify(patients)); }
function render() {
  const term = search.value.trim().toLowerCase();
  list.innerHTML = "";
  patients
    .filter((p) => !term || p.name.toLowerCase().includes(term) || p.diagnosis.toLowerCase().includes(term))
    .forEach((p) => {
      const row = document.createElement("tr");
      for (const value of [p.name, p.gender, p.age, p.diagnosis]) {
        const cell = document.createElement("td");
        cell.textContent = value;
        row.appendChild(cell);
      }
      const actions = document.createElement("td");
      const edit = document.createElement("button");
      edit.textContent = "编辑";
      edit.onclick = () => openEditor(p);
      const del = document.createElement("button");
      del.textContent = "删除";
      del.onclick = () => { patients = patients.filter((item) => item !== p); save(); render(); };
      actions.append(edit, del);
      row.appendChild(actions);
      list.appendChild(row);
    });
}
function openEditor(patient) {
  editing = patient;
  editor.hidden = false;
  editor.name.value = patient ? patient.name : "";
  editor.gender.value = patient ? patient.gender : "男";
  editor.age.value = patient ? patient.age : "";
  editor.diagnosis.value = patient ? patient.diagnosis : "";
}
document.getElementById("add").onclick = () => openEditor(null);
document.getElementById("cancel").onclick = () => { editing = null; editor.hidden = true; };
editor.onsubmit = (event) => {
  event.preventDefault();
  const entry = {
    name: editor.name.value.trim(),
    gender: editor.gender.value,
    age: Number(editor.age.value),
    diagnosis: editor.diagnosis.value.trim(),
  };
  if (editing) Object.assign(editing, entry);
  else patients.push(entry);
  editing = null;
  editor.hidden = true;
  save();
  render();
};
search.oninput = render;
render();
</script>
</body>
</html>
`;

export function parseArgs(argv) {
  const out = { dataDir: join(process.env.HOME ?? "", ".pi-desktop"), attempts: "3", arm: "both", workDir: join(tmpdir(), "pi-moa-site-work"), stub: false };
  const valued = ["dataDir", "main", "reference", "judge", "attempts", "arm", "work-dir", "task-file"];
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index]?.replace(/^--/, "");
    if (key === "stub") {
      out.stub = true;
      continue;
    }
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

async function resolveProvider(host, spec) {
  const [name] = spec.split("/");
  const listed = await host.call("providers.list", {});
  const provider = listed.providers.find((item) => item.name === name);
  if (!provider) throw new Error(`provider "${name}" is not configured`);
  const secret = await host.call("providers.getSecret", { id: provider.id });
  return { provider, apiKey: secret.value, modelId: spec.split("/")[1] ?? provider.defaultModelId };
}

async function runTurn({ host, sessionId, prompt, provider, workspace, mode = "agent", moa }) {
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
      }
    }
  } finally {
    await runtime.dispose().catch(() => {});
    await host.call("session.endTurn", { turnId: turn.turnId, status: "completed", createNotification: false }).catch(() => {});
  }
  return {
    tools: events.filter((event) => event.type === "tool_start").length,
    consultations: events.filter((event) => event.type === "usage" && event.source === "moa.reference").length,
    decisionCalls: events.filter((event) => event.type === "usage" && event.source === "moa.decision").length,
  };
}

function stubTask() {
  return {
    name: "doctor-patient-site",
    proposal: "Create a single static index.html with patient CRUD, search and localStorage persistence.",
    fixes: [{ path: "index.html", content: SITE_SOLUTION }],
  };
}

async function judgeStubSite({ models, workspace }) {
  const candidate = readFileSync(join(workspace, "index.html"), "utf8");
  return judgeScore({
    models,
    prompt: TASK,
    gold: SITE_SOLUTION,
    candidate,
  });
}

async function runArm({ host, arm, models, attempts, workspace, moa, stub, server }) {
  resetWorkspace(workspace);
  const session = await host.call("session.create", { title: `moa site ${arm}`, mode: "agent", projectPath: workspace });
  const metrics = { arm, ok: false, attempts: 0, consults: 0, decisionCalls: 0, kept: 0, score: null, ms: 0, tools: 0, files: 0 };
  const started = Date.now();
  let gate;
  const mode = arm === "adaptive" ? "strategy" : "agent";
  const runtimeMoa = arm === "adaptive" ? moa : undefined;
  try {
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      metrics.attempts += 1;
      const prompt =
        attempt === 1
          ? TASK
          : `上一版没通过验收，缺这些：\n\n${gate?.output ?? ""}\n请补齐后重新交付（仍按原来的验收标准）。`;
      const turn = await runTurn({
        host,
        sessionId: session.session.id,
        prompt,
        provider: models.main,
        workspace,
        mode,
        moa: runtimeMoa,
      });
      metrics.tools += turn.tools;
      metrics.consults += turn.consultations;
      metrics.decisionCalls += turn.decisionCalls;
      gate = runGate(workspace);
      if (gate.ok) {
        metrics.ok = true;
        if (stub) {
          metrics.score = await judgeStubSite({ models, workspace });
          if ((metrics.score ?? 0) < MOA_JUDGE_PASS_SCORE) metrics.ok = false;
        }
        break;
      }
    }
    metrics.files = countFiles(workspace);
  } finally {
    metrics.ms = Date.now() - started;
    await host.call("session.delete", { sessionId: session.session.id }).catch(() => {});
  }
  if (stub) {
    if (arm === "adaptive") {
      if (!server.stats.sawMoaInjection || server.stats.reference < 1 || server.stats.scoring < 1) {
        throw new Error("site adaptive arm did not run the new MoA path");
      }
      metrics.kept = server.stats.scoring > 0 ? 1 : 0;
    } else if (server.stats.reference !== 0 || server.stats.scoring !== 0 || server.stats.sawMoaInjection) {
      throw new Error("site baseline arm must not consult MoA");
    }
  }
  return metrics;
}

function countFiles(dir) {
  let count = 0;
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    if (name.isDirectory()) count += countFiles(join(dir, name.name));
    else count += 1;
  }
  return count;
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
    console.error("required: --main --reference --judge [--attempts 3] [--arm both]");
    process.exit(2);
  }
  const workspace = join(args.workDir, "ws");
  mkdirSync(args.workDir, { recursive: true });
  let dataDir = null;
  let server = null;
  let host;
  if (stub) {
    server = await startStubModelServer({ task: stubTask() });
    host = createStubHost();
  } else {
    dataDir = copyDataDir(args.dataDir);
    host = new Host(resolveHostBinary(repo), dataDir);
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
    for (const arm of args.arm === "both" ? ["baseline", "adaptive"] : [args.arm]) {
      if (server) server.resetStats();
      const metrics = await runArm({
        host,
        arm,
        models,
        attempts: Number(args.attempts),
        workspace,
        moa,
        stub,
        server,
      });
      if (server) server.assertLocalTraffic();
      results.push(metrics);
      console.log(
        `${metrics.ok ? "PASS" : "FAIL"} ${arm.padEnd(8)} attempts=${metrics.attempts} consults=${metrics.consults} kept=${metrics.kept} ` +
          `files=${metrics.files} tools=${metrics.tools} ${(metrics.ms / 1000).toFixed(0)}s` +
          (metrics.score === null ? "" : ` judge=${metrics.score}`),
      );
    }
    if (stub) {
      const adaptive = results.find((row) => row.arm === "adaptive");
      if (adaptive && adaptive.consults < 1) throw new Error("site adaptive arm reported no new-MoA consultation");
      console.log(`stub mode: all provider traffic stayed on ${server.baseUrl}`);
    }
  } finally {
    await host.stop().catch(() => {});
    if (dataDir) rmSync(dataDir, { recursive: true, force: true });
    if (server) await server.close().catch(() => {});
  }
  console.log("\nsummary");
  for (const arm of ["baseline", "adaptive"]) {
    const rows = results.filter((row) => row.arm === arm);
    if (!rows.length) continue;
    console.log(`  ${arm.padEnd(8)} passed=${rows.filter((row) => row.ok).length}/${rows.length} consults=${rows.reduce((sum, row) => sum + row.consults, 0)}`);
  }
  if (results.some((row) => !row.ok)) process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    console.error(`eval failed: ${error.message}`);
    process.exit(1);
  });
}
