import { describe, expect, it } from "vitest";
import {
  attachMoaVendorAuth,
  parseMoaLaunchParams,
} from "./sidecar-moa.js";
import type { RuntimeMoaConfig, RuntimeProviderConfig } from "./runtime.js";

function primaryProvider(overrides: Record<string, unknown> = {}) {
  return {
    id: "provider-primary",
    name: "Primary",
    modelId: "primary-model",
    apiKey: "sk-primary",
    authKind: "api_key",
    supportsReasoning: true,
    supportedThinkingLevels: ["off", "high"],
    ...overrides,
  };
}

function referenceProvider(overrides: Record<string, unknown> = {}) {
  return {
    id: "provider-reference",
    name: "Reference",
    modelId: "reference-model",
    apiKey: "",
    authKind: "oauth",
    ...overrides,
  };
}

function validMoa(overrides: Record<string, unknown> = {}) {
  return {
    group: {
      id: "group-1",
      name: "Test group",
      routes: [
        { id: "primary", providerId: "provider-primary", modelId: "primary-model" },
        { id: "ref-a", providerId: "provider-reference", modelId: "reference-model", thinkingLevel: "high" },
      ],
    },
    providers: {
      primary: primaryProvider(),
      "ref-a": referenceProvider(),
    },
    revision: 3,
    ...overrides,
  };
}

