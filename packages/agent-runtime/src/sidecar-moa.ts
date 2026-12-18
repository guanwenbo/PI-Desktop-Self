/**
 * Sidecar boundary validation for the `moa` launch parameter
 * (REQ-20261217-pi-moa-mode, T-18 / design 6.1.1).
 *
 * Electron main resolves the model group and every route's provider binding
 * (credentials, endpoints, capabilities) before launch and hands them to the
 * sidecar as plain JSON. This module re-validates that payload at the process
 * boundary: a valid payload becomes `RuntimeOptions.moa` (so it takes part in
 * the runtime's `firstMismatch` identity check), while a missing or malformed
 * one degrades to "no MoA" with a diagnostic instead of failing the launch.
 * Non-strategy modes keep running byte-identically either way.
 *
 * Pure functions only: no I/O, no credentials, no side effects.
 */
import {
  MOA_DECISION_MODEL_MODES,
  OAUTH_AUTH_KIND,
  THINKING_LEVELS,
  type MoaDecisionModel,
  type MoaDecisionModelMode,
  type MoaModelGroup,
  type MoaReferenceLimits,
  type MoaRoute,
  type MoaThresholds,
  type MoaVerifierConfig,
  type ThinkingLevel,
} from "@pi-desktop/shared";
import type { RuntimeMoaConfig, RuntimeProviderConfig } from "./runtime.js";
import { normalizeSupportedThinkingLevels } from "./sidecar-config.js";

/** Outcome of validating the `moa` launch param. Absent means no MoA. */
export type ParsedMoaLaunchParams = {
  moa?: RuntimeMoaConfig;
  /** Set when a supplied payload was rejected; the launch itself still runs. */
  warning?: string;
};

type Parsed<T> =
  | { value: T; warning?: undefined }
  | { warning: string; value?: undefined };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
}

function fail<T>(warning: string): Parsed<T> {
  return { warning };
}

function optionalString(
  record: Record<string, unknown>,
  key: string,
  path: string,
): Parsed<string | undefined> {
  const value = record[key];
  if (value === undefined) return { value: undefined };
  if (typeof value !== "string") return fail(`${path}.${key} must be a string`);
  return { value };
}

function optionalFiniteNumber(
  record: Record<string, unknown>,
  key: string,
  path: string,
  options: { integer?: boolean; min?: number } = {},
): Parsed<number | undefined> {
  const value = record[key];
  if (value === undefined) return { value: undefined };
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fail(`${path}.${key} must be a finite number`);
  }
  if (options.integer && !Number.isInteger(value)) {
    return fail(`${path}.${key} must be an integer`);
  }
  if (options.min !== undefined && value < options.min) {
    return fail(`${path}.${key} must be >= ${options.min}`);
  }
  return { value };
}

function parseRoute(raw: unknown, index: number): Parsed<MoaRoute> {
  const path = `moa.group.routes[${index}]`;
  if (!isRecord(raw)) return fail(`${path} must be an object`);
  if (!nonEmptyString(raw.id)) return fail(`${path}.id is required`);
  if (!nonEmptyString(raw.providerId)) return fail(`${path}.providerId is required`);
  if (!nonEmptyString(raw.modelId)) return fail(`${path}.modelId is required`);
  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
    return fail(`${path}.enabled must be a boolean`);
  }
  let thinkingLevel: ThinkingLevel | undefined;
  if (raw.thinkingLevel !== undefined) {
    if (!isThinkingLevel(raw.thinkingLevel)) {
      return fail(`${path}.thinkingLevel is invalid`);
    }
    thinkingLevel = raw.thinkingLevel;
  }
  return {
    value: {
      id: raw.id,
      providerId: raw.providerId,
      modelId: raw.modelId,
      ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
      ...(raw.enabled !== undefined ? { enabled: raw.enabled } : {}),
    },
  };
}

