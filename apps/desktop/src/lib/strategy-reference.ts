import {
  nearestSupportedThinkingLevel,
  parseThinkingLevel,
  THINKING_LEVELS,
  type ModelInfo,
  type ProviderPublic,
  type ThinkingLevel,
} from "@pi-desktop/shared";
import { thinkingProviderForModel } from "../features/chat/composer/model.ts";
import { providerThinkingLevels } from "./session-thinking.ts";

/**
 * Canonical thinking ladder the Strategy reference picker offers for one
 * model: `off` always, then the model's effective supported levels in order.
 */
export function strategyReferenceThinkingLevels(
  provider: ProviderPublic | undefined,
  modelId: string,
  modelCatalog: readonly ModelInfo[] | undefined,
): ThinkingLevel[] {
  const projected = thinkingProviderForModel(provider, modelId, modelCatalog);
  const supported = providerThinkingLevels(projected);
  return THINKING_LEVELS.filter((level) => level === "off" || supported.includes(level));
}

/** Clamp a stored or chosen level onto a reference model's offered ladder. */
export function clampedStrategyReferenceThinking(
  requested: unknown,
  levels: readonly ThinkingLevel[],
): ThinkingLevel {
  return nearestSupportedThinkingLevel(parseThinkingLevel(requested), levels);
}
