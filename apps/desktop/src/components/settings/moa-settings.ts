/**
 * Pure MoA settings logic for the Model configuration page
 * (REQ-20261217-pi-moa-mode, design 6.1 / 6.3 / 6.4, T-23).
 *
 * Every edit is an immutable transform over `MoaConfig` so the page, the save
 * path and the tests share one rule set: the first enabled route of a group is
 * its primary model, a decision model left at `follow-primary` resolves to that
 * route, and the persisted `revision` is only ever changed by the host.
 */
import type {
  MoaConfig,
  MoaConfigGetResult,
  MoaConfigUpdateResult,
  MoaDecisionModel,
  MoaModelGroup,
  MoaRoute,
  MoaThresholds,
} from "@pi-desktop/shared";

const FOLLOW_PRIMARY: MoaDecisionModel = { mode: "follow-primary" };

/** A config with no groups: the shape a fresh install starts from. */
export function emptyMoaConfig(): MoaConfig {
  return {
    modelGroups: [],
    defaultGroupId: null,
    decisionModel: { ...FOLLOW_PRIMARY },
    revision: 0,
  };
}

/**
 * Normalize what `moa.getConfig()` returned. A stored `null` becomes an empty
 * editable config; the returned `revision` is the lock the next save carries.
 */
export function normalizeMoaConfig(result: MoaConfigGetResult): {
  config: MoaConfig;
  revision: number;
} {
  const revision =
    typeof result.revision === "number" &&
    Number.isSafeInteger(result.revision) &&
    result.revision >= 0
      ? result.revision
      : 0;
  const stored = result.config;
  const config: MoaConfig = stored
    ? {
        ...emptyMoaConfig(),
        ...stored,
        modelGroups: Array.isArray(stored.modelGroups)
          ? stored.modelGroups.map((group) => ({
              ...group,
              routes: Array.isArray(group.routes) ? group.routes : [],
            }))
          : [],
        revision,
      }
    : emptyMoaConfig();
  return { config, revision };
}

export function enabledRoutes(group: MoaModelGroup): MoaRoute[] {
  return group.routes.filter((route) => route.enabled !== false);
}

/** The group's primary (aggregator) model: its first enabled route. */
export function primaryRoute(group: MoaModelGroup | null | undefined): MoaRoute | undefined {
  return group ? enabledRoutes(group)[0] : undefined;
}

export function isPrimaryRoute(group: MoaModelGroup, routeId: string): boolean {
  return primaryRoute(group)?.id === routeId;
}

function nextId(existing: readonly string[], prefix: string): string {
  const used = new Set(existing);
  for (let index = 1; ; index += 1) {
    const candidate = `${prefix}-${index}`;
    if (!used.has(candidate)) return candidate;
  }
}

function patchGroup(
  config: MoaConfig,
  groupId: string,
  update: (group: MoaModelGroup) => MoaModelGroup,
): MoaConfig {
  return {
    ...config,
    modelGroups: config.modelGroups.map((group) =>
      group.id === groupId ? update(group) : group,
    ),
  };
}

/** Append a new, enabled group with a generated id and placeholder name. */
export function addModelGroup(config: MoaConfig): { config: MoaConfig; groupId: string } {
  const id = nextId(config.modelGroups.map((group) => group.id), "group");
  const group: MoaModelGroup = {
    id,
    name: id,
    routes: [],
    enabled: true,
  };
  return { config: { ...config, modelGroups: [...config.modelGroups, group] }, groupId: id };
}

/** Delete a group; a default that pointed at it falls back to none. */
export function removeModelGroup(config: MoaConfig, groupId: string): MoaConfig {
  return {
    ...config,
    modelGroups: config.modelGroups.filter((group) => group.id !== groupId),
    ...(config.defaultGroupId === groupId ? { defaultGroupId: null } : {}),
  };
}

export function updateModelGroup(
  config: MoaConfig,
  groupId: string,
  patch: Partial<Pick<MoaModelGroup, "name" | "description" | "enabled">>,
): MoaConfig {
  return patchGroup(config, groupId, (group) => ({ ...group, ...patch }));
}

