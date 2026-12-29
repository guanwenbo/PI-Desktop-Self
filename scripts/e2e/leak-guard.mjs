/**
 * Leak tripwire for an evaluation / agent context directory.
 *
 * A directory handed to an agent must not carry the repository's own policy
 * files or the workflow store (`.workflow/`), must not contain a symlink (a
 * link can point at a policy file or an answer outside the directory), and
 * must not contain a given answer marker. When it does, the context is leaking
 * evaluation or policy text into the run; fail loudly instead of letting the
 * run grade itself.
 *
 * Doctrine: a hit means the read path that produced it must be found. Do not
 * widen the defaults to make a hit go away.
 */
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/** Names / directories that never belong in an evaluation context. */
export const DEFAULT_LEAK_GLOBS = [
  ".git",
  ".workflow",
  "AGENTS.md",
  "AGENTS.override.md",
  "CLAUDE.md",
];

const TEXT_SUFFIXES = new Set([
  "",
  ".md",
  ".txt",
  ".json",
  ".yaml",
  ".yml",
  ".js",
  ".ts",
  ".mjs",
  ".py",
  ".sh",
  ".html",
  ".csv",
]);

function translate(glob) {
  let out = "";
  for (let index = 0; index < glob.length; index += 1) {
    const ch = glob[index];
    if (ch === "*") {
      if (glob[index + 1] === "*") {
        index += 1;
        if (glob[index + 1] === "/") {
          index += 1;
          out += "(?:.*/)?";
        } else {
          out += ".*";
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else {
      out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return out;
}

export function matchesLeakGlob(rel, glob) {
  if (!glob.includes("/")) {
    const re = new RegExp(`^${translate(glob)}$`);
    return rel.split("/").some((segment) => re.test(segment));
  }
  return new RegExp(`^${translate(glob)}(?:/.*)?$`).test(rel);
}

/**
 * @param {string} root
 * @param {{ leakGlobs?: readonly string[], markers?: readonly string[], maxScanBytes?: number }} [options]
 */
export function assertNoLeakContext(root, options = {}) {
  const { leakGlobs = DEFAULT_LEAK_GLOBS, markers = [], maxScanBytes = 256 * 1024 } = options;
  const hits = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const abs = path.join(dir, name);
      const rel = path.relative(root, abs).split(path.sep).join("/");
      const stat = lstatSync(abs);
      let matchedGlob = null;
      for (const glob of leakGlobs) {
        if (matchesLeakGlob(rel, glob)) {
          matchedGlob = glob;
          break;
        }
      }
      if (matchedGlob) {
        hits.push(`${rel} (leak path: ${matchedGlob})`);
        if (stat.isDirectory()) continue;
      }
      if (stat.isSymbolicLink()) {
        hits.push(`${rel} (symlink in evaluation context)`);
        continue;
      }
      if (stat.isDirectory()) {
        walk(abs);
        continue;
      }
      if (!markers.length || stat.size > maxScanBytes) continue;
      if (!TEXT_SUFFIXES.has(path.extname(name).toLowerCase())) continue;
      const body = readFileSync(abs, "utf8");
      for (const marker of markers) {
        if (body.includes(marker)) {
          hits.push(`${rel} (contains marker: ${JSON.stringify(marker)})`);
        }
      }
    }
  };
  walk(root);
  if (hits.length) {
    throw new Error(
      `leak tripwire: ${hits.length} leak(s) in evaluation context ${root}: ${hits.slice(0, 6).join("; ")}. ` +
        "Find the read path that produced them; do not widen the leak rules.",
    );
  }
}
