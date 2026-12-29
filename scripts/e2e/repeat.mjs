#!/usr/bin/env node
/**
 * Repeat a command N times and report whether the outcome is consistent or
 * disagrees across runs. Disagreement is the signal: a suite that passes
 * sometimes and fails sometimes is a race or leaked state, not a pass.
 *
 * Strict conjunction: the process exits 0 only when every run passed. Any
 * failure — including a disagreement — exits non-zero. This is a diagnostic
 * amplifier, never a retry wrapper.
 *
 * Usage:
 *   node scripts/e2e/repeat.mjs --runs 5 [--json] -- <command> [args...]
 */
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export function classify(outcomes) {
  const passed = outcomes.filter((o) => o.ok).length;
  const total = outcomes.length;
  if (passed === total) return "consistent-pass";
  if (passed === 0) return "consistent-fail";
  return "disagreement";
}

export function repeat({ runs, command, args, runner = spawnSync }) {
  const outcomes = [];
  for (let index = 1; index <= runs; index += 1) {
    const start = process.hrtime.bigint();
    const result = runner(command, args, { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    const ok = result.status === 0;
    outcomes.push({
      run: index,
      ok,
      status: result.status,
      ms: Math.round(ms),
      tail: `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim().split("\n").slice(-3).join("\n"),
    });
  }
  const verdict = classify(outcomes);
  return { verdict, outcomes, passed: outcomes.filter((o) => o.ok).length, total: runs };
}

function main(argv) {
  const marker = argv.indexOf("--");
  const own = marker < 0 ? argv : argv.slice(0, marker);
  const command = marker < 0 ? [] : argv.slice(marker + 1);
  let runs = 3;
  let json = false;
  for (let i = 0; i < own.length; i += 1) {
    if (own[i] === "--runs") runs = Number(own[++i]);
    else if (own[i] === "--json") json = true;
    else {
      console.error(`unknown option: ${own[i]}`);
      return 2;
    }
  }
  if (!Number.isInteger(runs) || runs < 1 || command.length === 0) {
    console.error("usage: node scripts/e2e/repeat.mjs --runs N [--json] -- <command> [args...]");
    return 2;
  }
  const report = repeat({ runs, command: command[0], args: command.slice(1) });
  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    for (const outcome of report.outcomes) {
      console.log(
        `${outcome.ok ? "PASS" : "FAIL"} run ${outcome.run}/${report.total} exit=${outcome.status} ${outcome.ms}ms`,
      );
      if (!outcome.ok && outcome.tail) console.log(outcome.tail.split("\n").map((l) => `  | ${l}`).join("\n"));
    }
    console.log(`verdict: ${report.verdict} (${report.passed}/${report.total} passed)`);
    if (report.verdict === "disagreement") {
      const firstFail = report.outcomes.find((o) => !o.ok);
      const firstPass = report.outcomes.find((o) => o.ok);
      console.log(
        `divergence: first failure run ${firstFail.run} (${firstFail.ms}ms) vs first pass run ${firstPass.run} (${firstPass.ms}ms); compare their logs, ports, and external state before fixing.`,
      );
    }
  }
  return report.verdict === "consistent-pass" ? 0 : 1;
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}
if (isMainModule()) {
  process.exitCode = main(process.argv.slice(2));
}
