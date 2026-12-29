#!/usr/bin/env node
/**
 * Compare "cheap model alone" against "cheap model plus on-demand consultation"
 * on small, self-contained coding tasks.
 *
 * The point is the decision policy in `packages/agent-runtime/src/consult.ts`:
 * the adaptive arm only pays for the strong model when the run is stuck, which
 * is what an adaptive MoA is supposed to buy.
 *
 * Everything runs on a COPY of the caller's data directory, so the providers
 * (and their keys) come from the real app while the sessions stay throwaway.
 *
 * Usage:
 *   node scripts/moa-eval.mjs --data-dir ~/.pi-desktop \
 *     --main "oxygen-deepseek/DeepSeek-V4.1-Flash-A-joybuilder" \
 *     --reference "oxygen-opus/Claude-Opus-5.5-joybuilder" \
 *     --judge "oxygen-deepseek/DeepSeek-V4.1-Flash-A-joybuilder" \
 *     [--tasks 3] [--max-attempts 3] [--arm baseline|adaptive|both]
 */

import { assertNoLeakContext } from "./e2e/leak-guard.mjs";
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

export function parseArgs(argv) {
  const out = {
    dataDir: join(process.env.HOME ?? "", ".pi-desktop"),
    main: "",
    reference: "",
    judge: "",
    tasks: "99",
    only: "",
    maxAttempts: "3",
    arm: "both",
    stub: false,
    tasksGiven: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index]?.replace(/^--/, "");
    if (!key || key === argv[index]) continue;
    if (key === "stub") {
      out.stub = true;
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined) break;
    if (["dataDir", "main", "reference", "judge", "tasks", "maxAttempts", "arm", "only"].includes(key)) {
      out[key] = value;
      if (key === "tasks") out.tasksGiven = true;
      index += 1;
    }
  }
  return out;
}