/** Default route prefill (providerId + modelId + optional thinking level). */
export type MoaRouteDefaults = {
  providerId: string;
  modelId: string;
  thinkingLevel?: MoaRoute["thinkingLevel"];
};

/** Append a route to a group, with an id unique inside that group. */
export function addRoute(
  config: MoaConfig,
  groupId: string,
  defaults?: MoaRouteDefaults,
): { config: MoaConfig; routeId: string } {
  const group = config.modelGroups.find((item) => item.id === groupId);
  if (!group) return { config, routeId: "" };
  const id = nextId(group.routes.map((route) => route.id), "route");
  const route: MoaRoute = {
    id,
    providerId: defaults?.providerId ?? "",
    modelId: defaults?.modelId ?? "",
    ...(defaults?.thinkingLevel ? { thinkingLevel: defaults.thinkingLevel } : {}),
    enabled: true,
  };
  return {
    config: patchGroup(config, groupId, (current) => ({
      ...current,
      routes: [...current.routes, route],
    })),
    routeId: id,
  };
}

/**
 * Patch one route. Renaming the id is rejected when the new id is empty or
 * already taken by another route in the same group; the caller keeps its old
 * id and the local validation reports the duplicate.
 */
export function updateRoute(
  config: MoaConfig,
  groupId: string,
  routeId: string,
  patch: Partial<Omit<MoaRoute, "id">> & { id?: string },
): MoaConfig {
  return patchGroup(config, groupId, (group) => ({
    ...group,
    routes: group.routes.map((route) => {
      if (route.id !== routeId) return route;
      const nextIdValue = patch.id;
      const keepsId =
        nextIdValue === undefined ||
        nextIdValue === route.id ||
        (!group.routes.some((other) => other.id === nextIdValue) && nextIdValue !== "");
      return { ...route, ...patch, id: keepsId ? nextIdValue ?? route.id : route.id };
    }),
  }));
}

export function removeRoute(config: MoaConfig, groupId: string, routeId: string): MoaConfig {
  return patchGroup(config, groupId, (group) => ({
    ...group,
    routes: group.routes.filter((route) => route.id !== routeId),
  }));
}

/** Pick the global default group (`null` means none). */
export function setDefaultGroupId(config: MoaConfig, groupId: string | null): MoaConfig {
  if (groupId !== null && !config.modelGroups.some((group) => group.id === groupId)) {
    return config;
  }
  return { ...config, defaultGroupId: groupId };
}

export function decisionModelOf(config: MoaConfig): MoaDecisionModel {
  return config.decisionModel ?? { ...FOLLOW_PRIMARY };
}

/**
 * The route the decision model actually calls: the explicit route when set,
 * otherwise the primary route of the selected group (`groupId` or the global
 * default). `undefined` when it follows a primary that does not exist yet.
 */
export function effectiveDecisionModel(
  config: MoaConfig,
  groupId?: string | null,
): MoaRoute | undefined {
  const decision = decisionModelOf(config);
  if (decision.mode === "explicit") {
    if (!decision.providerId || !decision.modelId) return undefined;
    return {
      id: "decision",
      providerId: decision.providerId,
      modelId: decision.modelId,
      ...(decision.thinkingLevel ? { thinkingLevel: decision.thinkingLevel } : {}),
    };
  }
  const selectedGroupId = groupId !== undefined ? groupId : config.defaultGroupId ?? null;
  const group =
    config.modelGroups.find((item) => item.id === selectedGroupId) ??
    config.modelGroups.find((item) => item.enabled !== false) ??
    null;
  return primaryRoute(group);
}

export function setDecisionModelMode(
  config: MoaConfig,
  mode: MoaDecisionModel["mode"],
): MoaConfig {
  if (mode === "follow-primary") {
    return { ...config, decisionModel: { ...FOLLOW_PRIMARY } };
  }
  const current = decisionModelOf(config);
  return {
    ...config,
    decisionModel: {
      mode: "explicit",
      providerId: current.providerId ?? "",
      modelId: current.modelId ?? "",
      ...(current.thinkingLevel ? { thinkingLevel: current.thinkingLevel } : {}),
    },
  };
}

