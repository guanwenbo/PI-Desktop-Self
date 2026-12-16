import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { repositoryRoot } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");

test("strategy mode launch resolves, warns about, and binds the reference model (ADR 0350)", async () => {
  const temp = await mkdtemp(join(root, "apps/desktop/.strategy-launch-test-"));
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
      authKind: "none",
      apiStyle: "chat_completions",
      baseUrl: "http://127.0.0.1:11434/v1",
      enabled: true,
      defaultModelId: "main-model",
      models: [],
    };
    const referenceProvider = {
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
    const oauthReferenceProvider = {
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
    let providers = [mainProvider, referenceProvider, oauthReferenceProvider];
    const secrets = new Map([["main-provider", "main-key"], ["ref-provider", "ref-key"]]);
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
        app(_scope, level, message, data) {
          if (level === "warn") warnings.push({ message, data });
        },
      },
      userMcp: { setRecords() {}, async toolsForProject() { return []; } },
      plugins: { getTools: () => [], getSkills: () => [], listLoaded: () => [], getAgentExtensions: () => [] },
      sessionProjects: new Map(),
      dataDir: temp,
      vendorOAuth: {
        async bindingFor(providerId, modelId) {
          return providerId === "oauth-ref" && modelId === "oauth-model"
            ? { baseUrl: "http://127.0.0.1:11436/v1", apiStyle: "chat_completions" }
            : undefined;
        },
      },
      modelsDevCatalog: { async ensureLoaded() {}, configureAccount() {}, findModel() { return undefined; } },
      getWorkspacePath: () => null,
      pluginActiveInProject: () => true,
      bindingForModel: (_provider, modelId) => ({
        id: modelId,
        // Distinct from the generic catalog defaults (128k/8k) so the merged
        // binding values prove modelConfigWithBinding was applied.
        contextWindow: 200_000,
        maxTokens: 4_096,
        thinkingLevels: [],
        defaultThinkingLevel: null,
      }),
      effectiveSubagentModelConfig: () => ({ modelConfig: undefined, capabilities: {} }),
      normalizeThinkingLevel: () => "off",
    });
    const launch = async (mode, reference = { providerId: referenceProvider.id, modelId: "ref-model" }) =>
      launchRuntime.resolveAgentRuntimeLaunch(
        "session-fixture",
        { providerId: mainProvider.id, modelId: "main-model" },
        {
          defaultProviderId: mainProvider.id,
          defaultModelId: "main-model",
          defaultMode: "agent",
          strategyReference: reference,
        },
        { mode },
      );

    // Strategy plus a usable reference: the sidecar gets the resolved reference
    // and its telemetry path, and the vendor-auth bindings include the row.
    const resolved = await launch("strategy");
    assert.equal(resolved.sidecarParams.strategyReference?.id, "ref-provider");
    assert.equal(resolved.sidecarParams.strategyReference?.modelId, "ref-model");
    assert.equal(resolved.sidecarParams.strategyReference?.apiKey, "ref-key");
    // The stored model binding is merged into the reference config, matching
    // the main-model path instead of passing the raw catalog entry.
    assert.equal(resolved.sidecarParams.strategyReference?.modelConfig?.contextWindow, 200_000);
    assert.equal(resolved.sidecarParams.strategyReference?.modelConfig?.maxTokens, 4_096);
    assert.equal(resolved.sidecarParams.strategyConsultLog, join(temp, "logs", "moa-consult.jsonl"));
    // A stored-key provider signs its own requests, so it needs no vendor binding.
    assert.deepEqual(bindings.at(-1), []);

    // The reference thinking level travels to the sidecar; absent means off.
    assert.equal(resolved.sidecarParams.strategyReferenceThinkingLevel, "off");
    const thoughtful = await launch("strategy", {
      providerId: referenceProvider.id,
      modelId: "ref-model",
      thinkingLevel: "high",
    });
    assert.equal(thoughtful.sidecarParams.strategyReferenceThinkingLevel, "high");

    // A vendor-account (OAuth) reference resolves without a stored key and is
    // named in the vendor-auth bindings the sidecar may request auth for.
    const oauth = await launch("strategy", { providerId: "oauth-ref", modelId: "oauth-model" });
    assert.equal(oauth.sidecarParams.strategyReference?.id, "oauth-ref");
    assert.equal(oauth.sidecarParams.strategyReference?.apiKey, "");
    assert.equal(oauth.sidecarParams.strategyReference?.authKind, "oauth");
    assert.ok(bindings.at(-1).some((binding) => binding.providerId === "oauth-ref"));

    // A vendor account that does not offer the model degrades with a warning.
    const oauthUnknownModel = await launch("strategy", { providerId: "oauth-ref", modelId: "unknown-model" });
    assert.equal(oauthUnknownModel.sidecarParams.strategyReference, undefined);
    assert.ok(warnings.some((entry) => entry.message.includes("could not be resolved")));

    // Agent mode never reads the strategy reference.
    warnings.length = 0;
    const agent = await launch("agent", { providerId: "oauth-ref", modelId: "oauth-model" });
    assert.equal(agent.sidecarParams.strategyReference, undefined);
    assert.equal(agent.sidecarParams.strategyReferenceThinkingLevel, undefined);
    assert.equal(agent.sidecarParams.strategyConsultLog, undefined);
    assert.equal(bindings.at(-1).some((binding) => binding.providerId === "oauth-ref"), false);
    assert.equal(warnings.length, 0);

    // A disabled/missing reference provider degrades to Agent with a warning.
    providers = [mainProvider];
    const missing = await launch("strategy");
    assert.equal(missing.sidecarParams.strategyReference, undefined);
    assert.ok(warnings.some((entry) => entry.message.includes("missing or disabled")));

    // A reference provider that holds no stored credential also degrades.
    providers = [mainProvider, referenceProvider, oauthReferenceProvider];
    secrets.set("ref-provider", "");
    warnings.length = 0;
    const noSecret = await launch("strategy");
    assert.equal(noSecret.sidecarParams.strategyReference, undefined);
    assert.ok(warnings.some((entry) => entry.message.includes("no stored credential")));
  } finally {
    process.env.HOME = priorHome;
    await rm(temp, { recursive: true, force: true });
  }
});
