/**
 * Pure helpers for the MoA settings summary card and configuration dialog.
 *
 * Imports only shared contract constants and sibling helpers so `node --test`
 * can import this module directly (see `test/moa-settings-dialog.test.mjs`).
 * All edits to the config itself still go through `moa-settings.ts`; this
 * file only derives display values and model-select option lists from an
 * already-loaded config.
 */
import type {
  MoaConfig,
  MoaModelGroup,
  MoaRoute,
  ThinkingLevel,
} from "@pi-desktop/shared";
import { decisionModelOf, effectiveDecisionModel, enabledRoutes, primaryRoute } from "./moa-settings";

export const MODEL_VALUE_SEPARATOR = "\u0000";

export type MoaTranslate = (key: string, options?: Record<string, string | number>) => string;

export type MoaModelOption = { id: string; label: string };

export function decodeModelValue(value: string): { providerId: string; modelId: string } {
  const separator = value.indexOf(MODEL_VALUE_SEPARATOR);
  if (separator < 0) return { providerId: "", modelId: "" };
  return {
    providerId: value.slice(0, separator),
    modelId: value.slice(separator + 1),
  };
}

export function encodeModelValue(providerId: string, modelId: string): string {
  return providerId && modelId ? `${providerId}${MODEL_VALUE_SEPARATOR}${modelId}` : "";
}

export function modelLabelFor(
  modelOptions: ReadonlyArray<MoaModelOption>,
  providerId: string,
  modelId: string,
): string {
  const id = encodeModelValue(providerId, modelId);
  return modelOptions.find((option) => option.id === id)?.label ?? modelId;
}

/**
 * Options for a model picker: the stored binding stays visible (marked
 * unavailable) even when its provider no longer offers it, followed by the
 * explicit "choose a model" entry and the available models.
 */
export function modelSelectOptions(
  modelOptions: ReadonlyArray<MoaModelOption>,
  currentValue: string,
  t: MoaTranslate,
): Array<{ id: string; label: string }> {
  return [
    ...(currentValue && !modelOptions.some((option) => option.id === currentValue)
      ? [
          {
            id: currentValue,
            label: t("settings.strategyReferenceUnavailable", {
              label: currentValue.replace(MODEL_VALUE_SEPARATOR, " · "),
            }),
          },
        ]
      : []),
    { id: "", label: t("settings.moa.routeModelNone") },
    ...modelOptions,
  ];
}

export type MoaSummary =
  | { configured: false }
  | {
      configured: true;
      groupId: string;
      defaultGroupName: string;
      referenceCount: number;
      decisionFollowsPrimary: boolean;
      decisionLabel: string;
    };

/**
 * The group a one-line summary describes: the default group when it still
 * exists, otherwise the first enabled group (the same fallback the runtime
 * uses), otherwise the first stored group.
 */
export function summaryGroupOf(config: MoaConfig): MoaModelGroup | null {
  if (config.modelGroups.length === 0) return null;
  const byDefault = config.defaultGroupId
    ? config.modelGroups.find((group) => group.id === config.defaultGroupId)
    : undefined;
  return (
    byDefault ??
    config.modelGroups.find((group) => group.enabled !== false) ??
    config.modelGroups[0]
  );
}

/** Describe the saved config in one line's worth of structured data. */
export function summarizeMoaConfig(
  config: MoaConfig,
  labelForModel: (providerId: string, modelId: string) => string = (_providerId, modelId) =>
    modelId,
): MoaSummary {
  const group = summaryGroupOf(config);
  if (!group) return { configured: false };
  const enabled = enabledRoutes(group);
  const referenceCount = Math.max(0, enabled.length - (primaryRoute(group) ? 1 : 0));
  const decision = decisionModelOf(config);
  const followsPrimary = decision.mode !== "explicit";
  const followed = effectiveDecisionModel(config);
  const decisionLabel = followsPrimary
    ? followed
      ? labelForModel(followed.providerId, followed.modelId)
      : ""
    : decision.modelId
      ? labelForModel(decision.providerId ?? "", decision.modelId)
      : decision.providerId ?? "";
  return {
    configured: true,
    groupId: group.id,
    defaultGroupName: group.name.trim() || group.id,
    referenceCount,
    decisionFollowsPrimary: followsPrimary,
    decisionLabel,
  };
}

export function formatMoaSummary(summary: MoaSummary, t: MoaTranslate): string {
  if (!summary.configured) return t("settings.moa.summaryUnconfigured");
  return t("settings.moa.summaryLine", {
    group: summary.defaultGroupName,
    references: summary.referenceCount,
    decision: summary.decisionFollowsPrimary
      ? t("settings.moa.decisionFollowPrimary")
      : summary.decisionLabel,
  });
}

/** Group selected when the dialog opens: the default group, else the first one. */
export function initialSelectedGroupId(config: MoaConfig): string | null {
  const group = summaryGroupOf(config);
  return group ? group.id : null;
}

/** Keep a valid selection after a group is removed. */
export function selectedGroupAfterRemoval(
  config: MoaConfig,
  removedGroupId: string,
  selectedGroupId: string | null,
): string | null {
  const remaining = config.modelGroups.filter((group) => group.id !== removedGroupId);
  if (selectedGroupId !== removedGroupId && remaining.some((group) => group.id === selectedGroupId)) {
    return selectedGroupId;
  }
  return remaining[0]?.id ?? null;
}

/** Routes of a group other than its primary (first enabled) route. */
export function referenceRoutes(group: MoaModelGroup): MoaRoute[] {
  const primary = primaryRoute(group);
  return group.routes.filter((route) => route.id !== primary?.id);
}

export type ThinkingChoice = { levels: ThinkingLevel[]; value: ThinkingLevel };

export type ThinkingLevelsFor = (providerId: string, modelId: string) => ThinkingLevel[];

export type ThinkingClamp = (
  requested: unknown,
  levels: readonly ThinkingLevel[],
) => ThinkingLevel;

/** Thinking ladder and clamped value for one route or decision binding. */
export function thinkingChoice(
  thinkingLevelsFor: ThinkingLevelsFor,
  clamp: ThinkingClamp,
  providerId: string,
  modelId: string,
  level: ThinkingLevel | undefined,
): ThinkingChoice {
  const levels: ThinkingLevel[] =
    providerId && modelId ? thinkingLevelsFor(providerId, modelId) : ["off"];
  return { levels, value: clamp(level, levels) };
}

// Default thresholds come from the shared MoA contract; re-exported here so the
// dialog view and its tests read one source of truth.
export {
  MOA_DEFAULT_EXECUTION_SCORE_THRESHOLD,
  MOA_DEFAULT_PROPOSAL_SCORE_THRESHOLD,
} from "@pi-desktop/shared";

/** Text shown in a threshold input; absent stays blank (placeholder shows). */
export function thresholdText(value: number | undefined): string {
  return value === undefined ? "" : String(value);
}

/**
 * Parse a threshold input: blank clears the override, a finite number is
 * written (range validation happens on save), non-numeric text is ignored.
 */
export function parseThresholdInput(
  raw: string,
): { ok: true; value: number | undefined } | { ok: false } {
  const text = raw.trim();
  if (text === "") return { ok: true, value: undefined };
  const value = Number(text);
  if (!Number.isFinite(value)) return { ok: false };
  return { ok: true, value };
}
