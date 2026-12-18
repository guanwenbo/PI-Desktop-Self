/**
 * Model-group resolution for MoA (REQ-20261217-pi-moa-mode, design 6.4 / T-08).
 *
 * Pure functions only: no I/O, no clock, no global state. Shared by Electron
 * main (`session-launch.ts`), host-runtime (`launch-resolver.ts`) and the
 * runtime so all three derive the same primary / reference / decision routes.
 *
 * Rules (design 6.4):
 * - A group's `routes` are filtered by `enabled` (absent means enabled); the
 *   first remaining route is the primary (aggregator), the rest are references.
 * - Route ids must be unique inside their group.
 * - Each route's `thinkingLevel` (absent means `off`) is clamped onto the
 *   model's supported thinking ladder (ADR 0350 nearest-supported rule).
 * - The decision model defaults to `follow-primary`; `explicit` requires both
 *   `providerId` and `modelId`.
 * - `resolveMoaConfig` migrates a legacy `strategyReference` into a single
 *   model group when no `modelGroups` are configured. The migration is pure
 *   and idempotent; it never overwrites configured model groups and never
 *   writes a `legacyMigration` marker (host-core `moa_config_update` stamps
 *   the marker when the migrated group is persisted for the first time).
 */
import {
  canonicalThinkingLevel,
  parseThinkingLevel,
  type MoaConfig,
  type MoaDecisionModel,
  type MoaDecisionModelMode,
  type MoaModelGroup,
  type MoaRoute,
  type MoaRouteRole,
  type ThinkingLevel,
} from "@pi-desktop/shared";
import { clampThinkingLevel, type ThinkingCapabilitySet } from "../thinking-level.js";

/** Id of the group synthesized from the legacy `strategyReference` setting. */
export const LEGACY_STRATEGY_GROUP_ID = "legacy-strategy-reference";
/** Display name of the migrated legacy group (design 6.4). */
export const LEGACY_STRATEGY_GROUP_NAME = "Migrated strategy profile";
/** Route id of the session primary model inside the migrated group. */
export const LEGACY_PRIMARY_ROUTE_ID = "primary";
/** Route id of the legacy strategy reference inside the migrated group. */
export const LEGACY_REFERENCE_ROUTE_ID = "reference";

/** One enabled route with its derived role and clamped thinking level. */
export type MoaResolvedRoute = {
  id: string;
  providerId: string;
  modelId: string;
  role: MoaRouteRole;
  thinkingLevel: ThinkingLevel;
};

/** A resolved, usable model group: one primary plus zero or more references. */
export type MoaResolvedGroup = {
  id: string;
  name: string;
  primary: MoaResolvedRoute;
  references: MoaResolvedRoute[];
};

export type MoaGroupResolutionError =
  | "group-disabled"
  | "duplicate-route-id"
  | "no-enabled-route";

export type MoaGroupResolution =
  | { ok: true; group: MoaResolvedGroup }
  | { ok: false; error: MoaGroupResolutionError };

/**
 * Resolve a model's thinking capability set. Pure lookup supplied by the
 * caller; `undefined` means the ladder is unknown and the requested canonical
 * level is kept as-is.
 */
export type MoaRouteCapabilityLookup = (route: {
  providerId: string;
  modelId: string;
}) => ThinkingCapabilitySet | undefined;

function clampRouteThinking(
  route: Pick<MoaRoute, "providerId" | "modelId" | "thinkingLevel">,
  capabilityFor?: MoaRouteCapabilityLookup,
): ThinkingLevel {
  const requested = parseThinkingLevel(route.thinkingLevel);
  const capabilities = capabilityFor?.({
    providerId: route.providerId,
    modelId: route.modelId,
  });
  if (!capabilities) return requested;
  return canonicalThinkingLevel(clampThinkingLevel(capabilities, requested));
}

/**
 * Resolve a stored model group into its effective primary/reference routes.
 *
 * Returns `ok: false` for a disabled group, a group with duplicate route ids
 * (checked across all routes, enabled or not), or a group with no enabled
 * route. Never throws and never mutates the input.
 */
export function resolveMoaGroup(
  group: MoaModelGroup,
  capabilityFor?: MoaRouteCapabilityLookup,
): MoaGroupResolution {
  if (group.enabled === false) return { ok: false, error: "group-disabled" };
  const routes = Array.isArray(group.routes) ? group.routes : [];
  const seenIds = new Set<string>();
  for (const route of routes) {
    if (seenIds.has(route.id)) return { ok: false, error: "duplicate-route-id" };
    seenIds.add(route.id);
  }
  const enabledRoutes = routes.filter((route) => route.enabled !== false);
  const [primaryRoute, ...referenceRoutes] = enabledRoutes;
  if (!primaryRoute) return { ok: false, error: "no-enabled-route" };
  const resolved = (route: MoaRoute, role: MoaRouteRole): MoaResolvedRoute => ({
    id: route.id,
    providerId: route.providerId,
    modelId: route.modelId,
    role,
    thinkingLevel: clampRouteThinking(route, capabilityFor),
  });
  return {
    ok: true,
    group: {
      id: group.id,
      name: group.name,
      primary: resolved(primaryRoute, "primary"),
      references: referenceRoutes.map((route) => resolved(route, "reference")),
    },
  };
}

/** Effective decision model call target; always fully bound. */
export type MoaResolvedDecisionModel = {
  mode: MoaDecisionModelMode;
  providerId: string;
  modelId: string;
  thinkingLevel: ThinkingLevel;
};

export type MoaDecisionResolutionError =
  | "invalid-decision-mode"
  | "incomplete-explicit-binding";

export type MoaDecisionResolution =
  | { ok: true; decision: MoaResolvedDecisionModel }
  | { ok: false; error: MoaDecisionResolutionError };