/** Small tasks with an objective pass/fail: run the tests in the workspace. */
const TASKS = [
  {
    name: "duration-parser-strict",
    solution: `export function parseDuration(input) {
  if (typeof input !== "string") throw new Error("invalid duration");
  const text = input.trim();
  if (!text) throw new Error("invalid duration");
  const match = /^(?:(\\d+)d)?(?:(\\d+)h)?(?:(\\d+)m)?(?:(\\d+)s)?$/.exec(text);
  if (!match || match.slice(1).every((part) => part === undefined)) {
    throw new Error("invalid duration");
  }
  const [, days = "0", hours = "0", minutes = "0", seconds = "0"] = match;
  return (
    Number(days) * 86400 +
    Number(hours) * 3600 +
    Number(minutes) * 60 +
    Number(seconds)
  );
}
`,
    files: {
      "index.js": `export function parseDuration(input) {
  const hours = Number(input.replace("h", ""));
  return hours * 3600;
}
`,
      "index.test.mjs": `import assert from "node:assert/strict";
import test from "node:test";
import { parseDuration } from "./index.js";

test("parses the documented forms", () => {
  assert.equal(parseDuration("90s"), 90);
  assert.equal(parseDuration("2h30m"), 9000);
  assert.equal(parseDuration("1h"), 3600);
  assert.equal(parseDuration("45m"), 2700);
  assert.equal(parseDuration("1d2h3m4s"), 93784);
  assert.equal(parseDuration(" 10m "), 600);
});

test("rejects what the spec rejects", () => {
  assert.throws(() => parseDuration(""), /invalid/);
  assert.throws(() => parseDuration("10"), /invalid/);
  assert.throws(() => parseDuration("1h30"), /invalid/);
  assert.throws(() => parseDuration("h"), /invalid/);
  assert.throws(() => parseDuration("-5m"), /invalid/);
});

test("keeps units in order and unique", () => {
  assert.throws(() => parseDuration("30m2h"), /invalid/);
  assert.throws(() => parseDuration("1h1h"), /invalid/);
  assert.equal(parseDuration("1h0m"), 3600);
});
`,
    },
  },
  {
    name: "inclusive-range-sum",
    solution: `export function sumTo(n) {
  let total = 0;
  for (let i = 1; i <= n; i += 1) total += i;
  return total;
}
`,
    files: {
      "index.js": `export function sumTo(n) {
  let total = 0;
  for (let i = 1; i < n; i += 1) total += i;
  return total;
}
`,
      "index.test.mjs": `import assert from "node:assert/strict";
import test from "node:test";
import { sumTo } from "./index.js";

test("sums every number from 1 to n inclusive", () => {
  assert.equal(sumTo(5), 15);
  assert.equal(sumTo(1), 1);
  assert.equal(sumTo(0), 0);
});
`,
    },
  },
  {
    name: "async-collect-order",
    solution: `export async function collect(values, load) {
  const out = [];
  for (const value of values) {
    out.push(await load(value));
  }
  return out;
}
`,
    files: {
      "index.js": `export async function collect(values, load) {
  const out = [];
  for (const value of values) {
    load(value).then((loaded) => out.push(loaded));
  }
  return out;
}
`,
      "index.test.mjs": `import assert from "node:assert/strict";
import test from "node:test";
import { collect } from "./index.js";

const load = async (value) => {
  await new Promise((resolve) => setTimeout(resolve, 5 - value));
  return value * 2;
};

test("awaits every load and keeps the input order", async () => {
  assert.deepEqual(await collect([1, 2, 3], load), [2, 4, 6]);
});
`,
    },
  },
  {
    name: "slugify-edges",
    solution: `export function slugify(input) {
  return input
    .normalize("NFKD")
    .replace(/ß/g, "ss")
    .replace(/[\\u0300-\\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}
`,
    files: {
      "index.js": `export function slugify(input) {
  return input.trim().replace(/\\s+/g, "-");
}
`,
      "index.test.mjs": `import assert from "node:assert/strict";
import test from "node:test";
import { slugify } from "./index.js";

test("lowercases, strips punctuation and collapses separators", () => {
  assert.equal(slugify("  Hello, World!  "), "hello-world");
  assert.equal(slugify("A -- B__C"), "a-b-c");
  assert.equal(slugify("Über Straße"), "uber-strasse");
});
`,
    },
  },
  {
    name: "template-engine",
    solution: `function parseTemplate(template) {
  const re = /\\{\\{\\s*([#\\/^]?)\\s*(\\w+)\\s*\\}\\}/g;
  const root = { children: [] };
  const stack = [root];
  let last = 0;
  let match;
  while ((match = re.exec(template))) {
    if (match.index > last) {
      stack[stack.length - 1].children.push({ type: "text", value: template.slice(last, match.index) });
    }
    last = re.lastIndex;
    const sigil = match[1];
    const name = match[2];
    if (sigil === "#" || sigil === "^") {
      const node = { type: sigil === "#" ? "section" : "inverted", name, children: [] };
      stack[stack.length - 1].children.push(node);
      stack.push(node);
    } else if (sigil === "/") {
      if (stack.length > 1) stack.pop();
    } else {
      stack[stack.length - 1].children.push({ type: "var", name });
    }
  }
  if (last < template.length) {
    stack[stack.length - 1].children.push({ type: "text", value: template.slice(last) });
  }
  return root.children;
}

function escapeHtml(value) {
  return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function evaluate(nodes, data) {
  let out = "";
  for (const node of nodes) {
    if (node.type === "text") out += node.value;
    else if (node.type === "var") out += escapeHtml(data?.[node.name] ?? "");
    else if (node.type === "section") {
      const value = data?.[node.name];
      if (Array.isArray(value)) {
        for (const item of value) out += evaluate(node.children, item);
      } else if (value) {
        out += evaluate(node.children, data);
      }
    } else if (node.type === "inverted") {
      const value = data?.[node.name];
      if (!value || (Array.isArray(value) && value.length === 0)) out += evaluate(node.children, data);
    }
  }
  return out;
}

export function render(template, data) {
  return evaluate(parseTemplate(template), data);
}
`,
    files: {
      "index.js": `export function render(template, data) {
  return template.replace(/\\{\\{(\\w+)\\}\\}/g, (_, key) => String(data[key] ?? ""));
}
`,
      "index.test.mjs": `import assert from "node:assert/strict";
import test from "node:test";
import { render } from "./index.js";

test("substitutes simple values", () => {
  assert.equal(render("Hi {{name}}", { name: "Ada" }), "Hi Ada");
});

test("escapes HTML in substituted values only", () => {
  assert.equal(render("{{x}}", { x: "<b>&" }), "&lt;b&gt;&amp;");
  assert.equal(render("<i>{{y}}</i>", { y: "ok" }), "<i>ok</i>");
});

test("supports sections with arrays and truthy values", () => {
  assert.equal(render("{{#items}}[{{name}}]{{/items}}", { items: [{ name: "a" }, { name: "b" }] }), "[a][b]");
  assert.equal(render("{{#flag}}on{{/flag}}", { flag: true }), "on");
  assert.equal(render("{{#flag}}on{{/flag}}", { flag: false }), "");
});

test("supports nested and inverted sections", () => {
  assert.equal(render("{{#list}}{{#inner}}{{v}}{{/inner}}{{/list}}", { list: [{ inner: [{ v: 1 }, { v: 2 }] }] }), "12");
  assert.equal(render("{{^none}}empty{{/none}}", {}), "empty");
  assert.equal(render("{{^some}}empty{{/some}}", { some: [1] }), "");
});
`,
    },
  },
  {
    name: "lru-ttl-cache",
    solution: `export class Cache {
  constructor(capacity) {
    this.capacity = capacity;
    this.map = new Map();
  }
  get(key) {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt !== undefined && entry.expiresAt <= Date.now()) {
      this.map.delete(key);
      return undefined;
    }
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }
  set(key, value, ttlMs) {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, {
      value,
      expiresAt: ttlMs !== undefined ? Date.now() + ttlMs : undefined,
    });
    while (this.map.size > this.capacity) {
      const oldest = this.map.keys().next().value;
      this.map.delete(oldest);
    }
  }
  get size() {
    for (const [key, entry] of [...this.map]) {
      if (entry.expiresAt !== undefined && entry.expiresAt <= Date.now()) this.map.delete(key);
    }
    return this.map.size;
  }
}
`,
    files: {
      "index.js": `export class Cache {
  constructor(capacity) {
    this.capacity = capacity;
    this.map = new Map();
  }
  get(key) {
    return this.map.get(key);
  }
  set(key, value) {
    this.map.set(key, value);
  }
  get size() {
    return this.map.size;
  }
}
`,
      "index.test.mjs": `import assert from "node:assert/strict";
import test from "node:test";
import { Cache } from "./index.js";

test("evicts the least recently used entry", () => {
  const cache = new Cache(2);
  cache.set("a", 1);
  cache.set("b", 2);
  cache.get("a");
  cache.set("c", 3);
  assert.equal(cache.get("b"), undefined);
  assert.equal(cache.get("a"), 1);
});

test("expires entries after their ttl", async () => {
  const cache = new Cache(2);
  cache.set("short", 1, 10);
  cache.set("long", 2, 1000);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(cache.get("short"), undefined);
  assert.equal(cache.get("long"), 2);
});

test("keeps the size bounded", () => {
  const cache = new Cache(3);
  for (const key of ["a", "b", "c", "d"]) cache.set(key, key);
  assert.equal(cache.size, 3);
});
`,
    },
  },
];


