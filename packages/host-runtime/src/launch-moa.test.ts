import { describe, expect, it } from "vitest";
import { resolveHeadlessMoaLaunch } from "./launch-moa.js";

const primaryProvider = {
  id: "p1",
  name: "Provider 1",
  authKind: "none",
  modelId: "m1",
};

describe("resolveHeadlessMoaLaunch Antigravity CLI scope", () => {
  it("clamps CLI reference and explicit decision routes to the allowed thinking scope", async () => {
    const result = await resolveHeadlessMoaLaunch({
      sessionId: "s1",
      session: {},
      settings: {
        cliDelegation: {
          backends: {
            "antigravity-cli": {
              enabled: true,
              modelId: "claude-opus-5-5",
              allowedModels: ["claude-opus-5-5"],
              allowedThinkingLevels: ["low"],
            },
          },
        },
        moa: {
          defaultGroupId: "g1",
          modelGroups: [
            {
              id: "g1",
              name: "Group 1",
              routes: [
                { id: "primary", providerId: "p1", modelId: "m1", thinkingLevel: "medium" },
                {
                  id: "ref",
                  providerId: "antigravity-cli",
                  modelId: "claude-opus-5-5",
                  thinkingLevel: "high",
                },
              ],
            },
          ],
          decisionModel: {
            mode: "explicit",
            providerId: "antigravity-cli",
            modelId: "claude-opus-5-5",
            thinkingLevel: "high",
          },
        },
      },
      primary: { providerId: "p1", modelId: "m1" },
      providers: [primaryProvider],
      getSecret: async () => undefined,
      effectiveModelConfig: () => ({
        modelConfig: {} as never,
        capabilities: {
          supportsReasoning: true,
          supportedThinkingLevels: ["low", "medium", "high"],
        },
      }),
      log: () => undefined,
    });

    expect(result).toBeDefined();
    const ref = result?.group.routes.find((route) => route.id === "ref");
    expect(ref?.thinkingLevel).toBe("low");
    expect(result?.decisionModel?.thinkingLevel).toBe("low");
    expect(result?.providers["ref"]?.apiStyle).toBe("antigravity_cli");
    expect(result?.providers["ref"]?.supportedThinkingLevels).toEqual(["low"]);
  });

  it("drops a CLI reference route whose model is outside the allowed model scope", async () => {
    const result = await resolveHeadlessMoaLaunch({
      sessionId: "s2",
      session: {},
      settings: {
        cliDelegation: {
          backends: {
            "antigravity-cli": {
              enabled: true,
              allowedModels: ["claude-opus-5-5"],
              allowedThinkingLevels: ["low"],
            },
          },
        },
        moa: {
          defaultGroupId: "g1",
          modelGroups: [
            {
              id: "g1",
              name: "Group 1",
              routes: [
                { id: "primary", providerId: "p1", modelId: "m1", thinkingLevel: "medium" },
                {
                  id: "ref",
                  providerId: "antigravity-cli",
                  modelId: "gemini-4-neon",
                  thinkingLevel: "low",
                },
              ],
            },
          ],
        },
      },
      primary: { providerId: "p1", modelId: "m1" },
      providers: [primaryProvider],
      getSecret: async () => undefined,
      effectiveModelConfig: () => ({
        modelConfig: {} as never,
        capabilities: {
          supportsReasoning: true,
          supportedThinkingLevels: ["low", "medium", "high"],
        },
      }),
      log: () => undefined,
    });

    expect(result).toBeDefined();
    expect(result?.group.routes.some((route) => route.id === "ref")).toBe(false);
  });
});
