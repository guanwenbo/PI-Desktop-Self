import { parseMcpServerIds, parseMcpToolNames } from "./mcp-tool-selection.js";
/**
 * Node pi agent sidecar.
 * Protocol: NDJSON JSON-RPC on stdio with Electron main.
 * Host access is proxied through main (single host-core process).
 */
import { randomUUID } from "node:crypto";
import { getHeapStatistics } from "node:v8";
import { cleanupSessionResources, type ModelAuth } from "@earendil-works/pi-ai";
import { ParentHostProxy } from "./parent-host-proxy.js";
import { visionFromModelConfig } from "./model-capabilities.js";
import { hydrateAttachmentHistory } from "./attachment-history.js";
import {
  defaultHistoryImageBudget,
  nextHistoryImageBudget,
} from "./history-image-budget.js";
import { classifyAgentError, redactedCauseChainForLog } from "./agent-errors.js";
import { IDLE_RUNTIME_SWEEP_MS, IdleRuntimes } from "./idle-runtimes.js";
import {
  heapUsedRatio,
  MEMORY_SHAPE_HEAP_PRESSURE_RATIO,
  rankSessionMemory,
} from "./memory-shape.js";
import { readLocalRequestErrorDetails } from "./local-request-errors.js";
import {
  DesktopAgentRuntime,
  type PluginToolDef,
  type RuntimePrompt,
  type RuntimePromptAttachment,
  type RuntimeProviderConfig,
} from "./runtime.js";
import type { PluginSkillDef } from "./plugin-skills-prompt.js";
import { parseThinkingLevel } from "@pi-desktop/shared";
import type { JevEndpoint, SessionMessageOrigin, TrustedExtensionSpec } from "@pi-desktop/shared";
import type { ProjectInstructions } from "./project-instructions.js";
import type { CustomSystemPrompt } from "./custom-system-prompt.js";
import {
  normalizeSupportedThinkingLevels,
  normalizeThinkingLevel,
} from "./sidecar-config.js";
import { attachMoaVendorAuth, parseMoaLaunchParams } from "./sidecar-moa.js";
import { matchesExpectedTurnId } from "./turn-target.js";
import { applyNodeNetworkProxy } from "./node-proxy.js";
import { applyAdditiveDefaultCaCertificates } from "./system-ca.js";
import { DEFAULT_DELEGATION_STEPS, MAX_DELEGATION_STEPS } from "./delegation-events.js";
import { NATIVE_PI_SESSION_PREFIX } from "./native-pi-session-id.js";
import {
  parseModeLaunchParams,
  parseModePromptTurn,
  parseModeTurnNotice,
} from "./modes/mode-params.js";
import {
  isCommandShellOption,
  normalizeNetworkProxy,
  OAUTH_AUTH_KIND,
  readNdjsonLines,
} from "@pi-desktop/shared";
import type {
  AgentEventEnvelope,
  AskToolResolution,
  SubagentDefinition,
  ContextCompactionRecord,
  ContextCompactionSettings,
  CommandShellOption,
  ModeTurnContext,
  PlanExecution,
  SessionThinkingLevel,
  ThinkingLevel,
  UiMessage,
} from "@pi-desktop/shared";

type RuntimeMap = Map<string, DesktopAgentRuntime>;

type NativePiServiceFactory = typeof import("./native-pi-session.js")["nativePiService"];
let nativePiServiceFactory: NativePiServiceFactory | undefined;

async function getNativePiService() {
  if (!nativePiServiceFactory) {
    nativePiServiceFactory = (await import("./native-pi-session.js")).nativePiService;
  }
  return nativePiServiceFactory();
}