export function setDecisionModelRoute(
  config: MoaConfig,
  patch: Pick<MoaDecisionModel, "providerId" | "modelId" | "thinkingLevel">,
): MoaConfig {
  return {
    ...config,
    decisionModel: {
      mode: "explicit",
      providerId: patch.providerId ?? "",
      modelId: patch.modelId ?? "",
      ...(patch.thinkingLevel ? { thinkingLevel: patch.thinkingLevel } : {}),
    },
  };
}

export type MoaThresholdKey = "executionScoreThreshold" | "proposalScoreThreshold";

/** Custom scoring guidance cap, matching host-core and the sidecar boundary. */
export const MOA_SCORING_GUIDANCE_MAX_LENGTH = 4000;

/** Set or clear one candidate threshold; an empty thresholds object is dropped. */
export function setMoaThreshold(
  config: MoaConfig,
  key: MoaThresholdKey,
  value: number | undefined,
): MoaConfig {
  const next: MoaThresholds = { ...(config.thresholds ?? {}) };
  if (value === undefined) delete next[key];
  else next[key] = value;
  if (
    next.executionScoreThreshold === undefined &&
    next.proposalScoreThreshold === undefined &&
    next.persistReferenceProposals === undefined
  ) {
    const { thresholds: _removed, ...rest } = config;
    return rest;
  }
  return { ...config, thresholds: next };
}

/** Store the raw textarea value; blank clears it and trimming happens on save. */
export function setScoringGuidance(config: MoaConfig, value: string): MoaConfig {
  if (value === "") {
    const { scoringGuidance: _removed, ...rest } = config;
    return rest;
  }
  return { ...config, scoringGuidance: value };
}

export type MoaValidationIssue =
  | "routeInvalidId"
  | "routeMissingModel"
  | "noRoutes"
  | "decisionIncomplete"
  | "thresholdOutOfRange"
  | "scoringGuidanceTooLong";

/** i18n key for a local validation issue. */
export function moaValidationErrorKey(issue: MoaValidationIssue): string {
  return `settings.moa.${issue}`;
}

/**
 * Local checks mirroring host-core `validate_moa_config`, so an invalid edit
 * is reported before the round trip. Group names fall back to the group id in
 * {@link prepareMoaConfigForSave}, matching the server's non-empty name rule.
 */
export function validateMoaConfig(config: MoaConfig): MoaValidationIssue | null {
  for (const group of config.modelGroups) {
    if (group.routes.length === 0 || enabledRoutes(group).length === 0) return "noRoutes";
    const ids = new Set<string>();
    for (const route of group.routes) {
      const id = route.id.trim();
      if (id === "" || ids.has(id)) return "routeInvalidId";
      ids.add(id);
      if (!route.providerId.trim() || !route.modelId.trim()) return "routeMissingModel";
    }
  }
  const decision = decisionModelOf(config);
  if (
    decision.mode === "explicit" &&
    (!decision.providerId?.trim() || !decision.modelId?.trim())
  ) {
    return "decisionIncomplete";
  }
  for (const key of ["executionScoreThreshold", "proposalScoreThreshold"] as const) {
    const value = config.thresholds?.[key];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
      return "thresholdOutOfRange";
    }
  }
  const guidance = config.scoringGuidance?.trim();
  // Code points, matching host-core's `chars().count()` and the sidecar.
  if (guidance && Array.from(guidance).length > MOA_SCORING_GUIDANCE_MAX_LENGTH) {
    return "scoringGuidanceTooLong";
  }
  return null;
}

/** Shape sent to `moa.updateConfig`: blank group names fall back to the id and
 * scoring guidance is trimmed (blank removes the field). */
