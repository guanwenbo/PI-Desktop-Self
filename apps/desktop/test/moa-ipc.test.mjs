/**
 * T-22: Main MoA IPC thin forwarder, preload/renderer contract, silent `moa`
 * strip on generic settings writes, and store refresh after `moa.updateConfig`.
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import i18n from "i18next";
import { IPC, MOA_ERROR_CODES } from "@pi-desktop/shared";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const { registerMoaIpc } = await import("../electron/main/ipc/moa.ts");
const renderer = await import("../src/lib/api.ts");
const { useAppStore } = await import("../src/stores/app-store.ts");

await i18n.init({ lng: "en", keySeparator: false, resources: { en: { translation: {} } } });

function setupIpc(host) {
  const handlers = new Map();
  registerMoaIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => host,
  });
  return handlers;
}

function recordingHost(responder) {
  const calls = [];
  return {
    calls,
    async call(method, params) {
      calls.push([method, params]);
      return responder(method, params);
    },
  };
}

function hostError(code, message, data) {
  return Object.assign(new Error(message), {
    errorCode: code,
    data: { errorCode: code, ...(data ?? {}) },
  });
}

test("moa channels are whitelisted and registered", () => {
  for (const channel of [
    IPC.invoke.moaConfigGet,
    IPC.invoke.moaConfigUpdate,
    IPC.invoke.moaExperienceSummary,
    IPC.invoke.moaExperienceList,
    IPC.invoke.moaPolicyGet,
    IPC.invoke.moaPolicyPublish,
    IPC.invoke.moaPolicyRollback,
    IPC.invoke.sessionSetMoaGroup,
  ]) {
    assert.equal(typeof channel, "string");
  }
  const handlers = setupIpc(recordingHost(() => ({})));
  for (const channel of [
    IPC.invoke.moaConfigGet,
    IPC.invoke.moaConfigUpdate,
    IPC.invoke.moaExperienceSummary,
    IPC.invoke.moaExperienceList,
    IPC.invoke.moaPolicyGet,
    IPC.invoke.moaPolicyPublish,
    IPC.invoke.moaPolicyRollback,
    IPC.invoke.sessionSetMoaGroup,
  ]) {
    assert.equal(typeof handlers.get(channel), "function", `missing handler for ${channel}`);
  }
});

test("getConfig forwards to moa_config_get and reports MOA_RPC_FAILED when host is gone", async () => {
  const host = recordingHost(() => ({ config: null, revision: 0 }));
  const handlers = setupIpc(host);
  assert.deepEqual(await handlers.get(IPC.invoke.moaConfigGet)(), { config: null, revision: 0 });
  assert.deepEqual(host.calls, [["moa_config_get", undefined]]);

  const offline = setupIpc(null);
  await assert.rejects(offline.get(IPC.invoke.moaConfigGet)(), (error) => {
    assert.equal(error.errorCode, "MOA_RPC_FAILED");
    return true;
  });

  const failing = setupIpc({
    async call() {
      throw hostError("DB_ERROR", "disk unavailable");
    },
  });
  await assert.rejects(failing.get(IPC.invoke.moaConfigGet)(), (error) => {
    assert.equal(error.errorCode, "MOA_RPC_FAILED");
    assert.equal(error.data.cause, "DB_ERROR");
    return true;
  });
});

test("updateConfig validates shape, forwards expectedRevision, and preserves CONFLICT", async () => {
  const config = { modelGroups: [{ id: "g1", name: "G1", routes: [] }], revision: 2 };
  const host = recordingHost(() => ({ config: { ...config, revision: 3 }, revision: 3 }));
  const handlers = setupIpc(host);
  const result = await handlers.get(IPC.invoke.moaConfigUpdate)(config, 2);
  assert.equal(result.revision, 3);
  assert.deepEqual(host.calls[0], [
    "moa_config_update",
    { config, expectedRevision: 2 },
  ]);

  const rejectedHost = recordingHost(() => undefined);
  const rejecting = setupIpc(rejectedHost);
  for (const [badConfig, badRevision] of [
    [null, 1],
    [[], 1],
    ["x", 1],
    [config, -1],
    [config, 1.5],
    [config, "1"],
  ]) {
    await assert.rejects(rejecting.get(IPC.invoke.moaConfigUpdate)(badConfig, badRevision), (error) => {
      assert.equal(error.errorCode, "VALIDATION_FAILED");
      return true;
    });
  }
  assert.equal(rejectedHost.calls.length, 0);

  const conflict = setupIpc({
    async call() {
      throw hostError("CONFLICT", "revision conflict");
    },
  });
  await assert.rejects(conflict.get(IPC.invoke.moaConfigUpdate)(config, 1), (error) => {
    assert.equal(error.errorCode, "CONFLICT");
    return true;
  });
});

test("experience and policy channels forward validated params to their RPCs", async () => {
  const host = recordingHost((method) => {
    if (method === "moa_policy_get") return { revision: 1, contentHash: "h", content: "c", publishedAt: 1 };
    if (method === "moa_policy_publish" || method === "moa_policy_rollback") {
      return { revision: 2, contentHash: "h2", status: "active" };
    }
    return { ok: true };
  });
  const handlers = setupIpc(host);

  await handlers.get(IPC.invoke.moaExperienceSummary)({ since: 1, until: 2, sessionId: "s1" });
  await handlers.get(IPC.invoke.moaExperienceList)({ limit: 50, cursor: "c1", sessionId: "s1" });
  await handlers.get(IPC.invoke.moaPolicyGet)("consultation");
  await handlers.get(IPC.invoke.moaPolicyPublish)({
    policyKey: "consultation",
    content: "policy",
    expectedRevision: 1,
    source: "manual",
  });
  await handlers.get(IPC.invoke.moaPolicyRollback)({ policyKey: "consultation", targetRevision: 1 });

  assert.deepEqual(host.calls, [
    ["moa_experience_summary", { since: 1, until: 2, sessionId: "s1" }],
    ["moa_experience_list", { limit: 50, cursor: "c1", sessionId: "s1" }],
    ["moa_policy_get", { policyKey: "consultation" }],
    [
      "moa_policy_publish",
      { policyKey: "consultation", content: "policy", expectedRevision: 1, source: "manual" },
    ],
    ["moa_policy_rollback", { policyKey: "consultation", targetRevision: 1 }],
  ]);

  await assert.rejects(handlers.get(IPC.invoke.moaExperienceList)({ limit: 201 }), (error) => {
    assert.equal(error.errorCode, "VALIDATION_FAILED");
    return true;
  });
  await assert.rejects(handlers.get(IPC.invoke.moaPolicyGet)(""), (error) => {
    assert.equal(error.errorCode, "VALIDATION_FAILED");
    return true;
  });
  await assert.rejects(
    handlers.get(IPC.invoke.moaPolicyPublish)({
      policyKey: "consultation",
      content: "policy",
      expectedRevision: 1,
      source: "unknown",
    }),
    (error) => {
      assert.equal(error.errorCode, "VALIDATION_FAILED");
      return true;
    },
  );
});

test("session.setMoaGroup forwards and passes PARTIAL_FAILURE through with the applied override", async () => {
  const host = recordingHost(() => ({ sessionId: "s1", groupId: "g1", defaultGroupId: "g1" }));
  const handlers = setupIpc(host);
  assert.deepEqual(
    await handlers.get(IPC.invoke.sessionSetMoaGroup)("s1", "g1", true),
    { sessionId: "s1", groupId: "g1", defaultGroupId: "g1" },
  );
  assert.deepEqual(host.calls[0], [
    "session.setMoaGroup",
    { sessionId: "s1", groupId: "g1", setAsGlobalDefault: true },
  ]);
  await handlers.get(IPC.invoke.sessionSetMoaGroup)("s1", null);
  assert.deepEqual(host.calls[1], [
    "session.setMoaGroup",
    { sessionId: "s1", groupId: null, setAsGlobalDefault: false },
  ]);

  const partial = setupIpc({
    async call() {
      throw Object.assign(new Error("global default not updated"), {
        errorCode: "PARTIAL_FAILURE",
        data: {
          sessionId: "s1",
          groupId: "g1",
          defaultGroupId: "g0",
          errorCode: "PARTIAL_FAILURE",
        },
      });
    },
  });
  await assert.rejects(partial.get(IPC.invoke.sessionSetMoaGroup)("s1", "g1", true), (error) => {
    assert.equal(error.errorCode, "PARTIAL_FAILURE");
    assert.equal(error.data.sessionId, "s1");
    assert.equal(error.data.groupId, "g1");
    assert.equal(error.data.defaultGroupId, "g0");
    return true;
  });
});

test("generic settings write strips moa silently and preserves the stored settings.moa/revision", async () => {
  const moa = { modelGroups: [{ id: "g1", name: "G1", routes: [] }], revision: 7 };
  const settings = { defaultMode: "agent", theme: "light", moa };

  const outgoing = renderer.validateSettingsWrite(settings);
  assert.equal(Object.prototype.hasOwnProperty.call(outgoing, "moa"), false);
  assert.equal(outgoing.theme, "light");
  // The caller's snapshot (the store's settings) keeps moa untouched.
  assert.deepEqual(settings.moa, moa);

  const previousWindow = globalThis.window;
  const writes = [];
  globalThis.window = {
    piDesktop: {
      platform: "darwin",
      invoke: async (channel, payload) => {
        if (channel === IPC.invoke.settingsSet) {
          writes.push(payload);
          return { ok: true, data: payload };
        }
        throw new Error(`unexpected channel ${channel}`);
      },
    },
  };
  try {
    useAppStore.setState({ settings });
    await renderer.api.setSettings({ ...settings, theme: "dark" });
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
  assert.equal(writes.length, 1);
  assert.equal(Object.prototype.hasOwnProperty.call(writes[0], "moa"), false);
  assert.equal(writes[0].theme, "dark");
  // Store snapshot still carries the persisted revision, so a later save can
  // never regress it.
  assert.equal(useAppStore.getState().settings.moa.revision, 7);
  assert.equal(useAppStore.getState().settings.theme, "light");
});

test("moa.updateConfig refreshes the store's settings.moa and revision after success", async () => {
  const previousWindow = globalThis.window;
  const current = { modelGroups: [{ id: "g1", name: "G1", routes: [] }], revision: 4 };
  const result = { config: { ...current, revision: 5 }, revision: 5 };
  const calls = [];
  globalThis.window = {
    piDesktop: {
      platform: "darwin",
      invoke: async (channel, ...args) => {
        calls.push([channel, ...args]);
        if (channel === IPC.invoke.moaConfigUpdate) return { ok: true, data: result };
        throw new Error(`unexpected channel ${channel}`);
      },
    },
  };
  try {
    useAppStore.setState({
      settings: {
        defaultMode: "agent",
        theme: "dark",
        moa: { modelGroups: [{ id: "old", name: "Old", routes: [] }], revision: 4 },
      },
    });
    const updated = await renderer.api.moa.updateConfig(current, 4);
    assert.deepEqual(updated, result);
    assert.deepEqual(calls[0], [IPC.invoke.moaConfigUpdate, current, 4]);
    const stored = useAppStore.getState().settings;
    assert.equal(stored.moa.revision, 5);
    assert.equal(stored.moa.modelGroups[0].id, "g1");
    assert.equal(stored.theme, "dark");
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test("moa.updateConfig failure leaves the store snapshot untouched", async () => {
  const previousWindow = globalThis.window;
  globalThis.window = {
    piDesktop: {
      platform: "darwin",
      invoke: async () => ({
        ok: false,
        error: { code: "CONFLICT", message: "revision conflict", details: { errorCode: "CONFLICT" } },
      }),
    },
  };
  try {
    const stored = { modelGroups: [], revision: 2 };
    useAppStore.setState({ settings: { defaultMode: "agent", moa: stored } });
    await assert.rejects(renderer.api.moa.updateConfig(stored, 1), (error) => {
      assert.equal(error.code, "CONFLICT");
      return true;
    });
    assert.equal(useAppStore.getState().settings.moa.revision, 2);
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test("renderer session.setMoaGroup surfaces PARTIAL_FAILURE with applied override details", async () => {
  const previousWindow = globalThis.window;
  const calls = [];
  globalThis.window = {
    piDesktop: {
      platform: "darwin",
      invoke: async (channel, ...args) => {
        calls.push([channel, ...args]);
        return {
          ok: false,
          error: {
            code: "PARTIAL_FAILURE",
            message: "global default not updated",
            details: {
              sessionId: "s1",
              groupId: "g1",
              defaultGroupId: "g0",
              errorCode: "PARTIAL_FAILURE",
            },
          },
        };
      },
    },
  };
  try {
    await assert.rejects(renderer.api.setMoaGroup("s1", "g1", true), (error) => {
      assert.equal(error.code, "PARTIAL_FAILURE");
      assert.equal(error.details.sessionId, "s1");
      assert.equal(error.details.groupId, "g1");
      assert.equal(error.details.defaultGroupId, "g0");
      return true;
    });
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
  assert.deepEqual(calls[0], [IPC.invoke.sessionSetMoaGroup, "s1", "g1", true]);
  // Every MoA error code is part of the shared contract.
  assert.ok(MOA_ERROR_CODES.includes("PARTIAL_FAILURE"));
});

test("renderer setMoaGroup(setAsGlobalDefault) refreshes the store's settings.moa and revision (CR1-04)", async () => {
  const previousWindow = globalThis.window;
  const calls = [];
  const persisted = {
    modelGroups: [{ id: "g1", name: "G1", routes: [] }],
    defaultGroupId: "g1",
    revision: 5,
  };
  globalThis.window = {
    piDesktop: {
      platform: "darwin",
      invoke: async (channel, ...args) => {
        calls.push([channel, ...args]);
        if (channel === IPC.invoke.sessionSetMoaGroup) {
          return { ok: true, data: { sessionId: "s1", groupId: "g1", defaultGroupId: "g1" } };
        }
        if (channel === IPC.invoke.moaConfigGet) {
          return { ok: true, data: { config: persisted, revision: 5 } };
        }
        throw new Error(`unexpected channel ${channel}`);
      },
    },
  };
  try {
    useAppStore.setState({
      settings: {
        defaultMode: "agent",
        theme: "dark",
        moa: {
          modelGroups: [{ id: "g0", name: "G0", routes: [] }],
          defaultGroupId: "g0",
          revision: 4,
        },
      },
    });
    const result = await renderer.api.setMoaGroup("s1", "g1", true);
    assert.deepEqual(result, { sessionId: "s1", groupId: "g1", defaultGroupId: "g1" });
    const stored = useAppStore.getState().settings;
    // host-core bumped revision 4 -> 5; the store must not keep the stale lock.
    assert.equal(stored.moa.revision, 5);
    assert.equal(stored.moa.defaultGroupId, "g1");
    assert.equal(stored.theme, "dark");
    assert.deepEqual(
      calls.map((call) => call[0]),
      [IPC.invoke.sessionSetMoaGroup, IPC.invoke.moaConfigGet],
    );
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test("renderer setMoaGroup without setAsGlobalDefault does not re-read the config", async () => {
  const previousWindow = globalThis.window;
  const calls = [];
  globalThis.window = {
    piDesktop: {
      platform: "darwin",
      invoke: async (channel, ...args) => {
        calls.push([channel, ...args]);
        if (channel === IPC.invoke.sessionSetMoaGroup) {
          return { ok: true, data: { sessionId: "s1", groupId: "g1" } };
        }
        throw new Error(`unexpected channel ${channel}`);
      },
    },
  };
  try {
    useAppStore.setState({
      settings: { defaultMode: "agent", moa: { modelGroups: [], revision: 4 } },
    });
    await renderer.api.setMoaGroup("s1", "g1", false);
    assert.deepEqual(calls.map((call) => call[0]), [IPC.invoke.sessionSetMoaGroup]);
    assert.equal(useAppStore.getState().settings.moa.revision, 4);
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test("renderer setMoaGroup(setAsGlobalDefault) still resolves when the refresh read fails", async () => {
  const previousWindow = globalThis.window;
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args);
  globalThis.window = {
    piDesktop: {
      platform: "darwin",
      invoke: async (channel) => {
        if (channel === IPC.invoke.sessionSetMoaGroup) {
          return { ok: true, data: { sessionId: "s1", groupId: "g1", defaultGroupId: "g1" } };
        }
        return { ok: false, error: { code: "MOA_RPC_FAILED", message: "host offline" } };
      },
    },
  };
  try {
    useAppStore.setState({
      settings: { defaultMode: "agent", moa: { modelGroups: [], revision: 4 } },
    });
    const result = await renderer.api.setMoaGroup("s1", "g1", true);
    assert.equal(result.defaultGroupId, "g1");
    assert.equal(useAppStore.getState().settings.moa.revision, 4);
    assert.equal(warnings.length, 1);
    assert.match(String(warnings[0][0]), /failed to refresh settings\.moa/);
  } finally {
    console.warn = originalWarn;
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});
