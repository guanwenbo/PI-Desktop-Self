import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

// The workspace sync surface is three files that must agree: the channel names
// in the shared protocol, the handler registration in the main process, and the
// renderer method that invokes it. A mismatch type-checks fine and fails only
// when a user clicks restore and nothing happens, so it is checked here.

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..", "..");
const read = (relative) => readFileSync(join(repo, relative), "utf8");

const protocol = read("packages/shared/src/protocol.ts");
const mainHandlers = read("apps/desktop/electron/main/ipc/config-sync-ipc.ts");
const api = read("apps/desktop/src/lib/api.ts");

/** Channel identifiers declared for workspace sync in the protocol. */
function declaredChannels() {
  return [...protocol.matchAll(/^\s*(syncWorkspace\w+):\s*"/gm)].map((match) => match[1]);
}

test("every workspace sync channel is handled and reachable", () => {
  const declared = declaredChannels();
  assert.ok(
    declared.length >= 6,
    `expected the workspace sync channels, found ${declared.join(",") || "none"}`,
  );
  for (const name of declared) {
    assert.ok(
      mainHandlers.includes(`IPC.invoke.${name}`),
      `${name} is declared but has no handler in config-sync-ipc.ts`,
    );
    assert.ok(
      api.includes(`IPC.invoke.${name}`),
      `${name} is declared but no renderer method calls it`,
    );
  }
});

test("each channel forwards to its own host method", () => {
  const forwarded = [...mainHandlers.matchAll(/callHost\("(syncWorkspace\.[\w.]+)"/g)].map(
    (match) => match[1],
  );
  assert.equal(
    new Set(forwarded).size,
    forwarded.length,
    `two channels forward to the same host method: ${forwarded.join(",")}`,
  );
  for (const method of ["syncWorkspace.remoteList", "syncWorkspace.adopt", "syncWorkspace.run"]) {
    assert.ok(forwarded.includes(method), `${method} is not registered`);
  }
});