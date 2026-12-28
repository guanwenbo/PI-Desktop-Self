import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { repositoryRoot } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");

test("strategy launch assembles MoA config: override > default > legacy migration, drops failed routes, rewrites vendor bindings (T-20)", async () => {
  const temp = await mkdtemp(join(root, "apps/desktop/.moa-launch-test-"));
  const priorHome = process.env.HOME;
  process.env.HOME = temp;
  try {
    const bundle = join(temp, "session-launch.mjs");
    await build({
      entryPoints: [join(root, "apps/desktop/electron/main/runtime/session-launch.ts")],
      outfile: bundle,
      bundle: true,
      platform: "node",
      format: "esm",
      packages: "external",
      nodePaths: [join(root, "apps/desktop/node_modules")],
    });
    const { createSessionLaunchRuntime } = await import(pathToFileURL(bundle).href);

    const mainProvider = {
      id: "main-provider",
      name: "Main",
      vendorKey: "main",
      authKind: "api_key",
      apiStyle: "chat_completions",
      baseUrl: "http://127.0.0.1:11434/v1",
      enabled: true,
      defaultModelId: "main-model",
      models: [],
    };
    const refProvider = {
      id: "ref-provider",
      name: "Reference",
      vendorKey: "ref",
      authKind: "api_key",
      apiStyle: "chat_completions",
      baseUrl: "http://127.0.0.1:11435/v1",
      enabled: true,
      defaultModelId: "ref-model",
      models: [],
    };
    const oauthRefProvider = {
      id: "oauth-ref",
      name: "OAuth Reference",
      vendorKey: "oauth-ref",
      authKind: "oauth",
      apiStyle: "chat_completions",
      baseUrl: "http://127.0.0.1:11436/v1",
      enabled: true,
      defaultModelId: "oauth-model",
      models: [],
    };
    const oauthRef2Provider = {
      id: "oauth-ref-2",
      name: "OAuth Reference 2",
      vendorKey: "oauth-ref-2",
      authKind: "oauth",
      apiStyle: "chat_completions",
      baseUrl: "http://127.0.0.1:11437/v1",
      enabled: true,
      defaultModelId: "oauth-model-2",
      models: [],
    };
    const oauthDecisionProvider = {
      id: "oauth-dec",
      name: "OAuth Decision",
      vendorKey: "oauth-dec",
      authKind: "oauth",
      apiStyle: "chat_completions",
      baseUrl: "http://127.0.0.1:11438/v1",
      enabled: true,
      defaultModelId: "dec-model",
      models: [],
    };
    let providers = [
      mainProvider,
      refProvider,
      oauthRefProvider,
      oauthRef2Provider,
      oauthDecisionProvider,
    ];
    const secrets = new Map([
      ["main-provider", "main-key"],
      ["ref-provider", "ref-key"],
    ]);
    const bindings = [];
    const warnings = [];
    const host = {
      isAvailable: () => true,
      async call(method, params) {
        if (method === "commandShells.list") {
          const shell = { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true };
          return { configuredId: "bash", effective: shell, fallback: false, choices: [shell] };
        }
        if (method === "providers.list") return { providers: providers.filter((provider) => provider.enabled !== false) };
        if (method === "providers.getSecret") return { value: secrets.get(params.id) ?? "" };
        if (method === "skills.disabledBuiltins") return { disabled: [] };
        if (method === "skills.active") return { skills: [] };
        if (method === "mcp.active") return { servers: [] };
        if (method === "agents.active") return { subagents: [] };
        if (method === "agents.disabledBuiltins") return { disabled: [] };
        throw new Error("Unexpected fixture Host method: " + method);
      },
    };
    const launchRuntime = createSessionLaunchRuntime({
      runtimeState: {
        host,
        sidecar: { setVendorAuthBindings(sessionId, ids) { bindings.push(ids); } },
        agentHostBridge: null,
      },
      logger: {
        app(_scope, level, message, fields) {
          if (level === "warn") warnings.push({ message, data: fields?.data });
        },
      },
      userMcp: { setRecords() {}, async toolsForProject() { return []; } },
      plugins: { getTools: () => [], getSkills: () => [], listLoaded: () => [], getAgentExtensions: () => [] },
      sessionProjects: new Map(),
      dataDir: temp,
      vendorOAuth: {
        async bindingFor(providerId, modelId) {
          if (providerId === "oauth-ref" && modelId === "oauth-model") {
            return { baseUrl: "http://127.0.0.1:11436/v1", apiStyle: "chat_completions" };
          }
          if (providerId === "oauth-ref-2" && modelId === "oauth-model-2") {
            return { baseUrl: "http://127.0.0.1:11437/v1", apiStyle: "chat_completions" };
          }
          if (providerId === "oauth-dec" && modelId === "dec-model") {
            return { baseUrl: "http://127.0.0.1:11438/v1", apiStyle: "chat_completions" };
          }
          return undefined;
        },
      },
      modelsDevCatalog: { async ensureLoaded() {}, configureAccount() {}, findModel() { return undefined; } },
      getWorkspacePath: () => null,
      pluginActiveInProject: () => true,
      bindingForModel: (_provider, modelId) => ({
        id: modelId,
        contextWindow: 200_000,
        maxTokens: 4_096,
        // ref-model supports at most `low`, so a requested `high` is clamped.
        thinkingLevels: modelId === "ref-model" ? ["off", "low"] : [],
        defaultThinkingLevel: null,
      }),
      effectiveSubagentModelConfig: () => ({ modelConfig: undefined, capabilities: {} }),
      normalizeThinkingLevel: (value) =>
        typeof value === "string" && value.length > 0 ? value : "off",
    });
    const launch = (mode, session, settings, overrides = {}) =>
      launchRuntime.resolveAgentRuntimeLaunch(
        "session-fixture",
        { providerId: mainProvider.id, modelId: "main-model", ...session },
        { defaultProviderId: mainProvider.id, defaultModelId: "main-model", defaultMode: "agent", ...settings },
        { mode, ...overrides },
      );
    const consolePath = join(temp, "logs", "moa-consult.jsonl");

    // --- 1. Legacy migration: no modelGroups, strategyReference present ---
    const migrated = await launch("strategy", {}, {
      strategyReference: { providerId: refProvider.id, modelId: "ref-model", thinkingLevel: "high" },
    });
    const moaLegacy = migrated.sidecarParams.moa;
    assert.ok(moaLegacy, "legacy strategyReference must migrate into a moa launch param");
    assert.equal(moaLegacy.group.id, "legacy-strategy-reference");
    assert.equal(moaLegacy.group.name, "Migrated strategy profile");
    assert.equal(moaLegacy.revision, 0);
    assert.deepEqual(moaLegacy.group.routes, [
      { id: "primary", providerId: "main-provider", modelId: "main-model", thinkingLevel: "off" },
      // `high` clamped onto ref-model's ["off","low"] ladder.
      { id: "reference", providerId: "ref-provider", modelId: "ref-model", thinkingLevel: "low" },
    ]);
    assert.equal(moaLegacy.providers.primary.apiKey, "main-key");
    assert.equal(moaLegacy.providers.reference.apiKey, "ref-key");
    assert.equal(moaLegacy.decisionModel, undefined, "migrated decision model defaults to follow-primary");
    assert.equal(moaLegacy.decisionProvider, undefined);
    assert.equal(migrated.sidecarParams.strategyConsultLog, consolePath);
    assert.deepEqual(bindings.at(-1), [], "no OAuth row in the migrated group");

    // --- 2. Configured groups: session override > global default; explicit decision; OAuth rows bound ---
    const settingsWithGroups = {
      moa: {
        modelGroups: [
          {
            id: "g-default",
            name: "Default",
            routes: [{ id: "r1", providerId: mainProvider.id, modelId: "main-model" }],
          },
          {
            id: "g-session",
            name: "Session",
            routes: [
              { id: "r1", providerId: mainProvider.id, modelId: "main-model" },
              { id: "r2", providerId: "oauth-ref", modelId: "oauth-model" },
            ],
          },
          {
            id: "g-off",
            name: "Disabled",
            enabled: false,
            routes: [{ id: "r1", providerId: mainProvider.id, modelId: "main-model" }],
          },
        ],
        defaultGroupId: "g-default",
        decisionModel: { mode: "explicit", providerId: "oauth-dec", modelId: "dec-model", thinkingLevel: "high" },
        thresholds: { executionScoreThreshold: 0.6, proposalScoreThreshold: 0.8, persistReferenceProposals: false },
        verifier: { interval: 5 },
        referenceLimits: { totalTimeoutMs: 120_000 },
        revision: 7,
      },
    };
    const overridden = await launch("strategy", { moaGroupId: "g-session" }, settingsWithGroups);
    const moaOverride = overridden.sidecarParams.moa;
    assert.equal(moaOverride.group.id, "g-session");
    assert.deepEqual(moaOverride.group.routes.map((route) => route.id), ["r1", "r2"]);
    assert.equal(moaOverride.providers.r2.id, "oauth-ref");
    assert.equal(moaOverride.providers.r2.apiKey, "");
    assert.equal(moaOverride.providers.r2.authKind, "oauth");
    assert.deepEqual(moaOverride.decisionModel, {
      mode: "explicit",
      providerId: "oauth-dec",
      modelId: "dec-model",
      thinkingLevel: "high",
    });
    assert.equal(moaOverride.decisionProvider.id, "oauth-dec");
    assert.equal(moaOverride.decisionProvider.apiKey, "");
    assert.equal(moaOverride.revision, 7);
    assert.deepEqual(moaOverride.thresholds, {
      executionScoreThreshold: 0.6,
      proposalScoreThreshold: 0.8,
      persistReferenceProposals: false,
    });
    assert.deepEqual(moaOverride.verifier, { interval: 5 });
    assert.deepEqual(moaOverride.referenceLimits, { totalTimeoutMs: 120_000 });
    assert.equal(overridden.sidecarParams.strategyReference, undefined, "configured groups never migrate");
    assert.equal(overridden.sidecarParams.strategyConsultLog, consolePath);
    // Full vendor-auth set: the group's OAuth reference route and the explicit
    // OAuth decision row are both bound on this launch.
    assert.deepEqual(bindings.at(-1), [
      { providerId: "oauth-ref" },
      { providerId: "oauth-dec" },
    ]);

    // Global default when the session has no override.
    const defaulted = await launch("strategy", {}, settingsWithGroups);
    assert.equal(defaulted.sidecarParams.moa.group.id, "g-default");
    assert.deepEqual(defaulted.sidecarParams.moa.group.routes.map((route) => route.id), ["r1"]);

    // Deleted / disabled session override falls back to the global default.
    warnings.length = 0;
    const deleted = await launch("strategy", { moaGroupId: "deleted-group" }, settingsWithGroups);
    assert.equal(deleted.sidecarParams.moa.group.id, "g-default");
    assert.ok(warnings.some((entry) => entry.message.includes("session group override is unusable")));
    warnings.length = 0;
    const disabledOverride = await launch("strategy", { moaGroupId: "g-off" }, settingsWithGroups);
    assert.equal(disabledOverride.sidecarParams.moa.group.id, "g-default");
    assert.ok(warnings.some((entry) => entry.message.includes("session group override is unusable")));

    // Every launch rewrites the full binding set: dropping the OAuth route and
    // decision model leaves no stale OAuth row behind.
    const settingsPlain = {
      moa: {
        modelGroups: [
          { id: "g-plain", name: "Plain", routes: [{ id: "r1", providerId: mainProvider.id, modelId: "main-model" }] },
        ],
        defaultGroupId: "g-plain",
        revision: 1,
      },
    };
    const plain = await launch("strategy", {}, settingsPlain);
    assert.equal(plain.sidecarParams.moa.group.id, "g-plain");
    assert.deepEqual(bindings.at(-1), []);

    // --- 3. Full OAuth binding: primary + reference + explicit decision rows ---
    const settingsOauth = {
      moa: {
        modelGroups: [
          {
            id: "g-oauth",
            name: "OAuth",
            routes: [
              // Two routes sharing the same OAuth row dedupe to one binding.
              { id: "r-primary", providerId: "oauth-ref", modelId: "oauth-model" },
              { id: "r-ref", providerId: "oauth-ref-2", modelId: "oauth-model-2" },
              { id: "r-same", providerId: "oauth-ref", modelId: "oauth-model" },
            ],
          },
        ],
        defaultGroupId: "g-oauth",
        decisionModel: { mode: "explicit", providerId: "oauth-dec", modelId: "dec-model" },
        revision: 2,
      },
    };
    const oauthLaunch = await launch("strategy", {}, settingsOauth);
    assert.deepEqual(
      oauthLaunch.sidecarParams.moa.group.routes.map((route) => route.id),
      ["r-primary", "r-ref", "r-same"],
    );
    assert.deepEqual(bindings.at(-1), [
      { providerId: "oauth-ref" },
      { providerId: "oauth-ref-2" },
      { providerId: "oauth-dec" },
    ]);

    // --- 4. Failed route dropped with WARN; primary failure disables MoA ---
    secrets.delete("ref-provider");
    warnings.length = 0;
    const settingsMixed = {
      moa: {
        modelGroups: [
          {
            id: "g-mixed",
            name: "Mixed",
            routes: [
              { id: "primary", providerId: mainProvider.id, modelId: "main-model" },
              { id: "ghost", providerId: "ghost-provider", modelId: "ghost-model" },
              { id: "no-secret", providerId: refProvider.id, modelId: "ref-model" },
              { id: "oauth-bad", providerId: "oauth-ref", modelId: "unknown-model" },
            ],
          },
        ],
        defaultGroupId: "g-mixed",
        revision: 1,
      },
    };
    const mixed = await launch("strategy", {}, settingsMixed);
    assert.deepEqual(mixed.sidecarParams.moa.group.routes.map((route) => route.id), ["primary"]);
    assert.deepEqual(Object.keys(mixed.sidecarParams.moa.providers), ["primary"]);
    assert.ok(warnings.some((entry) =>
      entry.data?.routeId === "ghost" && entry.message.includes("missing or disabled")));
    assert.ok(warnings.some((entry) =>
      entry.data?.routeId === "no-secret" && entry.message.includes("no stored credential")));
    assert.ok(warnings.some((entry) =>
      entry.data?.routeId === "oauth-bad" && entry.message.includes("could not be resolved")));
    secrets.set("ref-provider", "ref-key");

    warnings.length = 0;
    const settingsPrimaryMissing = {
      moa: {
        modelGroups: [
          {
            id: "g-bad-primary",
            name: "Bad primary",
            routes: [
              { id: "primary", providerId: "ghost-provider", modelId: "ghost-model" },
              { id: "ref", providerId: mainProvider.id, modelId: "main-model" },
            ],
          },
        ],
        defaultGroupId: "g-bad-primary",
        revision: 1,
      },
    };
    const primaryMissing = await launch("strategy", {}, settingsPrimaryMissing);
    assert.equal(primaryMissing.sidecarParams.moa, undefined);
    assert.equal(primaryMissing.sidecarParams.strategyConsultLog, undefined);
    assert.ok(warnings.some((entry) =>
      entry.message.includes("moa primary route is unavailable; MoA is disabled for this session")));

    // --- 5. Neither modelGroups nor strategyReference → no moa; plain Agent run ---
    warnings.length = 0;
    const plainRun = await launch("strategy", {}, {});
    assert.equal(plainRun.sidecarParams.moa, undefined);
    assert.equal(plainRun.sidecarParams.strategyReference, undefined);
    assert.equal(plainRun.sidecarParams.strategyConsultLog, undefined);
    assert.equal(warnings.length, 0);

    // Malformed settings.moa degrades to no MoA with a warning.
    warnings.length = 0;
    const malformed = await launch("strategy", {}, { moa: "not-an-object" });
    assert.equal(malformed.sidecarParams.moa, undefined);
    assert.ok(warnings.some((entry) => entry.message.includes("moa settings are malformed")));

    // --- 6. Non-strategy modes never assemble MoA ---
    warnings.length = 0;
    const agent = await launch("agent", { moaGroupId: "g-session" }, settingsWithGroups);
    assert.equal(agent.sidecarParams.moa, undefined);
    assert.equal(agent.sidecarParams.strategyReference, undefined);
    assert.equal(agent.sidecarParams.strategyConsultLog, undefined);
    assert.deepEqual(bindings.at(-1), [], "Agent mode must not bind MoA OAuth rows");


    // --- 6b. Strategy + active MoA group: the group's primary route runs the task ---
    warnings.length = 0;
    const settingsPrimaryOverride = {
      moa: {
        modelGroups: [
          {
            id: "g-primary",
            name: "Primary override",
            routes: [
              { id: "primary", providerId: refProvider.id, modelId: "ref-model", thinkingLevel: "high" },
              { id: "ref", providerId: mainProvider.id, modelId: "main-model" },
            ],
          },
        ],
        defaultGroupId: "g-primary",
        revision: 1,
      },
    };
    const primaryOverride = await launch("strategy", {}, settingsPrimaryOverride);
    assert.equal(primaryOverride.providerId, refProvider.id);
    assert.equal(primaryOverride.modelId, "ref-model");
    assert.equal(primaryOverride.sidecarParams.thinkingLevel, "low", "route thinking clamps to the model ladder");
    assert.equal(primaryOverride.sidecarParams.provider.id, refProvider.id);
    assert.equal(primaryOverride.sidecarParams.provider.modelId, "ref-model");
    assert.equal(primaryOverride.sidecarParams.provider.apiKey, "ref-key");
    assert.equal(primaryOverride.sidecarParams.moa.group.routes[0].id, "primary");

    // Non-strategy and strategy without a usable group keep the session model.

    // An explicit launch thinking override wins over the route configuration
    // and clamps onto the primary model's ladder (the live-voice classifier
    // launches with thinkingLevel "off").
    const primaryOverrideOff = await launch("strategy", {}, settingsPrimaryOverride, {
      thinkingLevel: "off",
    });
    assert.equal(primaryOverrideOff.providerId, refProvider.id);
    assert.equal(primaryOverrideOff.sidecarParams.thinkingLevel, "off");
    const primaryOverrideHigh = await launch("strategy", {}, settingsPrimaryOverride, {
      thinkingLevel: "high",
    });
    assert.equal(primaryOverrideHigh.sidecarParams.thinkingLevel, "low");
    const agentKept = await launch("agent", {}, settingsPrimaryOverride);
    assert.equal(agentKept.providerId, mainProvider.id);
    assert.equal(agentKept.modelId, "main-model");
    assert.equal(agentKept.sidecarParams.provider.id, mainProvider.id);
    const strategyNoGroup = await launch("strategy", {}, {});
    assert.equal(strategyNoGroup.providerId, mainProvider.id);
    assert.equal(strategyNoGroup.modelId, "main-model");
    assert.equal(strategyNoGroup.sidecarParams.provider.id, mainProvider.id);

    // Scoring guidance in MoaConfig reaches the runtime launch config.
    const settingsGuidance = {
      moa: {
        modelGroups: [
          { id: "g-guidance", name: "Guidance", routes: [{ id: "primary", providerId: mainProvider.id, modelId: "main-model" }] },
        ],
        defaultGroupId: "g-guidance",
        scoringGuidance: "  Prefer concrete steps.  ",
        revision: 1,
      },
    };
    const withGuidance = await launch("strategy", {}, settingsGuidance);
    assert.equal(withGuidance.sidecarParams.moa.scoringGuidance, "Prefer concrete steps.");
    const blankGuidance = await launch("strategy", {}, {
      moa: { ...settingsGuidance.moa, scoringGuidance: "   " },
    });
    assert.equal(blankGuidance.sidecarParams.moa.scoringGuidance, undefined);
    // --- 7. Credentials stay inside the internal sidecar launch payload ---
    const sessionInput = { providerId: mainProvider.id, modelId: "main-model", moaGroupId: "g-session" };
    const settingsInput = structuredClone(settingsWithGroups);
    const sessionSnapshot = structuredClone(sessionInput);
    const settingsSnapshot = structuredClone(settingsInput);
    const credentialLaunch = await launch("strategy", sessionInput, settingsInput);
    assert.deepEqual(sessionInput, sessionSnapshot, "launch must not write credentials into session data");
    assert.deepEqual(settingsInput, settingsSnapshot, "launch must not write credentials into settings");
    const moaCreds = credentialLaunch.sidecarParams.moa.providers;
    assert.equal(moaCreds.r1.apiKey, "main-key");
    assert.equal(moaCreds.r2.apiKey, "");
    // No credential appears outside sidecarParams (the only renderer-invisible
    // channel); the renderer-visible launch fields carry ids only.
    const { sidecarParams, ...rendererVisible } = credentialLaunch;
    const visibleJson = JSON.stringify(rendererVisible);
    for (const secret of ["main-key", "ref-key"]) {
      assert.equal(visibleJson.includes(secret), false, `${secret} leaked outside sidecarParams`);
      assert.equal(JSON.stringify(sidecarParams.provider).includes(secret), secret === "main-key");
    }
    assert.equal(JSON.stringify(settingsInput).includes("main-key"), false);
    assert.equal(JSON.stringify(sessionInput).includes("main-key"), false);
    // `moa` exists only under sidecarParams.
    assert.equal("moa" in credentialLaunch, false);
    assert.equal("moa" in rendererVisible, false);
    // --- 8. Antigravity CLI as an MoA reference/decision source ---
    const settingsCli = {
      cliDelegation: {
        backends: {
          "antigravity-cli": {
            enabled: true,
            binaryPath: "/opt/test/agy",
            modelId: "claude-opus-5-5",
            thinkingLevel: "high",
            allowedModels: ["claude-opus-5-5"],
            allowedThinkingLevels: ["high"],
          },
        },
      },
      moa: {
        modelGroups: [
          {
            id: "g-cli",
            name: "CLI Reference",
            routes: [
              { id: "primary", providerId: mainProvider.id, modelId: "main-model" },
              { id: "cli-ref", providerId: "antigravity-cli", modelId: "claude-opus-5-5", thinkingLevel: "high" },
            ],
          },
        ],
        defaultGroupId: "g-cli",
        decisionModel: { mode: "explicit", providerId: "antigravity-cli", modelId: "claude-opus-5-5", thinkingLevel: "high" },
        revision: 1,
      },
    };
    const withCli = await launch("strategy", {}, settingsCli);
    const cliMoa = withCli.sidecarParams.moa;
    assert.ok(cliMoa, "a CLI reference route keeps MoA enabled");
    assert.equal(cliMoa.providers["cli-ref"].apiStyle, "antigravity_cli");
    assert.equal(cliMoa.providers["cli-ref"].modelId, "claude-opus-5-5");
    assert.equal(cliMoa.providers["cli-ref"].cliBinaryPath, "/opt/test/agy");
    assert.equal(cliMoa.providers["cli-ref"].apiKey, "");
    assert.deepEqual(cliMoa.providers["cli-ref"].supportedThinkingLevels, ["high"]);
    assert.equal(cliMoa.decisionProvider?.apiStyle, "antigravity_cli");
    assert.equal(cliMoa.decisionProvider?.modelId, "claude-opus-5-5");
    assert.equal(withCli.sidecarParams.provider.id, mainProvider.id);
    assert.deepEqual(withCli.sidecarParams.cliDelegation, [
      {
        id: "antigravity-cli",
        displayName: "Antigravity CLI",
        binaryPath: "/opt/test/agy",
        modelId: "claude-opus-5-5",
        thinkingLevel: "high",
        allowedModels: ["claude-opus-5-5"],
        allowedThinkingLevels: ["high"],
      },
    ]);

    // CLI is never accepted as the primary (main-session) route.
    const settingsCliPrimary = {
      ...settingsCli,
      moa: {
        ...settingsCli.moa,
        modelGroups: [
          {
            id: "g-cli-primary",
            name: "CLI Primary",
            routes: [{ id: "primary", providerId: "antigravity-cli", modelId: "claude-opus-5-5" }],
          },
        ],
        defaultGroupId: "g-cli-primary",
        decisionModel: { mode: "follow-primary" },
      },
    };
    const cliPrimary = await launch("strategy", {}, settingsCliPrimary);
    assert.equal(cliPrimary.sidecarParams.moa, undefined, "CLI primary route disables MoA");
    assert.equal(cliPrimary.sidecarParams.provider.id, mainProvider.id);

    // Disabled CLI settings make the route unusable.
    const withCliDisabled = await launch("strategy", {}, {
      ...settingsCli,
      cliDelegation: {
        backends: {
          "antigravity-cli": { ...settingsCli.cliDelegation.backends["antigravity-cli"], enabled: false },
        },
      },
    });
    assert.equal(withCliDisabled.sidecarParams.moa?.providers["cli-ref"], undefined);
    assert.equal(withCliDisabled.sidecarParams.moa?.decisionProvider, undefined);
    assert.equal(withCliDisabled.sidecarParams.provider.id, mainProvider.id);
    assert.equal(withCliDisabled.sidecarParams.cliDelegation, undefined);
  } finally {
    process.env.HOME = priorHome;
    await rm(temp, { recursive: true, force: true });
  }
});
