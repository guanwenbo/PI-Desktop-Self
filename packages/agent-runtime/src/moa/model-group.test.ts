import { describe, expect, it } from "vitest";
import type { MoaConfig, MoaModelGroup } from "@pi-desktop/shared";
import {
  LEGACY_PRIMARY_ROUTE_ID,
  LEGACY_REFERENCE_ROUTE_ID,
  LEGACY_STRATEGY_GROUP_ID,
  LEGACY_STRATEGY_GROUP_NAME,
  resolveMoaConfig,
  resolveMoaDecisionModel,
  resolveMoaGroup,
  type MoaRouteCapabilityLookup,
} from "./model-group.js";

const primary = { providerId: "p-main", modelId: "m-main" };
const legacyRef = { providerId: "p-ref", modelId: "m-ref" };

const ladders: Record<string, readonly ("off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max")[]> = {
  "p-main/m-main": ["off", "low", "high"],
  "p-ref/m-ref": ["off", "low", "high"],
  "p-dec/m-dec": ["off", "medium", "high"],
  "p-no-reasoning/m-plain": ["off"],
};
const capabilityFor: MoaRouteCapabilityLookup = ({ providerId, modelId }) => {
  const levels = ladders[`${providerId}/${modelId}`];
  if (!levels) return undefined;
  return {
    supportsReasoning: levels.some((level) => level !== "off"),
    supportedThinkingLevels: levels,
  };
};

function group(overrides: Partial<MoaModelGroup> = {}): MoaModelGroup {
  return {
    id: "g1",
    name: "Group 1",
    routes: [
      { id: "r-primary", ...primary, thinkingLevel: "high" },
      { id: "r-ref", ...legacyRef, thinkingLevel: "medium" },
    ],
    ...overrides,
  };
}

