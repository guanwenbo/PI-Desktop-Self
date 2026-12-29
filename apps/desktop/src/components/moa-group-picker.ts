/**
 * Pure logic for the per-session MoA model-group picker
 * (REQ-20261217-pi-moa-mode, design 6.1 / 6.3, T-24).
 *
 * The picker lists the model groups from `moa.getConfig()`, lets a session
 * override the global default (`null` follows it), and promotes a group to the
 * global default through `session.setMoaGroup(..., true)`. The double write is
 * not atomic: when the second write fails the host returns `PARTIAL_FAILURE`
 * carrying what already took effect, so the picker keeps the session override
 * and retries only the global-default half.
 */
import type {
  ImageGenerationBindings,
  ModelInfo,
  MoaConfig,
  MoaConfigGetResult,
  MoaModelGroup,
  MoaSessionGroupUpdateResult,
  ProviderPublic,
} from "@pi-desktop/shared";
import {
  ANTIGRAVITY_CLI_PROVIDER_ID,
  isImageOnlyChatModel,
} from "@pi-desktop/shared";
import { moaErrorKey, normalizeMoaConfig } from "./settings/moa-settings";

export type MoaGroupOption = {
  id: string;
  label: string;
  /** Disabled or without a usable model; listed but not selectable. */
  disabled: boolean;
};

export type MoaGroupPickerClient = {
  getConfig: () => Promise<MoaConfigGetResult>;
  setMoaGroup: (
    sessionId: string,
    groupId: string | null,
    setAsGlobalDefault?: boolean,
  ) => Promise<MoaSessionGroupUpdateResult>;
};

/** The session's stored override, read defensively from the session summary. */
export function readSessionMoaGroupId(session: unknown): string | null {
  if (!session || typeof session !== "object") return null;
  const value = (session as { moaGroupId?: unknown }).moaGroupId;
  return typeof value === "string" && value.trim() ? value : null;
}

/** A group is selectable only when enabled and it has an enabled route. */
export function moaGroupUsable(group: MoaModelGroup | null | undefined): boolean {
  if (!group || group.enabled === false) return false;
  const routes = Array.isArray(group.routes) ? group.routes : [];
  return routes.some((route) => route && route.enabled !== false);
}

export type MoaPrimaryProviderState = Pick<
  ProviderPublic,
  "id" | "enabled" | "hasSecret" | "authKind"
>;

export type MoaLaunchContext = {
  imageGeneration?: ImageGenerationBindings | null;
  providerModels?: Record<string, readonly ModelInfo[]>;
};

/**
 * Whether the group's primary route can launch: the same structural checks as
 * the host resolver plus a provider that exists, is enabled, has a credential
 * (or requires none), and is not an image-only conversation model. Antigravity
 * CLI cannot be a MoA primary. `moaGroupUsable` is only structural; the
 * composer uses this to decide whether strategy+MoA actually owns the model
 * choice.
 */
export function moaGroupLaunchable(
  group: MoaModelGroup | null | undefined,
  providers: readonly MoaPrimaryProviderState[],
  context?: MoaLaunchContext,
): boolean {
  if (!group || group.enabled === false) return false;
  const routes = Array.isArray(group.routes) ? group.routes : [];
  const seen = new Set<string>();
  for (const route of routes) {
    if (seen.has(route.id)) return false;
    seen.add(route.id);
  }
  const primary = routes.find((route) => route.enabled !== false);
  if (!primary) return false;
  if (primary.providerId === ANTIGRAVITY_CLI_PROVIDER_ID) return false;
  const provider = providers.find((candidate) => candidate.id === primary.providerId);
  if (!provider || provider.enabled !== true) return false;
  if (provider.authKind !== "none" && provider.hasSecret !== true) return false;
  if (context) {
    const model = context.providerModels?.[primary.providerId]?.find(
      (candidate) => candidate.modelId === primary.modelId,
    );
    if (
      isImageOnlyChatModel(
        context.imageGeneration,
        primary.providerId,
        primary.modelId,
        model,
      )
    ) {
      return false;
    }
  }
  return true;
}

function groupLabel(group: MoaModelGroup): string {
  return group.name.trim() || group.id;
}

