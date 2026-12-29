/**
 * Desktop session MoA launch assembly (REQ-20261217-pi-moa-mode, T-20 / design
 * 6.1.1 / 6.4).
 *
 * Electron main resolves the model group and every route's provider binding
 * (credentials, endpoints, capabilities) before launch and hands the result to
 * the sidecar as the `moa` launch param. The resolved providers carry
 * credentials, so they travel only inside the sidecar launch payload and are
 * never returned to the renderer.
 *
 * Group selection follows design 6.1.1: session override (`session.moaGroupId`)
 * → global default (`settings.moa.defaultGroupId`); when neither group is
 * configured the legacy `strategyReference` migrates into a single model group
 * (primary = the session's main model, reference = the legacy
 * `strategyReference`, decision = follow-primary). With neither present MoA is
 * not assembled and the strategy session runs as a plain Agent.
 *
 * A route whose provider is missing/disabled or cannot be resolved (missing
 * secret, vendor account does not offer the model, ...) is dropped with a WARN.
 * When the primary route itself is unusable, MoA is disabled for this session.
 */
import {
  capabilitiesFromModelConfig,
  modelConfigWithBinding,
  optionalProviderHeaders,
  resolveMoaConfig,
  resolveMoaDecisionModel,
  resolveMoaGroup,
  type ModelConfig,
  type MoaLegacyStrategyReference,
  type RuntimeMoaConfig,
  type RuntimeProviderConfig,
  type ThinkingCapabilitySet,
  type VendorModelBinding,
} from "@pi-desktop/agent-runtime";
import {
  ANTIGRAVITY_CLI_API_STYLE,
  ANTIGRAVITY_CLI_PROVIDER_ID,
  ANTIGRAVITY_CLI_VENDOR,
  imageGenerationBindings,
  isCliModelAllowed,
  isImageOnlyChatModel,
  THINKING_LEVELS,
  type AntigravityCliSettings,
  type ImageGenerationBinding,
  type ThinkingLevel,
  OAUTH_AUTH_KIND,
  type ModelBinding,
  type MoaConfig,
  type MoaDecisionModel,
  type MoaModelGroup,
  type MoaRoute,
} from "@pi-desktop/shared";
import { catalogModelConfigFor, type ModelsDevCatalog } from "../models-dev-catalog";
import type { RuntimeProvider } from "./provider-catalog";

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

export type SessionMoaWarn = (
  message: string,
  data?: Record<string, unknown>,
) => void;

export type SessionMoaLaunchInput = {
  sessionId: string;
  session: Record<string, unknown>;
  settings: Record<string, unknown>;
  /** The session's resolved primary (aggregator) model. */
  primary: { providerId: string; modelId: string };
  /** Enabled provider rows (`providers.list` with `includeDisabled: false`). */
  providers: RuntimeProvider[];
  getSecret: (providerId: string) => Promise<string | undefined>;
  /** `vendorOAuth.bindingFor`, already reduced to `undefined` on failure. */
  vendorBindingFor: (
    providerId: string,
    modelId: string,
  ) => Promise<VendorModelBinding | undefined>;
  bindingForModel: (
    provider: Pick<RuntimeProvider, "models">,
    modelId: string,
  ) => ModelBinding | undefined;
  modelsDevCatalog: ModelsDevCatalog;
  warn: SessionMoaWarn;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function trimmedString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function targetKey(providerId: string, modelId: string): string {
  return `${providerId}\u0000${modelId}`;
}

type MoaRouteTarget = {
  providerId: string;
  modelId: string;
  routeId?: string;
  role: "route" | "decision";
};

async function resolveTargetProvider(
  input: SessionMoaLaunchInput,
  target: MoaRouteTarget,
): Promise<RuntimeProviderConfig | undefined> {
  const { providers, sessionId, getSecret, vendorBindingFor, bindingForModel, modelsDevCatalog, warn } =
    input;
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
      warn("moa route uses Antigravity CLI but it is disabled", base);
      return undefined;
    }
    return cliConfig;
  }
  const row = providers.find(
    (item) => item.id === target.providerId && item.enabled !== false,
  );
  if (!row) {
    warn("moa route provider is missing or disabled", base);
    return undefined;
  }
  try {
    const isVendorAccount = row.authKind === OAUTH_AUTH_KIND;
    const vendorBinding = isVendorAccount
      ? await vendorBindingFor(row.id, target.modelId)
      : undefined;
    if (isVendorAccount && !vendorBinding) {
      throw new Error(`vendor account does not offer model "${target.modelId}"`);
    }
    let apiKey = "";
    if (!isVendorAccount && row.authKind !== "none") {
      const secret = await getSecret(row.id);
      if (!secret) {
        warn("moa route provider has no stored credential", base);
        return undefined;
      }
      apiKey = secret;
    }
    const baseUrl = vendorBinding?.baseUrl ?? row.baseUrl;
    const apiStyle = vendorBinding?.apiStyle ?? row.apiStyle;
    const catalogModelConfig: ModelConfig =
      vendorBinding?.modelConfig ??
      catalogModelConfigFor(modelsDevCatalog, {
        providerId: row.id,
        vendorKey: row.vendorKey,
        baseUrl,
        apiStyle,
        modelId: target.modelId,
      });
    const storedModel = bindingForModel(row, target.modelId);
    const modelConfig = storedModel
      ? modelConfigWithBinding(catalogModelConfig, storedModel)
      : catalogModelConfig;
    const capabilities = capabilitiesFromModelConfig(modelConfig);
    return {
      id: row.id,
      name: row.name,
      ...(row.vendorKey ? { vendorKey: row.vendorKey } : {}),
      ...(baseUrl ? { baseUrl } : {}),
      modelId: target.modelId,
      apiKey,
      ...(row.authKind ? { authKind: row.authKind } : {}),
      ...(apiStyle ? { apiStyle } : {}),
      ...optionalProviderHeaders(row.headers),
      supportsReasoning: capabilities.supportsReasoning,
      supportedThinkingLevels: [...capabilities.supportedThinkingLevels],
      ...(modelConfig ? { modelConfig } : {}),
    };
  } catch (error) {
    warn("moa route model could not be resolved", {
      ...base,
      error: String(error),
    });
    return undefined;
  }
}

