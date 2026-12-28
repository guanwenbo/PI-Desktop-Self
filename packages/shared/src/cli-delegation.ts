/**
 * Generic CLI delegation contract.
 *
 * A "CLI backend" is an external agent CLI (Antigravity CLI today; more can be
 * registered as adapters) that PI-Desktop delegates one bounded task to. The
 * backend runs in the session workspace with its own agent loop; PI-Desktop
 * only sends the task and reads back the final answer, exit status and usage.
 */
import type { ThinkingLevel } from "./types/models.js";

/** Registered backend ids. Adding a backend extends this union + the adapter registry. */
export const CLI_BACKEND_IDS = ["antigravity-cli"] as const;
export type CliBackendId = (typeof CLI_BACKEND_IDS)[number];

export type CliBackendInfo = {
  id: CliBackendId;
  displayName: string;
  /** Whether the backend can also serve MoA one-shot reference/decision calls. */
  supportsMoa: boolean;
};

export const CLI_BACKENDS: readonly CliBackendInfo[] = [
  { id: "antigravity-cli", displayName: "Antigravity CLI", supportsMoa: true },
];

export function cliBackendInfo(id: string): CliBackendInfo | undefined {
  return CLI_BACKENDS.find((backend) => backend.id === id);
}

/** Per-backend configuration stored under `settings.cliDelegation.backends[id]`. */
export type CliBackendSettings = {
  /** Absent means disabled. */
  enabled?: boolean;
  /** Optional absolute path to the CLI binary; absent auto-detects. */
  binaryPath?: string;
  /** Default base model id for delegation. */
  modelId?: string;
  /** Default reasoning effort (`--effort`) for delegation. */
  thinkingLevel?: ThinkingLevel;
  /** Allowed base model ids; absent or empty means every discovered model. */
  allowedModels?: string[];
  /** Allowed reasoning efforts; absent or empty means every level the model offers. */
  allowedThinkingLevels?: ThinkingLevel[];
};

/** Root settings blob at `settings.cliDelegation`. */
export type CliDelegationSettings = {
  backends?: Partial<Record<CliBackendId, CliBackendSettings>>;
};

/** One selectable model family discovered from a backend's model listing. */
export type CliBackendModelOption = {
  /** Base model id passed to the CLI. */
  id: string;
  /** Display name without an effort suffix. */
  displayName: string;
  /** Efforts this family offers, in canonical order. */
  thinkingLevels: ThinkingLevel[];
  /** Suggested default effort. */
  defaultThinkingLevel?: ThinkingLevel;
};

/** Result of probing one local CLI backend. */
export type CliBackendStatus = {
  id: CliBackendId;
  displayName: string;
  installed: boolean;
  binaryPath?: string;
  version?: string;
  signedIn: boolean;
  account?: string;
  models: CliBackendModelOption[];
  settings: CliBackendSettings;
  /** Short diagnostic code when something could not be probed. */
  error?: string;
};

/** Token usage reported by a delegated CLI run (best effort). */
export type CliDelegationUsage = {
  inputTokens: number;
  outputTokens: number;
  thinkingTokens?: number;
  cacheReadTokens?: number;
  totalTokens: number;
};

/** Input for one manual or main-agent-initiated CLI delegation. */
export type CliDelegationRunInput = {
  backendId: CliBackendId;
  /** Self-contained task prompt sent to the CLI. */
  task: string;
  /** Working directory the CLI runs in; absolute path. */
  cwd: string;
  /** Optional model override; defaults to the backend setting. */
  modelId?: string;
  /** Optional reasoning effort override. */
  thinkingLevel?: ThinkingLevel;
  /** Hard timeout in milliseconds; the child is killed when exceeded. */
  timeoutMs?: number;
};

/** Outcome of one CLI delegation run. */
export type CliDelegationRunResult = {
  ok: boolean;
  output: string;
  error?: string;
  exitCode?: number;
  durationMs: number;
  usage?: CliDelegationUsage;
};

/** Tool name exposed to the main agent for CLI delegation. */
export const CLI_DELEGATION_TOOL_NAME = "DelegateCli";

/** Maximum task prompt length accepted for one delegation (characters). */
export const CLI_DELEGATION_MAX_TASK_CHARS = 60_000;

/** Enabled backend descriptor passed to the runtime for the DelegateCli tool. */
export type CliLaunchBackend = {
  id: CliBackendId;
  displayName: string;
  binaryPath?: string;
  modelId?: string;
  thinkingLevel?: ThinkingLevel;
  allowedModels?: string[];
  allowedThinkingLevels?: ThinkingLevel[];
};