export function prepareMoaConfigForSave(config: MoaConfig): MoaConfig {
  const prepared: MoaConfig = {
    ...config,
    modelGroups: config.modelGroups.map((group) => ({
      ...group,
      name: group.name.trim() || group.id,
    })),
  };
  const guidance = prepared.scoringGuidance?.trim();
  if (guidance) prepared.scoringGuidance = guidance;
  else delete prepared.scoringGuidance;
  return prepared;
}


type MoaConfigClient = {
  getConfig: () => Promise<MoaConfigGetResult>;
  updateConfig: (config: MoaConfig, revision: number) => Promise<MoaConfigUpdateResult>;
};

type CodedError = { code?: unknown; errorCode?: unknown; data?: unknown };

function errorCodeOf(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const raw = error as CodedError;
  if (typeof raw.code === "string") return raw.code;
  if (typeof raw.errorCode === "string") return raw.errorCode;
  if (raw.data && typeof raw.data === "object") {
    const nested = (raw.data as { errorCode?: unknown }).errorCode;
    if (typeof nested === "string") return nested;
  }
  return undefined;
}

const KNOWN_ERROR_CODES = new Set([
  "VALIDATION_FAILED",
  "CONFLICT",
  "PARTIAL_FAILURE",
  "PERSIST_FAILED",
  "DB_ERROR",
  "MOA_RPC_FAILED",
  "SESSION_NOT_FOUND",
  "GROUP_NOT_FOUND",
  "GROUP_DISABLED",
  "NOT_FOUND",
  "REVISION_CONFLICT",
  "REVISION_NOT_FOUND",
  "HASH_MISMATCH",
  "ALREADY_ACTIVE",
  "INVALID_CONTENT",
]);

/** Map a structured MoA failure to the `moa.errors.*` key the page renders. */
export function moaErrorKey(error: unknown, fallback: string): string {
  const code = errorCodeOf(error);
  if (code && KNOWN_ERROR_CODES.has(code)) return `moa.errors.${code}`;
  return fallback;
}

export type MoaLoadOutcome =
  | { ok: true; config: MoaConfig; revision: number }
  | { ok: false; errorKey: string };

export async function loadMoaConfig(client: MoaConfigClient): Promise<MoaLoadOutcome> {
  try {
    const result = await client.getConfig();
    const normalized = normalizeMoaConfig(result);
    return { ok: true, ...normalized };
  } catch (error) {
    return { ok: false, errorKey: moaErrorKey(error, "moa.errors.MOA_RPC_FAILED") };
  }
}

export type MoaSaveOutcome =
  | { ok: true; config: MoaConfig; revision: number }
  | { ok: false; errorKey: string; conflict: boolean };

/**
 * Save the edited config with the revision the page loaded. A stale revision
 * comes back as `CONFLICT` and must surface the reload hint, never overwrite.
 */
export async function saveMoaConfig(
  client: MoaConfigClient,
  config: MoaConfig,
  revision: number,
): Promise<MoaSaveOutcome> {
  const issue = validateMoaConfig(config);
  if (issue) return { ok: false, errorKey: moaValidationErrorKey(issue), conflict: false };
  try {
    const result = await client.updateConfig(prepareMoaConfigForSave(config), revision);
    const normalized = normalizeMoaConfig(result);
    return { ok: true, ...normalized };
  } catch (error) {
    const code = errorCodeOf(error);
    if (code === "CONFLICT") {
      return { ok: false, errorKey: "settings.moa.saveConflict", conflict: true };
    }
    if (code === "VALIDATION_FAILED") {
      return { ok: false, errorKey: "moa.errors.VALIDATION_FAILED", conflict: false };
    }
    return {
      ok: false,
      errorKey: moaErrorKey(error, "settings.moa.saveFailed"),
      conflict: false,
    };
  }
}

/**
 * Whether the page should show the legacy `strategyReference` migration
 * notice: either the migration was already persisted, or a legacy reference is
 * present while no model group exists yet (migration is pending).
 */
export function showLegacyMigrationNotice(
  config: MoaConfig,
  hasLegacyStrategyReference: boolean,
): boolean {
  if (config.legacyMigration?.from === "strategyReference") return true;
  return hasLegacyStrategyReference && config.modelGroups.length === 0;
}
