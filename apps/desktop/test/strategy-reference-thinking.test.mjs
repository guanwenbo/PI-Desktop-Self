import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const { clampedStrategyReferenceThinking, strategyReferenceThinkingLevels } = await import(
  "../src/lib/strategy-reference.ts"
);

function provider(overrides = {}) {
  return {
    id: "p",
    name: "P",
    vendorKey: "p",
    type: "openai_compatible",
    protocol: "openai",
    enabled: true,
    authKind: "api_key",
    hasSecret: true,
    supportedThinkingLevels: ["off", "low", "high"],
    models: [],
    ...overrides,
  };
}

test("reference thinking levels follow the model binding when present", () => {
  const row = provider({
    models: [
      {
        id: "m",
        thinkingLevels: ["off", "medium", "high"],
        contextWindow: 128_000,
        maxTokens: 8_192,
      },
    ],
  });
  assert.deepEqual(strategyReferenceThinkingLevels(row, "m", undefined), ["off", "medium", "high"]);
});

test("reference thinking levels use the catalog row for a models.dev model", () => {
  const row = provider({ supportedThinkingLevels: ["off", "low"] });
  const catalog = [
    {
      modelId: "m",
      displayName: "M",
      providerId: "p",
      catalogSource: "models.dev",
      reasoning: true,
      capabilities: ["reasoning"],
      supportedThinkingLevels: ["off", "low", "xhigh"],
    },
  ];
  assert.deepEqual(strategyReferenceThinkingLevels(row, "m", catalog), ["off", "low", "xhigh"]);
});

test("an unknown model keeps the generic ladder and clamping picks a supported level", () => {
  const row = provider({ supportedThinkingLevels: ["off", "low"] });
  const levels = strategyReferenceThinkingLevels(row, "unknown", undefined);
  assert.ok(levels.includes("off") && levels.includes("max"));
  assert.equal(clampedStrategyReferenceThinking("max", ["off", "low"]), "low");
  assert.equal(clampedStrategyReferenceThinking("high", ["off"]), "off");
  assert.equal(clampedStrategyReferenceThinking(undefined, ["off", "low", "high"]), "off");
});
