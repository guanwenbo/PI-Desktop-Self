#!/usr/bin/env node
/**
 * Require the installed Pi packages to still carry the audited contracts.
 *
 * These contracts used to be proven by asserting the content of three pnpm
 * patches. They now travel inside the fork's release tarballs, so the only
 * honest check left is the installed tree itself: if a marker disappears, the
 * fork was rebuilt from the wrong source or a release asset was replaced.
 *
 * Usage:
 *   node scripts/check-pi-contracts.mjs
 *   node scripts/check-pi-contracts.mjs --root <dir>
 *   pnpm check:pi-contracts
 */
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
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

const contracts = [
  {
    name: "@earendil-works/pi-agent-core",
    packagePath: "packages/agent-runtime/node_modules/@earendil-works/pi-agent-core",
    markers: ["hosted_search_update", "localRequestErrorDetails"],
  },
  {
    name: "@earendil-works/pi-ai",
    packagePath: "packages/agent-runtime/node_modules/@earendil-works/pi-ai",
    markers: [
      "hostedSearch",
      "withLocalRequestErrors",
      "AnthropicOAuthTokenError",
      "Retry-After",
    ],
  },
  {
    name: "@earendil-works/pi-coding-agent",
    packagePath:
      "packages/agent-runtime/node_modules/@earendil-works/pi-coding-agent",
    markers: ["hostedSearchReplayProjection", "estimateProjectedContextTokens"],
  },
];

function sourceText(dir, collected = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) sourceText(full, collected);
    else if (entry.isFile() && entry.name.endsWith(".js")) {
      collected.push(readFileSync(full, "utf8"));
    }
  }
  return collected.join("\n");
}

for (const contract of contracts) {
  const link = join(root, contract.packagePath);
  if (!existsSync(link)) {
    throw new Error(
      `Install dependencies before this check; missing ${contract.packagePath}`,
    );
  }
  const installed = realpathSync(link);
  const manifest = JSON.parse(
    readFileSync(join(installed, "package.json"), "utf8"),
  );
  if (manifest.name !== contract.name || manifest.version !== targetVersion) {
    throw new Error(
      `${contract.packagePath} resolves to ${manifest.name}@${manifest.version}, expected ${contract.name}@${targetVersion}`,
    );
  }
  const source = sourceText(join(installed, "dist"));
  for (const marker of contract.markers) {
    if (!source.includes(marker)) {
      throw new Error(
        `${contract.name}@${targetVersion} no longer carries ${marker}; the fork was rebuilt without it`,
      );
    }
  }
  // The analytics opt-out lives in one line and is the divergence most likely to
  // be lost at the next upstream merge, so assert it where it is read.
  if (contract.name === "@earendil-works/pi-coding-agent") {
    if (!source.includes("enableAnalytics")) {
      throw new Error(
        `${contract.name}@${targetVersion} lost the analytics opt-out in client identity`,
      );
    }
  }
}

process.stdout.write(
  `Installed Pi packages at ${targetVersion} still carry the audited contracts.\n`,
);