function parseGroup(raw: unknown): Parsed<MoaModelGroup> {
  if (!isRecord(raw)) return fail("moa.group must be an object");
  if (!nonEmptyString(raw.id)) return fail("moa.group.id is required");
  if (typeof raw.name !== "string") return fail("moa.group.name must be a string");
  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
    return fail("moa.group.enabled must be a boolean");
  }
  if (raw.enabled === false) return fail("moa.group is disabled");
  if (!Array.isArray(raw.routes)) return fail("moa.group.routes must be an array");
  if (raw.routes.length === 0) return fail("moa.group.routes must not be empty");
  const routes: MoaRoute[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < raw.routes.length; index += 1) {
    const parsed = parseRoute(raw.routes[index], index);
    if (parsed.warning !== undefined) return fail(parsed.warning);
    const route = parsed.value;
    if (seen.has(route.id)) return fail(`moa.group.routes has duplicate id: ${route.id}`);
    seen.add(route.id);
    routes.push(route);
  }
  if (!routes.some((route) => route.enabled !== false)) {
    return fail("moa.group has no enabled route");
  }
  const description = optionalString(raw, "description", "moa.group");
  if (description.warning !== undefined) return fail(description.warning);
  return {
    value: {
      id: raw.id,
      name: raw.name,
      routes,
      ...(raw.enabled !== undefined ? { enabled: raw.enabled } : {}),
      ...(description.value !== undefined ? { description: description.value } : {}),
    },
  };
}

/**
 * Validate one resolved provider binding. Credentials travel inside the
 * launch payload only; `resolveAuth` is never accepted from the wire — the
 * sidecar attaches its own host-proxy callback for OAuth rows afterwards.
 */
function parseProvider(raw: unknown, path: string): Parsed<RuntimeProviderConfig> {
  if (!isRecord(raw)) return fail(`${path} must be an object`);
  if (!nonEmptyString(raw.id)) return fail(`${path}.id is required`);
  if (!nonEmptyString(raw.modelId)) return fail(`${path}.modelId is required`);
  if (raw.authKind !== undefined && typeof raw.authKind !== "string") {
    return fail(`${path}.authKind must be a string`);
  }
  const authKind = typeof raw.authKind === "string" ? raw.authKind : undefined;
  if (raw.apiKey !== undefined && typeof raw.apiKey !== "string") {
    return fail(`${path}.apiKey must be a string`);
  }
  const apiKey = typeof raw.apiKey === "string" ? raw.apiKey : "";
  // Same rule as the session provider: an API-key row needs a credential,
  // keyless and vendor-account rows do not (OAuth auth arrives per request).
  if (!apiKey && authKind !== "none" && authKind !== OAUTH_AUTH_KIND) {
    return fail(`${path} has no credential`);
  }
  const strings = ["name", "vendorKey", "baseUrl", "apiStyle", "extensionAgentKey"] as const;
  const extracted: Partial<Record<(typeof strings)[number], string>> = {};
  for (const key of strings) {
    const parsed = optionalString(raw, key, path);
    if (parsed.warning !== undefined) return fail(parsed.warning);
    if (parsed.value !== undefined) extracted[key] = parsed.value;
  }
  let headers: Record<string, string> | undefined;
  if (raw.headers !== undefined) {
    if (!isRecord(raw.headers)) return fail(`${path}.headers must be an object`);
    headers = {};
    for (const [name, value] of Object.entries(raw.headers)) {
      if (typeof value !== "string") return fail(`${path}.headers.${name} must be a string`);
      headers[name] = value;
    }
  }
  if (raw.supportsReasoning !== undefined && typeof raw.supportsReasoning !== "boolean") {
    return fail(`${path}.supportsReasoning must be a boolean`);
  }
  const supportsReasoning = raw.supportsReasoning === true;
  return {
    value: {
      id: raw.id,
      name: extracted.name && extracted.name.trim() ? extracted.name : raw.id,
      modelId: raw.modelId,
      apiKey,
      supportsReasoning,
      supportedThinkingLevels: normalizeSupportedThinkingLevels(
        raw.supportedThinkingLevels,
        supportsReasoning,
      ),
      ...(authKind !== undefined ? { authKind } : {}),
      ...(extracted.vendorKey !== undefined ? { vendorKey: extracted.vendorKey } : {}),
      ...(extracted.baseUrl !== undefined ? { baseUrl: extracted.baseUrl } : {}),
      ...(extracted.apiStyle !== undefined ? { apiStyle: extracted.apiStyle } : {}),
      ...(extracted.extensionAgentKey !== undefined
        ? { extensionAgentKey: extracted.extensionAgentKey }
        : {}),
      ...(raw.modelConfig !== undefined
        ? { modelConfig: raw.modelConfig as RuntimeProviderConfig["modelConfig"] }
        : {}),
      ...(headers !== undefined ? { headers } : {}),
    },
  };
}

