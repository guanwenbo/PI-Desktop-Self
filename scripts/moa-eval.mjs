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

import { execFileSync, spawn } from "node:child_process";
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

function parseArgs(argv) {
  const out = {
    dataDir: join(process.env.HOME ?? "", ".pi-desktop"),
    main: "",
    reference: "",
    judge: "",
    tasks: "99",
    only: "",
    maxAttempts: "3",
    arm: "both",
  };
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index]?.replace(/^--/, "");
    if (!key || key === argv[index]) continue;
    const value = argv[index + 1];
    if (value === undefined) break;
    if (["dataDir", "main", "reference", "judge", "tasks", "maxAttempts", "arm", "only"].includes(key)) {
      out[key] = value;
      index += 1;
    }
  }
  return out;
}

/** Small tasks with an objective pass/fail: run the tests in the workspace. */
const TASKS = [
  {
    name: "duration-parser-strict",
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
  return dir;
}

function checkPasses(dir) {
  try {
    execFileSync("node", ["--test"], { cwd: dir, stdio: "ignore", timeout: 60_000 });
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

/** One non-streaming completion against whichever protocol the provider speaks. */
async function complete(provider, apiKey, modelId, prompt, maxTokens = 900) {
  if ((provider.apiStyle ?? "") === "anthropic_messages") {
    const response = await fetch(`${provider.baseUrl}/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: modelId,
        max_tokens: maxTokens,
        messages: [{ role: "user", content: prompt }],
      }),
    });
    const body = await response.json();
    const text = (body.content ?? []).map((part) => part.text ?? "").join("");
    return { text, usage: { input: body.usage?.input_tokens ?? 0, output: body.usage?.output_tokens ?? 0 } };
  }
  const response = await fetch(`${provider.baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model: modelId, max_tokens: maxTokens, messages: [{ role: "user", content: prompt }] }),
  });
  const body = await response.json();
  const text = body.choices?.[0]?.message?.content ?? "";
  return {
    text: typeof text === "string" ? text : JSON.stringify(text),
    usage: { input: body.usage?.prompt_tokens ?? 0, output: body.usage?.completion_tokens ?? 0 },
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

async function runArm({ host, arm, task, models, maxAttempts }) {
  const workspace = workspaceFor(task);
  const session = await host.call("session.create", {
    title: `moa-eval ${arm} ${task.name}`,
    mode: "agent",
    projectPath: workspace,
  });
  const tracker = new ConsultationTracker();
  const metrics = { arm, task: task.name, attempts: 0, consultations: 0, kept: 0, tokens: 0, ms: 0, ok: false };
  const started = Date.now();
  let advice = "";
  let previousCheck;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    metrics.attempts += 1;
    const prompt = attempt === 1
      ? `In this directory, \`node --test\` fails. Fix the source so every test passes. You may edit files; do not change the tests. Reply with a short summary when done.`
      : `\`node --test\` still fails:

${previousCheck?.output ?? ""}
${advice ? `\nA stronger model reviewed the situation and suggested:\n${advice}\n` : ""}
Fix the source so every test passes. Do not change the tests.`;

    await runTurn({ host, sessionId: session.session.id, prompt, provider: models.main, workspace, metrics });
    previousCheck = checkPasses(workspace);
    if (previousCheck.ok) {
      metrics.ok = true;
      break;
    }
    tracker.beginRound(attempt === 1 ? "first" : `attempt-${attempt}`);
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
          `A coding agent is stuck on this task.\n\nTask: make \`node --test\` pass in a small JS project.\n\nTest output:\n${previousCheck.output}\n\nRecent work summary:\n${tracker.snapshot().iteration} attempts, no passing run yet.\n\nGive one concrete next step, at most 6 lines.`,
        );
        const judge = await complete(
          models.judge.provider,
          models.judge.apiKey,
          models.judge.modelId,
          `Score how likely this advice is to fix the failing tests. Reply with one number between 0 and 1, nothing else.\n\nAdvice:\n${reference.text}`,
          20,
        );
        metrics.tokens += reference.usage.input + reference.usage.output + judge.usage.input + judge.usage.output;
        const score = Number.parseFloat(judge.text.match(/\d*\.?\d+/)?.[0] ?? "0");
        const kept = tracker.recordConsultation([{ source: "reference", score, text: reference.text }]);
        metrics.kept += kept.length;
        advice = kept[0]?.text ?? "";
      }
    }
  }

  metrics.ms = Date.now() - started;
  await host.call("session.delete", { sessionId: session.session.id }).catch(() => {});
  rmSync(workspace, { recursive: true, force: true });
  return metrics;
}

async function runTurn({ host, sessionId, prompt, provider, workspace, metrics }) {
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
        const usage = event.message.usage;
        if (usage) metrics.tokens += (usage.input ?? 0) + (usage.output ?? 0);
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

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.main || !args.reference || !args.judge) {
    console.error("required: --main <provider/model> --reference <provider/model> --judge <provider/model>");
    process.exit(2);
  }
  const dataDir = copyDataDir(args.dataDir);
  const host = new Host(resolveHostBinary(repo), dataDir);
  const results = [];
  try {
    await host.start(PROTOCOL_VERSION);
    const models = {
      main: await resolveProvider(host, args.main),
      reference: await resolveProvider(host, args.reference),
      judge: await resolveProvider(host, args.judge),
    };
    const all = [...TASKS, ...REAL_TASKS];
    const tasks = args.only ? all.filter((task) => task.name === args.only) : all.slice(0, Number(args.tasks));
    const arms = args.arm === "both" ? ["baseline", "adaptive"] : [args.arm];
    for (const task of tasks) {
      // A task whose tests already pass measures nothing: the model would be
      // rewarded for doing nothing at all.
      const probe = workspaceFor(task);
      const initial = checkPasses(probe);
      rmSync(probe, { recursive: true, force: true });
      if (initial.ok) throw new Error(`task ${task.name} already passes; it cannot measure a fix`);
      for (const arm of arms) {
        const metrics = await runArm({ host, arm, task, models, maxAttempts: Number(args.maxAttempts) });
        results.push(metrics);
        console.log(
          `${metrics.ok ? "PASS" : "FAIL"} ${arm.padEnd(8)} ${task.name.padEnd(22)} ` +
            `attempts=${metrics.attempts} consults=${metrics.consultations} kept=${metrics.kept} ` +
            `tokens=${metrics.tokens} ${(metrics.ms / 1000).toFixed(1)}s`,
        );
      }
    }
  } finally {
    await host.stop().catch(() => {});
    rmSync(dataDir, { recursive: true, force: true });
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
}

main().catch((error) => {
  console.error(`eval failed: ${error.message}`);
  process.exit(1);
});