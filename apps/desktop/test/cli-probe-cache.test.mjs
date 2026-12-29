import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const { probeCliBackends, resetCliProbeCache } = await import(
  "../electron/main/antigravity-cli.ts"
);

test("probe results are cached and refresh forces a fresh probe", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-cli-cache-"));
  const binary = join(dir, "agy");
  const counter = join(dir, "calls.log");
  writeFileSync(
    binary,
    `#!/bin/sh
echo "$@" >> "${counter}"
case "$1" in
  --version) echo "agy 9.9.9" ;;
  login) echo "Signed in as test@example.com (Google OAuth)." ;;
  models) printf "gemini-4-neon-high\\tGemini 4 Neon\\n" ;;
esac
`,
  );
  chmodSync(binary, 0o755);
  resetCliProbeCache();
  const calls = () => {
    try {
      return readFileSync(counter, "utf8").trim().split("\n").filter(Boolean).length;
    } catch {
      return 0;
    }
  };
  const settings = {
    backends: {
      "antigravity-cli": {
        enabled: true,
        binaryPath: binary,
        modelId: "gemini-4-neon",
        allowedModels: ["gemini-4-neon"],
      },
    },
  };
  try {
    const first = await probeCliBackends(settings);
    const cli = first.find((status) => status.id === "antigravity-cli");
    assert.equal(cli.installed, true);
    assert.equal(cli.signedIn, true);
    assert.ok(cli.models.length > 0);
    const afterFirst = calls();
    assert.equal(afterFirst, 3);

    const changed = {
      backends: {
        "antigravity-cli": { ...settings.backends["antigravity-cli"], enabled: false },
      },
    };
    const cached = await probeCliBackends(changed);
    assert.equal(calls(), afterFirst);
    assert.equal(cached.find((status) => status.id === "antigravity-cli").settings.enabled, false);

    await probeCliBackends(changed, { refresh: true });
    assert.equal(calls(), afterFirst + 3);

    const binary2 = join(dir, "agy2");
    const counter2 = join(dir, "calls2.log");
    writeFileSync(
      binary2,
      `#!/bin/sh
echo "$@" >> "${counter2}"
case "$1" in
  --version) echo "agy 10.0.0" ;;
  login) echo "Signed in as test@example.com (Google OAuth)." ;;
  models) printf "gemini-4-neon-high\\tGemini 4 Neon\\n" ;;
esac
`,
    );
    chmodSync(binary2, 0o755);
    const switched = {
      backends: {
        "antigravity-cli": { ...settings.backends["antigravity-cli"], binaryPath: binary2 },
      },
    };
    const next = await probeCliBackends(switched);
    assert.equal(calls(), afterFirst + 3);
    assert.equal(readFileSync(counter2, "utf8").trim().split("\n").length, 3);
    assert.equal(next.find((status) => status.id === "antigravity-cli").version, "10.0.0");
  } finally {
    resetCliProbeCache();
    rmSync(dir, { recursive: true, force: true });
  }
});
