/**
 * T-23 MoA model-group editor logic (REQ-20261217-pi-moa-mode).
 *
 * Covers the settings page contract without Electron: config load/revision,
 * editing groups/routes and saving, the revision CONFLICT reload hint, the
 * decision model following the group's primary by default, legacy migration
 * notice and local validation mirroring host-core.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const {
  addModelGroup,
  addRoute,
  decisionModelOf,
  effectiveDecisionModel,
  emptyMoaConfig,
  isPrimaryRoute,
  loadMoaConfig,
  normalizeMoaConfig,
  primaryRoute,
  removeModelGroup,
  removeRoute,
  saveMoaConfig,
  setDecisionModelMode,
  setDecisionModelRoute,
  setDefaultGroupId,
  showLegacyMigrationNotice,
  updateModelGroup,
  updateRoute,
  validateMoaConfig,
} = await import("../src/components/settings/moa-settings.ts");

test("load returns the stored config and revision, and a null config as empty", async () => {
  const stored = {
    modelGroups: [
      {
        id: "g1",
        name: "Default",
        routes: [{ id: "r1", providerId: "p1", modelId: "m1", enabled: true }],
      },
    ],
    defaultGroupId: "g1",
    revision: 4,
  };
  const loaded = await loadMoaConfig({
    getConfig: async () => ({ config: stored, revision: 4 }),
    updateConfig: async () => {
      throw new Error("not called");
    },
  });
  assert.equal(loaded.ok, true);
  assert.equal(loaded.revision, 4);
  assert.equal(loaded.config.modelGroups[0].routes[0].modelId, "m1");

  const empty = normalizeMoaConfig({ config: null, revision: 0 });
  assert.deepEqual(empty.config.modelGroups, []);
  assert.equal(empty.config.defaultGroupId, null);
  assert.deepEqual(decisionModelOf(empty.config), { mode: "follow-primary" });
  assert.equal(empty.revision, 0);
});

test("load failure maps the structured error to its moa.errors key", async () => {
  const failed = await loadMoaConfig({
    getConfig: async () => {
      const error = new Error("host down");
      error.code = "MOA_RPC_FAILED";
      throw error;
    },
    updateConfig: async () => {
      throw new Error("not called");
    },
  });
  assert.deepEqual(failed, { ok: false, errorKey: "moa.errors.MOA_RPC_FAILED" });
});

test("editing groups and routes saves through updateConfig with the held revision", async () => {
  let config = emptyMoaConfig();
  let groupId;
  ({ config, groupId } = addModelGroup(config));
  assert.equal(groupId, "group-1");
  config = updateModelGroup(config, groupId, { name: "Team" });
  let routeId;
  ({ config, routeId } = addRoute(config, groupId));
  config = updateRoute(config, groupId, routeId, { providerId: "p1", modelId: "m1" });
  let referenceResult;
  ({ config } = addRoute(config, groupId));
  referenceResult = addRoute(emptyMoaConfig(), "missing");
  assert.equal(referenceResult.routeId, "");
  const group = config.modelGroups[0];
  assert.equal(group.routes.length, 2);
  assert.equal(group.routes[1].id, "route-2");
  config = updateRoute(config, groupId, "route-2", {
    providerId: "p2",
    modelId: "m2",
    thinkingLevel: "high",
  });
  config = setDefaultGroupId(config, groupId);
  assert.equal(isPrimaryRoute(config.modelGroups[0], "route-1"), true);
  assert.equal(isPrimaryRoute(config.modelGroups[0], "route-2"), false);

  const calls = [];
  const saved = await saveMoaConfig(
    {
      getConfig: async () => ({ config, revision: 2 }),
      updateConfig: async (next, revision) => {
        calls.push({ next, revision });
        return { config: { ...next, revision: revision + 1 }, revision: revision + 1 };
      },
    },
    config,
    2,
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].revision, 2);
  assert.equal(calls[0].next.modelGroups[0].name, "Team");
  assert.deepEqual(calls[0].next.modelGroups[0].routes[1], {
    id: "route-2",
    providerId: "p2",
    modelId: "m2",
    thinkingLevel: "high",
    enabled: true,
  });
  assert.equal(calls[0].next.defaultGroupId, groupId);
  assert.equal(saved.ok, true);
  assert.equal(saved.revision, 3);

  // Removing the default group clears the pointer so no dangling default saves.
  assert.equal(removeModelGroup(config, groupId).defaultGroupId, null);
  assert.equal(
    removeRoute(config, groupId, "route-2").modelGroups[0].routes.length,
    1,
  );
});

test("a stale revision returns CONFLICT with the reload hint and keeps the draft", async () => {
  const config = emptyMoaConfig();
  let sentRevision;
  const outcome = await saveMoaConfig(
    {
      getConfig: async () => ({ config: null, revision: 0 }),
      updateConfig: async (_config, revision) => {
        sentRevision = revision;
        const error = new Error("revision conflict");
        error.code = "CONFLICT";
        throw error;
      },
    },
    config,
    1,
  );
  assert.equal(sentRevision, 1);
  assert.deepEqual(outcome, {
    ok: false,
    errorKey: "settings.moa.saveConflict",
    conflict: true,
  });
});

test("VALIDATION_FAILED from host-core surfaces the validation error key", async () => {
  const config = { ...emptyMoaConfig(), modelGroups: [
    { id: "g", name: "G", routes: [{ id: "r", providerId: "p", modelId: "m" }] },
  ] };
  const outcome = await saveMoaConfig(
    {
      getConfig: async () => ({ config: null, revision: 0 }),
      updateConfig: async () => {
        const error = new Error("duplicate route id");
        error.code = "VALIDATION_FAILED";
        throw error;
      },
    },
    config,
    0,
  );
  assert.deepEqual(outcome, {
    ok: false,
    errorKey: "moa.errors.VALIDATION_FAILED",
    conflict: false,
  });
});

test("local validation catches empty groups, duplicate ids, missing models and incomplete explicit decision", () => {
  let config = emptyMoaConfig();
  let groupId;
  ({ config, groupId } = addModelGroup(config));
  // A group without routes (or with no enabled route) fails before the round trip.
  assert.equal(validateMoaConfig(config), "noRoutes");
  let routeId;
  ({ config, routeId } = addRoute(config, groupId));
  assert.equal(validateMoaConfig(config), "routeMissingModel");
  config = updateRoute(config, groupId, routeId, { providerId: "p", modelId: "m" });
  assert.equal(validateMoaConfig(config), null);

  // A duplicate id is refused by updateRoute, keeping both routes distinct.
  ({ config } = addRoute(config, groupId));
  config = updateRoute(config, groupId, "route-2", { id: "route-1", providerId: "p", modelId: "m2" });
  assert.deepEqual(config.modelGroups[0].routes.map((route) => route.id), ["route-1", "route-2"]);

  const duplicated = {
    ...config,
    modelGroups: [{
      ...config.modelGroups[0],
      routes: [
        { id: "r", providerId: "p", modelId: "m" },
        { id: "r", providerId: "p", modelId: "m2" },
      ],
    }],
  };
  assert.equal(validateMoaConfig(duplicated), "routeInvalidId");

  const allDisabled = {
    ...config,
    modelGroups: [{
      ...config.modelGroups[0],
      routes: [{ id: "r", providerId: "p", modelId: "m", enabled: false }],
    }],
  };
  assert.equal(validateMoaConfig(allDisabled), "noRoutes");

  const incompleteDecision = setDecisionModelMode(config, "explicit");
  assert.equal(validateMoaConfig(incompleteDecision), "decisionIncomplete");

  // Blank group names are filled from the id so the server's name rule holds.
  const blankName = updateModelGroup(config, groupId, { name: "   " });
  delete blankName.modelGroups[0].name;
  const restoredName = updateModelGroup(config, groupId, { name: "" });
  assert.equal(validateMoaConfig(restoredName), null);
});

test("decision model follows the group's primary by default and switches to explicit", () => {
  let config = emptyMoaConfig();
  let groupId;
  ({ config, groupId } = addModelGroup(config));
  let primaryRouteId;
  ({ config, routeId: primaryRouteId } = addRoute(config, groupId));
  config = updateRoute(config, groupId, primaryRouteId, {
    providerId: "p1",
    modelId: "primary",
  });
  ({ config } = addRoute(config, groupId));
  config = updateRoute(config, groupId, "route-2", { providerId: "p2", modelId: "reference" });
  config = setDefaultGroupId(config, groupId);

  // Absent decisionModel equals follow-primary and resolves to the first enabled route.
  assert.deepEqual(decisionModelOf(config), { mode: "follow-primary" });
  assert.equal(primaryRoute(config.modelGroups[0]).modelId, "primary");
  assert.deepEqual(effectiveDecisionModel(config), {
    id: "route-1",
    providerId: "p1",
    modelId: "primary",
    enabled: true,
  });

  // Disabling the primary promotes the next enabled route.
  const promoted = updateRoute(config, groupId, "route-1", { enabled: false });
  assert.equal(effectiveDecisionModel(promoted).modelId, "reference");

  // Explicit mode uses its own route, not the primary.
  const explicit = setDecisionModelRoute(config, {
    providerId: "p3",
    modelId: "judge",
    thinkingLevel: "low",
  });
  assert.deepEqual(effectiveDecisionModel(explicit), {
    id: "decision",
    providerId: "p3",
    modelId: "judge",
    thinkingLevel: "low",
  });
  // Switching back drops the explicit binding and follows the primary again.
  const followed = setDecisionModelMode(explicit, "follow-primary");
  assert.deepEqual(followed.decisionModel, { mode: "follow-primary" });
  assert.equal(effectiveDecisionModel(followed).modelId, "primary");
});

test("legacy strategyReference shows the migration notice only when relevant", () => {
  const empty = emptyMoaConfig();
  assert.equal(showLegacyMigrationNotice(empty, true), true);
  assert.equal(showLegacyMigrationNotice(empty, false), false);
  const migrated = {
    ...empty,
    legacyMigration: { from: "strategyReference", migratedAt: 1 },
    modelGroups: [{ id: "legacy", name: "Migrated", routes: [{ id: "r", providerId: "p", modelId: "m" }] }],
  };
  assert.equal(showLegacyMigrationNotice(migrated, false), true);
});
