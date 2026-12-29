import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  INSTRUCTION_BUDGET_BYTES,
  checkInstructionBudget,
  collectInstructionFiles,
  chainBytes,
  scopeTablePaths,
} from "./check-instruction-budget.mjs";

function fixture(files) {
  const root = mkdtempSync(path.join(tmpdir(), "pi-budget-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  return root;
}

test("passes when every chain is inside the budget and §2 paths exist", () => {
  const root = fixture({
    "AGENTS.md": "Agents rules\n\n## 2. Instruction Scope\n\n| Renderer | `apps/src/AGENTS.md` |\n",
    "apps/src/AGENTS.md": "Renderer rules\n",
  });
  try {
    assert.deepEqual(checkInstructionBudget(root).errors, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("fails when one instruction file exceeds the budget", () => {
  const root = fixture({ "AGENTS.md": "x".repeat(INSTRUCTION_BUDGET_BYTES + 1) });
  try {
    const { errors } = checkInstructionBudget(root);
    assert.ok(
      errors.some((e) => /^AGENTS\.md: \d+ bytes exceeds the \d+-byte instruction budget/.test(e)),
      errors.join("\n"),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("fails when a root -> subdirectory chain exceeds the shared budget", () => {
  const half = "x".repeat(INSTRUCTION_BUDGET_BYTES - 512);
  const root = fixture({
    "AGENTS.md": half,
    "pkg/AGENTS.md": "y".repeat(1024),
  });
  try {
    const { errors } = checkInstructionBudget(root);
    assert.ok(errors.some((e) => e.includes("instruction chain")), errors.join("\n"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("selects the first existing instruction name per directory", () => {
  const root = fixture({
    "AGENTS.override.md": "override\n",
    "AGENTS.md": "agents\n",
    "CLAUDE.md": "claude\n",
  });
  try {
    const { selected } = collectInstructionFiles(root);
    assert.deepEqual(selected.get(""), { file: "AGENTS.override.md", bytes: "override".length });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("chainBytes sums the selected files on the ancestor chain", () => {
  const selected = new Map([
    ["", { file: "AGENTS.md", bytes: 100 }],
    ["pkg", { file: "pkg/AGENTS.md", bytes: 50 }],
    ["pkg/sub", { file: "pkg/sub/CLAUDE.md", bytes: 25 }],
  ]);
  assert.equal(chainBytes(selected, "pkg/sub/deep"), 175);
  assert.equal(chainBytes(selected, "pkg"), 150);
});

test("scopeTablePaths reads only the §2 table and ignores plain AGENTS.md", () => {
  const text = [
    "## 2. Instruction Scope",
    "",
    "| Area | Rules |",
    "| --- | --- |",
    "| Renderer | `apps/src/AGENTS.md` |",
    "",
    "## 3. Next",
    "`ignored/AGENTS.md`",
  ].join("\n");
  assert.deepEqual(scopeTablePaths(text), ["apps/src/AGENTS.md"]);
});

test("fails when the §2 table lists a path that does not exist", () => {
  const root = fixture({
    "AGENTS.md": "## 2. Instruction Scope\n\n| Electron | `apps/electron/AGENTS.md` |\n",
  });
  try {
    const { errors } = checkInstructionBudget(root);
    assert.ok(errors.some((e) => e.includes("does not exist")), errors.join("\n"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a blank AGENTS.override.md is skipped like the runtime does", () => {
  const root = fixture({
    "AGENTS.md": "x".repeat(20_000),
    "sub/AGENTS.override.md": "",
    "sub/AGENTS.md": "y".repeat(20_000),
  });
  try {
    const { errors } = checkInstructionBudget(root);
    assert.ok(errors.some((e) => e.includes("instruction chain for sub")), errors.join("\n"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a symlinked instruction file pointing outside the repository is ignored", () => {
  const root = fixture({ "AGENTS.md": "small" });
  const outside = fixture({ "AGENTS.md": "z".repeat(INSTRUCTION_BUDGET_BYTES + 10) });
  try {
    // Replace the real AGENTS.md with a link to an oversized file outside the root.
    rmSync(path.join(root, "AGENTS.md"));
    symlinkSync(path.join(outside, "AGENTS.md"), path.join(root, "AGENTS.md"));
    const { errors } = checkInstructionBudget(root);
    assert.deepEqual(errors, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("a symlinked subdirectory inside the repository counts on the chain", () => {
  const root = fixture({
    "AGENTS.md": "x".repeat(20_000),
    "deep/AGENTS.md": "y".repeat(20_000),
  });
  try {
    mkdirSync(path.join(root, "a"));
    symlinkSync(path.join(root, "deep"), path.join(root, "a", "b"));
    const { errors } = checkInstructionBudget(root);
    assert.ok(
      errors.some((e) => e.includes("instruction chain for") && e.includes("a")),
      errors.join("\n"),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a symlink to an already-walked directory is still counted on its own chain", () => {
  const root = fixture({
    "AGENTS.md": "x".repeat(10_000),
    "a/AGENTS.md": "a".repeat(10_000),
    "z/AGENTS.md": "z".repeat(15_000),
  });
  try {
    symlinkSync(path.join(root, "a"), path.join(root, "z", "link"));
    const { errors } = checkInstructionBudget(root);
    assert.ok(
      errors.some((e) => e.includes("instruction chain for") && e.includes("z/link")),
      errors.join("\n"),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a symlink cycle terminates", () => {
  const root = fixture({ "AGENTS.md": "small", "a/AGENTS.md": "a".repeat(10) });
  try {
    symlinkSync(root, path.join(root, "a", "loop"));
    const { errors } = checkInstructionBudget(root);
    assert.deepEqual(errors, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