describe("resolveMoaGroup", () => {
  it("uses the first enabled route as primary and the rest as references", () => {
    const result = resolveMoaGroup(group(), capabilityFor);
    expect(result).toEqual({
      ok: true,
      group: {
        id: "g1",
        name: "Group 1",
        primary: { id: "r-primary", ...primary, role: "primary", thinkingLevel: "high" },
        references: [
          // `medium` is not on ["off","low","high"]: it clamps up to `high`.
          { id: "r-ref", ...legacyRef, role: "reference", thinkingLevel: "high" },
        ],
      },
    });
  });

  it("skips disabled routes before picking the primary", () => {
    const result = resolveMoaGroup(
      group({
        routes: [
          { id: "off-1", providerId: "p1", modelId: "m1", enabled: false },
          { id: "first-on", ...primary, thinkingLevel: "low" },
          { id: "off-2", providerId: "p2", modelId: "m2", enabled: false },
          { id: "second-on", ...legacyRef, thinkingLevel: "off" },
        ],
      }),
      capabilityFor,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.group.primary.id).toBe("first-on");
    expect(result.group.primary.role).toBe("primary");
    expect(result.group.references.map((route) => route.id)).toEqual(["second-on"]);
  });

  it("treats absent enabled as enabled and absent thinkingLevel as off", () => {
    const result = resolveMoaGroup(
      group({
        routes: [
          { id: "r-primary", ...primary },
          { id: "r-ref", ...legacyRef },
        ],
      }),
      capabilityFor,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.group.primary.thinkingLevel).toBe("off");
    expect(result.group.references[0].thinkingLevel).toBe("off");
  });

  it("allows a primary-only group", () => {
    const result = resolveMoaGroup(group({ routes: [{ id: "solo", ...primary }] }), capabilityFor);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.group.primary.id).toBe("solo");
    expect(result.group.references).toEqual([]);
  });

  it("rejects duplicate route ids even when one duplicate is disabled", () => {
    const result = resolveMoaGroup(
      group({
        routes: [
          { id: "dup", ...primary },
          { id: "dup", ...legacyRef, enabled: false },
        ],
      }),
      capabilityFor,
    );
    expect(result).toEqual({ ok: false, error: "duplicate-route-id" });
  });

  it("rejects a group with no routes or only disabled routes", () => {
    expect(resolveMoaGroup(group({ routes: [] }), capabilityFor)).toEqual({
      ok: false,
      error: "no-enabled-route",
    });
    expect(
      resolveMoaGroup(
        group({ routes: [{ id: "a", ...primary, enabled: false }] }),
        capabilityFor,
      ),
    ).toEqual({ ok: false, error: "no-enabled-route" });
  });

  it("rejects a disabled group", () => {
    expect(resolveMoaGroup(group({ enabled: false }), capabilityFor)).toEqual({
      ok: false,
      error: "group-disabled",
    });
  });

  it("clamps thinking levels onto the model ladder", () => {
    const result = resolveMoaGroup(
      group({
        routes: [
          { id: "r-primary", ...primary, thinkingLevel: "max" },
          { id: "r-ref", ...legacyRef, thinkingLevel: "medium" },
          { id: "r-plain", providerId: "p-no-reasoning", modelId: "m-plain", thinkingLevel: "high" },
        ],
      }),
      capabilityFor,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // `max` is not on ["off","low","high"]: nearest supported below is `high`.
    expect(result.group.primary.thinkingLevel).toBe("high");
    // `medium` walks down to `low` only after no higher supported level exists.
    expect(result.group.references[0].thinkingLevel).toBe("high");
    // A model that cannot reason always runs `off`.
    expect(result.group.references[1].thinkingLevel).toBe("off");
  });

  it("keeps the canonical level when the capability lookup is absent or unknown", () => {
    const withoutLookup = resolveMoaGroup(
      group({ routes: [{ id: "r", ...primary, thinkingLevel: "xhigh" }] }),
    );
    expect(withoutLookup.ok).toBe(true);
    if (!withoutLookup.ok) return;
    expect(withoutLookup.group.primary.thinkingLevel).toBe("xhigh");

    const unknown = resolveMoaGroup(
      group({ routes: [{ id: "r", providerId: "unknown", modelId: "model", thinkingLevel: "max" }] }),
      capabilityFor,
    );
    expect(unknown.ok).toBe(true);
    if (!unknown.ok) return;
    expect(unknown.group.primary.thinkingLevel).toBe("max");
  });

  it("falls back to off for an invalid stored thinking level", () => {
    const result = resolveMoaGroup(
      group({
        routes: [
          { id: "r", ...primary, thinkingLevel: "bogus" as never },
        ],
      }),
      capabilityFor,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.group.primary.thinkingLevel).toBe("off");
  });

  it("does not mutate the input group", () => {
    const input = group();
    const snapshot = structuredClone(input);
    resolveMoaGroup(input, capabilityFor);
    expect(input).toEqual(snapshot);
  });
});

