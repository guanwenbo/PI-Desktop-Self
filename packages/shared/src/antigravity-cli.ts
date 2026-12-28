/**
 * Antigravity CLI (`agy`) local model source contract.
 *
 * The CLI is a full agent harness, not a model API, so PI-Desktop uses it only
 * for one-shot MoA model calls (reference models and an explicit decision
 * model). Model ids are base ids (`claude-opus-5-5`); the reasoning effort is
 * passed separately as `--effort`. The CLI's `models` listing encodes the
 * effort in the id (`claude-opus-5-5-high`) and rejects a conflicting
 * `--effort`, so the two shapes are normalized here once.
 */
import type {
  CliBackendModelOption,
  CliBackendSettings,
  CliBackendStatus,
} from "./cli-delegation.js";
import type { ThinkingLevel } from "./types/models.js";

/** Synthetic provider id used by MoA routes; never stored in the providers table. */
export const ANTIGRAVITY_CLI_PROVIDER_ID = "antigravity-cli";
/** Provider `vendorKey` / `apiStyle` for the CLI-backed one-shot transport. */
export const ANTIGRAVITY_CLI_API_STYLE = "antigravity_cli";
export const ANTIGRAVITY_CLI_VENDOR = "antigravity-cli";
/** Option id prefix used by MoA model pickers (`providerId\\0modelId`). */
export const ANTIGRAVITY_CLI_OPTION_PREFIX = `${ANTIGRAVITY_CLI_PROVIDER_ID}\u0000`;

/** Per-install settings for the Antigravity CLI backend. */
export type AntigravityCliSettings = CliBackendSettings;

/** One selectable model family discovered from `agy models`. */
export type AntigravityCliModelOption = CliBackendModelOption;

/** Probe result for the Antigravity CLI backend. */
export type AntigravityCliStatus = CliBackendStatus;

const THINKING_ORDER: readonly ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

const EFFORT_SUFFIX: Record<string, ThinkingLevel> = {
  none: "off",
  minimal: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

const DISPLAY_SUFFIX = /\s*\((Low|Medium|High|XHigh|Max|Minimal|None)\)\s*$/i;

function effortFromSuffix(raw: string): ThinkingLevel | undefined {
  return EFFORT_SUFFIX[raw.toLowerCase()];
}

function sortLevels(levels: ReadonlySet<ThinkingLevel>): ThinkingLevel[] {
  return THINKING_ORDER.filter((level) => levels.has(level));
}

function defaultLevelFor(levels: readonly ThinkingLevel[]): ThinkingLevel | undefined {
  if (levels.includes("medium")) return "medium";
  if (levels.includes("high")) return "high";
  return levels[0];
}

/**
 * Parse `agy models` stdout (tab-separated `id<TAB>Display Name` lines) into
 * base model families. Orchestrator entries are routing pairs, not single
 * models, and are excluded.
 */
export function parseAntigravityCliModels(output: string): AntigravityCliModelOption[] {
  const groups = new Map<
    string,
    { displayName: string; levels: Set<ThinkingLevel> }
  >();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.includes("\t")) continue;
    const [rawId, ...rest] = line.split("\t");
    const id = rawId.trim();
    if (!id || id.toLowerCase().includes("orchestrator")) continue;
    const rawName = rest.join("\t").trim() || id;
    const suffixMatch = id.match(/^(.*)-(none|minimal|low|medium|high|xhigh|max)$/i);
    let baseId = id;
    let level: ThinkingLevel | undefined;
    if (suffixMatch) {
      level = effortFromSuffix(suffixMatch[2]);
      if (level) baseId = suffixMatch[1];
    }
    const displayName = rawName.replace(DISPLAY_SUFFIX, "").trim() || baseId;
    let group = groups.get(baseId);
    if (!group) {
      group = { displayName, levels: new Set<ThinkingLevel>() };
      groups.set(baseId, group);
    }
    if (group.displayName === baseId && displayName !== baseId) {
      group.displayName = displayName;
    }
    if (level) group.levels.add(level);
  }
  return [...groups.entries()].map(([id, group]) => {
    const thinkingLevels =
      group.levels.size > 0 ? sortLevels(group.levels) : (["off"] as ThinkingLevel[]);
    const defaultThinkingLevel = defaultLevelFor(thinkingLevels);
    return {
      id,
      displayName: group.displayName,
      thinkingLevels,
      ...(defaultThinkingLevel ? { defaultThinkingLevel } : {}),
    };
  });
}

/**
 * Argument fragment for `--model` / `--effort`. A model id that already
 * carries an effort suffix is passed through untouched; a base id gets
 * `--effort` only for efforts the CLI accepts as a flag (`none`/`minimal` are
 * omitted so the CLI's own default applies).
 */
export function antigravityCliModelArgs(
  modelId: string,
  thinkingLevel?: ThinkingLevel,
): string[] {
  const trimmed = modelId.trim();
  if (!trimmed) return [];
  if (/-(none|minimal|low|medium|high|xhigh|max)$/i.test(trimmed)) {
    return ["--model", trimmed];
  }
  const args = ["--model", trimmed];
  if (
    thinkingLevel === "low" ||
    thinkingLevel === "medium" ||
    thinkingLevel === "high" ||
    thinkingLevel === "xhigh" ||
    thinkingLevel === "max"
  ) {
    args.push("--effort", thinkingLevel);
  }
  return args;
}

/** True when a MoA picker option id points at the Antigravity CLI provider. */
export function isAntigravityCliOptionId(optionId: string): boolean {
  return optionId.startsWith(ANTIGRAVITY_CLI_OPTION_PREFIX);
}

/**
 * Parse the `agy login --status` stdout. The CLI prints
 * `Signed in as <account> (Google OAuth).` when signed in.
 */
export function parseAntigravityCliLoginStatus(output: string): {
  signedIn: boolean;
  account?: string;
} {
  const match = output.match(/Signed in as\s+(\S+)/i);
  if (match) return { signedIn: true, account: match[1] };
  return { signedIn: false };
}

/** Parse the first version token from `agy --version` stdout. */
export function parseAntigravityCliVersion(output: string): string | undefined {
  const match = output.match(/\b(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/);
  return match?.[1];
}
