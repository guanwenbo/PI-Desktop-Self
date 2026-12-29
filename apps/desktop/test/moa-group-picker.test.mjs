/**
 * T-24 per-session MoA model-group picker (REQ-20261217-pi-moa-mode, AC-08).
 *
 * Covers the picker contract without Electron: listing groups from getConfig,
 * session override vs following the default, promoting to the global default,
 * the PARTIAL_FAILURE notice with an idempotent retry, and falling back to the
 * default when the stored override was removed or disabled.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { register } from "node:module";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const {
  activeMoaGroupId,
  composerModelPickerVisible,
  loadMoaGroupPicker,
  moaGroupErrorCode,
  moaGroupLaunchable,
  moaGroupUsable,
  partialFailureApplied,
  readSessionMoaGroupId,
  resolveMoaGroupPicker,
  retryMoaGlobalDefault,
  setSessionMoaGroup,
} = await import("../src/components/moa-group-picker.ts");

function route(id, enabled = true) {
  return { id, providerId: "p1", modelId: `m-${id}`, enabled };
}

function config(overrides = {}) {
  return {
    modelGroups: [
      { id: "groupA", name: "Alpha", enabled: true, routes: [route("r1")] },
      { id: "groupB", name: "Beta", routes: [route("r1"), route("r2")] },
      { id: "groupDraft", name: "Draft", enabled: false, routes: [route("r1")] },
      { id: "groupEmpty", name: "Empty", routes: [route("r1", false)] },
      { id: "groupUnnamed", name: "   ", routes: [route("r1")] },
    ],
    defaultGroupId: "groupA",
    revision: 3,
    ...overrides,
  };
}

test("lists the configured groups and resolves the usable global default", () => {
  const resolution = resolveMoaGroupPicker(config(), null);
  assert.deepEqual(
    resolution.options.map((option) => [option.id, option.label, option.disabled]),
    [
      ["groupA", "Alpha", false],
      ["groupB", "Beta", false],
      ["groupDraft", "Draft", true],
      ["groupEmpty", "Empty", true],
      ["groupUnnamed", "groupUnnamed", false],
    ],
  );
  assert.equal(resolution.defaultGroupId, "groupA");
  assert.equal(resolution.defaultGroupLabel, "Alpha");
  assert.equal(resolution.overrideId, null);
  assert.equal(resolution.overrideFellBack, false);
  assert.deepEqual(resolution.notices, []);

  assert.equal(moaGroupUsable(config().modelGroups[2]), false);
  assert.equal(moaGroupUsable(config().modelGroups[3]), false);
  assert.equal(moaGroupUsable(config().modelGroups[1]), true);
  assert.equal(moaGroupUsable(null), false);
});

test("launchability mirrors the primary provider checks the host applies", () => {
  const providers = [
    { id: "p1", enabled: true, hasSecret: true, authKind: "api_key" },
    { id: "disabled", enabled: false, hasSecret: true, authKind: "api_key" },
    { id: "nosecret", enabled: true, hasSecret: false, authKind: "api_key" },
    { id: "local", enabled: true, hasSecret: false, authKind: "none" },
    { id: "antigravity-cli", enabled: true, hasSecret: false, authKind: "none" },
  ];
  const groupWith = (primary, extraRoutes = []) => ({
    id: "g",
    name: "G",
    enabled: true,
    routes: [{ id: "primary", providerId: primary, modelId: "m" }, ...extraRoutes],
  });

  assert.equal(moaGroupLaunchable(groupWith("p1"), providers), true);
  assert.equal(moaGroupLaunchable(groupWith("local"), providers), true);
  assert.equal(moaGroupLaunchable(groupWith("disabled"), providers), false);
  assert.equal(moaGroupLaunchable(groupWith("nosecret"), providers), false);
  assert.equal(moaGroupLaunchable(groupWith("missing"), providers), false);
  assert.equal(moaGroupLaunchable(groupWith("antigravity-cli"), providers), false);
  assert.equal(
    moaGroupLaunchable({ ...groupWith("p1"), enabled: false }, providers),
    false,
  );
  assert.equal(
    moaGroupLaunchable(groupWith("p1", [{ id: "primary", providerId: "p1", modelId: "m2" }]), providers),
    false,
  );
  // The first enabled route is the primary; disabled leading routes are skipped.
  assert.equal(
    moaGroupLaunchable(
      {
        id: "g",
        name: "G",
        enabled: true,
        routes: [
          { id: "off", providerId: "disabled", modelId: "m0", enabled: false },
          { id: "primary", providerId: "p1", modelId: "m", enabled: true },
        ],
      },
      providers,
    ),
    true,
  );
  assert.equal(moaGroupLaunchable(null, providers), false);

  // Image-only primary models are rejected by session launch itself.
  const imageGeneration = [
    { providerId: "p1", modelId: "image-only" },
    { providerId: "p1", modelId: "gpt-image-1" },
    { providerId: "p1", modelId: "dual" },
  ];
  const providerModels = {
    p1: [
      { modelId: "image-only", modalities: { input: ["text"], output: ["image"] } },
      { modelId: "dual", modalities: { input: ["text"], output: ["text", "image"] } },
    ],
  };
  assert.equal(
    moaGroupLaunchable(
      { ...groupWith("p1"), routes: [{ id: "primary", providerId: "p1", modelId: "image-only" }] },
      providers,
      { imageGeneration, providerModels },
    ),
    false,
  );
  assert.equal(
    moaGroupLaunchable(
      { ...groupWith("p1"), routes: [{ id: "primary", providerId: "p1", modelId: "gpt-image-1" }] },
      providers,
      { imageGeneration },
    ),
    false,
  );
  assert.equal(
    moaGroupLaunchable(
      { ...groupWith("p1"), routes: [{ id: "primary", providerId: "p1", modelId: "dual" }] },
      providers,
      { imageGeneration, providerModels },
    ),
    true,
  );
});

test("a usable session override wins over the global default", () => {
  const resolution = resolveMoaGroupPicker(config(), "groupB");
  assert.equal(resolution.overrideId, "groupB");
  assert.equal(resolution.defaultGroupId, "groupA");
  assert.equal(resolution.overrideFellBack, false);
  assert.deepEqual(resolution.notices, []);
});

test("a removed or disabled override falls back to the global default and notifies", () => {
  for (const stored of ["deleted-group", "groupDraft", "groupEmpty"]) {
    const resolution = resolveMoaGroupPicker(config(), stored);
    assert.equal(resolution.requestedOverrideId, stored);
    assert.equal(resolution.overrideId, null, stored);
    assert.equal(resolution.overrideFellBack, true, stored);
    assert.equal(resolution.defaultGroupId, "groupA");
    assert.deepEqual(resolution.notices, ["session.moa.fallbackNotice"], stored);
  }
});

test("no usable override or default notifies that the session runs like a normal agent", () => {
  const noDefault = resolveMoaGroupPicker(
    config({ defaultGroupId: "deleted-group" }),
    null,
  );
  assert.equal(noDefault.defaultGroupId, null);
  assert.equal(noDefault.defaultGroupLabel, null);
  assert.deepEqual(noDefault.notices, ["session.moa.noDefaultNotice"]);

  const bothGone = resolveMoaGroupPicker(
    config({ defaultGroupId: "groupDraft" }),
    "deleted-group",
  );
  assert.equal(bothGone.overrideId, null);
  assert.equal(bothGone.defaultGroupId, null);
  assert.deepEqual(bothGone.notices, [
    "session.moa.fallbackNotice",
    "session.moa.noDefaultNotice",
  ]);

  const validOverride = resolveMoaGroupPicker(
    config({ defaultGroupId: "groupDraft" }),
    "groupB",
  );
  assert.equal(validOverride.overrideId, "groupB");
  assert.equal(validOverride.defaultGroupId, null);
  assert.deepEqual(validOverride.notices, []);
});

test("selecting an override and following the default call setMoaGroup with the right args", async () => {
  const calls = [];
  const client = {
    getConfig: async () => ({ config: config(), revision: 3 }),
    setMoaGroup: async (sessionId, groupId, setAsGlobalDefault) => {
      calls.push({ sessionId, groupId, setAsGlobalDefault });
      return { sessionId, groupId };
    },
  };

  const override = await setSessionMoaGroup(client, "S1", "groupB", false);
  assert.deepEqual(override, {
    ok: true,
    sessionId: "S1",
    groupId: "groupB",
  });

  const follow = await setSessionMoaGroup(client, "S1", null);
  assert.deepEqual(follow, { ok: true, sessionId: "S1", groupId: null });

  assert.deepEqual(calls, [
    { sessionId: "S1", groupId: "groupB", setAsGlobalDefault: false },
    { sessionId: "S1", groupId: null, setAsGlobalDefault: false },
  ]);
});

test("promoting an override to the global default passes setAsGlobalDefault=true", async () => {
  const calls = [];
  const client = {
    getConfig: async () => ({ config: config(), revision: 3 }),
    setMoaGroup: async (sessionId, groupId, setAsGlobalDefault) => {
      calls.push({ sessionId, groupId, setAsGlobalDefault });
      return { sessionId, groupId, defaultGroupId: groupId };
    },
  };
  const outcome = await setSessionMoaGroup(client, "S1", "groupB", true);
  assert.deepEqual(outcome, {
    ok: true,
    sessionId: "S1",
    groupId: "groupB",
    defaultGroupId: "groupB",
  });
  assert.deepEqual(calls, [
    { sessionId: "S1", groupId: "groupB", setAsGlobalDefault: true },
  ]);
});

function partialFailure(details) {
  return Object.assign(new Error("global default write failed"), {
    code: "PARTIAL_FAILURE",
    details,
  });
}

test("PARTIAL_FAILURE keeps the applied override and surfaces the retry hint", async () => {
  const error = partialFailure({
    sessionId: "S1",
    groupId: "groupB",
    defaultGroupId: "groupA",
    errorCode: "PARTIAL_FAILURE",
  });
  const client = {
    getConfig: async () => ({ config: config(), revision: 3 }),
    setMoaGroup: async () => {
      throw error;
    },
  };
  const outcome = await setSessionMoaGroup(client, "S1", "groupB", true);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.partial, true);
  assert.equal(outcome.errorKey, "moa.errors.PARTIAL_FAILURE");
  assert.equal(outcome.refresh, false);
  assert.deepEqual(outcome.applied, {
    sessionId: "S1",
    groupId: "groupB",
    defaultGroupId: "groupA",
  });
  assert.equal(moaGroupErrorCode(error), "PARTIAL_FAILURE");
  assert.deepEqual(partialFailureApplied(error), outcome.applied);
});

test("PARTIAL_FAILURE applied fields are read from nested details or data too", () => {
  const applied = { sessionId: "S1", groupId: "groupB" };
  assert.deepEqual(
    partialFailureApplied({
      errorCode: "PARTIAL_FAILURE",
      details: { details: applied },
    }),
    applied,
  );
  assert.deepEqual(
    partialFailureApplied({ code: "PARTIAL_FAILURE", data: applied }),
    applied,
  );
  assert.equal(
    partialFailureApplied({ code: "GROUP_DISABLED", details: applied }),
    null,
  );
});

test("retrying a PARTIAL_FAILURE repeats only the global-default write and is idempotent", async () => {
  const calls = [];
  let failDefaultWrite = true;
  const stable = {
    sessionOverride: null,
    defaultGroupId: "groupA",
  };
  const client = {
    getConfig: async () => ({ config: config(), revision: 3 }),
    setMoaGroup: async (sessionId, groupId, setAsGlobalDefault) => {
      calls.push({ sessionId, groupId, setAsGlobalDefault });
      if (setAsGlobalDefault && failDefaultWrite) {
        throw partialFailure({
          sessionId,
          groupId,
          defaultGroupId: stable.defaultGroupId,
          errorCode: "PARTIAL_FAILURE",
        });
      }
      if (setAsGlobalDefault) stable.defaultGroupId = groupId;
      return { sessionId, groupId, ...(setAsGlobalDefault ? { defaultGroupId: stable.defaultGroupId } : {}) };
    },
  };

  const failed = await setSessionMoaGroup(client, "S1", "groupB", true);
  assert.equal(failed.ok, false);
  assert.equal(failed.partial, true);
  assert.equal(failed.applied.groupId, "groupB");

  failDefaultWrite = false;
  const retried = await retryMoaGlobalDefault(client, failed.applied);
  assert.deepEqual(retried, {
    ok: true,
    sessionId: "S1",
    groupId: "groupB",
    defaultGroupId: "groupB",
  });

  const again = await retryMoaGlobalDefault(client, failed.applied);
  assert.equal(again.ok, true);
  assert.equal(stable.defaultGroupId, "groupB");
  assert.deepEqual(
    calls.map((call) => [call.sessionId, call.groupId, call.setAsGlobalDefault]),
    [
      ["S1", "groupB", true],
      ["S1", "groupB", true],
      ["S1", "groupB", true],
    ],
  );
});

test("structured errors map to moa.errors / saveFailed keys and refresh when the group is gone", async () => {
  const cases = [
    ["GROUP_NOT_FOUND", "moa.errors.GROUP_NOT_FOUND", true],
    ["GROUP_DISABLED", "moa.errors.GROUP_DISABLED", true],
    ["SESSION_NOT_FOUND", "moa.errors.SESSION_NOT_FOUND", true],
    ["CONFLICT", "moa.errors.CONFLICT", true],
    ["VALIDATION_FAILED", "moa.errors.VALIDATION_FAILED", false],
    ["INTERNAL", "session.moa.saveFailed", false],
  ];
  for (const [code, errorKey, refresh] of cases) {
    const client = {
      getConfig: async () => ({ config: config(), revision: 3 }),
      setMoaGroup: async () => {
        throw Object.assign(new Error("failed"), { code });
      },
    };
    const outcome = await setSessionMoaGroup(client, "S1", "groupB", false);
    assert.equal(outcome.ok, false, code);
    assert.equal(outcome.partial, false, code);
    assert.equal(outcome.errorKey, errorKey, code);
    assert.equal(outcome.refresh, refresh, code);
  }

  const unknown = await setSessionMoaGroup(
    {
      getConfig: async () => ({ config: config(), revision: 3 }),
      setMoaGroup: async () => {
        throw new Error("bridge down");
      },
    },
    "S1",
    "groupB",
    false,
  );
  assert.equal(unknown.errorKey, "session.moa.saveFailed");
  assert.equal(unknown.refresh, false);
});

test("loading config resolves the picker state and normalizes an empty config", async () => {
  const loaded = await loadMoaGroupPicker(
    {
      getConfig: async () => ({ config: config(), revision: 3 }),
      setMoaGroup: async () => {
        throw new Error("not called");
      },
    },
    "groupB",
  );
  assert.equal(loaded.ok, true);
  assert.equal(loaded.resolution.overrideId, "groupB");
  assert.equal(loaded.resolution.defaultGroupId, "groupA");

  const empty = await loadMoaGroupPicker(
    {
      getConfig: async () => ({ config: null, revision: 0 }),
      setMoaGroup: async () => {
        throw new Error("not called");
      },
    },
    null,
  );
  assert.equal(empty.ok, true);
  assert.deepEqual(empty.config.modelGroups, []);
  assert.equal(empty.resolution.defaultGroupId, null);
  assert.deepEqual(empty.resolution.notices, ["session.moa.noDefaultNotice"]);

  const failed = await loadMoaGroupPicker(
    {
      getConfig: async () => {
        throw Object.assign(new Error("host down"), { code: "MOA_RPC_FAILED" });
      },
      setMoaGroup: async () => {
        throw new Error("not called");
      },
    },
    null,
  );
  assert.deepEqual(failed, { ok: false, errorKey: "moa.errors.MOA_RPC_FAILED" });
});

test("readSessionMoaGroupId only accepts a non-empty string", () => {
  assert.equal(readSessionMoaGroupId(undefined), null);
  assert.equal(readSessionMoaGroupId(null), null);
  assert.equal(readSessionMoaGroupId({}), null);
  assert.equal(readSessionMoaGroupId({ moaGroupId: "" }), null);
  assert.equal(readSessionMoaGroupId({ moaGroupId: "  " }), null);
  assert.equal(readSessionMoaGroupId({ moaGroupId: 42 }), null);
  assert.equal(readSessionMoaGroupId({ moaGroupId: "groupB" }), "groupB");
  assert.equal(readSessionMoaGroupId({ id: "S1", moaGroupId: null }), null);
});

test("MoaGroupPicker UI uses i18n keys, accessible labels and the composer wiring", async () => {
  const component = await readFile(
    new URL("../src/components/MoaGroupPicker.tsx", import.meta.url),
    "utf8",
  );
  for (const key of [
    "session.moa.pickerLabel",
    "session.moa.pickerDesc",
    "session.moa.followDefault",
    "session.moa.followDefaultHint",
    "session.moa.loading",
    "session.moa.setAsGlobalDefault",
    "session.moa.globalDefaultSet",
    "errors.action.retry",
  ]) {
    assert.ok(component.includes(`"${key}"`), `component references ${key}`);
  }
  assert.match(component, /useTranslation\(\)/);
  assert.match(component, /role="alert"/);
  assert.match(component, /role="status"/);
  assert.match(component, /aria-label=\{t\("session\.moa\.pickerLabel"\)\}/);
  assert.match(component, /ariaLabel=\{`\$\{t\("session\.moa\.pickerLabel"\)\}/);
  assert.match(component, /side="top"/);
  // No user-facing Chinese literals: all copy goes through t().
  assert.equal(/[\u4e00-\u9fff]/.test(component), false);

  const toolbar = await readFile(
    new URL("../src/features/chat/composer/ComposerToolbar.tsx", import.meta.url),
    "utf8",
  );
  assert.match(toolbar, /import \{ MoaGroupPicker \} from "\.\.\/\.\.\/\.\.\/components\/MoaGroupPicker"/);
  assert.match(toolbar, /<MoaGroupPicker[\s\S]*?sessionId=\{workSessionId\}[\s\S]*?groupId=\{moaGroupId\}[\s\S]*?compact[\s\S]*?onActiveGroupChange=\{onMoaGroupActiveChange\}[\s\S]*?\/>/);
  const composer = await readFile(
    new URL("../src/components/Composer.tsx", import.meta.url),
    "utf8",
  );
  assert.match(composer, /moaGroupId=\{readSessionMoaGroupId\(activeSession\)\}/);
  assert.match(composer, /moaGroupActive=\{moaGroupActive\}/);
  assert.match(composer, /onMoaGroupActiveChange=\{setMoaGroupActive\}/);
});

test("compact composer picker drops inline notices/errors and hides when no group is usable", async () => {
  const component = await readFile(
    new URL("../src/components/MoaGroupPicker.tsx", import.meta.url),
    "utf8",
  );
  assert.match(component, /compact\?: boolean;/);
  assert.match(component, /if \(\s*compact &&[\s\S]*?!resolution[\s\S]*?\)\s*\{\s*return null;/);
  // Inline status/error/promote/retry chrome is gated behind !compact.
  assert.match(component, /\{!compact\s*\?\s*notices\.map/);
  assert.match(component, /\{!compact && actionErrorKey \?/);
  assert.match(component, /\{!compact && showPartialRetry && partial \?/);
  assert.match(component, /\{!compact && canPromote && overrideTarget \?/);
  // Compact trigger keeps the short label while ariaLabel keeps the full one.
  assert.match(component, /const fullTriggerLabel =/);
  assert.match(component, /const triggerLabel = compact/);
  assert.match(component, /ariaLabel=\{`\$\{t\("session\.moa\.pickerLabel"\)\}: \$\{fullTriggerLabel\}`\}/);
  // Compact mode surfaces failures as toasts instead of inline text.
  assert.match(component, /showToast\(t\(loadErrorKey\), \{ variant: "error" \}\)/);
  assert.match(component, /showToast\(t\(actionErrorKey\), \{ variant: "error" \}\)/);

  const toolbar = await readFile(
    new URL("../src/features/chat/composer/ComposerToolbar.tsx", import.meta.url),
    "utf8",
  );
  assert.match(toolbar, /onActiveGroupChange=\{onMoaGroupActiveChange\}/);

  const menusCss = await readFile(
    new URL("../src/styles/composer-menus.css", import.meta.url),
    "utf8",
  );
  assert.match(menusCss, /\.moa-group-picker \{[^}]*display: inline-flex;[^}]*flex-wrap: nowrap;/);
  assert.match(menusCss, /\.moa-group-picker-trigger \{[^}]*max-width: 160px;/);
  assert.match(
    menusCss,
    /\.moa-group-picker-trigger \.composer-model-thinking-model \{[^}]*max-width: 120px;[^}]*text-overflow: ellipsis;/,
  );
});

test("composer hides the model picker only in strategy mode with an active model group", async () => {
  // A usable override or usable default group is the active group.
  assert.equal(activeMoaGroupId(resolveMoaGroupPicker(config(), null)), "groupA");
  assert.equal(activeMoaGroupId(resolveMoaGroupPicker(config(), "groupB")), "groupB");
  assert.equal(activeMoaGroupId(null), null);
  const noDefault = resolveMoaGroupPicker(config({ defaultGroupId: "deleted-group" }), null);
  assert.equal(activeMoaGroupId(noDefault), null);
  assert.equal(activeMoaGroupId(resolveMoaGroupPicker(config({ defaultGroupId: null }), null)), null);

  // Strategy + active group: the group's primary model runs the task, so the
  // model/thinking picker is hidden. Without a group (or outside strategy) it
  // stays visible.
  assert.equal(composerModelPickerVisible("strategy", true), false);
  assert.equal(composerModelPickerVisible("strategy", false), true);
  assert.equal(composerModelPickerVisible("agent", true), true);
  assert.equal(composerModelPickerVisible("plan", true), true);

  const toolbar = await readFile(
    new URL("../src/features/chat/composer/ComposerToolbar.tsx", import.meta.url),
    "utf8",
  );
  assert.match(toolbar, /const showModelPicker = composerModelPickerVisible\(mode, moaGroupActive\)/);
  assert.match(toolbar, /\{showModelPicker \? \(\s*<ComposerModelPicker/);
  assert.match(toolbar, /onActiveGroupChange=\{onMoaGroupActiveChange\}/);
  const composer = await readFile(
    new URL("../src/components/Composer.tsx", import.meta.url),
    "utf8",
  );
  assert.match(composer, /const \[moaGroupActive, setMoaGroupActive\] = useState\(false\)/);
  assert.match(composer, /moaGroupActive=\{moaGroupActive\}/);
  assert.match(composer, /onMoaGroupActiveChange=\{setMoaGroupActive\}/);
  assert.match(composer, /mode === "strategy" && moaGroupActive/);

  const picker = await readFile(
    new URL("../src/components/MoaGroupPicker.tsx", import.meta.url),
    "utf8",
  );
  assert.match(picker, /onActiveGroupChange\?: \(active: boolean\) => void;/);
  assert.match(picker, /const activeGroupLaunchable = moaGroupLaunchable\(activeGroup, providers, \{/);
  assert.match(picker, /activeGroupCallbackRef\.current\?\.\(activeGroupLaunchable\)/);
});
