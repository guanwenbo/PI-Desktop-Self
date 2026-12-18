import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { createHeadlessLaunchResolver, type HostProviderRecord } from "./launch-resolver.js";
type MoaLaunchShape = {
  revision: number;
  group: { id: string; name: string; routes: Array<{ id: string; providerId: string; modelId: string; thinkingLevel?: string }> };
  providers: Record<string, { id: string; modelId: string; apiKey: string }>;
  decisionModel?: { mode: string; providerId: string; modelId: string; thinkingLevel: string };
  decisionProvider?: { id: string; modelId: string; apiKey: string };
  thresholds?: Record<string, unknown>;
  verifier?: Record<string, unknown>;
  referenceLimits?: Record<string, unknown>;
};

type Call = { method: string; params: Record<string, unknown> };

function hostWith(providers: HostProviderRecord[], secrets: Record<string, string> = {}) {
  const calls: Call[] = [];
  return {
    calls,
    host: {
      async call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
        calls.push({ method, params });
        switch (method) {
          case "commandShells.list":
            return {
              configuredId: null,
              effective: { id: "bash", label: "bash", available: true, dialect: "posix", isDefault: true },
              fallback: true,
              choices: [{ id: "bash", label: "bash", available: true, dialect: "posix", isDefault: true }],
            } as T;
          case "providers.list":
            return { providers } as T;
          case "providers.getSecret":
            return { value: secrets[String(params.id)] } as T;
          case "skills.active":
            return { skills: [{ id: "review", name: "Review", enabled: true, description: "Review code" }] } as T;
          case "agents.active":
            return { subagents: [] } as T;
          case "agents.disabledBuiltins":
            return { disabled: [] } as T;
          case "project.group.context":
            return { context: null } as T;
          case "project.memory.get":
            return { memory: { content: "remember me" } } as T;
          default:
            throw new Error(`unexpected ${method}`);
        }
      },
    },
  };
}

const provider: HostProviderRecord = {
  id: "p1",
  name: "OpenAI",
  vendorKey: "openai",
  baseUrl: "https://api.openai.com/v1",
  models: [
    { id: "gpt-a", contextWindow: 128_000, maxTokens: 8_192, thinkingLevels: ["off"], defaultThinkingLevel: null, availableForSubagents: false },
  ],
  authKind: "api_key",
  hasSecret: true,
  enabled: true,
};