/**
 * Resolve the decision model for a resolved group.
 *
 * Absent (or `mode: "follow-primary"`) follows the group's primary route,
 * including its clamped thinking level — the runtime still issues an
 * independent decision call against that model. `explicit` requires both
 * `providerId` and `modelId`; its thinking level is clamped like any route.
 */
export function resolveMoaDecisionModel(
  decisionModel: MoaDecisionModel | null | undefined,
  group: MoaResolvedGroup,
  capabilityFor?: MoaRouteCapabilityLookup,
): MoaDecisionResolution {
  const followPrimary = (): MoaDecisionResolution => ({
    ok: true,
    decision: {
      mode: "follow-primary",
      providerId: group.primary.providerId,
      modelId: group.primary.modelId,
      thinkingLevel: group.primary.thinkingLevel,
    },
  });
  if (!decisionModel || decisionModel.mode == null || decisionModel.mode === "follow-primary") {
    return followPrimary();
  }
  if (decisionModel.mode !== "explicit") {
    return { ok: false, error: "invalid-decision-mode" };
  }
  const providerId =
    typeof decisionModel.providerId === "string" ? decisionModel.providerId.trim() : "";
  const modelId = typeof decisionModel.modelId === "string" ? decisionModel.modelId.trim() : "";
  if (!providerId || !modelId) return { ok: false, error: "incomplete-explicit-binding" };
  return {
    ok: true,
    decision: {
      mode: "explicit",
      providerId,
      modelId,
      thinkingLevel: clampRouteThinking(
        { providerId, modelId, thinkingLevel: decisionModel.thinkingLevel },
        capabilityFor,
      ),
    },
  };
}

/** Legacy `strategyReference` shape as read from settings (migration input only). */
export type MoaLegacyStrategyReference = {
  providerId?: string | null;
  modelId?: string | null;
  thinkingLevel?: ThinkingLevel | null;
};

/** Minimal settings view needed to resolve the MoA config. */
export type MoaSettingsSource = {
  moa?: MoaConfig | null;
  strategyReference?: MoaLegacyStrategyReference | null;
  /** Fallback primary model when the caller does not pass the session primary explicitly. */
  defaultProviderId?: string | null;
  defaultModelId?: string | null;
};

/** The session's primary (aggregator) model, used as the migrated group's primary. */
export type MoaPrimaryModelRef = {
  providerId: string;
  modelId: string;
};

/**
 * Resolve the effective MoA config from settings and the session primary model.
 *
 * - Configured `modelGroups` (non-empty) win unchanged: no migration, no
 *   overwrite, no `legacyMigration` marker.
 * - Otherwise a valid legacy `strategyReference` (non-empty `providerId` and
 *   `modelId`) is migrated into `legacy-strategy-reference`: primary = the
 *   session primary model, reference = the legacy `strategyReference` (with
 *   its `thinkingLevel`, absent means `off`), decision = `follow-primary`,
 *   `defaultGroupId` points at the migrated group. Any other existing
 *   `settings.moa` fields (thresholds, verifier, referenceLimits, revision,
 *   an explicit decision model) are preserved.
 * - Neither present (or the legacy entry is blank) returns `null`: MoA is not
 *   enabled and the strategy session runs as a plain Agent.
 *
 * Pure and idempotent: feeding the returned config back as `settings.moa`
 * returns an equivalent config without building a second group.
 */
export function resolveMoaConfig(
  settings: MoaSettingsSource,
  primaryModel?: MoaPrimaryModelRef | null,
): MoaConfig | null {
  const existing = settings.moa ?? null;
  if (existing && Array.isArray(existing.modelGroups) && existing.modelGroups.length > 0) {
    return existing;
  }

  const legacy = settings.strategyReference ?? null;
  const legacyProviderId =
    typeof legacy?.providerId === "string" ? legacy.providerId.trim() : "";
  const legacyModelId = typeof legacy?.modelId === "string" ? legacy.modelId.trim() : "";
  if (!legacyProviderId || !legacyModelId) return null;

  const primaryProviderRaw = primaryModel?.providerId ?? settings.defaultProviderId;
  const primaryModelRaw = primaryModel?.modelId ?? settings.defaultModelId;
  const primaryProviderId =
    typeof primaryProviderRaw === "string" ? primaryProviderRaw.trim() : "";
  const primaryModelId = typeof primaryModelRaw === "string" ? primaryModelRaw.trim() : "";
  if (!primaryProviderId || !primaryModelId) return null;

  const migratedGroup: MoaModelGroup = {
    id: LEGACY_STRATEGY_GROUP_ID,
    name: LEGACY_STRATEGY_GROUP_NAME,
    routes: [
      {
        id: LEGACY_PRIMARY_ROUTE_ID,
        providerId: primaryProviderId,
        modelId: primaryModelId,
      },
      {
        id: LEGACY_REFERENCE_ROUTE_ID,
        providerId: legacyProviderId,
        modelId: legacyModelId,
        thinkingLevel: parseThinkingLevel(legacy?.thinkingLevel),
      },
    ],
  };

  const base = existing ?? undefined;
  return {
    ...(base ?? {}),
    modelGroups: [migratedGroup],
    defaultGroupId: LEGACY_STRATEGY_GROUP_ID,
    // Design 6.4: an absent decision model defaults to `{ mode: "follow-primary" }`.
    // Written as a literal (typed by MoaConfig) so a stale built
    // `@pi-desktop/shared` dist cannot blank out the shared constant.
    decisionModel: base?.decisionModel ?? { mode: "follow-primary" },
    revision: typeof base?.revision === "number" ? base.revision : 0,
  };
}