export type MoaGroupResolution = {
  /** Selectable groups in config order. */
  options: MoaGroupOption[];
  /** Usable global default, or `null` when unset/missing/disabled. */
  defaultGroupId: string | null;
  defaultGroupLabel: string | null;
  /** Effective session override; `null` means the session follows the default. */
  overrideId: string | null;
  /** The raw override stored on the session (may point at a removed group). */
  requestedOverrideId: string | null;
  /** True when the stored override is gone/disabled and fell back to default. */
  overrideFellBack: boolean;
  /** i18n keys for fallback / no-usable-group notices, in display order. */
  notices: string[];
};

/**
 * Resolve what the picker shows for a session: the groups worth listing, the
 * usable global default, the effective override (dropping a removed or
 * disabled one back to the default), and the notices the user must see.
 */
export function resolveMoaGroupPicker(
  config: MoaConfig,
  sessionGroupId: string | null | undefined,
): MoaGroupResolution {
  const groups = Array.isArray(config.modelGroups) ? config.modelGroups : [];
  const usableIds = new Set(groups.filter(moaGroupUsable).map((group) => group.id));
  const options: MoaGroupOption[] = groups.map((group) => ({
    id: group.id,
    label: groupLabel(group),
    disabled: !usableIds.has(group.id),
  }));
  const defaultRaw = config.defaultGroupId ?? null;
  const defaultGroup = defaultRaw ? groups.find((group) => group.id === defaultRaw) : undefined;
  const defaultGroupId =
    defaultRaw && usableIds.has(defaultRaw) ? defaultRaw : null;
  const defaultGroupLabel = defaultGroupId && defaultGroup ? groupLabel(defaultGroup) : null;

  const requestedOverrideId =
    typeof sessionGroupId === "string" && sessionGroupId.trim() ? sessionGroupId : null;
  const overrideValid =
    requestedOverrideId !== null && usableIds.has(requestedOverrideId);
  const overrideId = overrideValid ? requestedOverrideId : null;
  const overrideFellBack = requestedOverrideId !== null && !overrideValid;

  const notices: string[] = [];
  if (overrideFellBack) notices.push("session.moa.fallbackNotice");
  if (!overrideId && !defaultGroupId) notices.push("session.moa.noDefaultNotice");

  return {
    options,
    defaultGroupId,
    defaultGroupLabel,
    overrideId,
    requestedOverrideId,
    overrideFellBack,
    notices,
  };
}

/**
 * The model group in effect for the session: a usable override, else the
 * usable global default. `null` means strategy mode runs as a plain Agent
 * (or relies on legacy migration), so the session model selection still owns
 * the main model.
 */
export function activeMoaGroupId(resolution: MoaGroupResolution | null): string | null {
  return resolution ? (resolution.overrideId ?? resolution.defaultGroupId) : null;
}

/**
 * Whether the composer's model/thinking picker applies: hidden in strategy
 * mode when a model group is in effect, because the group's first enabled
 * route then runs the task.
 */