describe("parseMoaLaunchParams", () => {
  it("passes a valid payload through as RuntimeMoaConfig", () => {
    const parsed = parseMoaLaunchParams(
      validMoa({
        decisionModel: { mode: "explicit", providerId: "provider-reference", modelId: "reference-model", thinkingLevel: "low" },
        decisionProvider: referenceProvider({ modelId: "reference-model" }),
        thresholds: { executionScoreThreshold: 0.5, proposalScoreThreshold: 0.7, persistReferenceProposals: false },
        verifier: { interval: 10 },
        referenceLimits: { totalTimeoutMs: 600000, firstOutputTimeoutMs: 300000, idleTimeoutMs: 60000, maxTokens: 64000, transientMaxAttempts: 3 },
      }),
    );
    expect(parsed.warning).toBeUndefined();
    expect(parsed.moa).toEqual({
      group: {
        id: "group-1",
        name: "Test group",
        routes: [
          { id: "primary", providerId: "provider-primary", modelId: "primary-model" },
          { id: "ref-a", providerId: "provider-reference", modelId: "reference-model", thinkingLevel: "high" },
        ],
      },
      providers: {
        primary: {
          id: "provider-primary",
          name: "Primary",
          modelId: "primary-model",
          apiKey: "sk-primary",
          authKind: "api_key",
          supportsReasoning: true,
          supportedThinkingLevels: ["off", "high"],
        },
        "ref-a": {
          id: "provider-reference",
          name: "Reference",
          modelId: "reference-model",
          apiKey: "",
          authKind: "oauth",
          supportsReasoning: false,
          supportedThinkingLevels: ["off"],
        },
      },
      decisionModel: {
        mode: "explicit",
        providerId: "provider-reference",
        modelId: "reference-model",
        thinkingLevel: "low",
      },
      decisionProvider: {
        id: "provider-reference",
        name: "Reference",
        modelId: "reference-model",
        apiKey: "",
        authKind: "oauth",
        supportsReasoning: false,
        supportedThinkingLevels: ["off"],
      },
      thresholds: { executionScoreThreshold: 0.5, proposalScoreThreshold: 0.7, persistReferenceProposals: false },
      verifier: { interval: 10 },
      referenceLimits: { totalTimeoutMs: 600000, firstOutputTimeoutMs: 300000, idleTimeoutMs: 60000, maxTokens: 64000, transientMaxAttempts: 3 },
      revision: 3,
    });
  });

  it("treats an absent or null payload as no MoA without a warning", () => {
    expect(parseMoaLaunchParams(undefined)).toEqual({});
    expect(parseMoaLaunchParams(null)).toEqual({});
  });

  it("drops wire-supplied resolveAuth and copies optional provider fields", () => {
    const parsed = parseMoaLaunchParams(
      validMoa({
        providers: {
          primary: primaryProvider({
            vendorKey: "anthropic",
            baseUrl: "https://api.example.test",
            apiStyle: "anthropic_messages",
            headers: { "x-test": "1" },
            modelConfig: { id: "primary-model" },
            resolveAuth: () => Promise.resolve({ apiKey: "forged" }),
          }),
          "ref-a": referenceProvider(),
        },
      }),
    );
    expect(parsed.warning).toBeUndefined();
    const primary = parsed.moa?.providers.primary;
    expect(primary).toMatchObject({
      vendorKey: "anthropic",
      baseUrl: "https://api.example.test",
      apiStyle: "anthropic_messages",
      headers: { "x-test": "1" },
      modelConfig: { id: "primary-model" },
    });
    expect(primary).not.toHaveProperty("resolveAuth");
  });

  it("degrades to no MoA with a warning for malformed payloads", () => {
    const cases: Array<[string, unknown]> = [
      ["non-object payload", "moa"],
      ["missing revision", validMoa({ revision: undefined })],
      ["negative revision", validMoa({ revision: -1 })],
      ["fractional revision", validMoa({ revision: 1.5 })],
      ["missing group", validMoa({ group: undefined })],
      ["group without id", validMoa({ group: { name: "g", routes: [{ id: "a", providerId: "p", modelId: "m" }] } })],
      ["disabled group", validMoa({ group: { id: "g", name: "g", enabled: false, routes: [{ id: "a", providerId: "p", modelId: "m" }] } })],
      ["empty routes", validMoa({ group: { id: "g", name: "g", routes: [] } })],
      ["route without model id", validMoa({ group: { id: "g", name: "g", routes: [{ id: "primary", providerId: "provider-primary" }] } })],
      [
        "duplicate route ids",
        validMoa({
          group: {
            id: "g",
            name: "g",
            routes: [
              { id: "same", providerId: "provider-primary", modelId: "primary-model" },
              { id: "same", providerId: "provider-reference", modelId: "reference-model" },
            ],
          },
        }),
      ],
      [
        "invalid route thinking level",
        validMoa({
          group: {
            id: "g",
            name: "g",
            routes: [{ id: "primary", providerId: "provider-primary", modelId: "primary-model", thinkingLevel: "turbo" }],
          },
        }),
      ],
      [
        "no enabled route",
        validMoa({
          group: {
            id: "g",
            name: "g",
            routes: [
              { id: "primary", providerId: "provider-primary", modelId: "primary-model", enabled: false },
            ],
          },
          providers: { primary: primaryProvider() },
        }),
      ],
      ["missing providers", validMoa({ providers: undefined })],
      ["missing route provider", validMoa({ providers: { primary: primaryProvider() } })],
      ["provider without model", validMoa({ providers: { primary: primaryProvider({ modelId: "" }), "ref-a": referenceProvider() } })],
      [
        "api-key provider without credential",
        validMoa({
          providers: {
            primary: primaryProvider({ apiKey: "", authKind: "api_key" }),
            "ref-a": referenceProvider(),
          },
        }),
      ],
      [
        "invalid decision mode",
        validMoa({ decisionModel: { mode: "guess" } }),
      ],
      [
        "explicit decision model missing fields",
        validMoa({ decisionModel: { mode: "explicit", modelId: "m" } }),
      ],
      [
        "explicit decision model without provider binding",
        validMoa({ decisionModel: { mode: "explicit", providerId: "provider-reference", modelId: "reference-model" } }),
      ],
      ["non-boolean threshold flag", validMoa({ thresholds: { persistReferenceProposals: "yes" } })],
      ["non-numeric threshold", validMoa({ thresholds: { executionScoreThreshold: "0.5" } })],
      ["zero verifier interval", validMoa({ verifier: { interval: 0 } })],
      ["non-integer verifier interval", validMoa({ verifier: { interval: 2.5 } })],
      ["non-integer retry attempts", validMoa({ referenceLimits: { transientMaxAttempts: 2.5 } })],
    ];
    for (const [label, payload] of cases) {
      const parsed = parseMoaLaunchParams(payload);
      expect(parsed.moa, label).toBeUndefined();
      expect(parsed.warning, label).toBeTruthy();
    }
  });

  it("keeps the parsed config identical across launches and changes with revision or providers", () => {
    const serialize = (payload: unknown) =>
      JSON.stringify(parseMoaLaunchParams(payload).moa ?? null);
    const stable = serialize(validMoa());
    expect(serialize(validMoa())).toBe(stable);
    // Revision change invalidates the runtime identity (firstMismatch "moa").
    expect(serialize(validMoa({ revision: 4 }))).not.toBe(stable);
    // Route provider change (e.g. credential or endpoint) also invalidates it.
    expect(
      serialize(
        validMoa({
          providers: {
            primary: primaryProvider({ baseUrl: "https://other.example.test" }),
            "ref-a": referenceProvider(),
          },
        }),
      ),
    ).not.toBe(stable);
  });
});