/** A task built from this repository's own files, with one injected regression. */
function repoTask(name, copies, breaks) {
  const files = {};
  for (const [from, to] of copies) files[to] = readFileSync(join(repo, from), "utf8");
  for (const [file, find, replacement] of breaks) {
    if (!files[file].includes(find)) throw new Error(`repo task ${name}: anchor missing in ${file}`);
    files[file] = files[file].replace(find, replacement);
  }
  return { name, files };
}


// Real code from this repository with one injected regression each; the checks
// are the tests that already ship with those files.
const REAL_TASKS = [
  repoTask(
    "real-cloud-sync-rules",
    [
      ["apps/desktop/src/lib/project-cloud-sync-rules.ts", "apps/desktop/src/lib/project-cloud-sync-rules.ts"],
      ["apps/desktop/test/project-cloud-sync-rules.test.mjs", "apps/desktop/test/project-cloud-sync-rules.test.mjs"],
    ],
    [
      [
        "apps/desktop/src/lib/project-cloud-sync-rules.ts",
        'if (message.includes("CONFIG_SYNC_LOCKED")) return "locked";',
        'if (message.includes("CONFIG_SYNC_LOCKED")) return "notConfigured";',
      ],
    ],
  ),
  repoTask(
    "real-pr-base-check",
    [
      ["scripts/check-pr-base-main.mjs", "scripts/check-pr-base-main.mjs"],
      ["scripts/check-pr-base-main.test.mjs", "scripts/check-pr-base-main.test.mjs"],
    ],
    [
      [
        "scripts/check-pr-base-main.mjs",
        '["merge-base", "--is-ancestor", baseSha, headSha]',
        '["merge-base", "--is-ancestor", headSha, baseSha]',
      ],
    ],
  ),
];

