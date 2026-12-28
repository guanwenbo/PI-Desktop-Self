/**
 * Headless MoA launch assembly (REQ-20261217-pi-moa-mode, T-19 / design 6.1.1).
 *
 * The headless host has no vendor-account sign-in: only API-key or keyless
 * provider rows resolve for a MoA route. A route whose provider is missing,
 * disabled, OAuth-bound or without a stored credential is skipped with a WARN;
 * the launch itself continues. When the primary route cannot be resolved the
 * session runs without MoA. The resolved providers carry credentials and are
 * only sent through the sidecar launch params, never to a renderer.
 *
 * Group selection follows design 6.1.1: session override (`session.moaGroupId`)
 * → global default (`settings.moa.defaultGroupId`); legacy `strategyReference`
 * migration is delegated to the shared pure `resolveMoaConfig`.
 */
import {
  optionalProviderHeaders,
  resolveMoaConfig,
  resolveMoaDecisionModel,
  resolveMoaGroup,
  type MoaLegacyStrategyReference,
  type MoaResolvedGroup,
  type RuntimeMoaConfig,
  type RuntimeProviderConfig,
} from "@pi-desktop/agent-runtime";
import {
  ANTIGRAVITY_CLI_API_STYLE,
  ANTIGRAVITY_CLI_PROVIDER_ID,
  ANTIGRAVITY_CLI_VENDOR,
  isCliModelAllowed,
  THINKING_LEVELS,
  type AntigravityCliSettings,
  type MoaConfig,
  type MoaDecisionModel,
  type MoaModelGroup,
  type MoaRoute,
  type ThinkingLevel,
} from "@pi-desktop/shared";

import type { HostProviderRecord } from "./launch-resolver.js";

function antigravityCliProviderConfig(
  settings: unknown,
  modelId: string,
): RuntimeProviderConfig | undefined {
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) return undefined;
  const cli = settings as AntigravityCliSettings;
  if (cli.enabled !== true) return undefined;
  if (!isCliModelAllowed(cli, modelId)) return undefined;
  const scopedLevels = THINKING_LEVELS.filter((level) =>
    Array.isArray(cli.allowedThinkingLevels) && cli.allowedThinkingLevels.length > 0
      ? cli.allowedThinkingLevels.includes(level)
      : true,
  );
  return {
    id: ANTIGRAVITY_CLI_PROVIDER_ID,
    name: "Antigravity CLI",
    vendorKey: ANTIGRAVITY_CLI_VENDOR,
    modelId,
    apiKey: "",
    authKind: "none",
    apiStyle: ANTIGRAVITY_CLI_API_STYLE,
    supportsReasoning: true,
    supportedThinkingLevels: scopedLevels.length > 0 ? [...scopedLevels] : ["off"],
    ...(typeof cli.binaryPath === "string" && cli.binaryPath.trim()
      ? { cliBinaryPath: cli.binaryPath.trim() }
      : {}),
  };
}

export type MoaLaunchLog = (
  level: "info" | "warn",
  message: string,
  data?: Record<string, unknown>,
) => void;

export type MoaEffectiveModel = {
  modelConfig: NonNullable<RuntimeProviderConfig["modelConfig"]>;
  capabilities: { supportsReasoning: boolean; supportedThinkingLevels: readonly ThinkingLevel[] };
};

