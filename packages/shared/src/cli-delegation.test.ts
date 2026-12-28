import { describe, expect, it } from "vitest";
import {
  cliDelegationScopeError,
  splitCliModelIdEffort,
  type CliBackendSettings,
} from "./cli-delegation.js";

describe("splitCliModelIdEffort", () => {
  it("splits a suffixed Antigravity CLI model id into base id and effort", () => {
    expect(splitCliModelIdEffort("claude-opus-5-5-high")).toEqual({
      baseId: "claude-opus-5-5",
      thinkingLevel: "high",
    });
    expect(splitCliModelIdEffort("gemini-4-neon-none")).toEqual({
      baseId: "gemini-4-neon",
      thinkingLevel: "off",
    });
  });

  it("leaves a bare model id untouched", () => {
    expect(splitCliModelIdEffort("gemini-4-neon")).toEqual({ baseId: "gemini-4-neon" });
  });
});

describe("cliDelegationScopeError", () => {
  const scoped: Pick<CliBackendSettings, "allowedModels" | "allowedThinkingLevels"> = {
    allowedModels: ["claude-opus-5-5"],
    allowedThinkingLevels: ["low"],
  };

  it("accepts an in-scope target and rejects out-of-scope ones", () => {
    expect(
      cliDelegationScopeError(scoped, {
        modelId: "claude-opus-5-5",
        thinkingLevel: "low",
      }),
    ).toBeUndefined();
    expect(
      cliDelegationScopeError(scoped, {
        modelId: "gemini-4-neon",
        thinkingLevel: "low",
      }),
    ).toBe("model_not_allowed");
    expect(
      cliDelegationScopeError(scoped, {
        modelId: "claude-opus-5-5",
        thinkingLevel: "high",
      }),
    ).toBe("thinking_level_not_allowed");
  });

  it("rejects unresolved targets when a scope list is configured", () => {
    expect(cliDelegationScopeError(scoped, { thinkingLevel: "low" })).toBe("model_required");
    expect(cliDelegationScopeError(scoped, { modelId: "claude-opus-5-5" })).toBe(
      "thinking_level_required",
    );
  });

  it("validates the effort suffix embedded in a model id against the level scope", () => {
    expect(
      cliDelegationScopeError(scoped, { modelId: "claude-opus-5-5-low" }),
    ).toBeUndefined();
    expect(
      cliDelegationScopeError(scoped, { modelId: "claude-opus-5-5-high" }),
    ).toBe("thinking_level_not_allowed");
    expect(
      cliDelegationScopeError(scoped, { modelId: "gemini-4-neon-low" }),
    ).toBe("model_not_allowed");
  });

  it("treats absent or empty scopes as unrestricted", () => {
    expect(cliDelegationScopeError({}, {})).toBeUndefined();
    expect(
      cliDelegationScopeError(
        { allowedModels: [], allowedThinkingLevels: [] },
        { thinkingLevel: "max" },
      ),
    ).toBeUndefined();
  });
});
