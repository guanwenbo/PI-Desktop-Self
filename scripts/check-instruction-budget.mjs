#!/usr/bin/env node
/**
 * Instruction budget gate: every project-instruction chain must stay inside
 * the 32 KiB budget the agent runtime enforces
 * (`packages/agent-runtime/src/project-instructions.ts`,
 * MAX_PROJECT_INSTRUCTION_BYTES).
 *
 * Mirrors the runtime loader: per directory the FIRST existing file of
 *   AGENTS.override.md, AGENTS.md, CLAUDE.md, .claude/CLAUDE.md
 * whose real path stays inside the repository and whose trimmed content is
 * non-empty is read, and the whole root -> target directory chain shares ONE
 * budget. When the chain exceeds it the runtime truncates the text (and stops
 * reading closer files), so rules are silently lost. This gate fails before
 * that happens.
 *
 * Enforced:
 *   1. Every loaded instruction file is <= 32 KiB.
 *   2. For every directory that carries one, the root -> directory chain of
 *      selected files is <= 32 KiB.
 *   3. Every `.../AGENTS.md` path listed in the root AGENTS.md §2 instruction
 *      scope table exists.
 *
 * Usage:
 *   node scripts/check-instruction-budget.mjs [root]
 *   pnpm check:instruction-budget
 */
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Shared by every floor on a chain; matches MAX_PROJECT_INSTRUCTION_BYTES. */
export const INSTRUCTION_BUDGET_BYTES = 32 * 1024;

export const INSTRUCTION_FILE_NAMES = [
  "AGENTS.override.md",
  "AGENTS.md",
  "CLAUDE.md",
  path.join(".claude", "CLAUDE.md"),
];

const PRUNE_DIRS = new Set([
  ".git",
  ".pnpm-store",
  ".turbo",
  ".venv",
  "coverage",
  "dist",
  "node_modules",
  "target",
]);

function canonicalInside(rootCanonical, abs) {
  try {
    const canonical = realpathSync(abs);
    return canonical === rootCanonical || canonical.startsWith(rootCanonical + path.sep)
      ? canonical
      : null;
  } catch {
    return null;
  }
}

function listDirs(root, rootCanonical) {
  const out = [];
  // Cycle protection is per recursion branch (ancestor set), not global: the
  // same real directory reached through two different paths is two distinct
  // directory chains for the loader and must be counted twice.
  const ancestors = new Set();
  const walk = (rel) => {
    const abs = rel ? path.join(root, rel) : root;
    let entries;
    try {
      entries = readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (PRUNE_DIRS.has(entry.name)) continue;
      const childRel = rel ? path.join(rel, entry.name) : entry.name;
      const childAbs = path.join(abs, entry.name);
      let stat;
      try {
        stat = statSync(childAbs);
      } catch {
        continue;
      }
      if (!stat.isDirectory()) continue;
      const canonical = canonicalInside(rootCanonical, childAbs);
      if (!canonical || canonical === rootCanonical || ancestors.has(canonical)) continue;
      ancestors.add(canonical);
      out.push(childRel.split(path.sep).join("/"));
      walk(childRel);
      ancestors.delete(canonical);
    }
  };
  walk("");
  return out;
}

/** Bytes of the trimmed UTF-8 content, the same measure the runtime uses. */
function trimmedBytes(abs) {
  const content = readFileSync(abs, "utf8").trim();
  return { bytes: Buffer.byteLength(content, "utf8"), empty: content.length === 0 };
}

/**
 * Every candidate instruction file in the tree, the file the loader selects
 * per directory, and what the loader would skip (empty, outside the root, or
 * not a regular file).
 */