function parseDecisionModel(raw: unknown): Parsed<MoaDecisionModel> {
  if (!isRecord(raw)) return fail("moa.decisionModel must be an object");
  if (
    typeof raw.mode !== "string" ||
    !(MOA_DECISION_MODEL_MODES as readonly string[]).includes(raw.mode)
  ) {
    return fail("moa.decisionModel.mode is invalid");
  }
  const mode = raw.mode as MoaDecisionModelMode;
  let thinkingLevel: ThinkingLevel | undefined;
  if (raw.thinkingLevel !== undefined) {
    if (!isThinkingLevel(raw.thinkingLevel)) {
      return fail("moa.decisionModel.thinkingLevel is invalid");
    }
    thinkingLevel = raw.thinkingLevel;
  }
  if (mode === "explicit") {
    if (!nonEmptyString(raw.providerId)) {
      return fail("moa.decisionModel.providerId is required for an explicit model");
    }
    if (!nonEmptyString(raw.modelId)) {
      return fail("moa.decisionModel.modelId is required for an explicit model");
    }
    return {
      value: {
        mode,
        providerId: raw.providerId,
        modelId: raw.modelId,
        ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
      },
    };
  }
  return {
    value: {
      mode,
      ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
    },
  };
}

function parseThresholds(raw: unknown): Parsed<MoaThresholds> {
  if (raw === undefined) return { value: {} };
  if (!isRecord(raw)) return fail("moa.thresholds must be an object");
  const execution = optionalFiniteNumber(raw, "executionScoreThreshold", "moa.thresholds");
  if (execution.warning !== undefined) return fail(execution.warning);
  const proposal = optionalFiniteNumber(raw, "proposalScoreThreshold", "moa.thresholds");
  if (proposal.warning !== undefined) return fail(proposal.warning);
  if (
    raw.persistReferenceProposals !== undefined &&
    typeof raw.persistReferenceProposals !== "boolean"
  ) {
    return fail("moa.thresholds.persistReferenceProposals must be a boolean");
  }
  return {
    value: {
      ...(execution.value !== undefined ? { executionScoreThreshold: execution.value } : {}),
      ...(proposal.value !== undefined ? { proposalScoreThreshold: proposal.value } : {}),
      ...(raw.persistReferenceProposals !== undefined
        ? { persistReferenceProposals: raw.persistReferenceProposals }
        : {}),
    },
  };
}

function parseVerifier(raw: unknown): Parsed<MoaVerifierConfig> {
  if (raw === undefined) return { value: {} };
  if (!isRecord(raw)) return fail("moa.verifier must be an object");
  const interval = optionalFiniteNumber(raw, "interval", "moa.verifier", {
    integer: true,
    min: 1,
  });
  if (interval.warning !== undefined) return fail(interval.warning);
  return { value: { ...(interval.value !== undefined ? { interval: interval.value } : {}) } };
}

function parseReferenceLimits(raw: unknown): Parsed<MoaReferenceLimits> {
  if (raw === undefined) return { value: {} };
  if (!isRecord(raw)) return fail("moa.referenceLimits must be an object");
  const limits: MoaReferenceLimits = {};
  const numericKeys = [
    "totalTimeoutMs",
    "firstOutputTimeoutMs",
    "idleTimeoutMs",
    "maxTokens",
    "transientMaxAttempts",
  ] as const;
  for (const key of numericKeys) {
    const parsed = optionalFiniteNumber(raw, key, "moa.referenceLimits", { min: 1 });
    if (parsed.warning !== undefined) return fail(parsed.warning);
    if (parsed.value !== undefined) {
      // Timeout/token limits are fractional-safe; retry attempts are integral.
      if (key === "transientMaxAttempts" && !Number.isInteger(parsed.value)) {
        return fail("moa.referenceLimits.transientMaxAttempts must be an integer");
      }
      limits[key] = parsed.value;
    }
  }
  return { value: limits };
}

/** Upper bound on the trimmed custom scoring guidance, matching host-core. */
export const MOA_SCORING_GUIDANCE_MAX_LENGTH = 4000;

/** Optional custom scoring guidance; blank clears it (use the policy prompt). */
function parseScoringGuidance(raw: Record<string, unknown>): Parsed<string | undefined> {
  const value = raw.scoringGuidance;
  if (value === undefined || value === null) return { value: undefined };
  if (typeof value !== "string") return fail("moa.scoringGuidance must be a string");
  const trimmed = value.trim();
  // Count Unicode code points, matching host-core's `chars().count()`, so an
  // emoji-based guidance that saves on the host is not rejected here.
  if (Array.from(trimmed).length > MOA_SCORING_GUIDANCE_MAX_LENGTH) {
    return fail(
      `moa.scoringGuidance must be at most ${MOA_SCORING_GUIDANCE_MAX_LENGTH} characters`,
    );
  }
  return { value: trimmed.length > 0 ? trimmed : undefined };
}