describe("attachMoaVendorAuth", () => {
  it("wraps every route provider and an explicit decision provider", () => {
    const parsed = parseMoaLaunchParams(
      validMoa({
        decisionModel: { mode: "explicit", providerId: "provider-reference", modelId: "reference-model" },
        decisionProvider: referenceProvider({ modelId: "reference-model" }),
      }),
    );
    const moa = parsed.moa as RuntimeMoaConfig;
    const wrapped: string[] = [];
    const result = attachMoaVendorAuth(moa, <T extends RuntimeProviderConfig>(provider: T): T => {
      wrapped.push(provider.id);
      return { ...provider, resolveAuth: () => Promise.resolve({ apiKey: `auth:${provider.id}` }) };
    });
    expect(wrapped.sort()).toEqual(["provider-primary", "provider-reference", "provider-reference"]);
    expect(typeof result.providers.primary.resolveAuth).toBe("function");
    expect(typeof result.providers["ref-a"].resolveAuth).toBe("function");
    expect(typeof result.decisionProvider?.resolveAuth).toBe("function");
    // The original parsed config is not mutated.
    expect(moa.providers.primary.resolveAuth).toBeUndefined();
  });

  it("leaves a follow-primary config without a decisionProvider wrapped", () => {
    const moa = parseMoaLaunchParams(validMoa()).moa as RuntimeMoaConfig;
    const result = attachMoaVendorAuth(moa, (provider) => provider);
    expect(result.decisionProvider).toBeUndefined();
    expect(Object.keys(result.providers).sort()).toEqual(["primary", "ref-a"]);
  });
});

describe("parseMoaLaunchParams: scoringGuidance", () => {
  it("passes a trimmed custom scoring guidance through", () => {
    const parsed = parseMoaLaunchParams(validMoa({ scoringGuidance: "  Prefer concrete steps.  " }));
    expect(parsed.warning).toBeUndefined();
    expect(parsed.moa?.scoringGuidance).toBe("Prefer concrete steps.");
  });

  it("omits blank or null guidance so the policy scoring prompt stays in use", () => {
    for (const value of [undefined, null, "", "   \n  "]) {
      const parsed = parseMoaLaunchParams(validMoa({ scoringGuidance: value }));
      expect(parsed.warning).toBeUndefined();
      expect(parsed.moa).toBeDefined();
      expect("scoringGuidance" in (parsed.moa ?? {})).toBe(false);
    }
  });

  it("rejects non-string and over-long guidance", () => {
    for (const [label, value] of [
      ["non-string", 42],
      ["over-long", "x".repeat(4001)],
    ] as const) {
      const parsed = parseMoaLaunchParams(validMoa({ scoringGuidance: value }));
      expect(parsed.moa, label).toBeUndefined();
      expect(parsed.warning, label).toMatch(/scoringGuidance/);
    }
    // 4000 characters after trimming is accepted.
    const limit = parseMoaLaunchParams(validMoa({ scoringGuidance: `  ${"x".repeat(4000)}  ` }));
    expect(limit.warning).toBeUndefined();
    expect(limit.moa?.scoringGuidance).toHaveLength(4000);
  });

  it("counts guidance length by Unicode code points, matching host-core", () => {
    // 4000 astral-plane emoji are 4000 code points (8000 UTF-16 code units):
    // the host accepts them, so the sidecar boundary must accept them too.
    const atLimit = parseMoaLaunchParams(
      validMoa({ scoringGuidance: "😀".repeat(4000) }),
    );
    expect(atLimit.warning).toBeUndefined();
    expect(Array.from(atLimit.moa?.scoringGuidance ?? "")).toHaveLength(4000);

    const overLimit = parseMoaLaunchParams(
      validMoa({ scoringGuidance: "😀".repeat(4001) }),
    );
    expect(overLimit.moa).toBeUndefined();
    expect(overLimit.warning).toMatch(/scoringGuidance/);
  });
});