export function collectInstructionFiles(root) {
  const rootCanonical = realpathSync(root);
  const present = [];
  const selected = new Map();
  const dirs = ["", ...listDirs(root, rootCanonical)];
  for (const dirRel of dirs) {
    const dirAbs = dirRel ? path.join(root, dirRel) : root;
    let picked = false;
    for (const name of INSTRUCTION_FILE_NAMES) {
      const abs = path.join(dirAbs, name);
      if (!existsSync(abs)) continue;
      if (!canonicalInside(rootCanonical, abs)) continue;
      let stat;
      try {
        stat = statSync(abs);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      const { bytes, empty } = trimmedBytes(abs);
      if (empty) continue; // the runtime skips a blank file and keeps looking
      const file = path.relative(root, abs).split(path.sep).join("/");
      present.push({ file, dir: dirRel, bytes });
      if (!picked) {
        selected.set(dirRel, { file, bytes });
        picked = true;
      }
    }
  }
  const seenFiles = new Set();
  const uniquePresent = present.filter((entry) => {
    if (seenFiles.has(entry.file)) return false;
    seenFiles.add(entry.file);
    return true;
  });
  return { present: uniquePresent, selected };
}

/** Sum of selected instruction files from the root down to `dir` (inclusive). */
export function chainBytes(selected, dir) {
  let total = 0;
  let current = dir;
  for (;;) {
    const hit = selected.get(current);
    if (hit) total += hit.bytes;
    if (!current) return total;
    const parent = path.dirname(current);
    current = parent === "." ? "" : parent;
  }
}

/** `.../AGENTS.md` paths backticked in the root AGENTS.md §2 table. */
export function scopeTablePaths(rootAgentsText) {
  const start = rootAgentsText.indexOf("## 2. Instruction Scope");
  if (start < 0) return [];
  const rest = rootAgentsText.slice(start);
  const next = rest.indexOf("\n## ", 4);
  const section = next < 0 ? rest : rest.slice(0, next);
  const out = [];
  for (const match of section.matchAll(/`([^`\s]+\/AGENTS\.md)`/g)) out.push(match[1]);
  return [...new Set(out)];
}

export function checkInstructionBudget(root) {
  const errors = [];
  const { present, selected } = collectInstructionFiles(root);
  for (const entry of present) {
    if (entry.bytes > INSTRUCTION_BUDGET_BYTES) {
      errors.push(
        `${entry.file}: ${entry.bytes} bytes exceeds the ${INSTRUCTION_BUDGET_BYTES}-byte instruction budget`,
      );
    }
  }
  const seenDirs = new Set();
  for (const dir of selected.keys()) {
    if (seenDirs.has(dir)) continue;
    seenDirs.add(dir);
    const total = chainBytes(selected, dir);
    if (total > INSTRUCTION_BUDGET_BYTES) {
      errors.push(
        `instruction chain for ${dir || "."}: ${total} bytes exceeds the ${INSTRUCTION_BUDGET_BYTES}-byte shared budget ` +
          `(closer files would be dropped by the runtime; see AGENTS.md §19)`,
      );
    }
  }
  const rootAgents = path.join(root, "AGENTS.md");
  const rootAgentsInside = existsSync(rootAgents) && canonicalInside(realpathSync(root), rootAgents);
  if (rootAgentsInside && statSync(rootAgents).isFile()) {
    const text = readFileSync(rootAgents, "utf8");
    for (const rel of scopeTablePaths(text)) {
      if (!existsSync(path.join(root, rel))) {
        errors.push(`AGENTS.md §2 lists \`${rel}\`, but that file does not exist`);
      }
    }
  }
  return { errors, selectedCount: present.length };
}

function main() {
  const root = path.resolve(process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
  const { errors, selectedCount } = checkInstructionBudget(root);
  if (errors.length) {
    console.error("Instruction budget check failed:\n");
    for (const error of errors) console.error(`  - ${error}`);
    console.error(
      "\nStore rules in the nearest scoped AGENTS.md, or move detailed guidance into docs/spec/06-delivery/ and link it.",
    );
    process.exit(1);
  }
  console.log(
    `Instruction budget check passed (${selectedCount} instruction file(s), ${INSTRUCTION_BUDGET_BYTES}-byte chain budget).`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