export function composerModelPickerVisible(mode: string, moaGroupActive: boolean): boolean {
  return !(mode === "strategy" && moaGroupActive);
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function codeFromRecord(record: Record<string, unknown> | null): string | undefined {
  if (!record) return undefined;
  if (typeof record.code === "string") return record.code;
  if (typeof record.errorCode === "string") return record.errorCode;
  const data = recordOf(record.data);
  if (data && typeof data.errorCode === "string") return data.errorCode;
  const details = recordOf(record.details);
  if (details) {
    if (typeof details.errorCode === "string") return details.errorCode;
    const nested = recordOf(details.details);
    if (nested && typeof nested.errorCode === "string") return nested.errorCode;
  }
  return undefined;
}

/** The structured MoA error code carried by a rejected IPC call. */
export function moaGroupErrorCode(error: unknown): string | undefined {
  return codeFromRecord(recordOf(error));
}

export type MoaAppliedGroupUpdate = {
  sessionId: string;
  groupId: string | null;
  defaultGroupId?: string | null;
};

function appliedFromRecord(record: Record<string, unknown> | null): MoaAppliedGroupUpdate | null {
  if (!record) return null;
  if (typeof record.sessionId !== "string" || record.sessionId === "") return null;
  if (!("groupId" in record)) return null;
  const groupId =
    typeof record.groupId === "string"
      ? record.groupId
      : record.groupId === null
        ? null
        : undefined;
  if (groupId === undefined) return null;
  const rawDefault = record.defaultGroupId;
  const defaultGroupId =
    typeof rawDefault === "string" ? rawDefault : rawDefault === null ? null : undefined;
  return {
    sessionId: record.sessionId,
    groupId,
    ...(defaultGroupId !== undefined ? { defaultGroupId } : {}),
  };
}

/**
 * The applied half carried by a `PARTIAL_FAILURE`: the session override is
 * already in effect and only the global default still needs a retry.
 */
export function partialFailureApplied(error: unknown): MoaAppliedGroupUpdate | null {
  if (moaGroupErrorCode(error) !== "PARTIAL_FAILURE") return null;
  const raw = recordOf(error);
  if (!raw) return null;
  const details = recordOf(raw.details);
  const nestedDetails = recordOf(details?.details);
  const data = recordOf(raw.data);
  for (const candidate of [details, nestedDetails, data, raw]) {
    const applied = appliedFromRecord(candidate);
    if (applied) return applied;
  }
  return null;
}

export type MoaSetGroupOutcome =
  | {
      ok: true;
      sessionId: string;
      groupId: string | null;
      defaultGroupId?: string | null;
    }
  | {
      ok: false;
      errorKey: string;
      partial: boolean;
      /** Present on `PARTIAL_FAILURE`: what already took effect. */
      applied?: MoaAppliedGroupUpdate;
      /** True when the picker should reload config and clear its override. */
      refresh: boolean;
    };

const REFRESH_CODES = new Set([
  "GROUP_NOT_FOUND",
  "GROUP_DISABLED",
  "SESSION_NOT_FOUND",
  "CONFLICT",
]);

/**
 * Apply a session override (or promote it to the global default) through the
 * host. Never throws: errors become the i18n key the picker renders, and a
 * `PARTIAL_FAILURE` keeps the applied override so the retry repeats only the
 * global-default write.
 */
export async function setSessionMoaGroup(
  client: MoaGroupPickerClient,
  sessionId: string,
  groupId: string | null,
  setAsGlobalDefault = false,
): Promise<MoaSetGroupOutcome> {
  try {
    const result = await client.setMoaGroup(sessionId, groupId, setAsGlobalDefault);
    return {
      ok: true,
      sessionId: result.sessionId,
      groupId: result.groupId ?? null,
      ...(result.defaultGroupId !== undefined
        ? { defaultGroupId: result.defaultGroupId }
        : {}),
    };
  } catch (error) {
    const code = moaGroupErrorCode(error);
    if (code === "PARTIAL_FAILURE") {
      const applied = partialFailureApplied(error) ?? { sessionId, groupId };
      return {
        ok: false,
        errorKey: "moa.errors.PARTIAL_FAILURE",
        partial: true,
        applied,
        refresh: false,
      };
    }
    return {
      ok: false,
      errorKey: moaErrorKey(error, "session.moa.saveFailed"),
      partial: false,
      refresh: code !== undefined && REFRESH_CODES.has(code),
    };
  }
}

export type MoaPickerLoadOutcome =
  | {
      ok: true;
      config: MoaConfig;
      resolution: MoaGroupResolution;
    }
  | { ok: false; errorKey: string };

/** Load the MoA config and resolve the picker state for this session. */
export async function loadMoaGroupPicker(
  client: MoaGroupPickerClient,
  sessionGroupId: string | null | undefined,
): Promise<MoaPickerLoadOutcome> {
  try {
    const result = await client.getConfig();
    const { config } = normalizeMoaConfig(result);
    return { ok: true, config, resolution: resolveMoaGroupPicker(config, sessionGroupId) };
  } catch (error) {
    return { ok: false, errorKey: moaErrorKey(error, "moa.errors.MOA_RPC_FAILED") };
  }
}

/**
 * Retry only the global-default half of a `PARTIAL_FAILURE`. The host skips the
 * unchanged session row, so repeating the same `(sessionId, groupId, true)`
 * call is idempotent.
 */
export function retryMoaGlobalDefault(
  client: MoaGroupPickerClient,
  applied: MoaAppliedGroupUpdate,
): Promise<MoaSetGroupOutcome> {
  return setSessionMoaGroup(client, applied.sessionId, applied.groupId, true);
}
