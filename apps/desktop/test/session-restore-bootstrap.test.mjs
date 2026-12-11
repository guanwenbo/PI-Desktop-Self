import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { seedRunningSessionApi } from "./helpers/session-running-fixture.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const temp = await mkdtemp(join(tmpdir(), "pi-session-restore-"));
const entry = join(temp, "store.cjs");
await build({
  stdin: {
    contents: `
      export { useAppStore } from "./src/stores/app-store";
      export { api } from "./src/lib/api";
      export { PROTOCOL_VERSION } from "@pi-desktop/shared";
    `,
    resolveDir: join(root, "apps/desktop"),
    loader: "ts",
  },
  outfile: entry,
  bundle: true,
  platform: "node",
  format: "cjs",
  jsx: "automatic",
  define: { "import.meta.env.DEV": "false" },
});
after(() => rm(temp, { recursive: true, force: true }));

/** The renderer store reads `localStorage` lazily, so a fake is enough here. */
function installStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  const store = {
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => void values.set(key, String(value)),
    removeItem: (key) => void values.delete(key),
    clear: () => values.clear(),
    key: (index) => [...values.keys()][index] ?? null,
    get length() {
      return values.size;
    },
  };
  Object.defineProperty(globalThis, "localStorage", {
    value: store,
    configurable: true,
    writable: true,
  });
  return values;
}

const require = createRequire(import.meta.url);
function harness() {
  delete require.cache[entry];
  const { useAppStore, api, PROTOCOL_VERSION } = require(entry);
  seedRunningSessionApi(api, PROTOCOL_VERSION, []);
  return { useAppStore };
}

const KEY = "pi-desktop:lastViewedSession";

beforeEach(() => {
  installStorage();
});

test("a relaunch reopens the session the user was last looking at", async () => {
  installStorage({ [KEY]: "idle" });
  const { useAppStore } = harness();
  await useAppStore.getState().bootstrap();

  const state = useAppStore.getState();
  assert.ok(!state.error, state.error ?? "");
  assert.equal(state.activeSessionId, "idle");
  assert.equal(state.messages.length, 1);
});

test("a remembered session that no longer exists opens the empty draft", async () => {
  installStorage({ [KEY]: "deleted-session" });
  const { useAppStore } = harness();
  await useAppStore.getState().bootstrap();

  const state = useAppStore.getState();
  assert.equal(state.activeSessionId, undefined);
  assert.deepEqual(state.messages, []);
});

test("a first launch still opens the empty draft and records nothing", async () => {
  const values = installStorage();
  const { useAppStore } = harness();
  await useAppStore.getState().bootstrap();

  assert.equal(useAppStore.getState().activeSessionId, undefined);
  // Opening the app is not a view of a session, so nothing is remembered.
  assert.equal(values.has(KEY), false);
});

test("selecting a session is what the next launch restores", async () => {
  const values = installStorage({ [KEY]: "idle" });
  const { useAppStore } = harness();
  await useAppStore.getState().bootstrap();

  await useAppStore.getState().selectSession("running");
  assert.equal(values.get(KEY), "running");

  delete require.cache[entry];
  const next = harness();
  await next.useAppStore.getState().bootstrap();
  assert.equal(next.useAppStore.getState().activeSessionId, "running");
});

test("a corrupted record reads as absent instead of failing the launch", async () => {
  installStorage({ [KEY]: "x".repeat(5000) });
  const { useAppStore } = harness();
  await useAppStore.getState().bootstrap();

  const state = useAppStore.getState();
  assert.ok(!state.error, state.error ?? "");
  assert.equal(state.activeSessionId, undefined);
});