import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");
const hostEntry = join(dirname(fileURLToPath(import.meta.url)), "../electron/main/plugin-host-process.mjs");

const PLUGIN_ID = "demo.hotreload";
const COMMAND_ID = "demo.ping";

function writePlugin(dir, main, { dirAsEntry = false } = {}) {
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      id: PLUGIN_ID,
      name: "Hot reload demo",
      version: "0.0.1",
      main,
      permissions: [],
    }),
  );
  if (dirAsEntry) mkdirSync(join(dir, main), { recursive: true });
}

async function createRuntime(t) {
  const unloaded = [];
  const dirs = [];
  const runtime = new PluginRuntime({
    hostEntry,
    onPluginUnload: (pluginId) => unloaded.push(pluginId),
    spawnProcess: ({ entry }) => {
      const child = fork(entry, [], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
      return {
        postMessage: (message) => child.send(message),
        onMessage: (handler) => child.on("message", handler),
        onExit: (handler) => child.on("exit", (code) => handler(code ?? 0)),
        kill: () => child.kill(),
      };
    },
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });
  return { runtime, unloaded, dirs };
}

function validPluginDir() {
  const dir = mkdtempSync(join(tmpdir(), "pi-hot-reload-"));
  writePlugin(dir, "main.js");
  writeFileSync(
    join(dir, "main.js"),
    `
      module.exports = {
        async onLoad() {
          await pi.commands.register({
            id: ${JSON.stringify(COMMAND_ID)},
            title: "v1",
            run: () => pi.ui.showToast("v1"),
          });
        },
      };
    `,
  );
  return dir;
}

test("a bad manifest/main edit leaves the previously loaded plugin serving", { timeout: 60_000 }, async (t) => {
  const { runtime, unloaded, dirs } = await createRuntime(t);
  const valid = validPluginDir();
  dirs.push(valid);
  await runtime.loadFromPath(valid);
  // The initial load performs its own (empty) unload call before loading.
  unloaded.length = 0;
  const before = runtime.getLoaded(PLUGIN_ID);
  assert.ok(before, "initial load must succeed");

  const badCases = [
    { label: "missing main file", main: "missing.js" },
    { label: "main is a directory", main: "entry-dir", dirAsEntry: true },
    { label: "main resolves to the plugin root", main: "." },
  ];
  for (const bad of badCases) {
    const dir = mkdtempSync(join(tmpdir(), "pi-hot-reload-bad-"));
    dirs.push(dir);
    writePlugin(dir, bad.main, { dirAsEntry: Boolean(bad.dirAsEntry) });
    await assert.rejects(runtime.loadFromPath(dir), /PLUGIN_(LOAD_FAILED|INVALID)/, bad.label);
    assert.deepEqual(unloaded, [], `${bad.label}: the running plugin must not be unloaded`);
    assert.equal(runtime.getLoaded(PLUGIN_ID)?.runtimeId, before.runtimeId, bad.label);
    const command = runtime.getCommands().find((c) => c.id === COMMAND_ID);
    assert.ok(command, `${bad.label}: the command from the running version must still exist`);
    await command.run();
    assert.deepEqual(runtime.drainToasts(), ["v1"], bad.label);
  }
});