describe("resolveMoaDecisionModel", () => {
  function resolvedGroup() {
    const result = resolveMoaGroup(group(), capabilityFor);
    if (!result.ok) throw new Error("expected resolvable group");
    return result.group;
  }

  it("follows the primary model when the decision model is absent", () => {
    expect(resolveMoaDecisionModel(undefined, resolvedGroup(), capabilityFor)).toEqual({
      ok: true,
      decision: {
        mode: "follow-primary",
        providerId: primary.providerId,
        modelId: primary.modelId,
        thinkingLevel: "high",
      },
    });
  });

  it("follows the primary model for mode follow-primary", () => {
    expect(
      resolveMoaDecisionModel({ mode: "follow-primary" }, resolvedGroup(), capabilityFor),
    ).toEqual({
      ok: true,
      decision: {
        mode: "follow-primary",
        providerId: primary.providerId,
        modelId: primary.modelId,
        thinkingLevel: "high",
      },
    });
  });

  it("resolves and clamps an explicit decision model", () => {
    expect(
      resolveMoaDecisionModel(
        { mode: "explicit", providerId: "p-dec", modelId: "m-dec", thinkingLevel: "max" },
        resolvedGroup(),
        capabilityFor,
      ),
    ).toEqual({
      ok: true,
      decision: {
        mode: "explicit",
        providerId: "p-dec",
        modelId: "m-dec",
        thinkingLevel: "high",
      },
    });
  });

  it("defaults an explicit decision model without a thinking level to off", () => {
    expect(
      resolveMoaDecisionModel(
        { mode: "explicit", providerId: "p-dec", modelId: "m-dec" },
        resolvedGroup(),
        capabilityFor,
      ),
    ).toEqual({
      ok: true,
      decision: {
        mode: "explicit",
        providerId: "p-dec",
        modelId: "m-dec",
        thinkingLevel: "off",
      },
    });
  });

  it("rejects an incomplete explicit binding", () => {
    for (const decisionModel of [
      { mode: "explicit" as const },
      { mode: "explicit" as const, providerId: "p-dec" },
      { mode: "explicit" as const, modelId: "m-dec" },
      { mode: "explicit" as const, providerId: "  ", modelId: "m-dec" },
      { mode: "explicit" as const, providerId: "p-dec", modelId: "" },
    ]) {
      expect(resolveMoaDecisionModel(decisionModel, resolvedGroup(), capabilityFor)).toEqual({
        ok: false,
        error: "incomplete-explicit-binding",
      });
    }
  });

  it("rejects an unknown decision mode", () => {
    expect(
      resolveMoaDecisionModel(
        { mode: "bogus" as never },
        resolvedGroup(),
        capabilityFor,
      ),
    ).toEqual({ ok: false, error: "invalid-decision-mode" });
  });
});

