/**
 * MoA settings summary card + configuration dialog (REQ-20261217-pi-moa-mode).
 *
 * Pure helpers from `moa-dialog.ts` are exercised directly; the component
 * contract (summary card entry, dialog semantics, save/reload/cancel paths)
 * is asserted against the source files, following the style of
 * `moa-model-config-settings.test.mjs`.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { register } from "node:module";
import { loadStyles } from "./helpers/styles.mjs";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const {
  decodeModelValue,
  encodeModelValue,
  formatMoaSummary,
  initialSelectedGroupId,
  modelLabelFor,
  modelSelectOptions,
  referenceRoutes,
  selectedGroupAfterRemoval,
  summarizeMoaConfig,
  summaryGroupOf,
  thinkingChoice,
} = await import("../src/components/settings/moa-dialog.ts");

const { emptyMoaConfig, saveMoaConfig } = await import(
  "../src/components/settings/moa-settings.ts"
);

const SETTINGS_DIR = new URL("../src/components/settings/", import.meta.url);
const read = (name) => readFile(new URL(name, SETTINGS_DIR), "utf8");
const t = (key, options) => {
  if (key === "settings.moa.summaryLine") {
    return `Default group: ${options.group} · ${options.references} reference models · Decision model: ${options.decision}`;
  }
  if (key === "settings.moa.decisionFollowPrimary") return "Use the primary model";
  return key;
};

function sampleConfig() {
  return {
    modelGroups: [
      {
        id: "g1",
        name: "Team",
        routes: [
          { id: "r1", providerId: "p1", modelId: "m1", enabled: true },
          { id: "r2", providerId: "p2", modelId: "m2", enabled: true },
          { id: "r3", providerId: "p3", modelId: "m3", enabled: true },
        ],
      },
      {
        id: "g2",
        name: "Spare",
        enabled: false,
        routes: [{ id: "r1", providerId: "p4", modelId: "m4", enabled: true }],
      },
    ],
    defaultGroupId: "g1",
    decisionModel: { mode: "follow-primary" },
    revision: 3,
  };
}

test("summary describes the default group with its reference count and decision model", () => {
  const config = sampleConfig();
  const summary = summarizeMoaConfig(config, (providerId, modelId) =>
    modelLabelFor([{ id: encodeModelValue("p1", "m1"), label: "Model One" }], providerId, modelId),
  );
  assert.deepEqual(summary, {
    configured: true,
    groupId: "g1",
    defaultGroupName: "Team",
    referenceCount: 2,
    decisionFollowsPrimary: true,
    decisionLabel: "Model One",
  });
  const text = formatMoaSummary(summary, t);
  assert.equal(
    text,
    "Default group: Team · 2 reference models · Decision model: Use the primary model",
  );
});

test("summary reports unconfigured when no group exists", () => {
  const summary = summarizeMoaConfig(emptyMoaConfig());
  assert.deepEqual(summary, { configured: false });
  assert.equal(formatMoaSummary(summary, t), "settings.moa.summaryUnconfigured");
});

test("summary falls back to the first enabled group when the default is missing or disabled", () => {
  const config = sampleConfig();
  const noDefault = { ...config, defaultGroupId: null };
  assert.equal(summaryGroupOf(noDefault).id, "g1");
  const dangling = { ...config, defaultGroupId: "gone" };
  assert.equal(summaryGroupOf(dangling).id, "g1");
  const onlyDisabled = {
    ...config,
    defaultGroupId: "gone",
    modelGroups: config.modelGroups.map((group) => ({ ...group, enabled: false })),
  };
  assert.equal(summaryGroupOf(onlyDisabled).id, "g1");
});

test("explicit decision model summary uses the bound model label", () => {
  const config = {
    ...sampleConfig(),
    decisionModel: { mode: "explicit", providerId: "p9", modelId: "judge" },
  };
  const summary = summarizeMoaConfig(config, () => "Judge Model");
  assert.equal(summary.configured, true);
  assert.equal(summary.decisionFollowsPrimary, false);
  assert.equal(summary.decisionLabel, "Judge Model");
  assert.match(formatMoaSummary(summary, t), /Decision model: Judge Model$/);
});

test("model value encoding round-trips and keeps unavailable bindings visible", () => {
  const value = encodeModelValue("p1", "m1");
  assert.deepEqual(decodeModelValue(value), { providerId: "p1", modelId: "m1" });
  assert.deepEqual(decodeModelValue(""), { providerId: "", modelId: "" });
  assert.equal(encodeModelValue("", "m1"), "");

  const options = modelSelectOptions(
    [{ id: encodeModelValue("p1", "m1"), label: "Model One" }],
    encodeModelValue("p2", "gone"),
    t,
  );
  assert.deepEqual(
    options.map((option) => option.id),
    [encodeModelValue("p2", "gone"), "", encodeModelValue("p1", "m1")],
  );
  assert.equal(options[0].label, "settings.strategyReferenceUnavailable");
  assert.equal(options[1].label, "settings.moa.routeModelNone");
  assert.equal(modelLabelFor(options.slice(2), "p1", "m1"), "Model One");
  assert.equal(modelLabelFor(options.slice(2), "p1", "missing"), "missing");
});

test("dialog selection helpers pick the default group and stay valid after removal", () => {
  const config = sampleConfig();
  assert.equal(initialSelectedGroupId(config), "g1");
  assert.equal(initialSelectedGroupId(emptyMoaConfig()), null);
  assert.equal(selectedGroupAfterRemoval(config, "g2", "g1"), "g1");
  assert.equal(selectedGroupAfterRemoval(config, "g1", "g1"), "g2");
  assert.equal(selectedGroupAfterRemoval(config, "g1", "g2"), "g2");
  assert.equal(
    selectedGroupAfterRemoval({ ...config, modelGroups: [] }, "g1", "g1"),
    null,
  );

  const group = config.modelGroups[0];
  assert.deepEqual(
    referenceRoutes(group).map((route) => route.id),
    ["r2", "r3"],
  );
  const choice = thinkingChoice(
    () => ["off", "low", "high"],
    (requested, levels) => (levels.includes(requested) ? requested : levels[0]),
    "p1",
    "m1",
    "low",
  );
  assert.deepEqual(choice, { levels: ["off", "low", "high"], value: "low" });
  const clamped = thinkingChoice(
    () => ["off"],
    (requested, levels) => (levels.includes(requested) ? requested : levels[0]),
    "p1",
    "m1",
    "high",
  );
  assert.equal(clamped.value, "off");
});

test("saving a draft sends the prepared config through updateConfig with the held revision", async () => {
  const draft = {
    ...sampleConfig(),
    modelGroups: [{ ...sampleConfig().modelGroups[0], name: "   " }],
  };
  const calls = [];
  const outcome = await saveMoaConfig(
    {
      getConfig: async () => ({ config: null, revision: 0 }),
      updateConfig: async (config, revision) => {
        calls.push({ config, revision });
        return { config: { ...config, revision: revision + 1 }, revision: revision + 1 };
      },
    },
    draft,
    7,
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].revision, 7);
  assert.equal(calls[0].config.modelGroups[0].name, "g1");
  assert.equal(outcome.ok, true);
  assert.equal(outcome.revision, 8);
});

test("a stale revision surfaces CONFLICT with reload hint and keeps the caller's draft", async () => {
  const draft = sampleConfig();
  const outcome = await saveMoaConfig(
    {
      getConfig: async () => ({ config: null, revision: 0 }),
      updateConfig: async () => {
        const error = new Error("stale");
        error.code = "CONFLICT";
        throw error;
      },
    },
    draft,
    2,
  );
  assert.deepEqual(outcome, {
    ok: false,
    errorKey: "settings.moa.saveConflict",
    conflict: true,
  });
  assert.equal(draft.modelGroups[0].name, "Team");
});

test("summary card exposes the configure entry, retry and legacy migration notice", async () => {
  const card = await read("MoaSettingsSummaryCard.tsx");
  assert.match(card, /t\("settings\.moa\.configure"\)/);
  assert.match(card, /formatMoaSummary\(summary/);
  assert.match(card, /onConfigure/);
  assert.match(card, /onRetry/);
  assert.match(card, /onOpenPanel/);
  assert.match(card, /settings\.moa\.legacyMigrationTitle/);
  assert.match(card, /settings\.moa\.legacyMigrationUndoDesc/);
  assert.match(card, /aria-busy="true"/);
});

test("dialog view renders a modal with backdrop close, cancel and dirty-gated save", async () => {
  const view = await read("MoaSettingsDialogView.tsx");
  assert.match(view, /role="dialog"/);
  assert.match(view, /aria-modal="true"/);
  assert.match(view, /aria-labelledby="moa-dialog-title"/);
  assert.match(view, /if \(!saving\) onClose\(\)/);
  assert.match(view, /disabled=\{saving\}\s+onClick=\{onClose\}\s*>\s*\{t\("settings\.cancel"\)\}/);
  assert.match(view, /disabled=\{!dirty \|\| saving\}\s+onClick=\{onSave\}/);
  assert.match(view, /conflict \? \([\s\S]*onClick=\{onReload\}/);
});

test("dialog owns load/save/reload and the modal lifecycle", async () => {
  const dialog = await read("MoaSettingsDialog.tsx");
  assert.match(dialog, /loadMoaConfig\(api\.moa\)/);
  assert.match(dialog, /validateMoaConfig\(draft\)/);
  assert.match(dialog, /saveMoaConfig\(api\.moa, prepareMoaConfigForSave\(draft\), revision\)/);
  assert.match(dialog, /setConflict\(outcome\.conflict\)/);
  assert.match(dialog, /void load\("reload"\)/);
  assert.match(dialog, /onSavedRef\.current\(outcome\.config, outcome\.revision\)/);
  assert.match(dialog, /event\.key === "Escape"/);
  assert.match(dialog, /document\.body\.style\.overflow = "hidden"/);
  assert.match(dialog, /document\.body\.style\.overflow = previousOverflow/);
  assert.match(dialog, /previouslyFocused\?\.isConnected\) previouslyFocused\.focus\(\)/);
  assert.match(dialog, /window\.addEventListener\("keydown", onKeyDown\)/);
  assert.match(dialog, /role="dialog"/);
  assert.match(dialog, /aria-modal="true"/);
  assert.match(dialog, /portalOverlay\(/);
  assert.match(dialog, /useCallback\(\(\) => \{\s+if \(savingRef\.current\) return;\s+onCloseRef\.current\(\);/);
});

test("cancel closes without saving; only the save handler calls saveMoaConfig", async () => {
  const dialog = await read("MoaSettingsDialog.tsx");
  const saveCalls = dialog.match(/saveMoaConfig\(/g) ?? [];
  assert.equal(saveCalls.length, 1);
  const closeBlock = dialog.match(/const close = useCallback\(\(\) => \{[\s\S]*?\}, \[\]\);/);
  assert.ok(closeBlock, "close handler present");
  assert.doesNotMatch(closeBlock[0], /saveMoaConfig|onSave/);
  assert.match(dialog, /const reload = \(\) => \{[\s\S]*?\};/);
});

test("settings section renders the summary card and opens the dialog instead of a flat form", async () => {
  const section = await read("MoaSettingsSection.tsx");
  assert.match(section, /<MoaSettingsSummaryCard/);
  assert.match(section, /<MoaSettingsDialog/);
  assert.match(section, /onConfigure=\{\(\) => setDialogOpen\(true\)\}/);
  assert.match(section, /\{dialogOpen \? \(/);
  assert.match(section, /showLegacyMigrationNotice\(config, hasLegacyStrategyReference\)/);
  assert.match(section, /loadMoaConfig\(api\.moa\)/);
  assert.doesNotMatch(section, /SettingsMenuSelect/);
  assert.doesNotMatch(section, /moa-group-editor/);
  assert.doesNotMatch(section, /addRoute\(/);
  assert.doesNotMatch(section, /addModelGroup\(/);
});

test("dialog styles constrain the modal size and scroll the panes independently", async () => {
  const styles = await loadStyles();
  const rule = (selector) => {
    const block = styles.match(new RegExp(`(?:^|\\n)${selector} \\{[^}]*\\}`));
    assert.ok(block, `missing ${selector} rule`);
    return block[0];
  };

  const dialog = rule("\\.moa-dialog");
  assert.match(dialog, /width:\s*min\(920px, calc\(100vw - 48px\)\)/);
  assert.match(dialog, /max-height:\s*min\(760px, calc\(100vh - 72px\)\)/);
  assert.match(dialog, /flex-direction:\s*column/);
  assert.match(dialog, /overflow:\s*hidden/);
  for (const pinned of [".moa-dialog-head", ".moa-dialog-footer"]) {
    assert.match(rule(pinned), /flex:\s*0 0 auto/, `${pinned} must stay fixed`);
  }

  const body = rule("\\.moa-dialog-body");
  assert.match(body, /display:\s*grid/);
  assert.match(body, /grid-template-columns:\s*220px minmax\(0, 1fr\)/);
  assert.match(body, /min-height:\s*0/);
  assert.match(body, /overflow:\s*hidden/);
  for (const pane of [".moa-dialog-groups", ".moa-dialog-editor"]) {
    const paneRule = rule(pane);
    assert.match(paneRule, /min-height:\s*0/, `${pane} must be shrinkable`);
    assert.match(paneRule, /overflow-y:\s*auto/, `${pane} must scroll independently`);
  }
  const narrow = [...styles.matchAll(/@media \(max-width: 720px\) \{[\s\S]*?\n\}/g)]
    .map((match) => match[0])
    .find((block) => block.includes(".moa-dialog-body"));
  assert.ok(narrow, "narrow-viewport fallback missing");
  assert.match(narrow, /\.moa-dialog-body \{[^}]*grid-template-columns:\s*minmax\(0, 1fr\)/);
  assert.match(narrow, /\.moa-dialog-groups \{[^}]*max-height:/);
});

test("model settings drops the legacy strategy reference rows but keeps the migration input", async () => {
  const page = await read("ModelConfigPage.tsx");
  assert.doesNotMatch(page, /settings\.strategyReferenceDesc/);
  assert.doesNotMatch(page, /settings\.strategyReferenceThinking/);
  assert.doesNotMatch(page, /settings\.strategyReferenceNone/);
  assert.doesNotMatch(page, /setStrategyReference/);
  assert.match(page, /hasLegacyStrategyReference=\{!!settings\.strategyReference\}/);
  assert.match(page, /<MoaSettingsSection[\s\S]*modelOptions=\{strategyReferenceOptions\}/);
  assert.match(page, /<MoaSettingsSection[\s\S]*thinkingLevelsFor=\{strategyReferenceThinkingLevelsFor\}/);
});
