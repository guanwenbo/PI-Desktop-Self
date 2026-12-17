import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { MOA_JUDGE_PASS_SCORE, judgeScore } from "./moa-eval-replay.mjs";
import { gateWorkspace } from "./moa-eval-site-gate.mjs";
import { SITE_SOLUTION, parseArgs as parseSiteArgs } from "./moa-eval-site.mjs";
import {
  assertLocalUrl,
  buildRuntimeMoaConfig,
  createStubHost,
  startStubModelServer,
  stubModels,
  stubProviderConfig,
} from "./moa-eval-stub.mjs";
import { main as runJsEval, parseArgs as parseJsArgs } from "./moa-eval.mjs";
import { main as runRustEval, parseArgs as parseRustArgs } from "./moa-eval-rust.mjs";
import { main as runSiteEval } from "./moa-eval-site.mjs";

test("replay judge keeps the score >= 0.8 pass line", () => {
  assert.equal(MOA_JUDGE_PASS_SCORE, 0.8);
  assert.equal(typeof judgeScore, "function");
});

test("eval CLIs keep --arm baseline|adaptive|both and add --stub", () => {
  const js = parseJsArgs(["--arm", "adaptive", "--stub", "--tasks", "2", "--only", "x"]);
  assert.equal(js.arm, "adaptive");
  assert.equal(js.tasks, "2");
  assert.equal(js.only, "x");
  assert.equal(js.stub, true);
  assert.equal(parseJsArgs(["--arm", "baseline", "--main", "a/b"]).arm, "baseline");
  assert.equal(parseJsArgs([]).arm, "both");

  const rust = parseRustArgs(["--arm", "baseline", "--stub", "--attempts", "1"]);
  assert.equal(rust.arm, "baseline");
  assert.equal(rust.stub, true);
  assert.equal(rust.attempts, "1");
  assert.equal(parseRustArgs(["--probe-only"]).probeOnly, true);

  const site = parseSiteArgs(["--arm", "adaptive", "--stub", "--attempts", "2"]);
  assert.equal(site.arm, "adaptive");
  assert.equal(site.stub, true);
  assert.equal(site.attempts, "2");
  assert.equal(parseSiteArgs([]).arm, "both");
});

test("stub endpoints are pinned to http://127.0.0.1", () => {
  assert.equal(assertLocalUrl("http://127.0.0.1:1234/v1").hostname, "127.0.0.1");
  assert.throws(() => assertLocalUrl("https://api.example.com/v1"), /must be http:\/\/127\.0\.0\.1/);
  assert.throws(() => assertLocalUrl("http://localhost:1234/v1"), /must be http:\/\/127\.0\.0\.1/);
  assert.throws(() => stubProviderConfig("primary", "https://api.example.com/v1"), /127\.0\.0\.1/);
  const config = stubProviderConfig("primary", "http://127.0.0.1:9/v1");
  assert.equal(config.baseUrl, "http://127.0.0.1:9/v1");
});

test("buildRuntimeMoaConfig wires primary + references + decision model", () => {
  const baseUrl = "http://127.0.0.1:4242/v1";
  const models = stubModels(baseUrl);
  const moa = buildRuntimeMoaConfig({
    primary: models.main,
    references: [models.reference],
    decision: models.judge,
    verifierInterval: 1,
    stub: true,
  });
  assert.equal(moa.group.routes.length, 2);
  assert.equal(moa.group.routes[0].id, "primary");
  assert.equal(moa.group.routes[1].id, "reference-1");
  assert.equal(moa.decisionModel.mode, "explicit");
  assert.equal(moa.decisionModel.providerId, models.judge.provider.id);
  assert.equal(moa.decisionProvider.baseUrl, baseUrl);
  assert.equal(moa.providers["reference-1"].baseUrl, baseUrl);
  assert.deepEqual(moa.verifier, { interval: 1 });
  assert.throws(
    () =>
      buildRuntimeMoaConfig({
        primary: { ...models.main, provider: { ...models.main.provider, baseUrl: "https://api.example.com/v1" } },
        references: [],
        stub: true,
      }),
    /127\.0\.0\.1/,
  );
});

test("stub server records only loopback traffic", async () => {
  const server = await startStubModelServer();
  try {
    server.assertLocalTraffic();
    const response = await fetch(`${server.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "stub-primary",
        stream: false,
        messages: [{ role: "user", content: "hello" }],
      }),
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.choices[0].message.content, "Implemented the fix and verified the workspace.");
    server.assertLocalTraffic();
    assert.equal(server.hostViolations.length, 0);
  } finally {
    await server.close();
  }
});

test("stub host writes only inside the session workspace", async () => {
  const root = mkdtempSync(join(tmpdir(), "moa-eval-stubhost-"));
  try {
    const host = createStubHost();
    const session = await host.call("session.create", { title: "t", mode: "agent", projectPath: root });
    const wrote = await host.call("tools.execute", {
      sessionId: session.session.id,
      toolCallId: "c1",
      toolName: "Write",
      args: { path: "index.js", content: "export const ok = true;\n" },
    });
    assert.equal(wrote.ok, true);
    const escaped = await host.call("tools.execute", {
      sessionId: session.session.id,
      toolCallId: "c2",
      toolName: "Write",
      args: { path: "../outside.js", content: "x" },
    });
    assert.equal(escaped.ok, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("site gate accepts the stub solution and rejects an empty workspace", async () => {
  const good = mkdtempSync(join(tmpdir(), "moa-eval-gate-good-"));
  const empty = mkdtempSync(join(tmpdir(), "moa-eval-gate-empty-"));
  try {
    writeFileSync(join(good, "index.html"), SITE_SOLUTION);
    const accepted = await gateWorkspace(good);
    assert.equal(accepted.ok, true, accepted.output);
    const rejected = await gateWorkspace(empty);
    assert.equal(rejected.ok, false);
    assert.match(rejected.output, /index\.html/);
  } finally {
    rmSync(good, { recursive: true, force: true });
    rmSync(empty, { recursive: true, force: true });
  }
});

test("JS eval stub mode passes 6 objective tasks with baseline agent and adaptive MoA", async () => {
  const exitCode = await runJsEval(["--stub", "--arm", "both", "--max-attempts", "1"]);
  assert.equal(exitCode ?? process.exitCode ?? 0, 0);
  assert.notEqual(process.exitCode, 1);
});

test("site eval stub mode passes the objective gate on both arms", async () => {
  const workDir = mkdtempSync(join(tmpdir(), "moa-eval-site-work-test-"));
  try {
    await runSiteEval(["--stub", "--arm", "both", "--attempts", "1", "--work-dir", workDir]);
    assert.notEqual(process.exitCode, 1);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("rust eval module is importable without executing the CLI", () => {
  assert.equal(typeof runRustEval, "function");
});