function nativeProjectPaths(params: { projectPaths?: unknown } | undefined): string[] {
  const value = params?.projectPaths;
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

const runtimes: RuntimeMap = new Map();
/** Runtimes that hold trusted-extension state and commands, which a rebuild would lose. */
const extensionRuntimes = new WeakSet<DesktopAgentRuntime>();
const idleRuntimes = new IdleRuntimes(runtimes, {
  isPinned: (_sessionId, runtime) => extensionRuntimes.has(runtime),
  log: (message) => console.error(message),
});
setInterval(() => void idleRuntimes.release(), IDLE_RUNTIME_SWEEP_MS).unref();

/**
 * How often the sidecar reports what it holds. Five minutes keeps the log
 * readable while still landing inside the window a heap crash builds up over.
 */
const MEMORY_SHAPE_INTERVAL_MS = 5 * 60_000;

/**
 * Report what the process and its sessions hold.
 *
 * This is measurement only: it describes memory, it never evicts anything. The
 * process row is unconditional — the first version only spoke up when a session
 * crossed 4 MiB or the heap crossed half its ceiling, so a 1.3 GiB sidecar sat
 * silent for five days and the measurement answered nothing. Session rows are
 * capped, but their totals are not: a session under the floor still holds
 * memory, and `accountedBytes` is what makes that visible.
 */
function reportMemoryShape(): void {
  const usage = process.memoryUsage();
  const heapLimitBytes = getHeapStatistics().heap_size_limit;
  const ratio = heapUsedRatio(usage.heapUsed, heapLimitBytes);
  const ranked = rankSessionMemory(
    [...runtimes.entries()].map(([id, runtime]) => ({ id, ...runtime.memoryShape() })),
  );
  const totals = {
    heapUsedBytes: usage.heapUsed,
    heapTotalBytes: usage.heapTotal,
    externalBytes: usage.external,
    arrayBuffersBytes: usage.arrayBuffers ?? 0,
    rssBytes: usage.rss,
    heapLimitBytes,
    heapUsedRatio: ratio,
    heapPressure: ratio >= MEMORY_SHAPE_HEAP_PRESSURE_RATIO,
    runtimeCount: runtimes.size,
    sessionCount: ranked.sessionCount,
    accountedBytes: ranked.accountedBytes,
    accountedMessages: ranked.accountedMessages,
  };
  notify("agent.diagnostic", {
    kind: "memory_shape",
    sessionId: "",
    requestId: randomUUID(),
    data: { scope: "process", ...totals },
  });
  for (const session of ranked.top) {
    notify("agent.diagnostic", {
      kind: "memory_shape",
      sessionId: session.id,
      requestId: randomUUID(),
      data: {
        scope: "session",
        ...totals,
        session: {
          bytes: session.bytes,
          messages: session.messages,
          totalMessages: session.totalMessages,
          textBytes: session.textBytes,
          thinkingBytes: session.thinkingBytes,
          toolResultBytes: session.toolResultBytes,
          imageBytes: session.imageBytes,
          images: session.images,
        },
      },
    });
  }
}
setInterval(reportMemoryShape, MEMORY_SHAPE_INTERVAL_MS).unref();
const hostProxy = new ParentHostProxy();
const testRuntimeIds = new WeakMap<DesktopAgentRuntime, string>();
function testRuntimeIdentity(sessionId: string) {
  if (process.env.PI_DESKTOP_PLAN_UI_PROBE !== "1") {
    throw Object.assign(new Error("test runtime identity RPC is unavailable"), {
      rpcCode: -32601,
    });
  }
  const runtime = runtimes.get(sessionId);
  if (!runtime) {
    throw Object.assign(new Error("runtime not found for session"), {
      rpcCode: -32000,
      errorCode: "RUNTIME_NOT_FOUND",
    });
  }
  let runtimeId = testRuntimeIds.get(runtime);
  if (!runtimeId) {
    runtimeId = randomUUID();
    testRuntimeIds.set(runtime, runtimeId);
  }
  const status = runtime.getStatus();
  return {
    runtimeId,
    sessionId: runtime.sessionId,
    mode: runtime.getMode(),
    modelId: status.modelId,
    status: {
      isRunning: status.isRunning,
      currentTurnId: status.currentTurnId,
      planningState: status.planningState,
      pendingToolConfirmations: status.pendingToolConfirmations,
      ...(status.pendingPlanId ? { pendingPlanId: status.pendingPlanId } : {}),
    },
  };
}

type RuntimeParams = {
  sessionId: string;
  /** Any valid mode id; validated by `parseModeLaunchParams`. */
  mode?: unknown;
  /** Definition of `mode` resolved by Electron main (ADR mode-definitions). */
  modeDefinition?: unknown;
  /** Durable host turn ID for the prompt currently being executed. */
  turnId?: string;
  thinkingLevel?: SessionThinkingLevel;
  infiniteProviderRetry?: boolean;
  /** Session `/fast` switch AND the model's opt-in, resolved by main (ADR 0334). */
  fastMode?: boolean;
  /** Opt-in Jev classifier credential resolved by Electron main. */
  jevApiKey?: string;
  /** The user's System One endpoint; absent means the TypeSafe default. */
  jevEndpoint?: JevEndpoint;
  /** Reference model strategy mode consults; resolved by Electron main. */
  strategyReference?: RuntimeProviderConfig;
  /** Reasoning effort for the reference consultation; absent means `off`. */
  strategyReferenceThinkingLevel?: ThinkingLevel;
  /** JSONL path for strategy-mode consultation telemetry. */
  strategyConsultLog?: string;
  /**
   * Resolved MoA configuration: model group, per-route resolved provider
   * bindings and the settings revision (REQ-20261217-pi-moa-mode, T-18).
   * Validated at launch; invalid or missing degrades to no MoA.
   */
  moa?: unknown;
  cliDelegation?: unknown;
  defaultPermissionMode?: unknown;
  provider: RuntimeProviderConfig;
  commandShell: CommandShellOption;
  pluginTools?: PluginToolDef[];
  pluginSkills?: PluginSkillDef[];
  /** Trusted extensions enabled for this session (D387). */
  trustedExtensions?: TrustedExtensionSpec[];
  /** Delegates this session may spawn through `Task` (ADR 0062). */
  subagents?: SubagentDefinition[];
  /** Provider bindings for pinned models, keyed by `subagentModelKey`. */
  subagentProviders?: Record<string, RuntimeProviderConfig>;
  /** Opted-in override keys, separate from definition-only pinned bindings. */
  subagentModelKeys?: string[];
  scratchDir?: string;
  /** Per-session visualization directory; omitted for remote sessions. */
  visualizationsDir?: string;
  /** Session-bound workspace root supplied by Electron main. */
  projectPath?: string;
  remoteWorkspace?: { hostKey: string; path: string };
  /** An isolated session's worktree root, supplied by Electron main (ADR 0329). */
  workspaceRoot?: string;
  customSystemPrompt?: CustomSystemPrompt;
  projectInstructions?: ProjectInstructions;
  projectMemory?: string;
  compactionSettings?: ContextCompactionSettings;
  attachmentsDir?: string;
  userMessageId?: string;
  sessionMessage?: SessionMessageOrigin;
  attachments?: RuntimePromptAttachment[];
};

/**
 * Sessions whose last provider request was refused for size. The next restore
 * inlines fewer history images: a retry that rebuilt the identical body would
 * fail the identical way.
 */
const historyImageBudgets = new Map<string, number>();
/** Set while a turn holds a narrowed budget that must survive settlement. */
const sizeRefusedSessions = new Set<string>();

function write(msg: unknown) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function parseCliDelegationLaunchBackends(raw: unknown) {
  if (!Array.isArray(raw)) return [];
  const result: Array<{
    id: string;
    displayName: string;
    binaryPath?: string;
    modelId?: string;
    thinkingLevel?: ReturnType<typeof parseThinkingLevel>;
    allowedModels?: string[];
    allowedThinkingLevels?: ReturnType<typeof parseThinkingLevel>[];
  }> = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const source = item as Record<string, unknown>;
    const id = typeof source.id === "string" ? source.id.trim() : "";
    const displayName = typeof source.displayName === "string" ? source.displayName.trim() : "";
    if (!id || !displayName) continue;
    result.push({
      id,
      displayName,
      ...(typeof source.binaryPath === "string" && source.binaryPath.trim()
        ? { binaryPath: source.binaryPath.trim() }
        : {}),
      ...(typeof source.modelId === "string" && source.modelId.trim()
        ? { modelId: source.modelId.trim() }
        : {}),
      ...(typeof source.thinkingLevel === "string" && source.thinkingLevel.trim()
        ? { thinkingLevel: parseThinkingLevel(source.thinkingLevel) }
        : {}),
      ...(Array.isArray(source.allowedModels)
        ? {
            allowedModels: source.allowedModels
              .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
              .map((item) => item.trim())
              .slice(0, 200),
          }
        : {}),
      ...(Array.isArray(source.allowedThinkingLevels)
        ? {
            allowedThinkingLevels: source.allowedThinkingLevels
              .filter((item): item is string => typeof item === "string")
              .map((item) => parseThinkingLevel(item)),
          }
        : {}),
    });
  }
  return result;
}