function copyDataDir(source) {
  if (!existsSync(join(source, "pi.sqlite"))) throw new Error(`no pi.sqlite in ${source}`);
  const target = mkdtempSync(join(tmpdir(), "pi-moa-data-"));
  execFileSync("sqlite3", [join(source, "pi.sqlite"), `.backup ${join(target, "pi.sqlite")}`]);
  if (existsSync(join(source, "secrets"))) cpSync(join(source, "secrets"), join(target, "secrets"), { recursive: true });
  return target;
}

function workspaceFor(task) {
  const dir = mkdtempSync(join(tmpdir(), `pi-moa-${task.name}-`));
  for (const [name, content] of Object.entries(task.files)) {
    const target = join(dir, name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  assertNoLeakContext(dir);
  return dir;
}

function checkPasses(dir) {
  try {
    // A nested `node --test` inherits the outer runner's context and would
    // report an empty pass; run the task's own tests as a clean process.
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    execFileSync(process.execPath, ["--test"], { cwd: dir, stdio: "ignore", timeout: 60_000, env });
    return { ok: true, output: "" };
  } catch (error) {
    const output = `${error.stdout ?? ""}${error.stderr ?? ""}`.slice(-2000);
    return { ok: false, output };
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
  if (!secret.value) throw new Error(`provider "${name}" has no stored key`);
  return { provider, apiKey: secret.value, modelId: spec.split("/")[1] ?? provider.defaultModelId };
}

function stubTaskFor(task) {
  if (!task.solution) throw new Error(`task ${task.name} has no stub solution`);
  return {
    name: task.name,
    proposal: `Fix ${task.name}: adjust index.js until every failing node --test check passes.`,
    fixes: [{ path: "index.js", content: task.solution }],
  };
}

async function judgeStubResult({ task, models, workspace }) {
  const candidate = readFileSync(join(workspace, "index.js"), "utf8");
  return judgeScore({
    models,
    prompt: `Task ${task.name}: fix index.js so node --test passes.`,
    gold: task.solution,
    candidate,
  });
}

async function runArm({ host, arm, task, models, maxAttempts, moa, stub, server }) {
  const workspace = workspaceFor(task);
  const session = await host.call("session.create", {
    title: `moa-eval ${arm} ${task.name}`,
    mode: "agent",
    projectPath: workspace,
  });
  const metrics = {
    arm,
    task: task.name,
    attempts: 0,
    consultations: 0,
    decisionCalls: 0,
    kept: 0,
    tokens: 0,
    ms: 0,
    ok: false,
    score: null,
  };
  const started = Date.now();
  let previousCheck;
  const mode = arm === "adaptive" ? "strategy" : "agent";
  const runtimeMoa = arm === "adaptive" ? moa : undefined;

  try {
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      metrics.attempts += 1;
      const prompt = attempt === 1
        ? `In this directory, \`node --test\` fails. Fix the source so every test passes. You may edit files; do not change the tests. Reply with a short summary when done.`
        : `\`node --test\` still fails:\n\n${previousCheck?.output ?? ""}\nFix the source so every test passes. Do not change the tests.`;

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
      previousCheck = checkPasses(workspace);
      if (previousCheck.ok) {
        metrics.ok = true;
        if (stub) {
          metrics.score = await judgeStubResult({ task, models, workspace });
          if ((metrics.score ?? 0) < MOA_JUDGE_PASS_SCORE) metrics.ok = false;
        }
        break;
      }
    }
  } finally {
    metrics.ms = Date.now() - started;
    await host.call("session.delete", { sessionId: session.session.id }).catch(() => {});
    rmSync(workspace, { recursive: true, force: true });
  }

  if (stub) {
    if (arm === "adaptive") {
      if (!server.stats.sawMoaInjection || server.stats.reference < 1 || server.stats.scoring < 1) {
        throw new Error(`adaptive arm did not run the new MoA path for ${task.name}`);
      }
      metrics.kept = server.stats.scoring > 0 ? 1 : 0;
    } else if (
      server.stats.reference !== 0 ||
      server.stats.scoring !== 0 ||
      server.stats.sawMoaInjection
    ) {
      throw new Error(`baseline arm must not consult MoA for ${task.name}`);
    }
  }
  return metrics;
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
        const usage = event.message.usage;
        if (usage) metrics.tokens += (usage.inputTokens ?? usage.input ?? 0) + (usage.outputTokens ?? usage.output ?? 0);
      } else if (event.type === "usage") {
        const usage = event.usage;
        if (usage) metrics.tokens += (usage.inputTokens ?? usage.input ?? 0) + (usage.outputTokens ?? usage.output ?? 0);
        if (event.source === "moa.reference") metrics.consultations += 1;
        else if (event.source === "moa.decision") metrics.decisionCalls += 1;
      }
    }
  } finally {
    await runtime.dispose().catch(() => {});
    await host.call("session.endTurn", {
      turnId: turn.turnId,
      status: "completed",
      createNotification: false,
    }).catch(() => {});
  }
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
    console.error("required: --main <provider/model> --reference <provider/model> --judge <provider/model>");
    process.exit(2);
  }
  let dataDir = null;
  let server = null;
  let host;
  if (stub) {
    server = await startStubModelServer();
    host = createStubHost();
  } else {
    dataDir = copyDataDir(args.dataDir);
    host = new Host(resolveHostBinary(repo), dataDir);
  }
  const results = [];
  let plannedRunCount = 0;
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
    const all = stub ? TASKS : [...TASKS, ...REAL_TASKS];
    const limit = stub && !args.tasksGiven ? 6 : Number(args.tasks);
    const tasks = args.only ? all.filter((task) => task.name === args.only) : all.slice(0, limit);
    if (tasks.length === 0) throw new Error("no matching tasks");
    const arms = args.arm === "both" ? ["baseline", "adaptive"] : [args.arm];
    plannedRunCount = arms.length * tasks.length;
    for (const task of tasks) {
      // A task whose tests already pass measures nothing: the model would be
      // rewarded for doing nothing at all.
      const probe = workspaceFor(task);
      const initial = checkPasses(probe);
      rmSync(probe, { recursive: true, force: true });
      if (initial.ok) throw new Error(`task ${task.name} already passes; it cannot measure a fix`);
      for (const arm of arms) {
        if (server) {
          server.resetStats();
          server.setTask(stubTaskFor(task));
        }
        const metrics = await runArm({
          host,
          arm,
          task,
          models,
          maxAttempts: Number(args.maxAttempts),
          moa,
          stub,
          server,
        });
        if (server) server.assertLocalTraffic();
        results.push(metrics);
        console.log(
          `${metrics.ok ? "PASS" : "FAIL"} ${arm.padEnd(8)} ${task.name.padEnd(22)} ` +
            `attempts=${metrics.attempts} consults=${metrics.consultations} kept=${metrics.kept} ` +
            `tokens=${metrics.tokens} ${(metrics.ms / 1000).toFixed(1)}s` +
            (metrics.score === null ? "" : ` judge=${metrics.score}`),
        );
      }
    }
    if (stub) {
      const adaptive = results.filter((row) => row.arm === "adaptive");
      if (adaptive.some((row) => row.consultations < 1)) {
        throw new Error("adaptive arm reported no new-MoA consultation");
      }
      console.log(`stub mode: all provider traffic stayed on ${server.baseUrl}`);
    }
    if (results.length !== plannedRunCount) {
      throw new Error(
        `stage budget not satisfied: planned ${plannedRunCount} arm x task runs, recorded ${results.length}`,
      );
    }
  } finally {
    await host.stop().catch(() => {});
    if (dataDir) rmSync(dataDir, { recursive: true, force: true });
    if (server) await server.close().catch(() => {});
  }
  const arm = (name) => results.filter((item) => item.arm === name);
  const summary = (name) => {
    const rows = arm(name);
    return {
      passed: rows.filter((row) => row.ok).length,
      tokens: rows.reduce((sum, row) => sum + row.tokens, 0),
      attempts: rows.reduce((sum, row) => sum + row.attempts, 0),
      consults: rows.reduce((sum, row) => sum + row.consultations, 0),
    };
  };
  console.log("\nsummary");
  for (const name of ["baseline", "adaptive"]) {
    if (!arm(name).length) continue;
    const row = summary(name);
    console.log(`  ${name.padEnd(8)} passed=${row.passed}/${arm(name).length} attempts=${row.attempts} tokens=${row.tokens} consults=${row.consults}`);
  }
  if (results.some((row) => !row.ok)) process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    console.error(`eval failed: ${error.message}`);
    process.exit(1);
  });
}