/**
 * Assemble the session's MoA launch config, or `undefined` when MoA is not
 * enabled / unusable for this session.
 */
export async function resolveSessionMoaLaunch(
  input: SessionMoaLaunchInput,
): Promise<RuntimeMoaConfig | undefined> {
  const { sessionId, session, settings, primary, warn } = input;

  const rawMoa = settings.moa;
  if (rawMoa !== undefined && rawMoa !== null && !isRecord(rawMoa)) {
    warn("moa settings are malformed; MoA is disabled for this session", { sessionId });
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

  const groups = Array.isArray(moaConfig.modelGroups) ? moaConfig.modelGroups : [];
  const sessionGroupId =
    trimmedString(session.moaGroupId) ?? trimmedString(session.moa_group_id);
  const defaultGroupId = trimmedString(moaConfig.defaultGroupId);

  type SelectedGroup = {
    group: MoaModelGroup;
    resolvedPrimary: { id: string; providerId: string; modelId: string };
    resolvedReferences: Array<{ id: string; providerId: string; modelId: string }>;
  };
  const selectGroup = (
    groupId: string | undefined,
  ): { ok: true; selected: SelectedGroup } | { ok: false; error: string } => {
    if (!groupId) return { ok: false, error: "no-default-group" };
    const group = groups.find((candidate) => candidate.id === groupId);
    if (!group) return { ok: false, error: "group-not-found" };
    // Structural validation only: clamped thinking levels are applied after the
    // routes' provider capabilities have been resolved.
    const resolved = resolveMoaGroup(group);
    if (!resolved.ok) return { ok: false, error: resolved.error };
    return {
      ok: true,
      selected: {
        group,
        resolvedPrimary: {
          id: resolved.group.primary.id,
          providerId: resolved.group.primary.providerId,
          modelId: resolved.group.primary.modelId,
        },
        resolvedReferences: resolved.group.references.map((route) => ({
          id: route.id,
          providerId: route.providerId,
          modelId: route.modelId,
        })),
      },
    };
  };

  let selected: SelectedGroup | undefined;
  if (sessionGroupId) {
    const override = selectGroup(sessionGroupId);
    if (override.ok) {
      selected = override.selected;
    } else {
      warn("moa session group override is unusable; falling back to the default group", {
        sessionId,
        groupId: sessionGroupId,
        error: override.error,
      });
    }
  }
  if (!selected) {
    const fallback = selectGroup(defaultGroupId);
    if (fallback.ok) {
      selected = fallback.selected;
    } else {
      warn("moa default group is unusable; MoA is disabled for this session", {
        sessionId,
        ...(defaultGroupId ? { groupId: defaultGroupId } : {}),
        error: fallback.error,
      });
      return undefined;
    }
  }

  const capabilityByTarget = new Map<string, ThinkingCapabilitySet>();
  const capabilityFor = (route: { providerId: string; modelId: string }) =>
    capabilityByTarget.get(targetKey(route.providerId, route.modelId));

  const bindingsByRouteId = new Map<string, RuntimeProviderConfig>();
  const orderedRoutes = [
    { route: selected.resolvedPrimary, role: "primary" as const },
    ...selected.resolvedReferences.map((route) => ({
      route,
      role: "reference" as const,
    })),
  ];
  for (const { route, role } of orderedRoutes) {
    if (role === "primary" && route.providerId === ANTIGRAVITY_CLI_PROVIDER_ID) {
      warn("moa primary route cannot be Antigravity CLI; MoA is disabled for this session", {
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
        warn("moa primary route is unavailable; MoA is disabled for this session", {
          sessionId,
          routeId: route.id,
          providerId: route.providerId,
          modelId: route.modelId,
        });
        return undefined;
      }
      continue;
    }
    if (
      role === "primary" &&
      isImageOnlyChatModel(
        imageGenerationBindings(
          input.settings.imageGenerationModels as
            | ImageGenerationBinding[]
            | null
            | undefined,
          input.settings.imageGeneration as ImageGenerationBinding | null | undefined,
        ),
        binding.id,
        binding.modelId,
        binding.modelConfig,
      )
    ) {
      warn("moa primary route is an image-only model; MoA is disabled for this session", {
        sessionId,
        routeId: route.id,
        providerId: route.providerId,
        modelId: route.modelId,
      });
      return undefined;
    }
    bindingsByRouteId.set(route.id, binding);
    capabilityByTarget.set(targetKey(route.providerId, route.modelId), {
      supportsReasoning: binding.supportsReasoning,
      supportedThinkingLevels: binding.supportedThinkingLevels,
    });
  }

  // Re-resolve with the routes' effective capabilities so each kept route's
  // thinking level is clamped onto its model's ladder (ADR 0350).
  const clamped = resolveMoaGroup(selected.group, capabilityFor);
  if (!clamped.ok) {
    warn("moa model group is unusable; MoA is disabled for this session", {
      sessionId,
      error: clamped.error,
    });
    return undefined;
  }
  const resolvedGroup = clamped.group;

  const resolvedProviders: Record<string, RuntimeProviderConfig> = {};
  const keptRoutes: MoaRoute[] = [];
  for (const route of [resolvedGroup.primary, ...resolvedGroup.references]) {
    const binding = bindingsByRouteId.get(route.id);
    if (!binding) continue;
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

  const requestedDecision = moaConfig.decisionModel;
  let decisionProvider: RuntimeProviderConfig | undefined;
  if (requestedDecision?.mode === "explicit") {
    const decisionProviderId = trimmedString(requestedDecision.providerId);
    const decisionModelId = trimmedString(requestedDecision.modelId);
    if (decisionProviderId && decisionModelId) {
      const binding = await resolveTargetProvider(input, {
        providerId: decisionProviderId,
        modelId: decisionModelId,
        role: "decision",
      });
      if (binding) {
        decisionProvider = binding;
        capabilityByTarget.set(targetKey(binding.id, binding.modelId), {
          supportsReasoning: binding.supportsReasoning,
          supportedThinkingLevels: binding.supportedThinkingLevels,
        });
      }
    }
  }

  let decisionModel: MoaDecisionModel | undefined;
  const resolvedDecision = resolveMoaDecisionModel(
    requestedDecision,
    resolvedGroup,
    capabilityFor,
  );
  if (!resolvedDecision.ok) {
    warn("moa decision model is invalid; falling back to follow-primary", {
      sessionId,
      error: resolvedDecision.error,
    });
    decisionProvider = undefined;
  } else if (resolvedDecision.decision.mode === "explicit") {
    if (decisionProvider) {
      decisionModel = {
        mode: "explicit",
        providerId: resolvedDecision.decision.providerId,
        modelId: resolvedDecision.decision.modelId,
        thinkingLevel: resolvedDecision.decision.thinkingLevel,
      };
    } else {
      warn("moa decision model provider is unavailable; falling back to follow-primary", {
        sessionId,
        providerId: resolvedDecision.decision.providerId,
        modelId: resolvedDecision.decision.modelId,
      });
      decisionProvider = undefined;
    }
  } else {
    decisionProvider = undefined;
  }

  const scoringGuidance =
    typeof moaConfig.scoringGuidance === "string" && moaConfig.scoringGuidance.trim()
      ? moaConfig.scoringGuidance.trim()
      : undefined;
  return {
    group,
    providers: resolvedProviders,
    ...(decisionModel ? { decisionModel } : {}),
    ...(decisionProvider ? { decisionProvider } : {}),
    ...(isRecord(moaConfig.thresholds) ? { thresholds: moaConfig.thresholds } : {}),
    ...(scoringGuidance ? { scoringGuidance } : {}),
    ...(isRecord(moaConfig.verifier) ? { verifier: moaConfig.verifier } : {}),
    ...(isRecord(moaConfig.referenceLimits)
      ? { referenceLimits: moaConfig.referenceLimits }
      : {}),
    revision:
      typeof moaConfig.revision === "number" &&
      Number.isInteger(moaConfig.revision) &&
      moaConfig.revision >= 0
        ? moaConfig.revision
        : 0,
  };
}
