#!/usr/bin/env node
/**
 * Require the pinned Pi packages to come from the fork's release tarballs at the
 * expected version, and the installed trees to match.
 *
 * These three packages used to be semver pins plus pnpm patches; now the pin
 * itself carries the fork identity, so the interesting assertion is that the
 * declared spec still points at that release rather than drifting back to the
 * registry.
 *
 * Usage:
 *   node scripts/check-pi-dependencies.mjs
 *   node scripts/check-pi-dependencies.mjs --root <dir>
 *   pnpm check:pi-dependencies
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function parseArgs(argv) {
  let out = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--root" && argv[i + 1]) {
      out = resolve(argv[i + 1]);
      i += 1;
    }
  }
  return out;
}

const root = parseArgs(process.argv.slice(2));
const targetVersion = "1.9.1";
const forkRelease = "guanwenbo/pi-ai-fork/releases/download/v1.9.1-port.1";
const forked = [
  "@earendil-works/pi-agent-core",
  "@earendil-works/pi-ai",
  "@earendil-works/pi-coding-agent",
];

function readJson(path) {
  return JSON.parse(readFileSync(join(root, path), "utf8"));
}

/** The pin must name the fork release and the package, not a registry range. */
function assertForkPin(manifestPath, section, packageName) {
  const manifest = readJson(manifestPath);
  const value = manifest[section]?.[packageName];
  if (typeof value !== "string" || !value.includes(forkRelease)) {
    throw new Error(
      `${manifestPath} ${section}.${packageName} must point at the ${forkRelease} tarball; found ${value ?? "missing"}`,
    );
  }
  const tarball = packageName.replace("@earendil-works/", "earendil-works-");
  if (!value.endsWith(`${tarball}-${targetVersion}.tgz`)) {
    throw new Error(
      `${manifestPath} ${section}.${packageName} must resolve ${packageName}@${targetVersion}; found ${value}`,
    );
  }
}

function assertInstalled(packagePath, expectedName) {
  const link = join(root, packagePath);
  if (!existsSync(link)) {
    throw new Error(`Install dependencies before this check; missing ${packagePath}`);
  }
  const resolved = realpathSync(link);
  const manifest = JSON.parse(readFileSync(join(resolved, "package.json"), "utf8"));
  if (manifest.name !== expectedName || manifest.version !== targetVersion) {
    throw new Error(
      `${packagePath} resolves to ${manifest.name}@${manifest.version}, expected ${expectedName}@${targetVersion}`,
    );
  }
}

for (const packageName of forked) {
  assertForkPin("packages/agent-runtime/package.json", "dependencies", packageName);
  assertInstalled(
    `packages/agent-runtime/node_modules/${packageName}`,
    packageName,
  );
}
assertForkPin("apps/desktop/package.json", "devDependencies", "@earendil-works/pi-ai");
assertInstalled(
  "apps/desktop/node_modules/@earendil-works/pi-ai",
  "@earendil-works/pi-ai",
);
// pi-mcp is not forked; it stays a registry pin.
assertInstalled(
  "apps/desktop/node_modules/@earendil-works/pi-mcp",
  "@earendil-works/pi-mcp",
);

// Every consumer must resolve the same declared version, so a stray semver pin
// or a stale copy shows up here rather than as two divergent builds at runtime.
const lockfile = readFileSync(join(root, "pnpm-lock.yaml"), "utf8");
for (const name of ["pi-agent-core", "pi-ai", "pi-coding-agent", "pi-mcp", "pi-schema", "pi-telemetry", "pi-tui", "pi-codemode"]) {
  if (new RegExp(`@earendil-works/${name}@1\\.[0-8]\\.\\d+(?:[(:]|$)`).test(lockfile)) {
    throw new Error(`pnpm-lock.yaml still pins an outdated @earendil-works/${name}`);
  }
}

const workspace = readFileSync(join(root, "pnpm-workspace.yaml"), "utf8");
for (const packageName of forked) {
  if (!workspace.includes(`'${packageName}': 'https://github.com/${forkRelease}/`)) {
    throw new Error(`pnpm-workspace.yaml overrides must pin ${packageName} to the fork release`);
  }
}

process.stdout.write(
  `Pi packages are pinned to the fork release at ${targetVersion} and installed from it.\n`,
);