export type HeadlessMoaLaunchInput = {
  sessionId: string;
  session: Record<string, unknown>;
  settings: Record<string, unknown>;
  /** The session's resolved primary (aggregator) model. */
  primary: { providerId: string; modelId: string };
  providers: HostProviderRecord[];
  getSecret: (providerId: string) => Promise<string | undefined>;
  effectiveModelConfig: (
    provider: HostProviderRecord,
    modelId: string,
    baseUrl: string | undefined,
  ) => MoaEffectiveModel;
  log: MoaLaunchLog;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function trimmedString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function buildProviderConfig(
  row: HostProviderRecord,
  modelId: string,
  apiKey: string,
  effective: MoaEffectiveModel,
): RuntimeProviderConfig {
  return {
    id: row.id,
    name: row.name,
    ...(row.vendorKey ? { vendorKey: row.vendorKey } : {}),
    ...(row.baseUrl ? { baseUrl: row.baseUrl } : {}),
    modelId,
    apiKey,
    ...(row.authKind ? { authKind: row.authKind } : {}),
    ...(row.apiStyle ? { apiStyle: row.apiStyle } : {}),
    ...optionalProviderHeaders(row.headers),
    supportsReasoning: effective.capabilities.supportsReasoning,
    supportedThinkingLevels: [...effective.capabilities.supportedThinkingLevels],
    modelConfig: effective.modelConfig,
  };
}

/**
 * Resolve one MoA route / decision target to a provider binding. Returns
 * `undefined` (after a WARN) when the headless host cannot use it.
 */
async function resolveTargetProvider(
  input: HeadlessMoaLaunchInput,
  target: {
    providerId: string;
    modelId: string;
    routeId?: string;
    role: "route" | "decision";
  },
): Promise<RuntimeProviderConfig | undefined> {
  const { providers, sessionId, getSecret, effectiveModelConfig, log } = input;
  const base = {
    sessionId,
    ...(target.routeId ? { routeId: target.routeId } : {}),
    providerId: target.providerId,
    modelId: target.modelId,
    role: target.role,
  };
  if (target.providerId === ANTIGRAVITY_CLI_PROVIDER_ID) {
    const cliConfig = antigravityCliProviderConfig(
      (((input.settings.cliDelegation as { backends?: Record<string, unknown> } | undefined)?.backends ?? {})["antigravity-cli"]),
      target.modelId,
    );
    if (!cliConfig) {
      log("warn", "moa route uses Antigravity CLI but it is disabled", base);
      return undefined;
    }
    return cliConfig;
  }
  const row = providers.find(
    (item) => item.id === target.providerId && item.enabled !== false,
  );
  if (!row) {
    log("warn", "moa route provider is missing or disabled", base);
    return undefined;
  }
  if (row.authKind === "oauth") {
    log("warn", "moa route provider needs a vendor account a headless host cannot sign", base);
    return undefined;
  }
  try {
    const secret = row.authKind === "none" ? undefined : await getSecret(row.id);
    if (!secret && row.authKind !== "none") {
      log("warn", "moa route provider has no stored credential", base);
      return undefined;
    }
    const effective = effectiveModelConfig(row, target.modelId, row.baseUrl);
    return buildProviderConfig(row, target.modelId, secret || "", effective);
  } catch (error) {
    log("warn", "moa route model could not be resolved", { ...base, error: String(error) });
    return undefined;
  }
}

export async function resolveHeadlessMoaLaunch(
  input: HeadlessMoaLaunchInput,
): Promise<RuntimeMoaConfig | undefined> {
  const { sessionId, session, settings, primary, providers, effectiveModelConfig, log } = input;

  const rawMoa = settings.moa;
  if (rawMoa !== undefined && rawMoa !== null && !isRecord(rawMoa)) {
    log("warn", "moa settings are malformed; MoA is disabled for this session", { sessionId });
    return undefined;
  }
  const moaConfig = resolveMoaConfig(
    {
      moa: (rawMoa as MoaConfig | null | undefined) ?? null,
      strategyReference: isRecord(settings.strategyReference)
        ? (settings.strategyReference as MoaLegacyStrategyReference)
        : null,
      defaultProviderId: trimmedString(settings.defaultProviderId) ?? null,
      defaultModelId: trimmedString(settings.defaultModelId) ?? null,
    },
    primary,
  );
  if (!moaConfig) return undefined;

  const cliBackendSettings = (
    (settings.cliDelegation as { backends?: Record<string, unknown> } | undefined)?.backends ??
    {}
  )["antigravity-cli"];
  const capabilityFor = (route: { providerId: string; modelId: string }) => {
    if (route.providerId === ANTIGRAVITY_CLI_PROVIDER_ID) {
      const cliConfig = antigravityCliProviderConfig(cliBackendSettings, route.modelId);
      return cliConfig
        ? {
            supportsReasoning: cliConfig.supportsReasoning === true,
            supportedThinkingLevels: cliConfig.supportedThinkingLevels ?? ["off"],
          }
        : undefined;
    }
    const row = providers.find(
      (item) => item.id === route.providerId && item.enabled !== false,
    );
    if (!row) return undefined;
    return effectiveModelConfig(row, route.modelId, row.baseUrl).capabilities;
  };

  const groups = Array.isArray(moaConfig.modelGroups) ? moaConfig.modelGroups : [];
  const sessionGroupId =
    trimmedString(session.moaGroupId) ?? trimmedString(session.moa_group_id);
  const defaultGroupId = trimmedString(moaConfig.defaultGroupId);

  const selectGroup = (
    groupId: string | undefined,
  ): { ok: true; group: MoaResolvedGroup } | { ok: false; error: string } => {
    if (!groupId) return { ok: false, error: "no-default-group" };
    const group = groups.find((candidate) => candidate.id === groupId);
    if (!group) return { ok: false, error: "group-not-found" };
    const resolved = resolveMoaGroup(group, capabilityFor);
    if (!resolved.ok) return { ok: false, error: resolved.error };
    return { ok: true, group: resolved.group };
  };

  let resolvedGroup: MoaResolvedGroup | undefined;
  if (sessionGroupId) {
    const override = selectGroup(sessionGroupId);
    if (override.ok) {
      resolvedGroup = override.group;
    } else {
      log("warn", "moa session group override is unusable; falling back to the default group", {
        sessionId,
        groupId: sessionGroupId,
        error: override.error,
      });
    }
  }
  if (!resolvedGroup) {
    const fallback = selectGroup(defaultGroupId);
    if (fallback.ok) {
      resolvedGroup = fallback.group;
    } else {
      log("warn", "moa default group is unusable; MoA is disabled for this session", {
        sessionId,
        ...(defaultGroupId ? { groupId: defaultGroupId } : {}),
        error: fallback.error,
      });
      return undefined;
    }
  }

  const resolvedProviders: Record<string, RuntimeProviderConfig> = {};
  const keptRoutes: MoaRoute[] = [];
  const orderedRoutes = [
    { route: resolvedGroup.primary, role: "primary" as const },
    ...resolvedGroup.references.map((route) => ({ route, role: "reference" as const })),
  ];
  for (const { route, role } of orderedRoutes) {
    if (role === "primary" && route.providerId === ANTIGRAVITY_CLI_PROVIDER_ID) {
      log("warn", "moa primary route cannot be Antigravity CLI; MoA is disabled for this session", {
        sessionId,
        routeId: route.id,
      });
      return undefined;
    }
    const binding = await resolveTargetProvider(input, {
      providerId: route.providerId,
      modelId: route.modelId,
      routeId: route.id,
      role: "route",
    });
    if (!binding) {
      if (role === "primary") {
        log("warn", "moa primary route is unavailable; MoA is disabled for this session", {
          sessionId,
          routeId: route.id,
          providerId: route.providerId,
          modelId: route.modelId,
        });
        return undefined;
      }
      continue;
    }
    resolvedProviders[route.id] = binding;
    keptRoutes.push({
      id: route.id,
      providerId: route.providerId,
      modelId: route.modelId,
      thinkingLevel: route.thinkingLevel,
    });
  }

  const group: MoaModelGroup = {
    id: resolvedGroup.id,
    name: resolvedGroup.name,
    routes: keptRoutes,
  };

  let decisionModel: MoaDecisionModel | undefined;
  let decisionProvider: RuntimeProviderConfig | undefined;
  const resolvedDecision = resolveMoaDecisionModel(
    moaConfig.decisionModel,
    resolvedGroup,
    capabilityFor,
  );
  if (!resolvedDecision.ok) {
    log("warn", "moa decision model is invalid; falling back to follow-primary", {
      sessionId,
      error: resolvedDecision.error,
    });
  }
  const decision = resolvedDecision.ok
    ? resolvedDecision.decision
    : {
        mode: "follow-primary" as const,
        providerId: resolvedGroup.primary.providerId,
        modelId: resolvedGroup.primary.modelId,
        thinkingLevel: resolvedGroup.primary.thinkingLevel,
      };
  if (decision.mode === "explicit") {
    const provider = await resolveTargetProvider(input, {
      providerId: decision.providerId,
      modelId: decision.modelId,
      role: "decision",
    });
    if (provider) {
      decisionModel = {
        mode: "explicit",
        providerId: decision.providerId,
        modelId: decision.modelId,
        thinkingLevel: decision.thinkingLevel,
      };
      decisionProvider = provider;
    } else {
      log("warn", "moa decision model provider is unavailable; falling back to follow-primary", {
        sessionId,
        providerId: decision.providerId,
        modelId: decision.modelId,
      });
    }
  }

  return {
    group,
    providers: resolvedProviders,
    ...(decisionModel ? { decisionModel } : {}),
    ...(decisionProvider ? { decisionProvider } : {}),
    ...(isRecord(moaConfig.thresholds) ? { thresholds: moaConfig.thresholds } : {}),
    ...(isRecord(moaConfig.verifier) ? { verifier: moaConfig.verifier } : {}),
    ...(isRecord(moaConfig.referenceLimits) ? { referenceLimits: moaConfig.referenceLimits } : {}),
    revision:
      typeof moaConfig.revision === "number" &&
      Number.isInteger(moaConfig.revision) &&
      moaConfig.revision >= 0
        ? moaConfig.revision
        : 0,
  };
}