describe("resolveMoaConfig", () => {
  it("returns configured modelGroups unchanged and ignores a leftover strategyReference", () => {
    const configured: MoaConfig = {
      modelGroups: [group()],
      defaultGroupId: "g1",
      revision: 7,
    };
    const result = resolveMoaConfig(
      { moa: configured, strategyReference: { ...legacyRef, thinkingLevel: "high" } },
      primary,
    );
    expect(result).toBe(configured);
    expect(result?.modelGroups).toHaveLength(1);
    expect(result?.modelGroups[0].id).toBe("g1");
    expect(result?.legacyMigration).toBeUndefined();
  });

  it("migrates a legacy strategyReference into a single model group", () => {
    const result = resolveMoaConfig(
      { strategyReference: { ...legacyRef, thinkingLevel: "high" } },
      primary,
    );
    expect(result).toEqual({
      modelGroups: [
        {
          id: LEGACY_STRATEGY_GROUP_ID,
          name: LEGACY_STRATEGY_GROUP_NAME,
          routes: [
            {
              id: LEGACY_PRIMARY_ROUTE_ID,
              providerId: primary.providerId,
              modelId: primary.modelId,
            },
            {
              id: LEGACY_REFERENCE_ROUTE_ID,
              providerId: legacyRef.providerId,
              modelId: legacyRef.modelId,
              thinkingLevel: "high",
            },
          ],
        },
      ],
      defaultGroupId: LEGACY_STRATEGY_GROUP_ID,
      decisionModel: { mode: "follow-primary" },
      revision: 0,
    });
    expect(result?.legacyMigration).toBeUndefined();
  });

  it("defaults a missing legacy thinkingLevel to off", () => {
    const result = resolveMoaConfig({ strategyReference: { ...legacyRef } }, primary);
    const reference = result?.modelGroups[0].routes[1];
    expect(reference?.thinkingLevel).toBe("off");
  });

  it("resolves the migrated group with the primary as aggregator and legacy ref as reference", () => {
    const config = resolveMoaConfig(
      { strategyReference: { ...legacyRef, thinkingLevel: "high" } },
      primary,
    );
    expect(config).not.toBeNull();
    const resolution = resolveMoaGroup(config!.modelGroups[0], capabilityFor);
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) return;
    expect(resolution.group.primary.role).toBe("primary");
    expect(resolution.group.primary.modelId).toBe(primary.modelId);
    expect(resolution.group.references).toHaveLength(1);
    expect(resolution.group.references[0]).toMatchObject({
      role: "reference",
      providerId: legacyRef.providerId,
      modelId: legacyRef.modelId,
      thinkingLevel: "high",
    });
    expect(
      resolveMoaDecisionModel(config!.decisionModel, resolution.group, capabilityFor),
    ).toMatchObject({ ok: true, decision: { mode: "follow-primary", modelId: primary.modelId } });
  });

  it("is idempotent when the resolved config is fed back in", () => {
    const settings = { strategyReference: { ...legacyRef, thinkingLevel: "high" as const } };
    const first = resolveMoaConfig(settings, primary);
    expect(first).not.toBeNull();
    const second = resolveMoaConfig({ moa: first, strategyReference: settings.strategyReference }, primary);
    expect(second).toEqual(first);
    expect(second?.modelGroups).toHaveLength(1);
  });

  it("returns null when there are no modelGroups and no strategyReference", () => {
    expect(resolveMoaConfig({}, primary)).toBeNull();
    expect(resolveMoaConfig({ moa: null, strategyReference: null }, primary)).toBeNull();
    expect(
      resolveMoaConfig({ moa: { modelGroups: [], revision: 2 } }, primary),
    ).toBeNull();
  });

  it("returns null for a blank legacy strategyReference without throwing", () => {
    for (const strategyReference of [
      { providerId: "", modelId: "m-ref" },
      { providerId: "p-ref", modelId: "" },
      { providerId: "p-ref", modelId: null },
      { providerId: null, modelId: "m-ref" },
      { providerId: "   ", modelId: "m-ref" },
    ]) {
      expect(
        resolveMoaConfig({ strategyReference: strategyReference as never }, primary),
      ).toBeNull();
    }
  });

  it("falls back to the settings default model when no session primary is passed", () => {
    const result = resolveMoaConfig(
      {
        strategyReference: { ...legacyRef, thinkingLevel: "high" },
        defaultProviderId: primary.providerId,
        defaultModelId: primary.modelId,
      },
    );
    expect(result?.modelGroups[0].routes[0]).toMatchObject({
      providerId: primary.providerId,
      modelId: primary.modelId,
    });
  });

  it("returns null when the session primary model is unknown", () => {
    expect(
      resolveMoaConfig({ strategyReference: { ...legacyRef, thinkingLevel: "high" } }),
    ).toBeNull();
    expect(
      resolveMoaConfig(
        { strategyReference: { ...legacyRef, thinkingLevel: "high" } },
        { providerId: "", modelId: "" },
      ),
    ).toBeNull();
  });

  it("preserves existing settings.moa fields while migrating", () => {
    const existing: MoaConfig = {
      modelGroups: [],
      decisionModel: { mode: "explicit", providerId: "p-dec", modelId: "m-dec" },
      thresholds: { executionScoreThreshold: 0.6 },
      verifier: { interval: 5 },
      referenceLimits: { totalTimeoutMs: 120000 },
      revision: 4,
    };
    const result = resolveMoaConfig(
      { moa: existing, strategyReference: { ...legacyRef, thinkingLevel: "low" } },
      primary,
    );
    expect(result?.decisionModel).toEqual(existing.decisionModel);
    expect(result?.thresholds).toEqual({ executionScoreThreshold: 0.6 });
    expect(result?.verifier).toEqual({ interval: 5 });
    expect(result?.referenceLimits).toEqual({ totalTimeoutMs: 120000 });
    expect(result?.revision).toBe(4);
    expect(result?.defaultGroupId).toBe(LEGACY_STRATEGY_GROUP_ID);
  });

  it("does not mutate its inputs", () => {
    const settings = {
      strategyReference: { ...legacyRef, thinkingLevel: "high" as const },
    };
    const snapshot = structuredClone(settings);
    const primarySnapshot = { ...primary };
    resolveMoaConfig(settings, primary);
    expect(settings).toEqual(snapshot);
    expect(primary).toEqual(primarySnapshot);
  });
});
