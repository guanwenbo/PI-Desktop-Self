import { describe, expect, it } from "vitest";
import {
  antigravityCliModelArgs,
  isAntigravityCliOptionId,
  parseAntigravityCliLoginStatus,
  parseAntigravityCliModels,
  parseAntigravityCliVersion,
} from "./antigravity-cli.js";
import {
  cliAllowedThinkingLevels,
  cliDelegationLaunchBackends,
  isCliModelAllowed,
} from "./cli-delegation.js";

describe("antigravity CLI model listing", () => {
  it("groups suffixed ids into families with their effort ladder", () => {
    const models = parseAntigravityCliModels(
      [
        "Fetching available models...",
        "gemini-4-neon-high\tGemini Neon (High)",
        "gemini-4-neon-xhigh\tGemini Neon (XHigh)",
        "gemini-4-neon-medium\tGemini Neon (Medium)",
        "gemini-4-neon-low\tGemini Neon (Low)",
        "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
        "gemini-pro-orchestrator\tOrchestrator (Carbon)",
        "claude-opus-5-5-low\tClaude Opus 5.5 (Low)",
        "claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)",
        "claude-opus-5-5-high\tClaude Opus 5.5 (High)",
      ].join("\n"),
    );
    expect(models).toEqual([
      {
        id: "gemini-4-neon",
        displayName: "Gemini Neon",
        thinkingLevels: ["low", "medium", "high", "xhigh"],
        defaultThinkingLevel: "medium",
      },
      {
        id: "claude-opus-5-5",
        displayName: "Claude Opus 5.5",
        thinkingLevels: ["low", "medium", "high"],
        defaultThinkingLevel: "medium",
      },
    ]);
  });

  it("keeps a model without suffix as a single off-ladder entry", () => {
    const models = parseAntigravityCliModels("gemini-flash-only\tGemini Flash Only");
    expect(models).toEqual([
      {
        id: "gemini-flash-only",
        displayName: "Gemini Flash Only",
        thinkingLevels: ["off"],
        defaultThinkingLevel: "off",
      },
    ]);
  });
});

describe("antigravity CLI arguments", () => {
  it("passes base model plus --effort for a supported level", () => {
    expect(antigravityCliModelArgs("claude-opus-5-5", "high")).toEqual([
      "--model",
      "claude-opus-5-5",
      "--effort",
      "high",
    ]);
  });

  it("does not pass --effort for off/minimal", () => {
    expect(antigravityCliModelArgs("claude-opus-5-5", "off")).toEqual([
      "--model",
      "claude-opus-5-5",
    ]);
    expect(antigravityCliModelArgs("claude-opus-5-5", "minimal")).toEqual([
      "--model",
      "claude-opus-5-5",
    ]);
  });

  it("passes a suffixed id untouched (CLI rejects a conflicting --effort)", () => {
    expect(antigravityCliModelArgs("claude-opus-5-5-high", "medium")).toEqual([
      "--model",
      "claude-opus-5-5-high",
    ]);
  });

  it("recognizes the synthetic provider option prefix", () => {
    expect(isAntigravityCliOptionId("antigravity-cli\u0000claude-opus-5-5")).toBe(true);
    expect(isAntigravityCliOptionId("p-main\u0000m")).toBe(false);
  });
});

describe("antigravity CLI status parsing", () => {
  it("parses the signed-in account and version", () => {
    expect(
      parseAntigravityCliLoginStatus("Signed in as user@example.com (Google OAuth).\n"),
    ).toEqual({ signedIn: true, account: "user@example.com" });
    expect(parseAntigravityCliLoginStatus("Please sign in")).toEqual({ signedIn: false });
    expect(parseAntigravityCliVersion("agy version 1.6.4\n")).toBe("1.6.4");
  });
});

describe("CLI delegation launch backends", () => {
  it("returns only enabled backends with normalized fields", () => {
    expect(
      cliDelegationLaunchBackends({
        backends: {
          "antigravity-cli": {
            enabled: true,
            binaryPath: " /opt/agy ",
            modelId: " claude-opus-5-5 ",
            thinkingLevel: "high",
          },
        },
      }),
    ).toEqual([
      {
        id: "antigravity-cli",
        displayName: "Antigravity CLI",
        binaryPath: "/opt/agy",
        modelId: "claude-opus-5-5",
        thinkingLevel: "high",
      },
    ]);
    expect(cliDelegationLaunchBackends({ backends: { "antigravity-cli": { enabled: false } } })).toEqual([]);
    expect(cliDelegationLaunchBackends(undefined)).toEqual([]);
  });
});

describe("CLI model and effort scope", () => {
  it("treats absent or empty scope as unrestricted", () => {
    expect(isCliModelAllowed(undefined, "claude-opus-5-5")).toBe(true);
    expect(isCliModelAllowed({}, "claude-opus-5-5")).toBe(true);
    expect(isCliModelAllowed({ allowedModels: [] }, "claude-opus-5-5")).toBe(true);
    expect(cliAllowedThinkingLevels(undefined, ["low", "high"])).toEqual(["low", "high"]);
  });

  it("restricts models and intersects thinking levels", () => {
    const scope = { allowedModels: ["claude-opus-5-5"], allowedThinkingLevels: ["high" as const] };
    expect(isCliModelAllowed(scope, "claude-opus-5-5")).toBe(true);
    expect(isCliModelAllowed(scope, "gemini-4-neon")).toBe(false);
    expect(
      cliAllowedThinkingLevels(scope, ["low", "medium", "high"]),
    ).toEqual(["high"]);
  });

  it("carries allowed scope fields into launch backends", () => {
    expect(
      cliDelegationLaunchBackends({
        backends: {
          "antigravity-cli": {
            enabled: true,
            allowedModels: ["claude-opus-5-5"],
            allowedThinkingLevels: ["high"],
          },
        },
      })[0],
    ).toMatchObject({
      allowedModels: ["claude-opus-5-5"],
      allowedThinkingLevels: ["high"],
    });
  });
});