/**
 * Attach the vendor-account auth resolver to a provider binding.
 *
 * The launch payload for an OAuth row carries no credential at all — main
 * strips it — so the sidecar hands pi-ai a callback that asks main for request
 * auth instead. Main answers only for a provider it bound to this session, and
 * only with a short-lived `ModelAuth`; the refresh token stays on its side.
 */
function withVendorAuth<T extends RuntimeProviderConfig>(
  sessionId: string,
  provider: T,
): T {
  if (provider?.authKind !== OAUTH_AUTH_KIND) return provider;
  return {
    ...provider,
    resolveAuth: () =>
      hostProxy.call<ModelAuth>("provider.resolveAuth", {
        sessionId,
        providerId: provider.id,
      }),
  };
}

function notify(method: string, params: unknown) {
  write({ jsonrpc: "2.0", method, params });
}

function respond(id: string | number, result?: unknown, error?: unknown) {
  if (error) write({ jsonrpc: "2.0", id, error });
  else write({ jsonrpc: "2.0", id, result });
}

async function runtimeFor(
  params: RuntimeParams,
  currentPrompt?: string,
  modeTurn?: ModeTurnContext,
): Promise<DesktopAgentRuntime> {
  const sessionId = String(params.sessionId);
  const { mode, modeDefinition } = parseModeLaunchParams(params);
  if (!isCommandShellOption(params.commandShell) || !params.commandShell.available) {
    throw Object.assign(new Error("active command shell is invalid or unavailable"), {
      rpcCode: -32000,
      errorCode: "COMMAND_SHELL_INVALID",
    });
  }
  const providerInput = params.provider;
  const provider = withVendorAuth(sessionId, {
    ...providerInput,
    supportsReasoning: providerInput?.supportsReasoning === true,
    supportedThinkingLevels: normalizeSupportedThinkingLevels(
      providerInput?.supportedThinkingLevels,
      providerInput?.supportsReasoning === true,
    ),
  });
  const thinkingLevel = normalizeThinkingLevel(params.thinkingLevel);
  const pluginTools = params.pluginTools ?? [];
  const pluginSkills = params.pluginSkills ?? [];
  const trustedExtensions = params.trustedExtensions ?? [];
  const subagents = params.subagents ?? [];
  const subagentModelKeys = params.subagentModelKeys ?? [];
  const subagentProviders = Object.fromEntries(
    Object.entries(params.subagentProviders ?? {}).map(([key, pinned]) => [
      key,
      withVendorAuth(sessionId, pinned),
    ]),
  );
  const strategyReference = params.strategyReference
    ? withVendorAuth(sessionId, params.strategyReference)
    : undefined;
  // The MoA payload is re-validated here: a malformed one must never block a
  // launch (the session degrades to a plain Agent / legacy strategy mode).
  const parsedMoa = parseMoaLaunchParams(params.moa);
  if (parsedMoa.warning) {
    console.error(`[runtime] ignoring moa launch params for ${sessionId}: ${parsedMoa.warning}`);
  }
  const moa = parsedMoa.moa
    ? attachMoaVendorAuth(parsedMoa.moa, (binding) => withVendorAuth(sessionId, binding))
    : undefined;
  const cliDelegation = parseCliDelegationLaunchBackends(params.cliDelegation);
  const defaultPermissionMode: "ask" | "accept-edits" | "auto" =
    params.defaultPermissionMode === "auto" || params.defaultPermissionMode === "accept-edits"
      ? params.defaultPermissionMode
      : "ask";
  if (
    !provider?.modelId ||
    (!provider.apiKey &&
      provider.authKind !== "none" &&
      provider.authKind !== OAUTH_AUTH_KIND)
  ) {
    throw Object.assign(new Error("model/provider not configured"), {
      rpcCode: -32000,
      errorCode: "MODEL_NOT_CONFIGURED",
    });
  }

  const existing = runtimes.get(sessionId);
  if (existing?.getStatus().isRunning) {
    throw Object.assign(new Error("session already has an active turn"), {
      rpcCode: -32000,
      errorCode: "AGENT_BUSY",
    });
  }
  const config = {
    mode,
    provider,
    thinkingLevel,
    pluginTools,
    pluginSkills,
    trustedExtensions,
    subagents,
    subagentProviders,
    subagentModelKeys,
    jevApiKey: params.jevApiKey,
    jevEndpoint: params.jevEndpoint,
    strategyReference,
    strategyReferenceThinkingLevel: params.strategyReferenceThinkingLevel,
    strategyConsultLog: params.strategyConsultLog,
    moa,
    cliDelegation,
    defaultPermissionMode,
    projectInstructions: params.projectInstructions,
    customSystemPrompt: params.customSystemPrompt,
    projectMemory: params.projectMemory,
    projectPath: params.projectPath,
    remoteWorkspace: params.remoteWorkspace,
    workspaceRoot: params.workspaceRoot,
    commandShell: params.commandShell,
  };
  // Name the first field that disagrees so a cache-invalidating rebuild can be
  // attributed to its cause (#1948) instead of surfacing only as a reset.
  const mismatch = existing?.firstMismatch(config) ?? null;
  const reusable = existing && mismatch === null ? existing : undefined;
  if (existing && !reusable) {
    console.error(
      `[runtime] rebuilding ${sessionId}: runtime config mismatch (${mismatch ?? "unknown"})`,
    );
    await existing.dispose();
    runtimes.delete(sessionId);
  }
  if (reusable) {
    reusable.setPluginSkills(pluginSkills);
    reusable.setCompactionSettings(params.compactionSettings);
    reusable.setInfiniteProviderRetry(params.infiniteProviderRetry === true);
    reusable.setFastMode(params.fastMode === true);
    reusable.setMode(mode, modeDefinition);
    return reusable;
  }

  const detail = await hostProxy.call<{
    session?: {
      messages?: UiMessage[];
      compaction?: ContextCompactionRecord;
    } | null;
  }>("session.get", { id: sessionId });
  if (!detail?.session) {
    throw Object.assign(new Error("session not found while restoring history"), {
      errorCode: "SESSION_NOT_FOUND",
    });
  }
  let restoredMessages = detail.session.messages ?? [];
  // The current prompt is sent separately below. Exclude its persisted row
  // before attachment hydration so it cannot consume the history byte budget.
  if (currentPrompt !== undefined && params.userMessageId) {
    restoredMessages = restoredMessages.filter((message) =>
      message.role !== "user" || message.id !== params.userMessageId,
    );
  }
  const supportsVision = visionFromModelConfig(params.provider.modelConfig);
  let history = await hydrateAttachmentHistory(restoredMessages, {
    scratchDir: params.scratchDir,
    projectPath: params.remoteWorkspace ? undefined : params.projectPath,
    attachmentsDir: params.attachmentsDir,
    supportsVision,
    // A session that already had a request refused for size restores fewer
    // image bytes; a retry must not rebuild the identical body.
    ...(historyImageBudgets.has(sessionId)
      ? { maxInlinedImageBytes: historyImageBudgets.get(sessionId) }
      : {}),
  });
  const compaction = detail.session.compaction;
  // Older callers without a stable message id retain the previous content match.
  // A Host-started mode turn has no user row at all (its content is a fixed
  // continuation notice), so nothing in the history is its prompt.
  const hostStartedTurn = modeTurn !== undefined && modeTurn.origin !== "user";
  if (currentPrompt !== undefined && !params.userMessageId && !hostStartedTurn) {
    const last = history.at(-1);
    if (last?.role === "user" && last.content === currentPrompt) {
      history = history.slice(0, -1);
    }
  }
  const runtime = new DesktopAgentRuntime({
    host: hostProxy,
    sessionId,
    mode,
    modeDefinition,
    turnId: params.turnId,
    provider,
    commandShell: params.commandShell,
    thinkingLevel,
    infiniteProviderRetry: params.infiniteProviderRetry === true,
    fastMode: params.fastMode === true,
    jevApiKey: params.jevApiKey,
    jevEndpoint: params.jevEndpoint,
    strategyReference,
    strategyReferenceThinkingLevel: params.strategyReferenceThinkingLevel,
    strategyConsultLog: params.strategyConsultLog,
    moa,
    cliDelegation,
    defaultPermissionMode,
    history,
    compaction,
    compactionSettings: params.compactionSettings,
    pluginTools,
    pluginSkills,
    trustedExtensions,
    subagents,
    subagentProviders,
    subagentModelKeys,
    projectPath: params.projectPath,
    remoteWorkspace: params.remoteWorkspace,
    workspaceRoot: params.workspaceRoot,
    customSystemPrompt: params.customSystemPrompt,
    projectInstructions: params.projectInstructions,
    projectMemory: params.projectMemory,
    scratchDir:
      typeof params.scratchDir === "string" && params.scratchDir
        ? params.scratchDir
        : undefined,
    visualizationsDir:
      typeof params.visualizationsDir === "string" && params.visualizationsDir
        ? params.visualizationsDir
        : undefined,
    onEvent: (envelope: AgentEventEnvelope) => notify("agent.event", envelope),
    onDiagnostic: (diagnostic) => notify("agent.diagnostic", diagnostic),
    onRequestTooLarge: () => {
      // Narrow this session's history-image budget for the next restore. The
      // marker keeps it through settlement, so a retry does not rebuild the
      // identical body.
      sizeRefusedSessions.add(sessionId);
      historyImageBudgets.set(
        sessionId,
        nextHistoryImageBudget(
          historyImageBudgets.get(sessionId) ?? defaultHistoryImageBudget(),
        ),
      );
    },
    // Plugin-facing delegation observations. The host filters them by the
    // delegations permission; nothing here is persisted or replayed.
    onDelegationEvent: (event) => notify("agent.delegation", event),
  });
  runtimes.set(sessionId, runtime);
  if (trustedExtensions.length > 0 || provider.extensionAgentKey) extensionRuntimes.add(runtime);
  // Load failures are diagnostics, never a failed prompt (spec 16 §4.4).
  await runtime.loadTrustedExtensions().catch(() => undefined);
  if (provider.extensionAgentKey) {
    const activated = await runtime.activateTrustedExtensionAgent(
      provider.extensionAgentKey,
      provider.modelId,
    );
    if (!activated) {
      throw Object.assign(new Error("plugin agent is not available"), {
        rpcCode: -32000,
        errorCode: "MODEL_NOT_CONFIGURED",
      });
    }
  }
  return runtime;
}