/**
 * Validate the raw `moa` launch param.
 *
 * - `undefined` / `null`: no MoA, no warning (plain Agent / strategy legacy).
 * - Valid payload: the normalized `RuntimeMoaConfig`, ready for the runtime.
 * - Anything malformed: no MoA plus a human-readable warning; the caller logs
 *   it and keeps the session usable without MoA.
 */
export function parseMoaLaunchParams(raw: unknown): ParsedMoaLaunchParams {
  if (raw === undefined || raw === null) return {};
  if (!isRecord(raw)) return { warning: "moa must be an object" };
  const revision = optionalFiniteNumber(raw, "revision", "moa", { integer: true, min: 0 });
  if (revision.warning !== undefined) return { warning: revision.warning };
  if (revision.value === undefined) return { warning: "moa.revision is required" };

  const group = parseGroup(raw.group);
  if (group.warning !== undefined) return { warning: group.warning };
  const resolvedGroup = group.value;

  if (!isRecord(raw.providers)) return { warning: "moa.providers must be an object" };
  const providers: Record<string, RuntimeProviderConfig> = {};
  const routeIds = new Set(resolvedGroup.routes.map((route) => route.id));
  for (const routeId of routeIds) {
    if (raw.providers[routeId] === undefined) continue;
    const parsed = parseProvider(raw.providers[routeId], `moa.providers.${routeId}`);
    if (parsed.warning !== undefined) return { warning: parsed.warning };
    providers[routeId] = parsed.value;
  }
  const enabledRoutes = resolvedGroup.routes.filter((route) => route.enabled !== false);
  for (const route of enabledRoutes) {
    if (!providers[route.id]) {
      return { warning: `moa.providers.${route.id} is missing` };
    }
  }

  let decisionModel: MoaDecisionModel | undefined;
  if (raw.decisionModel !== undefined) {
    const parsed = parseDecisionModel(raw.decisionModel);
    if (parsed.warning !== undefined) return { warning: parsed.warning };
    decisionModel = parsed.value;
  }

  let decisionProvider: RuntimeProviderConfig | undefined;
  if (raw.decisionProvider !== undefined) {
    const parsed = parseProvider(raw.decisionProvider, "moa.decisionProvider");
    if (parsed.warning !== undefined) return { warning: parsed.warning };
    decisionProvider = parsed.value;
  }
  if (decisionModel?.mode === "explicit" && !decisionProvider) {
    return { warning: "moa.decisionProvider is required for an explicit decision model" };
  }

  const thresholds = parseThresholds(raw.thresholds);
  if (thresholds.warning !== undefined) return { warning: thresholds.warning };
  const verifier = parseVerifier(raw.verifier);
  if (verifier.warning !== undefined) return { warning: verifier.warning };
  const referenceLimits = parseReferenceLimits(raw.referenceLimits);
  if (referenceLimits.warning !== undefined) return { warning: referenceLimits.warning };
  const scoringGuidance = parseScoringGuidance(raw);
  if (scoringGuidance.warning !== undefined) return { warning: scoringGuidance.warning };

  return {
    moa: {
      group: resolvedGroup,
      providers,
      ...(decisionModel !== undefined ? { decisionModel } : {}),
      ...(decisionProvider !== undefined ? { decisionProvider } : {}),
      ...(Object.keys(thresholds.value).length > 0 ? { thresholds: thresholds.value } : {}),
      ...(scoringGuidance.value !== undefined ? { scoringGuidance: scoringGuidance.value } : {}),
      ...(Object.keys(verifier.value).length > 0 ? { verifier: verifier.value } : {}),
      ...(Object.keys(referenceLimits.value).length > 0
        ? { referenceLimits: referenceLimits.value }
        : {}),
      revision: revision.value,
    },
  };
}

/**
 * Attach the sidecar's per-request vendor-auth resolver to every MoA provider
 * row that signs with a vendor account (primary, references and an explicit
 * decision model). `wrap` is the sidecar's `withVendorAuth`, kept injectable
 * so this boundary stays testable without the host proxy.
 */
export function attachMoaVendorAuth(
  moa: RuntimeMoaConfig,
  wrap: <T extends RuntimeProviderConfig>(provider: T) => T,
): RuntimeMoaConfig {
  return {
    ...moa,
    providers: Object.fromEntries(
      Object.entries(moa.providers).map(([routeId, provider]) => [routeId, wrap(provider)]),
    ),
    ...(moa.decisionProvider ? { decisionProvider: wrap(moa.decisionProvider) } : {}),
  };
}
