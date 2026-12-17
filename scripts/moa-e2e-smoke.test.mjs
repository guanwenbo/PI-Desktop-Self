import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";

import { runMoaE2eSmoke } from "./moa-e2e-smoke.mjs";

const execFileAsync = promisify(execFile);
const SCRIPT = fileURLToPath(new URL("./moa-e2e-smoke.mjs", import.meta.url));

test("moa-e2e-smoke covers AC-01..AC-13 (AC-12 recorded by gates)", async () => {
  const result = await runMoaE2eSmoke();
  assert.equal(result.checks["AC-12"], false, "AC-12 is verified by the gate commands");
  for (const ac of [
    "AC-01",
    "AC-02",
    "AC-03",
    "AC-04",
    "AC-05",
    "AC-06",
    "AC-07",
    "AC-08",
    "AC-09",
    "AC-10",
    "AC-11",
    "AC-13",
  ]) {
    assert.equal(result.checks[ac], true, `${ac} must pass`);
  }
  assert.ok(result.telemetry.length >= 1);
  assert.equal(result.experience.outcome, "success");
  assert.equal(result.experience.adopted, true);
  assert.ok(result.report.telemetryEvents >= result.telemetry.length);
  assert.equal(result.panel.ok, true);
  assert.equal(result.panel.summary.total, 1);
});

test("moa-e2e-smoke CLI exits 0 and prints covered ACs", async () => {
  const { stdout } = await execFileAsync(process.execPath, [SCRIPT], {
    encoding: "utf8",
  });
  assert.match(stdout, /moa-e2e-smoke OK: AC-01/);
  for (const ac of ["AC-02", "AC-05", "AC-06", "AC-10", "AC-13"]) {
    assert.match(stdout, new RegExp(ac));
  }
  assert.match(stdout, /experience rows: 1/);
});