function classifiedRuntimeError(err: unknown) {
  const candidate = err as {
    code?: unknown;
    message?: unknown;
    retriable?: unknown;
    details?: unknown;
    errorCode?: unknown;
  };
  if (
    typeof candidate?.code === "string" &&
    typeof candidate.message === "string" &&
    typeof candidate.retriable === "boolean"
  ) {
    return {
      code: candidate.code,
      message: candidate.message,
      retriable: candidate.retriable,
      ...(candidate.details !== undefined ? { details: candidate.details } : {}),
    };
  }
  const errorCode = candidate?.errorCode;
  if (typeof errorCode === "string") {
    return {
      code: errorCode,
      message: err instanceof Error ? err.message : String(err),
      retriable: false,
    };
  }
  return classifyAgentError(err);
}

// Host notifications (permissions.request never reaches us — main forwards
// it to the renderer directly; re-emitting it here would duplicate the
// permission dialog delivery).

async function handle(method: string, params: any): Promise<unknown> {
  switch (method) {
    case "sidecar.configure": {
      // Main owns host-core; sidecar only keeps config metadata.
      if (params && typeof params === "object" && "networkProxy" in params) {
        applyNodeNetworkProxy(
          normalizeNetworkProxy(params.networkProxy),
          process.env,
          typeof params.systemProxyRelayUrl === "string"
            ? params.systemProxyRelayUrl
            : undefined,
        );
      }
      return { ok: true, mode: "host-proxy" };
    }
    case "sidecar.health":
      return { ok: true, runtimes: runtimes.size };
    case "native.session.list": {
      const service = await getNativePiService();
      return { sessions: await service.list({ projectPaths: nativeProjectPaths(params) }) };
    }
    case "native.session.search": {
      const service = await getNativePiService();
      return service.search(String(params?.query ?? ""), {
        projectPaths: nativeProjectPaths(params),
      });
    }
    case "native.session.get": {
      const service = await getNativePiService();
      return {
        session: service.detail(String(params.id ?? ""), {
          messageBefore: params.messageBefore,
          messageLimit: params.messageLimit,
          messageAround: params.messageAround,
          contentLimit: params.contentLimit,
        }),
      };
    }
    case "native.session.fork": {
      const service = await getNativePiService();
      return {
        session: service.fork({
          id: String(params.id ?? ""),
          title: typeof params.title === "string" ? params.title : undefined,
          throughMessageId:
            typeof params.throughMessageId === "string" ? params.throughMessageId : undefined,
        }),
      };
    }
    case "agent.testRuntimeIdentity": {
      return testRuntimeIdentity(String(params.sessionId ?? ""));
    }
    case "agent.testReleaseIdleRuntimes": {
      if (process.env.PI_DESKTOP_PLAN_UI_PROBE !== "1") {
        throw Object.assign(new Error("test runtime release RPC is unavailable"), { rpcCode: -32601 });
      }
      return { released: await idleRuntimes.release(0) };
    }
    case "agent.prompt": {
      const sessionId = String(params.sessionId);
      const content = String(params.content ?? "");
      if (sessionId.startsWith(NATIVE_PI_SESSION_PREFIX)) {
        const service = await getNativePiService();
        return service.prompt(sessionId, content, (envelope) =>
          notify("native.agent.event", envelope),
          typeof params.userMessageId === "string" ? params.userMessageId : undefined,
        );
      }
      const turnId =
        typeof params.turnId === "string" && params.turnId.trim()
          ? params.turnId
          : randomUUID();
      const attachments = Array.isArray(params.attachments)
        ? (params.attachments as RuntimePromptAttachment[])
        : undefined;
      // Trusted run context from Electron main; a malformed one rejects the
      // prompt before any runtime is touched (ADR mode-definitions).
      const modeTurn = parseModePromptTurn(params.modeTurn, parseModeLaunchParams(params));
      const runtime = await idleRuntimes.during(sessionId, () => runtimeFor(params, content, modeTurn));
      const userMessageId =
        typeof params.userMessageId === "string" && params.userMessageId
          ? params.userMessageId
          : undefined;
      // A `permissionMode` override on `agent.prompt` is the per-turn ceiling
      // from spec §7.3 (R1 leftover). The sidecar accepts it so callers do not
      // have to guard the field, but tool-approval enforcement still consults
      // the session's stored mode inside host-core. Once host-core
      // `session.beginTurn` accepts a per-turn override, this record will drive
      // the enforcement gate; until then it stays a documented stub.
      if (typeof params.permissionMode === "string" && params.permissionMode) {
        // Log-only stub: observable in the sidecar log without affecting
        // execution. Deliberately omitted from user-visible events.
        void params.permissionMode;
      }
      const prompt: RuntimePrompt = {
        text: content,
        mcpServerIds: parseMcpServerIds(params.mcpServerIds),
        mcpToolNames: parseMcpToolNames(params.mcpToolNames),
        attachments,
        ...(params.sessionMessage ? { sessionMessage: params.sessionMessage as SessionMessageOrigin } : {}),
        ...(modeTurn ? { modeTurn } : {}),
      };
      void idleRuntimes.during(sessionId, () => runtime.prompt(prompt, userMessageId, turnId))
        .then(() => {
          // Settled without a size refusal: the narrowed budget did its job, so
          // the session earns the full one back.
          if (sizeRefusedSessions.delete(sessionId)) return;
          historyImageBudgets.delete(sessionId);
        })
        .catch((err) => {
        // Rejected-prompt path (pre-flight/transport failures). Streamed
        // provider errors surface via stopReason "error" and are classified
        // and emitted by the runtime itself.
        notify("agent.event", {
          sessionId,
          turnId,
          ts: Date.now(),
          event: {
            type: "error",
            error: classifiedRuntimeError(err),
          },
        });
      });
      return { accepted: true, turnId };
    }
    case "agent.steeringContext":
    case "agent.steer": {
      const runtime = runtimes.get(String(params.sessionId ?? ""));
      if (!runtime) {
        throw Object.assign(new Error("No active turn to steer"), { errorCode: "TURN_NOT_FOUND" });
      }
      const expectedTurnId = String(params.expectedTurnId ?? "");
      if (method === "agent.steeringContext") return runtime.steeringContext(expectedTurnId);
      return runtime.steer(
        { text: String(params.content ?? ""), attachments: params.attachments, mcpServerIds: parseMcpServerIds(params.mcpServerIds), mcpToolNames: parseMcpToolNames(params.mcpToolNames) },
        expectedTurnId,
        params.message,
      );
    }
    case "agent.executeApprovedPlan": {
      const sessionId = String(params.sessionId ?? "");
      const turnId = String(params.turnId ?? "").trim();
      const execution = params.execution as PlanExecution | undefined;
      if (!sessionId || !turnId || !execution) {
        throw Object.assign(new Error("approved plan execution parameters required"), {
          errorCode: "PLAN_EXECUTION_NOT_FOUND",
        });
      }
      const runtime = await idleRuntimes.during(sessionId, () => runtimeFor({
        ...params,
        sessionId,
        mode: "agent",
        // Approved plans always execute as the builtin Agent.
        modeDefinition: undefined,
        turnId,
      }));
      void idleRuntimes.during(sessionId, () => runtime.executeApprovedPlan(execution, turnId)).catch((err) => {
        notify("agent.event", {
          sessionId,
          turnId,
          ts: Date.now(),
          event: {
            type: "error",
            error: classifiedRuntimeError(err),
          },
        });
      });
      return { accepted: true, turnId };
    }
    case "agent.compact": {
      await idleRuntimes.during(String(params.sessionId), async () => (await runtimeFor(params)).compactManually());
      return { accepted: true };
    }
    case "agent.abort": {
      const sessionId = String(params.sessionId);
      const turnId = typeof params.turnId === "string" ? params.turnId : undefined;
      if (sessionId.startsWith(NATIVE_PI_SESSION_PREFIX)) {
        return (await getNativePiService()).abort(sessionId, turnId);
      }
      const runtime = runtimes.get(sessionId);
      if (!matchesExpectedTurnId(runtime?.getStatus().currentTurnId, turnId)) return { ok: false, aborted: false };
      await hostProxy.call("plans.abort", { sessionId, ...(turnId ? { turnId } : {}) }).catch(() => undefined);
      if (runtime && runtimes.get(sessionId) === runtime && matchesExpectedTurnId(runtime.getStatus().currentTurnId, turnId)) {
        await runtime.abort();
      }
      return { ok: true };
    }
    case "agent.stopSubagents": {
      const runtime = runtimes.get(String(params.sessionId));
      if (!runtime) throw new Error("No active runtime for this session");
      const ids = params.delegationIds;
      if (ids !== undefined && (!Array.isArray(ids) || ids.length === 0 || ids.length > 100 || ids.some(id => typeof id !== "string" || !id.trim()))) {
        throw new Error("Invalid delegation IDs");
      }
      const result = await runtime.stopSubagents(ids as string[] | undefined);
      return { pending: result.details.stopPending?.flatMap(record => typeof record.delegationId === "string" ? [record.delegationId] : []) ?? [] };
    }
    case "agent.stop": {
      const sessionId = String(params.sessionId);
      const turnId = typeof params.turnId === "string" ? params.turnId : undefined;
      if (sessionId.startsWith(NATIVE_PI_SESSION_PREFIX)) {
        return (await getNativePiService()).abort(sessionId, turnId);
      }
      const runtime = runtimes.get(sessionId);
      if (!matchesExpectedTurnId(runtime?.getStatus().currentTurnId, turnId)) {
        return { requested: false };
      }
      return runtime?.requestGracefulStop() ?? { requested: false };
    }
    case "asktool.resolve": {
      const sessionId = String(params.sessionId ?? "");
      const runtime = runtimes.get(sessionId);
      if (!runtime) {
        throw Object.assign(new Error("runtime not found for asktool request"), {
          errorCode: "ASKTOOL_NOT_FOUND",
        });
      }
      return runtime.resolveAskTool(params as AskToolResolution);
    }
    case "extensions.command.run": {
      const sessionId = String(params.sessionId ?? "");
      const runtime = runtimes.get(sessionId);
      if (!runtime) {
        throw Object.assign(new Error("runtime not found for session"), {
          rpcCode: -32000,
          errorCode: "RUNTIME_NOT_FOUND",
        });
      }
      return runtime.runTrustedExtensionCommand(
        String(params.name ?? ""),
        String(params.args ?? ""),
      );
    }
    case "agent.modeTurnNotice": {
      const runtime = runtimes.get(String(params.sessionId ?? ""));
      return runtime?.modeTurnNotice(parseModeTurnNotice(params)) ?? { applied: false };
    }
    case "delegations.list": {
      const sessionId = String(params.sessionId ?? "");
      if (!sessionId) {
        throw Object.assign(new Error("sessionId required"), { errorCode: "INVALID_PARAMS" });
      }
      return { delegations: runtimes.get(sessionId)?.delegationsSnapshot() ?? [] };
    }
    case "delegations.get": {
      const sessionId = String(params.sessionId ?? "");
      const delegationId = String(params.delegationId ?? "");
      if (!sessionId || !delegationId) {
        throw Object.assign(new Error("sessionId and delegationId required"), {
          errorCode: "INVALID_PARAMS",
        });
      }
      const limit = Number.isInteger(params.stepLimit)
        ? Math.min(Math.max(Number(params.stepLimit), 1), MAX_DELEGATION_STEPS)
        : DEFAULT_DELEGATION_STEPS;
      const detail = runtimes.get(sessionId)?.delegationDetail(delegationId, limit);
      return { delegation: detail ?? null };
    }
    case "agent.getStatus": {
      const sessionId = String(params.sessionId);
      if (sessionId.startsWith(NATIVE_PI_SESSION_PREFIX)) {
        return (await getNativePiService()).status(sessionId);
      }
      const runtime = runtimes.get(sessionId);
      return {
        status: runtime?.getStatus() ?? {
          sessionId,
          isRunning: false,
          pendingToolConfirmations: 0,
        },
      };
    }
    case "agent.disposeSession": {
      const sessionId = String(params.sessionId);
      if (sessionId.startsWith(NATIVE_PI_SESSION_PREFIX)) {
        (await getNativePiService()).dispose(sessionId);
        return { ok: true };
      }
      const runtime = runtimes.get(sessionId);
      if (runtime) {
        await runtime.dispose();
        runtimes.delete(sessionId);
      } else cleanupSessionResources(sessionId); // An idle release kept the provider state.
      return { ok: true };
    }
    default:
      throw Object.assign(new Error(`method not found: ${method}`), {
        rpcCode: -32601,
      });
  }
}