/** True when `modelId` falls inside the backend's configured model scope. */
export function isCliModelAllowed(
  settings: Pick<CliBackendSettings, "allowedModels"> | undefined,
  modelId: string,
): boolean {
  const allowed = settings?.allowedModels;
  if (!allowed || allowed.length === 0) return true;
  return allowed.includes(modelId);
}

/** Effective thinking ladder: the model's levels intersected with the configured scope. */
export function cliAllowedThinkingLevels(
  settings: Pick<CliBackendSettings, "allowedThinkingLevels"> | undefined,
  levels: readonly ThinkingLevel[],
): ThinkingLevel[] {
  const allowed = settings?.allowedThinkingLevels;
  if (!allowed || allowed.length === 0) return [...levels];
  return levels.filter((level) => allowed.includes(level));
}

const CLI_MODEL_EFFORT_SUFFIX = /^(.*)-(none|minimal|low|medium|high|xhigh|max)$/i;
const CLI_EFFORT_SUFFIX_LEVEL: Record<string, ThinkingLevel> = {
  none: "off",
  minimal: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

/** Split a model id that embeds its effort suffix (e.g. `claude-opus-5-5-high`). */
export function splitCliModelIdEffort(modelId: string): {
  baseId: string;
  thinkingLevel?: ThinkingLevel;
} {
  const trimmed = modelId.trim();
  const match = trimmed.match(CLI_MODEL_EFFORT_SUFFIX);
  if (!match) return { baseId: trimmed };
  const level = CLI_EFFORT_SUFFIX_LEVEL[match[2]!.toLowerCase()];
  return level ? { baseId: match[1]!, thinkingLevel: level } : { baseId: trimmed };
}

export type CliDelegationScopeError =
  | "model_required"
  | "model_not_allowed"
  | "thinking_level_required"
  | "thinking_level_not_allowed";

/**
 * Validate one effective (model, effort) target against the backend's explicit
 * scope. A non-empty scope also rejects an unresolved target: letting the CLI
 * fall back to its own default would silently bypass the configured scope.
 */
export function cliDelegationScopeError(
  settings: Pick<CliBackendSettings, "allowedModels" | "allowedThinkingLevels"> | undefined,
  target: { modelId?: string; thinkingLevel?: ThinkingLevel },
): CliDelegationScopeError | undefined {
  const trimmedModel = target.modelId?.trim() ?? "";
  const split = trimmedModel ? splitCliModelIdEffort(trimmedModel) : undefined;
  const effectiveLevel = split?.thinkingLevel ?? target.thinkingLevel;

  const allowedModels = settings?.allowedModels ?? [];
  if (allowedModels.length > 0) {
    if (!split) return "model_required";
    if (!allowedModels.includes(split.baseId) && !allowedModels.includes(trimmedModel)) {
      return "model_not_allowed";
    }
  }
  const allowedLevels = settings?.allowedThinkingLevels ?? [];
  if (allowedLevels.length > 0) {
    if (!effectiveLevel) return "thinking_level_required";
    if (!allowedLevels.includes(effectiveLevel)) return "thinking_level_not_allowed";
  }
  return undefined;
}

/** Reduce settings.cliDelegation to the enabled backend list a launch carries. */
export function cliDelegationLaunchBackends(raw: unknown): CliLaunchBackend[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const backends = (raw as CliDelegationSettings).backends;
  if (!backends || typeof backends !== "object") return [];
  const result: CliLaunchBackend[] = [];
  for (const info of CLI_BACKENDS) {
    const entry = (backends as Record<string, CliBackendSettings | undefined>)[info.id];
    if (!entry || entry.enabled !== true) continue;
    result.push({
      id: info.id,
      displayName: info.displayName,
      ...(typeof entry.binaryPath === "string" && entry.binaryPath.trim()
        ? { binaryPath: entry.binaryPath.trim() }
        : {}),
      ...(typeof entry.modelId === "string" && entry.modelId.trim()
        ? { modelId: entry.modelId.trim() }
        : {}),
      ...(entry.thinkingLevel ? { thinkingLevel: entry.thinkingLevel } : {}),
      ...(Array.isArray(entry.allowedModels) && entry.allowedModels.length > 0
        ? { allowedModels: [...entry.allowedModels] }
        : {}),
      ...(Array.isArray(entry.allowedThinkingLevels) && entry.allowedThinkingLevels.length > 0
        ? { allowedThinkingLevels: [...entry.allowedThinkingLevels] }
        : {}),
    });
  }
  return result;
}
