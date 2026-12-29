import { join } from "node:path";
import {
  antigravityCliSubagentBindings,
  capabilitiesFromModelConfig,
  clampThinkingLevel,
  loadCustomSystemPrompt,
  loadInstructionChain,
  loadSubagentDefinitions,
  modelConfigWithBinding,
  optionalProviderHeaders,
  resolveSubagentProviders,
  type RuntimeMoaConfig,
  type RuntimeProviderConfig,
  type UserSubagentDocument,
  visionFromModelConfig,
} from "@pi-desktop/agent-runtime";
import {
  allowInsecureUserEndpoints,
  type CommandShellCatalog,
  GEN_UI_DIRECTORY_NAME,
  imageGenerationBindings,
  isActiveInProject,
  isCommandShellCatalog,
  isImageGenerationModel,
  isImageOnlyChatModel,
  isSafeUserEndpointUrl,
  JEV_API_KEY_SECRET_REF,
  type JevEndpoint,
  type McpServerRecord,
  type Mode,
  type ModelBinding,
  canonicalThinkingLevel,
  normalizeJevEndpoint,
  normalizeMode,
  cliDelegationLaunchBackends,
  parseThinkingLevel,
  type Risk,
  type SessionThinkingLevel,
  type ThinkingLevel,
  ErrorCodes as SharedErrorCodes,
  trustedExtensionAgentKeyFromProviderId,
  type UserSkillRecord,
  type UserSubagentRecord,
} from "@pi-desktop/shared";
import { getActiveRemoteHostsBoot } from "../bootstrap/remote-hosts";
import { builtinSkills, effectiveDisabledBuiltinSkills, VISUALIZE_SKILL_ID } from "../builtin-skills";
import type { Logger } from "../logger";
import {
  catalogModelConfigFor,
  type ModelsDevCatalog,
} from "../models-dev-catalog";
import { OAUTH_AUTH_KIND, type VendorOAuth } from "../oauth";
import type { PluginRuntime } from "../plugin-runtime";
import { loadRemoteWorkspaceInstructions } from "../remote/remote-workspace-instructions.js";
import type { LoadedSkillDocument } from "../skill-document";
import type { UserMcpRuntime } from "../user-mcp";
import type { RuntimeState } from "./context";
import type { RuntimeProvider } from "./provider-catalog";
import { resolveSessionMoaLaunch } from "./session-moa";

const ErrorCodes = {
  ...SharedErrorCodes,
  COMMAND_SHELL_INVALID: "COMMAND_SHELL_INVALID",
  SHELL_NOT_FOUND: "SHELL_NOT_FOUND",
  PLAN_EXECUTION_INTERRUPTED: "PLAN_EXECUTION_INTERRUPTED",
  PLAN_PERMISSION_MODE_REQUIRED: "PLAN_PERMISSION_MODE_REQUIRED",
} as const;

export type SessionLaunchRuntimeDependencies = {
  runtimeState: RuntimeState;
  logger: Logger;
  userMcp: UserMcpRuntime;
  plugins: PluginRuntime;
  sessionProjects: Map<string, string | null>;
  dataDir: string;
  vendorOAuth: VendorOAuth;
  modelsDevCatalog: ModelsDevCatalog;
  getWorkspacePath: () => string | null;
  pluginActiveInProject: (
    pluginId: string,
    projectPath: string | null | undefined,
  ) => boolean;
  bindingForModel: (
    provider: Pick<RuntimeProvider, "models">,
    modelId: string,
  ) => ModelBinding | undefined;
  effectiveSubagentModelConfig: (
    provider: RuntimeProvider,
    modelId: string,
    catalogModelConfig: Parameters<typeof modelConfigWithBinding>[0],
  ) => {
    modelConfig: ReturnType<typeof modelConfigWithBinding>;
    capabilities: ReturnType<typeof capabilitiesFromModelConfig>;
  };
  normalizeThinkingLevel: (value: unknown) => SessionThinkingLevel;
};