readNdjsonLines(process.stdin, async (line) => {
  if (!line.trim()) return;
  let msg: any;
  try {
    msg = JSON.parse(line);
  } catch {
    process.stderr.write(
      `[agent-sidecar] Invalid NDJSON frame (${Buffer.byteLength(line, "utf8")} bytes)\n`,
    );
    return;
  }
  // Responses to host.proxy requests from parent
  if (hostProxy.handleParentMessage(msg)) return;

  if (!msg.method || msg.id === undefined) return;
  try {
    const result = await handle(msg.method, msg.params ?? {});
    respond(msg.id, result);
  } catch (err: any) {
    // Restore validation can fail before a runtime/stream exists. Preserve its
    // safe provenance in the existing RPC error data instead of flattening it.
    const local = readLocalRequestErrorDetails(err) ? classifyAgentError(err) : undefined;
    if (local) {
      // The UI contract carries only the phase and a safe cause name, which
      // leaves a permanently failing turn undiagnosable. The redacted cause
      // chain stays on this process's own stderr, never in the RPC payload.
      process.stderr.write(
        `[agent-sidecar] local request failure (phase=${String(local.details?.phase ?? "unknown")}): ${redactedCauseChainForLog(err)}\n`,
      );
    }
    respond(msg.id, undefined, {
      code: err.rpcCode ?? -32000,
      message: local?.message ?? (err instanceof Error ? err.message : String(err)),
      data: local
        ? { errorCode: local.code, retriable: local.retriable, details: local.details }
        : { errorCode: err.errorCode ?? "INTERNAL" },
    });
  }
});

// A rejected promise nobody awaits (a stray async event handler, a background
// host call) must not take every session's runtime down with it: Node's
// default for `unhandledRejection` is to exit the process. Log and carry on;
// the affected session surfaces its own error through the normal event path.
process.on("exit", () => {
  nativePiServiceFactory?.().disposeAll();
});

process.on("unhandledRejection", (reason) => {
  const detail =
    reason instanceof Error
      ? `${reason.name}: ${reason.message}${reason.stack ? `\n${reason.stack}` : ""}`
      : String(reason);
  process.stderr.write(`[agent-sidecar] unhandled promise rejection: ${detail}\n`);
});

const bootProxy = process.env.PI_DESKTOP_PROXY_JSON;
if (bootProxy) {
  try {
    applyNodeNetworkProxy(normalizeNetworkProxy(JSON.parse(bootProxy)));
  } catch {
    // Invalid boot payload is ignored; sidecar.configure will replace it.
  }
}
// The default TLS context is configured before any provider request can be
// issued, so the merged CA set covers every transport this sidecar builds.
applyAdditiveDefaultCaCertificates();
process.stderr.write("[agent-sidecar] ready (host-proxy mode)\n");
