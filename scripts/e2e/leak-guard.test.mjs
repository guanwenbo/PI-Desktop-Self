import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { assertNoLeakContext, matchesLeakGlob } from "./leak-guard.mjs";

function fixture(files) {
  const root = mkdtempSync(path.join(tmpdir(), "pi-leak-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  return root;
}

test("passes on a clean context", () => {
  const root = fixture({ "input.txt": "hello", "src/a.js": "export {}" });
  try {
    assert.doesNotThrow(() => assertNoLeakContext(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("fails when AGENTS.md, .workflow or CLAUDE.md is present", () => {
  for (const rel of ["AGENTS.md", "sub/AGENTS.md", ".workflow/knowhow/x.md", "CLAUDE.md"]) {
    const root = fixture({ [rel]: "leak" });
    try {
      assert.throws(() => assertNoLeakContext(root), /leak tripwire/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("fails when a marker appears in a text file", () => {
  const root = fixture({ "expected.txt": "the answer is hello-from-pi-desktop" });
  try {
    assert.throws(
      () => assertNoLeakContext(root, { markers: ["hello-from-pi-desktop"] }),
      /contains marker/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("fails on any symlink, including a policy file link", () => {
  const root = fixture({ "notes.txt": "ok" });
  const outside = fixture({ "answer.md": "secret answer" });
  try {
    symlinkSync(path.join(outside, "answer.md"), path.join(root, "AGENTS.md"));
    assert.throws(() => assertNoLeakContext(root), /leak tripwire/);
    rmSync(path.join(root, "AGENTS.md"));
    symlinkSync(path.join(outside, "answer.md"), path.join(root, "link.txt"));
    assert.throws(() => assertNoLeakContext(root), /symlink in evaluation context/);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("glob matching supports wildcards and root-level **/AGENTS.md", () => {
  assert.ok(matchesLeakGlob("AGENTS.md", "**/AGENTS.md"));
  assert.ok(matchesLeakGlob("a/b/AGENTS.md", "**/AGENTS.md"));
  assert.ok(matchesLeakGlob("x.md", "*.md"));
  assert.ok(matchesLeakGlob("deep/x.md", "*.md"));
  assert.ok(!matchesLeakGlob("notes.txt", "*.md"));
});
