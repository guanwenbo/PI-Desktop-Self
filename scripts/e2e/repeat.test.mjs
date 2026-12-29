import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { classify, repeat } from "./repeat.mjs";

test("classify returns the three verdicts", () => {
  assert.equal(classify([{ ok: true }, { ok: true }]), "consistent-pass");
  assert.equal(classify([{ ok: false }, { ok: false }]), "consistent-fail");
  assert.equal(classify([{ ok: true }, { ok: false }]), "disagreement");
});

test("repeat runs every time and reports a disagreement", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-repeat-"));
  const script = path.join(dir, "flaky.mjs");
  // Fails on the second invocation: the counter lives in a side file.
  writeFileSync(
    script,
    `import { readFileSync, writeFileSync } from "node:fs";\n` +
      `const f = ${JSON.stringify(path.join(dir, "n"))};\n` +
      `let n = 0; try { n = Number(readFileSync(f, "utf8")); } catch {}\n` +
      `writeFileSync(f, String(n + 1));\n` +
      `process.exit(n === 1 ? 1 : 0);\n`,
  );
  try {
    const report = repeat({ runs: 3, command: process.execPath, args: [script] });
    assert.equal(report.total, 3);
    assert.equal(report.verdict, "disagreement");
    assert.equal(report.passed, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("repeat is a strict conjunction: all pass is consistent-pass", () => {
  const report = repeat({ runs: 3, command: process.execPath, args: ["-e", "process.exit(0)"] });
  assert.equal(report.verdict, "consistent-pass");
});

const repeatScript = fileURLToPath(new URL("./repeat.mjs", import.meta.url));
const runCli = (args) =>
  spawnSync(process.execPath, [repeatScript, ...args], { encoding: "utf8" });

test("CLI exits 0 only for consistent pass", () => {
  assert.equal(runCli(["--runs", "1", "--", process.execPath, "-e", "process.exit(0)"]).status, 0);
  assert.equal(runCli(["--runs", "1", "--", process.execPath, "-e", "process.exit(1)"]).status, 1);
});

test("CLI rejects bad arguments with exit 2 and supports --json", () => {
  assert.equal(runCli(["--runs", "0", "--", process.execPath, "-e", "process.exit(0)"]).status, 2);
  assert.equal(runCli([]).status, 2);
  assert.equal(runCli(["--run", "2", "--", process.execPath, "-e", "process.exit(0)"]).status, 2);
  const json = runCli(["--runs", "2", "--json", "--", process.execPath, "-e", "process.exit(0)"]);
  assert.equal(json.status, 0);
  assert.equal(JSON.parse(json.stdout).verdict, "consistent-pass");
});

test("CLI still runs when invoked through a symlink", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-repeat-link-"));
  try {
    const link = path.join(dir, "repeat-link.mjs");
    symlinkSync(repeatScript, link);
    const result = spawnSync(process.execPath, [link, "--runs", "1", "--", process.execPath, "-e", "process.exit(1)"], { encoding: "utf8" });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /consistent-fail/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