export function createSessionLaunchRuntime({
  runtimeState,
  logger,
  userMcp,
  plugins,
  sessionProjects,
  dataDir,
  vendorOAuth,
  modelsDevCatalog,
  getWorkspacePath,
  pluginActiveInProject,
  bindingForModel,
  effectiveSubagentModelConfig,
  normalizeThinkingLevel,
}: SessionLaunchRuntimeDependencies) {
  const isHostUnavailable = (error: unknown): boolean =>
    (error as { errorCode?: string } | null | undefined)?.errorCode ===
    ErrorCodes.HOST_UNAVAILABLE;
  async function refreshUserMcp(
    projectPath: string | null | undefined = getWorkspacePath(),
  ): Promise<McpServerRecord[]> {
    // A dead transport is expected during shutdown and between supervised
    // restarts, and it rejects every call — warning about it would file the
    // routine case under the same log line as a registry that cannot be read.
    // The guard skips the calls that have not started; the catch covers the ones
    // already in flight when the transport closed.
    if (!runtimeState.host?.isAvailable()) return [];
    try {
      const result = await runtimeState.host!.call<{ servers: McpServerRecord[] }>("mcp.active", {
        projectPath: projectPath ?? null,
      });
      const servers = result.servers ?? [];
      // Each workspace keeps its own active list; refreshing this one must not
      // take another project's servers away from a turn running there.
      userMcp.setRecords(servers, projectPath ?? null);
      return servers;
    } catch (error) {
      if (!isHostUnavailable(error)) {
        logger.app("plugin", "warn", "mcp active list failed", { data: String(error) });
      }
      return [];
    }
  }

  /** The user's own skills, filtered to the ones a session on this project sees. */
  async function activeUserSkills(
    projectPath: string | undefined,
  ): Promise<UserSkillRecord[]> {
    if (!runtimeState.host?.isAvailable()) return [];
    try {
      const result = await runtimeState.host!.call<{ skills: UserSkillRecord[] }>("skills.active", {
        projectPath: projectPath ?? null,
      });
      return result.skills ?? [];
    } catch (error) {
      if (!isHostUnavailable(error)) {
        logger.app("plugin", "warn", "skills list failed", { data: String(error) });
      }
      return [];
    }
  }

  /**
   * The user's own subagent definitions, filtered to the ones a session on this
   * project sees, as documents the runtime can parse (D202).
   *
   * host-core owns the registry and the activation scope; the document text is
   * read here because this is where the other two definition sources are read
   * too, so all three reach `loadSubagentDefinitions` in the same shape.
   */
  async function activeUserSubagentDocuments(
    projectPath: string | undefined,
  ): Promise<UserSubagentDocument[]> {
    if (!runtimeState.host?.isAvailable()) return [];
    let records: UserSubagentRecord[] = [];
    try {
      const result = await runtimeState.host!.call<{ subagents: UserSubagentRecord[] }>(
        "agents.active",
        { projectPath: projectPath ?? null },
      );
      records = result.subagents ?? [];
    } catch (error) {
      if (!isHostUnavailable(error)) {
        logger.app("plugin", "warn", "subagent list failed", { data: String(error) });
      }
      return [];
    }
    const documents: UserSubagentDocument[] = [];
    const { readFile } = await import("node:fs/promises");
    for (const record of records) {
      try {
        documents.push({
          id: record.id,
          document: await readFile(record.path, "utf8"),
          filePath: record.path,
        });
      } catch (error) {
        // A document deleted behind the registry's back is one lost delegate,
        // never a lost turn.
        logger.app("plugin", "warn", "subagent document unreadable", {
          data: { id: record.id, error: String(error) },
        });
      }
    }
    return documents;
  }

  /**
   * Handles whose shipped definition the user turned off (D202 activation for
   * builtins, which are constants and so have no document to scan).
   *
   * host-core owns the state. An unavailable host, or a failed read, contributes
   * no exclusions: losing a delegate the user kept is worse than offering one
   * they switched off.
   */
  async function disabledBuiltinSubagents(): Promise<string[]> {
    if (!runtimeState.host?.isAvailable()) return [];
    try {
      const result = await runtimeState.host!.call<{ disabled: string[] }>(
        "agents.disabledBuiltins",
      );
      return result.disabled ?? [];
    } catch (error) {
      if (!isHostUnavailable(error)) {
        logger.app("plugin", "warn", "builtin subagent state failed", {
          data: String(error),
        });
      }
      return [];
    }
  }

  /** Built-in skill activation is host-owned and defaults on. */
  async function disabledBuiltinSkills(): Promise<string[]> {
    if (!runtimeState.host?.isAvailable()) {
      throw new Error("host unavailable while reading built-in skill activation");
    }
    try {
      const result = await runtimeState.host!.call<{ disabled: string[] }>(
        "skills.disabledBuiltins",
      );
      return result.disabled ?? [];
    } catch (error) {
      if (!isHostUnavailable(error)) {
        logger.app("plugin", "warn", "builtin skill state failed", {
          data: String(error),
        });
      }
      throw error;
    }
  }

  /**
   * Built-in ids this process treats as off for runtime consumers: the host's
   * activation state plus the inline-visualization switch. The `/` menu and the
   * on-demand `Skill` tool read this, so neither offers the `visualize` skill
   * while the feature is off — and a switch takes effect without a relaunch.
   */
  async function runtimeDisabledBuiltinSkills(): Promise<string[]> {
    const disabled = await disabledBuiltinSkills();
    let visualizations = false;
    if (runtimeState.host?.isAvailable()) {
      try {
        const settings = await runtimeState.host.call<{ inlineVisualizations?: boolean }>(
          "settings.get",
        );
        visualizations = settings.inlineVisualizations === true;
      } catch (error) {
        // An unreadable switch keeps the feature off; it never turns it on.
        if (!isHostUnavailable(error)) {
          logger.app("plugin", "warn", "visualization switch failed", {
            data: String(error),
          });
        }
      }
    }
    return effectiveDisabledBuiltinSkills(disabled, visualizations);
  }

  /**
   * Load one of the user's own skill documents by id, or `null` if there is no
   * such skill — so the caller can fall through to the plugin catalog.
   *
   * The scope check is repeated here rather than trusted from the catalog: a
   * session can outlive the prompt that listed the skill, and re-scoping a skill
   * mid-session should take effect immediately.
   */
  async function loadUserSkillBody(
    id: string,
    projectPath: string | null,
  ): Promise<LoadedSkillDocument | null> {
    if (!runtimeState.host || id.includes("/")) return null;
    const result = await runtimeState.host!.call<{
      skill: UserSkillRecord | null;
      body: string | null;
    }>("skills.read", { id, projectPath });
    const skill = result.skill;
    if (!skill || typeof result.body !== "string") return null;
    if (!isActiveInProject(skill, projectPath)) {
      throw new Error(`skill "${id}" is not enabled for this project`);
    }
    return { id: skill.id, name: skill.name, body: result.body, location: skill.path };
  }

  async function resolveEffectiveCommandShell(): Promise<CommandShellCatalog> {
    if (!runtimeState.host) throw new Error("host unavailable");
    const catalog = await runtimeState.host!.call<CommandShellCatalog>("commandShells.list");
    if (!isCommandShellCatalog(catalog)) {
      throw Object.assign(new Error("Host returned an invalid command shell catalog"), {
        errorCode: ErrorCodes.COMMAND_SHELL_INVALID,
      });
    }
    if (!catalog.effective || !catalog.effective.available) {
      throw Object.assign(
        new Error("No available command shell is configured for this session"),
        { errorCode: ErrorCodes.SHELL_NOT_FOUND },
      );
    }
    return catalog;
  }

  /**
   * The worktree root of an isolated session, resolved by host-core from its
   * own registry; `undefined` for every other session. A missing worktree
   * fails the launch instead of silently falling back to the main checkout.
   */
  async function isolatedWorkspaceRoot(
    sessionId: string,
    session: { worktree?: unknown } | null | undefined,
  ): Promise<string | undefined> {
    if (!session?.worktree) return undefined;
    if (!runtimeState.host) throw new Error("host unavailable");
    const result = await runtimeState.host.call<{ path?: string }>("worktree.location", {
      sessionId,
    });
    const root = typeof result.path === "string" ? result.path.trim() : "";
    if (!root) throw new Error("isolated worktree location unavailable");
    return root;
  }

  async function resolveAgentRuntimeLaunch(
    sessionId: string,
    session: any,
    settings: any,
    overrides: {
      mode?: Mode;
      turnId?: string;
      providerId?: string;
      modelId?: string;
      thinkingLevel?: SessionThinkingLevel;
    } = {},
  ) {
    if (!runtimeState.host) throw new Error("host unavailable");
    await modelsDevCatalog.ensureLoaded();
    const remoteWorkspace = session.remoteWorkspace as { hostKey: string; path: string } | undefined;
    const remoteBoot = remoteWorkspace ? getActiveRemoteHostsBoot() : null;
    if (remoteWorkspace && !remoteBoot) throw new Error("remote host unavailable");
    const commandShell = remoteWorkspace
      ? await remoteBoot!.workspaceCommandShell(remoteWorkspace.hostKey)
      : (await resolveEffectiveCommandShell()).effective!;
    const providers = await runtimeState.host!.call<{ providers: RuntimeProvider[] }>(
      "providers.list",
      { includeDisabled: false },
    );
    for (const row of providers.providers) modelsDevCatalog.configureAccount(row);
    const mode = normalizeMode(
      overrides.mode ?? session.mode ?? settings.defaultMode ?? "agent",
    );
    const requestedProviderId = overrides.providerId ?? session.providerId;
    // Strategy mode resolves MoA before the session provider is validated: an
    // active model group owns the primary model, so a stale disabled provider
    // recorded on the session must not block the launch.
    let moa: RuntimeMoaConfig | undefined;
    let earlyMoaPrimaryBinding: RuntimeProviderConfig | undefined;
    if (mode === "strategy") {
      const extensionAgentKeyFallback = requestedProviderId
        ? trustedExtensionAgentKeyFromProviderId(requestedProviderId)
        : undefined;
      const primaryRow = extensionAgentKeyFallback
        ? undefined
        : requestedProviderId
          ? providers.providers.find(
              (item) => item.id === requestedProviderId && item.enabled !== false,
            )
          : providers.providers.find((item) => item.id === settings.defaultProviderId) ||
            providers.providers.find(
              (item) => item.hasSecret || item.hasOauth || item.authKind === "none",
            ) ||
            providers.providers[0];
      const primaryProviderFallback = extensionAgentKeyFallback
        ? requestedProviderId!
        : (primaryRow?.id ?? "");
      const primaryModelFallback =
        (extensionAgentKeyFallback ? overrides.modelId ?? session.modelId : undefined) ||
        (requestedProviderId && primaryRow?.id === requestedProviderId
          ? overrides.modelId ?? session.modelId
          : undefined) ||
        (primaryRow?.id === settings.defaultProviderId ? settings.defaultModelId : undefined) ||
        primaryRow?.modelId ||
        primaryRow?.models?.[0]?.id ||
        primaryRow?.defaultModelId ||
        "";
      moa = await resolveSessionMoaLaunch({
        sessionId,
        session,
        settings,
        primary: { providerId: primaryProviderFallback, modelId: primaryModelFallback },
        providers: providers.providers,
        getSecret: async (id) =>
          (await runtimeState.host!.call<{ value?: string }>("providers.getSecret", { id })).value,
        vendorBindingFor: (providerId, targetModelId) =>
          vendorOAuth.bindingFor(providerId, targetModelId).catch(() => undefined),
        bindingForModel,
        modelsDevCatalog,
        warn: (message, data) =>
          logger.app("session", "warn", message, { sessionId, data }),
      });
      const primaryRouteId = moa?.group.routes.find((route) => route.enabled !== false)?.id;
      earlyMoaPrimaryBinding = primaryRouteId ? moa?.providers[primaryRouteId] : undefined;
    }
    const moaOwnsPrimary = mode === "strategy" && earlyMoaPrimaryBinding !== undefined;
    const effectiveRequestedProviderId = moaOwnsPrimary
      ? earlyMoaPrimaryBinding!.id
      : requestedProviderId;
    const effectiveRequestedModelId = moaOwnsPrimary
      ? earlyMoaPrimaryBinding!.modelId
      : overrides.modelId ?? session.modelId;
    const extensionAgentKey = effectiveRequestedProviderId
      ? trustedExtensionAgentKeyFromProviderId(effectiveRequestedProviderId)
      : undefined;
    const provider: RuntimeProvider = extensionAgentKey
      ? {
          id: effectiveRequestedProviderId!,
          name: "Plugin agent",
          modelId: effectiveRequestedModelId,
          authKind: "none",
          extensionAgentKey,
        }
      : effectiveRequestedProviderId
        ? providers.providers.find(
            (item) => item.id === effectiveRequestedProviderId && item.enabled !== false,
          )!
        : providers.providers.find((item) => item.id === settings.defaultProviderId) ||
          providers.providers.find(
            (item) => item.hasSecret || item.hasOauth || item.authKind === "none",
          ) ||
          providers.providers[0];
    if (!provider) {
      throw Object.assign(new Error("No provider configured"), {
        errorCode: ErrorCodes.MODEL_NOT_CONFIGURED,
      });
    }
    modelsDevCatalog.configureAccount(provider);
    // Plugin-owned agents resolve credentials and transport inside the trusted
    // extension; the host never reads or injects a secret for them.
    const isExtensionAgent = Boolean(extensionAgentKey);
    const isVendorAccount = !isExtensionAgent && provider.authKind === OAUTH_AUTH_KIND;
    const secret = isExtensionAgent || isVendorAccount
      ? { value: undefined }
      : await runtimeState.host!.call<{ value?: string }>("providers.getSecret", {
          id: provider.id,
        });
    if (!secret.value && !isExtensionAgent && !isVendorAccount && provider.authKind !== "none") {
      throw Object.assign(new Error("Provider API key missing"), {
        errorCode: ErrorCodes.PROVIDER_SECRET_MISSING,
      });
    }
    const modelId = isExtensionAgent
      ? overrides.modelId ?? session.modelId
      : (provider.id === effectiveRequestedProviderId ? effectiveRequestedModelId : undefined) ||
        (provider.id === settings.defaultProviderId
          ? settings.defaultModelId
          : undefined) ||
        provider.models?.[0]?.id ||
        provider.defaultModelId;
    if (!modelId) {
      throw Object.assign(new Error("No model selected for provider"), {
        errorCode: ErrorCodes.MODEL_NOT_CONFIGURED,
      });
    }
    // The authenticated collection owns a vendor account's available model IDs
    // and wire endpoint. models.dev owns metadata; one account can span multiple
    // wire APIs and gateway catalogs.
    const vendorBinding = isVendorAccount
      ? await vendorOAuth
          .bindingFor(provider.id, modelId)
          .catch(() => undefined)
      : undefined;
    if (isVendorAccount && !vendorBinding) {
      throw Object.assign(
        new Error(`Vendor account does not offer model "${modelId}"`),
        { errorCode: ErrorCodes.MODEL_NOT_CONFIGURED },
      );
    }
    const storedModel = bindingForModel(provider, modelId);
    const apiStyle = vendorBinding?.apiStyle ?? provider.apiStyle;
    const baseUrl = vendorBinding?.baseUrl ?? provider.baseUrl;
    const catalogModelConfig = vendorBinding?.modelConfig ??
      catalogModelConfigFor(modelsDevCatalog, {
        providerId: provider.id,
        vendorKey: provider.vendorKey,
        baseUrl,
        apiStyle,
        modelId,
      });
    // The stored binding owns the model's effective capabilities: an explicit
    // supportsImages/supportsDocuments pin must reach the send path even when
    // the catalog row (or a catalog miss on a custom provider) disagrees, and
    // the alias/id spelling a custom endpoint serves must not pick a catalog
    // row that would undo it (#2120). The subagent path and enrichProvider
    // already apply the binding; the main session was the one path that
    // dropped it. Without a stored binding the catalog answer stands.
    const modelConfig = storedModel
      ? modelConfigWithBinding(catalogModelConfig, storedModel)
      : catalogModelConfig;
    // Only a pure image-generation endpoint is rejected: a model the user
    // marked for image generation that also supports conversation keeps its
    // chat eligibility (#2253). The catalog row (or a catalog miss on a custom
    // provider) owns the modalities answer; an unknown custom model stays
    // chat-eligible.
    if (isImageOnlyChatModel(
      imageGenerationBindings(settings.imageGenerationModels, settings.imageGeneration),
      provider.id,
      modelId,
      modelConfig,
    )) {
      throw Object.assign(new Error("The image model cannot be used for conversation; select a chat model"), {
        errorCode: ErrorCodes.MODEL_NOT_CONFIGURED,
      });
    }
    const thinkingCapabilities = capabilitiesFromModelConfig(modelConfig);
    const thinkingLevel = clampThinkingLevel(
      thinkingCapabilities,
      normalizeThinkingLevel(
        overrides.thinkingLevel ??
          (provider.id === requestedProviderId || moaOwnsPrimary
            ? session.thinkingLevel
            : undefined) ??
          storedModel?.defaultThinkingLevel,
      ),
    );
    const projectPath =
      typeof session.projectPath === "string" && session.projectPath.trim()
        ? session.projectPath.trim()
        : undefined;
    const localInstructionRoot = remoteWorkspace ? undefined : projectPath;
    // ADR 0329: an isolated session reads and writes files in its worktree.
    // `projectPath` stays the project identity (memory, skills, plugins, MCP,
    // subagents, group context); only files follow `workspaceRoot`. Remote
    // workspaces are never isolated.
    const workspaceRoot = remoteWorkspace
      ? undefined
      : await isolatedWorkspaceRoot(sessionId, session);
    let projectInstructions = await loadInstructionChain(
      remoteWorkspace ? undefined : (workspaceRoot ?? projectPath),
    );
    if (remoteWorkspace) {
      projectInstructions = await loadRemoteWorkspaceInstructions(
        remoteBoot!.workspaceFiles, remoteWorkspace, projectInstructions,
      );
    }
    // pi-compatible SYSTEM.md / APPEND_SYSTEM.md (issue #542): resolved once
    // per launch; a change retires the runtime through the reuse match.
    const customSystemPrompt = await loadCustomSystemPrompt(localInstructionRoot);
    let projectMemory: string | undefined;
    if (projectPath) {
      try {
        const result = await runtimeState.host!.call<{
          context?: {
            roots?: Array<{ path?: string }>;
            instructions?: string;
            memory?: { content?: string };
          } | null;
        }>("project.group.context", { path: projectPath });
        const groupRoots = result.context?.roots ?? [];
        // An isolated session's root is its worktree; the group's other roots
        // are outside it and are not advertised (ADR 0329).
        const groupRootGuide = !workspaceRoot && groupRoots.length > 1
          ? [
              `Primary root: ${groupRoots[0]?.path ?? projectPath}`,
              ...groupRoots.slice(1).map((root) => `Additional root: ${root.path}`),
              "Use an absolute path when reading or editing an additional root.",
            ].join("\n")
          : "";
        const groupInstructions = result.context?.instructions?.trim();
        if (groupRootGuide || groupInstructions) {
          projectInstructions = {
            entries: [
              ...(projectInstructions?.entries ?? []),
              ...(groupRootGuide
                ? [{ source: "ChatGPT Project folders", content: groupRootGuide }]
                : []),
              ...(groupInstructions
                ? [{ source: "ChatGPT Project instructions", content: groupInstructions }]
                : []),
            ],
          };
        }
        const groupMemory = result.context?.memory?.content?.trim();
        if (groupMemory) projectMemory = groupMemory;
        if (!result.context) {
          const legacy = await runtimeState.host!.call<{
            memory?: { content?: string };
          }>("project.memory.get", { path: projectPath });
          const content = legacy.memory?.content?.trim();
          if (content) projectMemory = content;
        }
      } catch {
        // Project context is best effort; it must never prevent a session launch.
        try {
          const legacy = await runtimeState.host!.call<{
            memory?: { content?: string };
          }>("project.memory.get", { path: projectPath });
          const content = legacy.memory?.content?.trim();
          if (content) projectMemory = content;
        } catch {
          // Legacy memory is also best effort.
        }
      }
    }
    sessionProjects.set(sessionId, projectPath ?? null);
    // Everything below is filtered by activation scope: a plugin, MCP server or
    // skill limited to certain projects must be invisible to a session on any
    // other one — not merely refused when called, since a tool the model can see
    // is a tool it will try.
    const userSkills = await activeUserSkills(projectPath);
    await refreshUserMcp(projectPath);
    const userMcpTools = await userMcp.toolsForProject(projectPath ?? null);
    // Skill catalog (D174): only id/name/description cross to the sidecar; the
    // document body is fetched on demand through the local `Skill` tool. Host
    // skills come first so a plugin's entry reads as a refinement of them, and
    // the user's own skills come last so they win a name clash in the model's
    // reading order.
    // The inline-visualization switch owns the `visualize` skill: with the
    // feature off it is withheld here, which also drops the directory below.
    const disabledSkillIds = effectiveDisabledBuiltinSkills(
      await disabledBuiltinSkills(),
      settings.inlineVisualizations === true,
    );
    const pluginSkills = [
      ...builtinSkills({
        workspacePath: projectPath,
        pluginPaths: plugins.listLoaded().map((loaded) => loaded.path),
        disabledIds: disabledSkillIds,
        remote: Boolean(remoteWorkspace),
      }),
      ...plugins
        .getSkills()
        .filter((skill) => pluginActiveInProject(skill.pluginId, projectPath))
        .map((skill) => ({
          id: skill.id,
          name: skill.name,
          description: skill.description,
        })),
      ...userSkills.map((skill) => ({
        id: skill.id,
        name: skill.name,
        description: skill.description,
      })),
    ];
    // Subagents (ADR 0062): definitions are re-read per launch so editing
    // `~/.agents/subagents` or the registry takes effect on the next prompt, and every
    // pinned model is resolved here because credentials and the models.dev catalog
    // live on this side. The user's own definitions (D202) are scope-filtered like the
    // skills above; a delegate the model can see is one it will try to call.
    const subagentCatalog = await loadSubagentDefinitions(localInstructionRoot, {
      userDocuments: await activeUserSubagentDocuments(projectPath),
      // A switched-off builtin is dropped from what this prompt may delegate to.
      disabledBuiltins: await disabledBuiltinSubagents(),
    });
    const subagentBindings = await resolveSubagentProviders({
      definitions: subagentCatalog.definitions,
      providers: providers.providers,
      cliDelegation: settings.cliDelegation,
      getSecret: async (id: string) =>
        (await runtimeState.host!.call<{ value?: string }>("providers.getSecret", { id })).value,
      resolveVendorBinding: (pinned, pinnedModelId) =>
        vendorOAuth.bindingFor(pinned.id, pinnedModelId),
      resolveModel: async (pinned, pinnedModelId) => {
        const catalogModelConfig = catalogModelConfigFor(modelsDevCatalog, {
          providerId: pinned.id,
          vendorKey: pinned.vendorKey,
          baseUrl: pinned.baseUrl,
          apiStyle: pinned.apiStyle,
          modelId: pinnedModelId,
        });
        const configuredProvider = providers.providers.find(
          (candidate) => candidate.id === pinned.id,
        );
        return configuredProvider
          ? effectiveSubagentModelConfig(
              configuredProvider,
              pinnedModelId,
              catalogModelConfig,
            )
          : {
              modelConfig: catalogModelConfig,
              capabilities: capabilitiesFromModelConfig(catalogModelConfig),
            };
      },
    });
    // Delegation model catalog: every model binding flagged
    // `availableForSubagents` is pre-resolved so the system prompt can list
    // them and the parent agent can pass them to `Task.model` without an
    // extra RPC round-trip. Statically pinned entries from definitions take
    // precedence — they were resolved above with stricter diagnostics.
    const subagentModelKeys: string[] = [];
    for (const row of providers.providers) {
      if (!row.enabled) continue;
      for (const binding of row.models ?? []) {
        if (!binding.availableForSubagents) continue;
        let key = `${row.vendorKey ?? row.name}/${binding.id}`;
        // Two provider rows can share a vendor alias. Opting in one row must
        // not authorize the credential-bearing pin resolved from another row.
        if (subagentBindings.providers[key]?.id && subagentBindings.providers[key].id !== row.id) {
          key = `${row.id}/${binding.id}`;
        }
        if (subagentBindings.providers[key]) {
          subagentModelKeys.push(key);
          continue; // already resolved, and independently opted in
        }
        const isVendorAccount = row.authKind === OAUTH_AUTH_KIND;
        let apiKey = "";
        if (!isVendorAccount && row.authKind !== "none") {
          try {
            apiKey =
              (
                await runtimeState.host!.call<{ value?: string }>("providers.getSecret", {
                  id: row.id,
                })
              ).value ?? "";
          } catch {
            continue; // skip if secret unavailable
          }
          if (!apiKey) continue;
        }
        let catalogModelConfig: Parameters<typeof modelConfigWithBinding>[0];
        if (isVendorAccount) {
          const vb = await vendorOAuth.bindingFor(row.id, binding.id);
          if (!vb) continue;
          catalogModelConfig =
            vb.modelConfig ?? catalogModelConfigFor(modelsDevCatalog, {
              providerId: row.id,
            vendorKey: row.vendorKey,
              baseUrl: vb.baseUrl ?? row.baseUrl,
              apiStyle: vb.apiStyle ?? row.apiStyle,
              modelId: binding.id,
            });
        } else {
          catalogModelConfig = catalogModelConfigFor(modelsDevCatalog, {
            providerId: row.id,
            vendorKey: row.vendorKey,
            baseUrl: row.baseUrl,
            apiStyle: row.apiStyle,
            modelId: binding.id,
          });
        }
        const effective = effectiveSubagentModelConfig(
          row,
          binding.id,
          catalogModelConfig,
        );
        const mc = effective.modelConfig;
        const caps = effective.capabilities;
        subagentBindings.providers[key] = {
          id: row.id,
          name: row.name,
          ...(row.vendorKey ? { vendorKey: row.vendorKey } : {}),
          ...(row.baseUrl ? { baseUrl: row.baseUrl } : {}),
          modelId: binding.id,
          apiKey,
          ...(row.authKind ? { authKind: row.authKind } : {}),
          ...(row.apiStyle ? { apiStyle: row.apiStyle } : {}),
          ...optionalProviderHeaders(row.headers),
          supportsReasoning: caps.supportsReasoning,
          supportedThinkingLevels: [...caps.supportedThinkingLevels],
          ...(mc ? { modelConfig: mc } : {}),
        };
        subagentModelKeys.push(key);
      }
    }

    // Antigravity CLI models are opt-in delegation targets too: expose every
    // allowed CLI model as `antigravity-cli/<model>` and keep definition pins
    // resolvable even when the model is outside the advertised list.
    const cliSubagentBindings = antigravityCliSubagentBindings(settings.cliDelegation);
    for (const [key, binding] of Object.entries(cliSubagentBindings)) {
      if (!subagentBindings.providers[key]) subagentBindings.providers[key] = binding;
      if (!subagentModelKeys.includes(key)) subagentModelKeys.push(key);
    }

    const subagentDiagnostics = [
      ...subagentCatalog.diagnostics,
      ...subagentBindings.diagnostics,
    ];
    if (subagentDiagnostics.length > 0) {
      logger.app("session", "warn", "subagent definitions have problems", {
        sessionId,
        data: { diagnostics: subagentDiagnostics },
      });
    }
    // mode was resolved above so strategy MoA can take over before provider checks.
    // Strategy mode only: resolve the reference model the run may consult when
    // it stalls. Missing or unusable configuration leaves the mode as plain
    // Agent; no other mode ever reads this.
    let strategyReference: RuntimeProviderConfig | undefined;
    let strategyReferenceThinkingLevel: ThinkingLevel = "off";
    const referenceSettings = settings.strategyReference as
      | { providerId?: unknown; modelId?: unknown; thinkingLevel?: unknown }
      | null
      | undefined;
    const referenceProviderId =
      typeof referenceSettings?.providerId === "string" ? referenceSettings.providerId : "";
    const referenceModelId =
      typeof referenceSettings?.modelId === "string" ? referenceSettings.modelId : "";
    if (mode === "strategy" && referenceProviderId && referenceModelId) {
      const referenceRow = providers.providers.find(
        (item) => item.id === referenceProviderId && item.enabled !== false,
      );
      if (referenceRow) {
        try {
          const referenceSecret =
            referenceRow.authKind === "none" || referenceRow.authKind === OAUTH_AUTH_KIND
              ? { value: undefined as string | undefined }
              : await runtimeState.host!.call<{ value?: string }>("providers.getSecret", {
                  id: referenceRow.id,
                });
          const referenceVendorBinding =
            referenceRow.authKind === OAUTH_AUTH_KIND
              ? await vendorOAuth.bindingFor(referenceRow.id, referenceModelId).catch(() => undefined)
              : undefined;
          if (referenceRow.authKind === OAUTH_AUTH_KIND && !referenceVendorBinding) {
            throw new Error(`vendor account does not offer model "${referenceModelId}"`);
          }
          const referenceBaseUrl = referenceVendorBinding?.baseUrl ?? referenceRow.baseUrl;
          const referenceApiStyle = referenceVendorBinding?.apiStyle ?? referenceRow.apiStyle;
          const referenceModelConfig = referenceVendorBinding?.modelConfig ?? catalogModelConfigFor(modelsDevCatalog, {
            providerId: referenceRow.id,
            vendorKey: referenceRow.vendorKey,
            baseUrl: referenceBaseUrl,
            apiStyle: referenceApiStyle,
            modelId: referenceModelId,
          });
          const referenceModel = bindingForModel(referenceRow, referenceModelId);
          const referenceEffectiveConfig = referenceModel
            ? modelConfigWithBinding(referenceModelConfig, referenceModel)
            : referenceModelConfig;
          const referenceCaps = capabilitiesFromModelConfig(referenceEffectiveConfig);
          // Clamp the requested reasoning effort onto the reference model's
          // effective ladder; a model without reasoning always runs `off`.
          const clampedReferenceThinking = clampThinkingLevel(
            referenceCaps,
            parseThinkingLevel(referenceSettings?.thinkingLevel),
          );
          if (
            referenceSecret.value ||
            referenceRow.authKind === "none" ||
            referenceRow.authKind === OAUTH_AUTH_KIND
          ) {
            strategyReference = {
              id: referenceRow.id,
              name: referenceRow.name,
              vendorKey: referenceRow.vendorKey,
              baseUrl: referenceBaseUrl,
              modelId: referenceModelId,
              apiKey: referenceSecret.value || "",
              authKind: referenceRow.authKind,
              apiStyle: referenceApiStyle,
              ...optionalProviderHeaders(referenceRow.headers),
              supportsReasoning: referenceCaps.supportsReasoning,
              supportedThinkingLevels: [...referenceCaps.supportedThinkingLevels],
              ...(referenceEffectiveConfig ? { modelConfig: referenceEffectiveConfig } : {}),
            };
            strategyReferenceThinkingLevel = canonicalThinkingLevel(clampedReferenceThinking);
          } else {
            logger.app("session", "warn", "strategy reference provider has no stored credential", {
              sessionId,
              data: { providerId: referenceProviderId, modelId: referenceModelId },
            });
          }
        } catch (error) {
          logger.app("session", "warn", "strategy reference model could not be resolved", {
            sessionId,
            data: { providerId: referenceProviderId, modelId: referenceModelId, error: String(error) },
          });
          strategyReference = undefined;
        }
      } else {
        logger.app("session", "warn", "strategy reference provider is missing or disabled", {
          sessionId,
          data: { providerId: referenceProviderId, modelId: referenceModelId },
        });
      }
    }

    // Strategy mode only: the MoA launch config was resolved above, before
    // session-provider validation, so an active group can own the primary
    // model even when the session's recorded provider/model is gone.

    // Bind the vendor-account rows this turn is allowed to sign requests with:
    // the session's own provider, any row a pinned subagent resolved to, the
    // strategy reference row, and every MoA route (primary, references and an
    // explicit decision model) when it is a vendor account. The sidecar may
    // then ask main for request auth, but only for a row named here, and the
    // full set is rewritten on every launch so a removed row stops resolving.
    runtimeState.sidecar?.setVendorAuthBindings(
      sessionId,
      [
        ...new Set([
          provider.id,
          ...Object.values(subagentBindings.providers).map((binding) => binding.id),
          ...(strategyReference ? [strategyReference.id] : []),
          ...(moa
            ? [
                ...Object.values(moa.providers).map((row) => row.id),
                ...(moa.decisionProvider ? [moa.decisionProvider.id] : []),
              ]
            : []),
        ]),
      ]
        .map((id) => providers.providers.find((row) => row.id === id))
        .flatMap((row) =>
          row?.authKind === OAUTH_AUTH_KIND
            ? [{ providerId: row.id }]
            : [],
        ),
    );
    let jevApiKey: string | undefined;
    let jevEndpoint: JevEndpoint | undefined;
    if ((mode === "agent" || mode === "strategy") && settings.jevEnabled === true) {
      // A configured endpoint is a user-typed address: it must pass the same
      // user-endpoint policy as a model base URL before the key is loaded, so
      // a refused address never receives the credential.
      const configuredEndpoint = normalizeJevEndpoint(settings.jevEndpoint);
      const endpointAllowed =
        configuredEndpoint === undefined ||
        isSafeUserEndpointUrl(configuredEndpoint.baseUrl, {
          allowInsecureHttp: allowInsecureUserEndpoints(settings),
        });
      if (!endpointAllowed) {
        logger.app("session", "warn", "Jev endpoint is not allowed by the network policy", {
          sessionId,
        });
      } else {
        jevEndpoint = configuredEndpoint;
        try {
          const saved = await runtimeState.host!.call<{ value?: string | null }>(
            "secrets.getForRuntime",
            { secretRef: JEV_API_KEY_SECRET_REF },
          );
          if (typeof saved.value === "string" && saved.value.trim().length > 0) {
            jevApiKey = saved.value;
          }
        } catch {
          logger.app("session", "warn", "Jev API key could not be loaded", {
            sessionId,
          });
        }
      }
    }
    // Strategy mode with a usable model group: the group's first enabled route
    // (primary/aggregator) is the session's main model, not the session-level
    // model selection. `resolveSessionMoaLaunch` already resolved its provider
    // binding (credentials, endpoint, capabilities) and clamped its thinking
    // level onto the model's ladder. Without a usable MoA group the original
    // session model stays in effect.
    let launchProviderId = provider.id;
    let launchModelId = modelId;
    let launchThinkingLevel = thinkingLevel;
    let launchFastModeAllowed = storedModel?.fastModeAllowed === true;
    let launchProvider: RuntimeProviderConfig & { supportsVision: boolean } = {
      id: provider.id,
      name: provider.name,
      ...(provider.vendorKey ? { vendorKey: provider.vendorKey } : {}),
      ...(baseUrl ? { baseUrl } : {}),
      modelId,
      apiKey: secret.value || "",
      ...(provider.authKind ? { authKind: provider.authKind } : {}),
      ...(provider.extensionAgentKey ? { extensionAgentKey: provider.extensionAgentKey } : {}),
      ...(apiStyle ? { apiStyle } : {}),
      ...optionalProviderHeaders(provider.headers),
      supportsReasoning: thinkingCapabilities.supportsReasoning,
      supportsVision: visionFromModelConfig(modelConfig),
      supportedThinkingLevels: [...thinkingCapabilities.supportedThinkingLevels],
      ...(modelConfig ? { modelConfig } : {}),
    };
    const moaPrimaryRoute = moa?.group.routes.find((route) => route.enabled !== false);
    const moaPrimaryBinding =
      moa && moaPrimaryRoute ? moa.providers[moaPrimaryRoute.id] : undefined;
    if (mode === "strategy" && moa && moaPrimaryRoute && moaPrimaryBinding) {
      const primarySupportsReasoning = moaPrimaryBinding.supportsReasoning === true;
      const primaryThinkingLevels = moaPrimaryBinding.supportedThinkingLevels?.length
        ? [...moaPrimaryBinding.supportedThinkingLevels]
        : (["off"] as ThinkingLevel[]);
      // An explicit launch override (for example the live-voice classifier's
      // "off") must not be replaced by the route's configured level; it still
      // clamps onto the primary model's ladder. Without an override the route
      // configuration owns the thinking level.
      const requestedPrimaryThinking =
        overrides.thinkingLevel !== undefined
          ? normalizeThinkingLevel(overrides.thinkingLevel)
          : (moaPrimaryRoute.thinkingLevel ?? "off");
      const primaryThinking = canonicalThinkingLevel(
        clampThinkingLevel(
          {
            supportsReasoning: primarySupportsReasoning,
            supportedThinkingLevels: primaryThinkingLevels,
          },
          requestedPrimaryThinking,
        ),
      );
      launchProviderId = moaPrimaryBinding.id;
      launchModelId = moaPrimaryBinding.modelId;
      launchThinkingLevel = primaryThinking;
      const primaryRow = providers.providers.find(
        (item) => item.id === moaPrimaryBinding.id && item.enabled !== false,
      );
      launchFastModeAllowed = primaryRow
        ? bindingForModel(primaryRow, moaPrimaryBinding.modelId)?.fastModeAllowed === true
        : false;
      launchProvider = {
        id: moaPrimaryBinding.id,
        name: moaPrimaryBinding.name || moaPrimaryBinding.id,
        ...(moaPrimaryBinding.vendorKey ? { vendorKey: moaPrimaryBinding.vendorKey } : {}),
        ...(moaPrimaryBinding.baseUrl ? { baseUrl: moaPrimaryBinding.baseUrl } : {}),
        modelId: moaPrimaryBinding.modelId,
        apiKey: moaPrimaryBinding.apiKey ?? "",
        ...(moaPrimaryBinding.authKind ? { authKind: moaPrimaryBinding.authKind } : {}),
        ...(moaPrimaryBinding.apiStyle ? { apiStyle: moaPrimaryBinding.apiStyle } : {}),
        ...(moaPrimaryBinding.headers ? { headers: { ...moaPrimaryBinding.headers } } : {}),
        supportsReasoning: primarySupportsReasoning,
        supportsVision: visionFromModelConfig(moaPrimaryBinding.modelConfig),
        supportedThinkingLevels: primaryThinkingLevels,
        ...(moaPrimaryBinding.modelConfig ? { modelConfig: moaPrimaryBinding.modelConfig } : {}),
      };
      logger.app("session", "info", "strategy session primary model follows the MoA model group", {
        sessionId,
        data: {
          providerId: launchProviderId,
          modelId: launchModelId,
          thinkingLevel: launchThinkingLevel,
        },
      });
    }
    const cliDelegation = cliDelegationLaunchBackends(settings.cliDelegation);
    return {
      providerId: launchProviderId,
      modelId: launchModelId,
      projectPath,
      workspaceRoot,
      sidecarParams: {
        sessionId,
        mode,
        defaultPermissionMode:
          typeof settings.defaultPermissionMode === "string" ? settings.defaultPermissionMode : "ask",
        ...(overrides.turnId ? { turnId: overrides.turnId } : {}),
        thinkingLevel: launchThinkingLevel,
        infiniteProviderRetry: settings.infiniteProviderRetry === true,
        // The session `/fast` switch only reaches a model the user allowed it
        // for in model settings (ADR 0334).
        fastMode: session.fastMode === true && launchFastModeAllowed,
        ...(jevApiKey
          ? { jevApiKey, ...(jevEndpoint ? { jevEndpoint } : {}) }
          : {}),
        // A disabled feature is absent from the prompt rather than advertised
        // and refused on every call (ADR 0342 §13).
        ...((mode === "agent" || mode === "strategy") && settings.computerUse?.enabled === true
          ? { computerUseEnabled: true }
          : {}),
        commandShell,
        scratchDir: join(dataDir, "scratch", sessionId),
        // Remote-host tools write on that host; Main can only serve local files.
        // The feature switch and a disabled visualize skill both withhold the
        // directory, so the prompt never points the model at a skill it cannot
        // load or at a card this build will not render.
        ...(remoteWorkspace || disabledSkillIds.includes(VISUALIZE_SKILL_ID)
          ? {}
          : { visualizationsDir: join(dataDir, GEN_UI_DIRECTORY_NAME, sessionId) }),
        attachmentsDir: join(dataDir, "attachments"),
        projectPath,
        ...(strategyReference ? { strategyReference } : {}),
        ...(strategyReference ? { strategyReferenceThinkingLevel } : {}),
        ...(strategyReference || moa
          ? { strategyConsultLog: join(dataDir, "logs", "moa-consult.jsonl") }
          : {}),
        ...(moa ? { moa } : {}),
        ...(cliDelegation.length ? { cliDelegation } : {}),
        ...(remoteWorkspace ? { remoteWorkspace } : {}),
        ...(workspaceRoot ? { workspaceRoot } : {}),
        customSystemPrompt,
        projectInstructions,
        projectMemory,
        provider: launchProvider,
        pluginTools: [
          ...plugins
            .getTools()
            .filter((tool) => pluginActiveInProject(tool.pluginId, projectPath))
            .map((tool) => ({
              name: tool.fullName,
              description: tool.description,
              parameters: tool.schema ?? { type: "object", properties: {} },
              ...(tool.risk === "low" || tool.risk === "medium" || tool.risk === "high"
                ? { risk: tool.risk as Risk }
                : {}),
              // Plan-safe action list is forwarded to host-core so it can
              // admit the tool in Plan/Goal modes (ADR 0211).
              ...(tool.planSafeActions && tool.planSafeActions.length > 0
                ? { planSafeActions: tool.planSafeActions }
                : {}),
            })),
          ...userMcpTools.map((tool) => ({
            name: tool.fullName,
            mcpServerId: tool.serverId,
            description: tool.description,
            parameters: tool.schema ?? { type: "object", properties: {} },
          })),
        ],
        // Plugin skills (D174): only the catalog crosses to the sidecar; the
        // document body is fetched on demand through the local `Skill` tool.
        pluginSkills,
        // Trusted extensions enabled for this project (spec 16 §3.2). The set
        // is part of the runtime match, so a toggle retires the runtime.
        trustedExtensions: plugins
          .getAgentExtensions()
          .filter((extension) => pluginActiveInProject(extension.pluginId, projectPath))
          .map((extension) => ({
            id: extension.id,
            entry: extension.entry,
            label: extension.pluginName,
            source: "plugin" as const,
            root: extension.root,
          })),
        subagents: subagentCatalog.definitions,
        subagentProviders: subagentBindings.providers,
        subagentModelKeys,
      },
    };
  }

  return {
    refreshUserMcp,
    activeUserSkills,
    activeUserSubagentDocuments,
    disabledBuiltinSubagents,
    disabledBuiltinSkills,
    runtimeDisabledBuiltinSkills,
    loadUserSkillBody,
    resolveEffectiveCommandShell,
    resolveAgentRuntimeLaunch,
  };
}