describe("createHeadlessLaunchResolver", () => {
  it("resolves the session's provider, its secret, the shell, skills and project memory", async () => {
    const { host, calls } = hostWith([provider], { p1: "sk-test" });
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    const launch = await resolver.resolve(
      "s1",
      { providerId: "p1", modelId: "gpt-a", projectPath: "/work/project" },
      { defaultMode: "agent" },
    );
    expect(launch.providerId).toBe("p1");
    expect(launch.modelId).toBe("gpt-a");
    expect(launch.projectPath).toBe("/work/project");
    expect(launch.sidecarParams.provider.apiKey).toBe("sk-test");
    expect(launch.sidecarParams.provider.modelConfig?.name).toBe("gpt-a");
    expect(launch.sidecarParams.scratchDir).toBe(join("/data", "scratch", "s1"));
    expect(launch.sidecarParams.pluginSkills).toEqual([{ id: "review", name: "Review", description: "Review code" }]);
    expect(launch.sidecarParams.pluginTools).toEqual([]);
    expect(launch.sidecarParams.projectMemory).toBe("remember me");
    expect(launch.sidecarParams.commandShell).toMatchObject({ id: "bash" });
    expect(launch.sidecarParams.infiniteProviderRetry).toBe(false);
    expect(calls.some((call) => call.method === "providers.getSecret")).toBe(true);
  });

  it("uses only the full wire ID binding for a routed model, retaining its request ID", async () => {
    const routedId = "proxy/model";
    const row: HostProviderRecord = {
      ...provider,
      models: [
        { id: "model", contextWindow: 16_000, contextWindowSource: "user", maxTokens: 2_048, thinkingLevels: ["off"], defaultThinkingLevel: "off" },
        { id: " PROXY/MODEL ", contextWindow: 32_000, contextWindowSource: "user", maxTokens: 4_096, thinkingLevels: ["high"], defaultThinkingLevel: "high" },
      ],
    };
    const { host } = hostWith([row], { p1: "sk-test" });
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    const routed = await resolver.resolve("s1", { providerId: "p1", modelId: routedId }, {});
    expect(routed.modelId).toBe(routedId);
    expect(routed.sidecarParams.provider.modelId).toBe(routedId);
    expect(routed.sidecarParams.provider.modelConfig).toMatchObject({ name: routedId, contextWindow: 32_000, maxTokens: 4_096 });
    expect(routed.sidecarParams.thinkingLevel).toBe("high");

    const plain = await resolver.resolve("s1", { providerId: "p1", modelId: "model" }, {});
    expect(plain.sidecarParams.provider.modelConfig).toMatchObject({ name: "model", contextWindow: 16_000, maxTokens: 2_048 });
    expect(plain.sidecarParams.thinkingLevel).toBe("off");

    row.models = [row.models![0]];
    const unbound = await resolver.resolve("s1", { providerId: "p1", modelId: routedId }, {});
    expect(unbound.sidecarParams.provider.modelConfig).toMatchObject({ name: routedId, contextWindow: 128_000, maxTokens: 8_192 });
    expect(unbound.sidecarParams.thinkingLevel).toBe("off");
    expect(unbound.sidecarParams.provider.modelId).toBe(routedId);
  });

  it("forwards the opt-in infinite provider retry setting", async () => {
    const { host } = hostWith([provider], { p1: "sk-test" });
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    const launch = await resolver.resolve(
      "s1",
      { providerId: "p1", modelId: "gpt-a" },
      { defaultMode: "agent", infiniteProviderRetry: true },
    );
    expect(launch.sidecarParams.infiniteProviderRetry).toBe(true);
  });

  it("falls back to the default provider and refuses a provider without a secret", async () => {
    const { host } = hostWith([provider, { ...provider, id: "p2", name: "Other", hasSecret: false }], { p1: "sk" });
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    const launch = await resolver.resolve("s1", {}, { defaultProviderId: "p1", defaultModelId: "gpt-a" });
    expect(launch.providerId).toBe("p1");
    await expect(resolver.resolve("s1", { providerId: "p2", modelId: "gpt-a" }, {})).rejects.toMatchObject({
      errorCode: "PROVIDER_SECRET_MISSING",
    });
  });

  it("refuses vendor accounts and plugin agents, which need the desktop", async () => {
    const { host } = hostWith([{ ...provider, authKind: "oauth" }]);
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    await expect(resolver.resolve("s1", { providerId: "p1" }, {})).rejects.toMatchObject({ errorCode: "MODEL_NOT_CONFIGURED" });
    await expect(resolver.resolve("s1", { providerId: "extension-agent:plugin.x%2Fagent" }, {})).rejects.toMatchObject({
      errorCode: "MODEL_NOT_CONFIGURED",
    });
  });

  it("fails with a typed error when no provider exists or the host is gone", async () => {
    const { host } = hostWith([]);
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    await expect(resolver.resolve("s1", {}, {})).rejects.toMatchObject({ errorCode: "MODEL_NOT_CONFIGURED" });
    const offline = createHeadlessLaunchResolver({ getHost: () => null, dataDir: "/data", log: () => undefined });
    await expect(offline.resolve("s1", {}, {})).rejects.toMatchObject({ errorCode: "HOST_UNAVAILABLE" });
  });

  it("resolves the strategy reference model for a headless Strategy launch and warns on refusals", async () => {
    const reference: HostProviderRecord = {
      ...provider,
      id: "ref",
      name: "Reference",
      models: [
        { id: "ref-model", contextWindow: 128_000, maxTokens: 8_192, thinkingLevels: ["off", "low", "high"], defaultThinkingLevel: null, availableForSubagents: false },
      ],
      hasSecret: true,
    };
    const warnings: string[] = [];
    const capture = (level: string, message: string) => {
      if (level === "warn") warnings.push(message);
    };
    const { host } = hostWith([provider, reference], { p1: "sk-main", ref: "sk-ref" });
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: capture });
    const settings = { defaultMode: "agent", strategyReference: { providerId: "ref", modelId: "ref-model" } };

    const strategy = await resolver.resolve("s1", { providerId: "p1", modelId: "gpt-a" }, settings, { mode: "strategy" });
    expect(strategy.sidecarParams.strategyReference).toMatchObject({ id: "ref", modelId: "ref-model", apiKey: "sk-ref" });
    expect(strategy.sidecarParams.strategyConsultLog).toBe(join("/data", "logs", "moa-consult.jsonl"));
    expect(strategy.sidecarParams.strategyReferenceThinkingLevel).toBe("off");

    // A configured thinking level is clamped onto the reference model's ladder
    // and passed to the sidecar with the reference.
    const thoughtful = await resolver.resolve(
      "s1",
      { providerId: "p1", modelId: "gpt-a" },
      { ...settings, strategyReference: { providerId: "ref", modelId: "ref-model", thinkingLevel: "high" } },
      { mode: "strategy" },
    );
    expect(thoughtful.sidecarParams.strategyReferenceThinkingLevel).toBe("high");

    // Agent mode never reads the reference.
    warnings.length = 0;
    const agent = await resolver.resolve("s1", { providerId: "p1", modelId: "gpt-a" }, settings, { mode: "agent" });
    expect(agent.sidecarParams.strategyReference).toBeUndefined();
    expect(warnings).toEqual([]);

    // A vendor-account reference cannot be signed by a headless host.
    const { host: oauthHost } = hostWith([provider, { ...reference, authKind: "oauth" }], { p1: "sk-main" });
    const oauthResolver = createHeadlessLaunchResolver({ getHost: () => oauthHost, dataDir: "/data", log: capture });
    const oauth = await oauthResolver.resolve("s1", { providerId: "p1", modelId: "gpt-a" }, settings, { mode: "strategy" });
    expect(oauth.sidecarParams.strategyReference).toBeUndefined();
    expect(warnings).toContain("strategy reference provider needs a vendor account a headless host cannot sign");
  });

  it("migrates a legacy strategyReference into an MoA group for a headless Strategy launch", async () => {
    const reference: HostProviderRecord = {
      ...provider,
      id: "ref",
      name: "Reference",
      models: [
        { id: "ref-model", contextWindow: 128_000, maxTokens: 8_192, thinkingLevels: ["off", "low", "high"], defaultThinkingLevel: null, availableForSubagents: false },
      ],
      hasSecret: true,
    };
    const { host } = hostWith([provider, reference], { p1: "sk-main", ref: "sk-ref" });
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    const launch = await resolver.resolve(
      "s1",
      { providerId: "p1", modelId: "gpt-a" },
      { defaultMode: "agent", strategyReference: { providerId: "ref", modelId: "ref-model", thinkingLevel: "high" } },
      { mode: "strategy" },
    );
    const moa = launch.sidecarParams.moa as MoaLaunchShape | undefined;
    expect(moa).toBeDefined();
    expect(moa!.revision).toBe(0);
    expect(moa!.group.id).toBe("legacy-strategy-reference");
    expect(moa!.group.routes).toEqual([
      { id: "primary", providerId: "p1", modelId: "gpt-a", thinkingLevel: "off" },
      { id: "reference", providerId: "ref", modelId: "ref-model", thinkingLevel: "high" },
    ]);
    expect(moa!.providers.primary).toMatchObject({ id: "p1", modelId: "gpt-a", apiKey: "sk-main" });
    expect(moa!.providers.reference).toMatchObject({ id: "ref", modelId: "ref-model", apiKey: "sk-ref" });
    expect(moa!.decisionModel).toBeUndefined();
    expect(moa!.decisionProvider).toBeUndefined();
    expect(launch.sidecarParams.strategyConsultLog).toBe(join("/data", "logs", "moa-consult.jsonl"));
  });

  it("prefers the session's MoA group override over the global default and skips non-strategy modes", async () => {
    const { host } = hostWith([provider], { p1: "sk-main" });
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    const settings = {
      defaultMode: "agent",
      moa: {
        modelGroups: [
          { id: "g-default", name: "Default", routes: [{ id: "p", providerId: "p1", modelId: "gpt-a" }] },
          { id: "g-session", name: "Session", routes: [{ id: "p", providerId: "p1", modelId: "gpt-a" }] },
        ],
        defaultGroupId: "g-default",
        revision: 3,
      },
    };
    const override = await resolver.resolve(
      "s1",
      { providerId: "p1", modelId: "gpt-a", moaGroupId: "g-session" },
      settings,
      { mode: "strategy" },
    );
    expect((override.sidecarParams.moa as MoaLaunchShape).group.id).toBe("g-session");

    const fallback = await resolver.resolve(
      "s1",
      { providerId: "p1", modelId: "gpt-a" },
      settings,
      { mode: "strategy" },
    );
    expect((fallback.sidecarParams.moa as MoaLaunchShape).group.id).toBe("g-default");
    expect((fallback.sidecarParams.moa as MoaLaunchShape).revision).toBe(3);

    const agent = await resolver.resolve(
      "s1",
      { providerId: "p1", modelId: "gpt-a", moaGroupId: "g-session" },
      settings,
      { mode: "agent" },
    );
    expect(agent.sidecarParams.moa).toBeUndefined();
  });

  it("skips MoA routes whose provider or credential is unusable and warns without blocking launch", async () => {
    const oauthRef: HostProviderRecord = { ...provider, id: "oauth-ref", name: "OAuth Ref", authKind: "oauth", hasSecret: false };
    const noSecretRef: HostProviderRecord = { ...provider, id: "no-secret", name: "No Secret", hasSecret: false };
    const warnings: Array<{ message: string; data?: Record<string, unknown> }> = [];
    const { host } = hostWith([provider, oauthRef, noSecretRef], { p1: "sk-main" });
    const resolver = createHeadlessLaunchResolver({
      getHost: () => host,
      dataDir: "/data",
      log: (level, message, data) => {
        if (level === "warn") warnings.push({ message, data });
      },
    });
    const settings = {
      moa: {
        modelGroups: [
          {
            id: "g1",
            name: "Group",
            routes: [
              { id: "primary", providerId: "p1", modelId: "gpt-a" },
              { id: "missing", providerId: "ghost", modelId: "ghost-model" },
              { id: "oauth", providerId: "oauth-ref", modelId: "gpt-a" },
              { id: "no-credential", providerId: "no-secret", modelId: "gpt-a" },
            ],
          },
        ],
        defaultGroupId: "g1",
        revision: 1,
      },
    };
    const launch = await resolver.resolve("s1", { providerId: "p1", modelId: "gpt-a" }, settings, { mode: "strategy" });
    const moa = launch.sidecarParams.moa as MoaLaunchShape;
    expect(moa.group.routes.map((route) => route.id)).toEqual(["primary"]);
    expect(Object.keys(moa.providers)).toEqual(["primary"]);
    expect(warnings.some((w) => w.data?.routeId === "missing" && w.message.includes("missing or disabled"))).toBe(true);
    expect(warnings.some((w) => w.data?.routeId === "oauth" && w.message.includes("vendor account"))).toBe(true);
    expect(warnings.some((w) => w.data?.routeId === "no-credential" && w.message.includes("no stored credential"))).toBe(true);
  });

  it("disables MoA for the session when the primary route cannot be resolved", async () => {
    const oauthMain: HostProviderRecord = { ...provider, id: "oauth-main", authKind: "oauth", hasSecret: false };
    const warnings: string[] = [];
    const { host } = hostWith([provider, oauthMain], { p1: "sk-main" });
    const resolver = createHeadlessLaunchResolver({
      getHost: () => host,
      dataDir: "/data",
      log: (level, message) => {
        if (level === "warn") warnings.push(message);
      },
    });
    const settings = {
      moa: {
        modelGroups: [
          {
            id: "g1",
            name: "Group",
            routes: [
              { id: "primary", providerId: "oauth-main", modelId: "gpt-a" },
              { id: "reference", providerId: "p1", modelId: "gpt-a" },
            ],
          },
        ],
        defaultGroupId: "g1",
        revision: 1,
      },
    };
    const launch = await resolver.resolve("s1", { providerId: "p1", modelId: "gpt-a" }, settings, { mode: "strategy" });
    expect(launch.sidecarParams.moa).toBeUndefined();
    expect(warnings).toContain("moa primary route is unavailable; MoA is disabled for this session");
  });

  it("falls back to the default group when the session override is gone, and carries decision/tuning fields", async () => {
    const decision: HostProviderRecord = {
      ...provider,
      id: "dec",
      name: "Decision",
      models: [
        { id: "dec-model", contextWindow: 64_000, maxTokens: 4_096, thinkingLevels: ["off", "low"], defaultThinkingLevel: null, availableForSubagents: false },
      ],
      hasSecret: true,
    };
    const warnings: string[] = [];
    const { host } = hostWith([provider, decision], { p1: "sk-main", dec: "sk-dec" });
    const resolver = createHeadlessLaunchResolver({
      getHost: () => host,
      dataDir: "/data",
      log: (level, message) => {
        if (level === "warn") warnings.push(message);
      },
    });
    const settings = {
      moa: {
        modelGroups: [{ id: "g1", name: "Group", routes: [{ id: "primary", providerId: "p1", modelId: "gpt-a" }] }],
        defaultGroupId: "g1",
        decisionModel: { mode: "explicit", providerId: "dec", modelId: "dec-model", thinkingLevel: "high" },
        thresholds: { executionScoreThreshold: 0.6, proposalScoreThreshold: 0.8, persistReferenceProposals: false },
        verifier: { interval: 5 },
        referenceLimits: { totalTimeoutMs: 120_000 },
        revision: 7,
      },
    };
    const launch = await resolver.resolve(
      "s1",
      { providerId: "p1", modelId: "gpt-a", moaGroupId: "deleted-group" },
      settings,
      { mode: "strategy" },
    );
    const moa = launch.sidecarParams.moa as MoaLaunchShape;
    expect(moa.group.id).toBe("g1");
    expect(moa.decisionModel).toEqual({ mode: "explicit", providerId: "dec", modelId: "dec-model", thinkingLevel: "low" });
    expect(moa.decisionProvider).toMatchObject({ id: "dec", modelId: "dec-model", apiKey: "sk-dec" });
    expect(moa.thresholds).toEqual({ executionScoreThreshold: 0.6, proposalScoreThreshold: 0.8, persistReferenceProposals: false });
    expect(moa.verifier).toEqual({ interval: 5 });
    expect(moa.referenceLimits).toEqual({ totalTimeoutMs: 120_000 });
    expect(moa.revision).toBe(7);
    expect(warnings).toContain("moa session group override is unusable; falling back to the default group");
  });

  it("does not assemble MoA when neither modelGroups nor strategyReference exists", async () => {
    const { host } = hostWith([provider], { p1: "sk-main" });
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    const launch = await resolver.resolve(
      "s1",
      { providerId: "p1", modelId: "gpt-a" },
      { defaultMode: "agent" },
      { mode: "strategy" },
    );
    expect(launch.sidecarParams.moa).toBeUndefined();
    expect(launch.sidecarParams.strategyConsultLog).toBeUndefined();
  });
});
