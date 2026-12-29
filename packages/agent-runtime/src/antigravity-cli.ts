/**
 * One-shot Antigravity CLI (`agy`) model calls for MoA reference/decision
 * routes.
 *
 * `agy` is a full agent harness, so this transport is intentionally narrow:
 *
 *  - `--print` + `--output-format json` (single final answer plus usage),
 *  - every tool action denied through a per-run `--settings` document, so the
 *    reference model cannot read, write, or execute anything,
 *  - an isolated empty temp directory as cwd, removed afterwards,
 *  - the child is killed when the caller's AbortSignal fires.
 *
 * `--model` takes the base model id and effort is passed via `--effort`; an id
 * that already carries an effort suffix is passed through unchanged (the CLI
 * rejects a conflicting `--effort`).
 */
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  ANTIGRAVITY_CLI_API_STYLE,
  ANTIGRAVITY_CLI_PROVIDER_ID,
  ANTIGRAVITY_CLI_VENDOR,
  antigravityCliModelArgs,
  isCliModelAllowed,
  THINKING_LEVELS,
  type AntigravityCliSettings,
  type CliDelegationRunResult,
  type MessageUsage,
  type ThinkingLevel,
  type SubagentPermission,
} from "@pi-desktop/shared";
import type { RuntimeProviderConfig } from "./provider-binding.js";

const CLI_READ_TOOL_RULES = ["read_file(*)"];
const CLI_WRITE_TOOL_RULES = ["write_file(*)"];
const CLI_SHELL_TOOL_RULES = ["command(*)"];
const CLI_MCP_TOOL_RULES = ["mcp(*)"];
const CLI_URL_TOOL_RULES = ["read_url(*)", "execute_url(*)", "download_url(*)"];
const CLI_PRIVILEGED_TOOL_RULES = [...CLI_MCP_TOOL_RULES, ...CLI_URL_TOOL_RULES];

/**
 * CLI deny rules for one subagent. The CLI's own tool names differ from
 * PI-Desktop's, so the resolved tool allowlist and effective permission scope
 * map onto CLI permission categories:
 *
 * - resolved Read/Glob/Grep -> read_file, Bash -> command, Edit/Write -> write_file
 * - MCP and URL tools are denied unless the resolved tools include one
 * - effective permission (`ask` when inherited and the session mode is unknown)
 *   gates mutations: `ask` denies write/shell/MCP/URL, `accept-edits` denies
 *   shell/MCP/URL, `auto` relies on the tool allowlist
 */
export function antigravityCliSubagentDenyRules(input: {
  toolNames: readonly string[];
  permission?: SubagentPermission;
  sessionPermission?: SubagentPermission;
}): string[] {
  const tools = new Set(input.toolNames);
  const canRead = tools.has("Read") || tools.has("Glob") || tools.has("Grep");
  const canWrite = tools.has("Edit") || tools.has("Write");
  const canShell = tools.has("Bash");
  const hasMcp = input.toolNames.some((name) => /^mcp(?:$|[_-])/i.test(name));
  const hasUrl = input.toolNames.some((name) => /^(?:web|fetch|http|url)(?:$|[_-])/i.test(name));
  const deny = new Set<string>();
  if (!canRead) for (const rule of CLI_READ_TOOL_RULES) deny.add(rule);
  if (!canWrite) for (const rule of CLI_WRITE_TOOL_RULES) deny.add(rule);
  if (!canShell) for (const rule of CLI_SHELL_TOOL_RULES) deny.add(rule);
  if (!hasMcp) for (const rule of CLI_MCP_TOOL_RULES) deny.add(rule);
  if (!hasUrl) for (const rule of CLI_URL_TOOL_RULES) deny.add(rule);
  const defined =
    input.permission && input.permission !== "inherit" ? input.permission : undefined;
  const inherited =
    input.sessionPermission && input.sessionPermission !== "inherit"
      ? input.sessionPermission
      : "ask";
  const permission = defined ?? inherited;
  if (permission === "ask") {
    for (const rule of [
      ...CLI_WRITE_TOOL_RULES,
      ...CLI_SHELL_TOOL_RULES,
      ...CLI_PRIVILEGED_TOOL_RULES,
    ]) {
      deny.add(rule);
    }
  } else if (permission === "accept-edits") {
    for (const rule of [...CLI_SHELL_TOOL_RULES, ...CLI_PRIVILEGED_TOOL_RULES]) {
      deny.add(rule);
    }
  }
  return [...deny];
}

/** Per-run settings: deny every tool/action the CLI exposes. */
export const ANTIGRAVITY_CLI_SANDBOX_SETTINGS = JSON.stringify({
  permissions: {
    deny: [
      "read_file(*)",
      "write_file(*)",
      "command(*)",
      "mcp(*)",
      "read_url(*)",
      "execute_url(*)",
      "download_url(*)",
    ],
  },
  disableSlashCommands: true,
});

const CLI_CANDIDATES = ["~/.local/bin/agy", "/opt/homebrew/bin/agy", "/usr/local/bin/agy", "/usr/bin/agy"];

function expandHome(path: string): string {
  return path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

/** Resolve the `agy` binary: explicit setting, env override, known paths, PATH. */
export function resolveAntigravityCliBinary(configured?: string): string | undefined {
  const explicit = configured?.trim();
  if (explicit) {
    const expanded = expandHome(explicit);
    if (existsSync(expanded)) return expanded;
  }
  const env = process.env["PI_ANTIGRAVITY_CLI_BINARY"]?.trim();
  if (env && existsSync(env)) return env;
  for (const candidate of CLI_CANDIDATES) {
    const expanded = expandHome(candidate);
    if (existsSync(expanded)) return expanded;
  }
  const binaryNames =
    process.platform === "win32" ? ["agy.exe", "agy.cmd", "agy.bat", "agy"] : ["agy"];
  const pathEnv = process.env["PATH"] ?? "";
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    for (const name of binaryNames) {
      const candidate = join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

/** True when a resolved provider binding is the Antigravity CLI one-shot source. */
export function isAntigravityCliProvider(provider: {
  vendorKey?: string;
  apiStyle?: string;
}): boolean {
  return (
    provider.apiStyle === ANTIGRAVITY_CLI_API_STYLE ||
    provider.vendorKey === ANTIGRAVITY_CLI_VENDOR
  );
}

/** Extract the Antigravity CLI backend settings from raw `settings.cliDelegation`. */
export function antigravityCliBackendSettings(raw: unknown): AntigravityCliSettings | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const backends = (raw as { backends?: unknown }).backends;
  if (!backends || typeof backends !== "object" || Array.isArray(backends)) return undefined;
  const entry = (backends as Record<string, unknown>)[ANTIGRAVITY_CLI_PROVIDER_ID];
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
  return entry as AntigravityCliSettings;
}

/** True when a subagent pin's provider part names the Antigravity CLI backend. */
export function isAntigravityCliProviderId(providerId: string): boolean {
  const alias = providerId.trim().toLowerCase().replace(/[^a-z0-9]+/g, "");
  return alias === "antigravitycli";
}

/**
 * Runtime provider binding for one Antigravity CLI model, honoring the
 * backend's enabled flag, allowed-model scope and allowed-thinking scope.
 */
export function antigravityCliRuntimeProvider(
  settings: unknown,
  modelId: string,
): RuntimeProviderConfig | undefined {
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) return undefined;
  const cli = settings as AntigravityCliSettings;
  if (cli.enabled !== true) return undefined;
  const target = modelId.trim();
  if (!target || !isCliModelAllowed(cli, target)) return undefined;
  const scopedLevels = THINKING_LEVELS.filter((level) =>
    Array.isArray(cli.allowedThinkingLevels) && cli.allowedThinkingLevels.length > 0
      ? cli.allowedThinkingLevels.includes(level)
      : true,
  );
  return {
    id: ANTIGRAVITY_CLI_PROVIDER_ID,
    name: "Antigravity CLI",
    vendorKey: ANTIGRAVITY_CLI_VENDOR,
    modelId: target,
    apiKey: "",
    authKind: "none",
    apiStyle: ANTIGRAVITY_CLI_API_STYLE,
    supportsReasoning: true,
    supportedThinkingLevels: scopedLevels.length > 0 ? [...scopedLevels] : ["off"],
    ...(typeof cli.binaryPath === "string" && cli.binaryPath.trim()
      ? { cliBinaryPath: cli.binaryPath.trim() }
      : {}),
  };
}

/**
 * Every allowed Antigravity CLI model as a subagent delegation provider, keyed
 * by the same `antigravity-cli/<model>` pin the subagent picker writes.
 */
export function antigravityCliSubagentBindings(
  rawDelegation: unknown,
): Record<string, RuntimeProviderConfig> {
  const settings = antigravityCliBackendSettings(rawDelegation);
  if (!settings || settings.enabled !== true) return {};
  const allowed = Array.isArray(settings.allowedModels) ? settings.allowedModels : [];
  const bindings: Record<string, RuntimeProviderConfig> = {};
  for (const modelId of allowed) {
    const config = antigravityCliRuntimeProvider(settings, modelId);
    if (config) bindings[`${ANTIGRAVITY_CLI_VENDOR}/${modelId}`] = config;
  }
  return bindings;
}

type CliJsonResult = {
  status?: string;
  response?: string;
  error?: string;
  structured_output?: unknown;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    thinking_tokens?: number;
    cache_read_tokens?: number;
    total_tokens?: number;
  };
};

function parseCliJsonResult(stdout: string): CliJsonResult {
  const trimmed = stdout.trim();
  if (!trimmed) throw new Error("Antigravity CLI returned no output");
  try {
    return JSON.parse(trimmed) as CliJsonResult;
  } catch {
    // Tolerate leading/trailing log lines: locate the last JSON object line.
    const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index];
      if (!line.startsWith("{")) continue;
      try {
        return JSON.parse(line) as CliJsonResult;
      } catch {
        // keep scanning
      }
    }
  }
  throw new Error("Antigravity CLI returned invalid JSON");
}

function usageFromCli(payload: CliJsonResult): MessageUsage | undefined {
  const raw = payload.usage;
  if (!raw) return undefined;
  const inputTokens = Number(raw.input_tokens) || 0;
  const outputTokens = Number(raw.output_tokens) || 0;
  const reasoningTokens = Number(raw.thinking_tokens) || 0;
  const cacheReadTokens = Number(raw.cache_read_tokens) || 0;
  const totalTokens =
    Number(raw.total_tokens) || inputTokens + outputTokens + reasoningTokens + cacheReadTokens;
  return {
    inputTokens,
    outputTokens,
    ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
    ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
    totalTokens,
  };
}

export type AntigravityCliCompletionInput = {
  modelId: string;
  cliBinaryPath?: string;
  systemPrompt: string;
  prompt: string;
  thinkingLevel: ThinkingLevel;
  signal?: AbortSignal;
};

export type AntigravityCliCompletionResult = {
  text: string;
  usage?: MessageUsage;
};

/**
 * Run one `agy --print` completion. Throws a normal Error on failure; an
 * aborted signal rejects with an `AbortError`.
 */
export async function completeWithAntigravityCli(
  input: AntigravityCliCompletionInput,
): Promise<AntigravityCliCompletionResult> {
  const binary = resolveAntigravityCliBinary(input.cliBinaryPath);
  if (!binary) {
    throw new Error(
      "Antigravity CLI binary not found; install the Antigravity CLI (agy) or configure its path",
    );
  }
  if (input.signal?.aborted) {
    const error = new Error("Antigravity CLI call aborted");
    error.name = "AbortError";
    throw error;
  }
  const combinedPrompt = input.systemPrompt.trim()
    ? `${input.systemPrompt.trim()}\n\n${input.prompt}`
    : input.prompt;
  const args = [
    "--print",
    combinedPrompt,
    "--output-format",
    "json",
    "--no-server",
    "--disable-slash-commands",
    "--settings",
    ANTIGRAVITY_CLI_SANDBOX_SETTINGS,
    ...antigravityCliModelArgs(input.modelId, input.thinkingLevel),
  ];
  const cwd = await mkdtemp(join(tmpdir(), "pi-antigravity-cli-"));
  try {
    if (input.signal?.aborted) {
      const error = new Error("Antigravity CLI call aborted");
      error.name = "AbortError";
      throw error;
    }
    const stdout = await runCliProcess({
      binary,
      args,
      cwd,
      ...(input.signal ? { signal: input.signal } : {}),
      maxBufferBytes: 4 * 1024 * 1024,
      abortErrorMessage: "Antigravity CLI call aborted",
      outputLimitErrorMessage: "Antigravity CLI output exceeded the size limit",
    });
    let payload: CliJsonResult;
    try {
      payload = parseCliJsonResult(stdout);
    } catch (error) {
      throw new Error(
        `Antigravity CLI returned unreadable output: ${(error as Error).message}`,
      );
    }
    if (payload.status && payload.status.toUpperCase() !== "SUCCESS") {
      throw new Error(
        payload.error?.trim()
          ? `Antigravity CLI failed: ${payload.error.trim().slice(0, 500)}`
          : `Antigravity CLI failed with status ${payload.status}`,
      );
    }
    const text =
      typeof payload.response === "string"
        ? payload.response
        : payload.structured_output !== undefined
          ? JSON.stringify(payload.structured_output)
          : "";
    const usage = usageFromCli(payload);
    return { text, ...(usage ? { usage } : {}) };
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
  }
}

const DEFAULT_DELEGATION_TIMEOUT_MS = 30 * 60 * 1000;
const CLI_KILL_GRACE_MS = 2000;
const CLI_TERMINATION_DEADLINE_MS = CLI_KILL_GRACE_MS + 1000;
const CLI_STDERR_LIMIT = 64 * 1024;

type CliProcessOptions = {
  binary: string;
  args: string[];
  cwd: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  timeoutErrorMessage?: string;
  maxBufferBytes: number;
  abortErrorMessage: string;
  outputLimitErrorMessage: string;
};

/** True while any process in the POSIX process group is still alive. */
function processGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Recursively list descendants of a POSIX pid (including detached children). */
function listDescendantPids(rootPid: number): number[] {
  if (process.platform === "win32" || rootPid <= 0) return [];
  try {
    const output = execFileSync("ps", ["-axo", "pid=,ppid="], {
      encoding: "utf8",
      timeout: 1000,
      windowsHide: true,
    });
    const childrenByParent = new Map<number, number[]>();
    for (const line of output.split(/\r?\n/)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length !== 2) continue;
      const pid = Number(parts[0]);
      const ppid = Number(parts[1]);
      if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
      const list = childrenByParent.get(ppid);
      if (list) list.push(pid);
      else childrenByParent.set(ppid, [pid]);
    }
    const descendants: number[] = [];
    const queue = [...(childrenByParent.get(rootPid) ?? [])];
    const seen = new Set<number>();
    while (queue.length > 0) {
      const pid = queue.shift()!;
      if (seen.has(pid)) continue;
      seen.add(pid);
      descendants.push(pid);
      queue.push(...(childrenByParent.get(pid) ?? []));
    }
    return descendants;
  } catch {
    return [];
  }
}

/** Find processes carrying this CLI run's environment marker (even detached ones). */
function listMarkedPids(runId: string): number[] {
  if (process.platform === "win32" || !runId) return [];
  const needle = `PI_DESKTOP_CLI_RUN_ID=${runId}`;
  if (process.platform === "linux") {
    const pids: number[] = [];
    try {
      for (const entry of readdirSync("/proc")) {
        if (!/^\d+$/.test(entry)) continue;
        const pid = Number(entry);
        if (pid <= 0 || pid === process.pid) continue;
        try {
          const environment = readFileSync(`/proc/${pid}/environ`, "utf8");
          if (environment.split("\0").includes(needle)) pids.push(pid);
        } catch {
          // Process exited or is not readable; skip it.
        }
      }
    } catch {
      // /proc unavailable; fall through to ps.
    }
    if (pids.length > 0) return pids;
  }
  const variants = [
    ["eww", "-axo", "pid=,command="],
    ["-axo", "pid=,command=", "eww"],
  ];
  for (const args of variants) {
    try {
      const output = execFileSync("ps", args, {
        encoding: "utf8",
        timeout: 1000,
        windowsHide: true,
      });
      const pids: number[] = [];
      for (const line of output.split(/\r?\n/)) {
        if (!line.includes(needle)) continue;
        const match = line.trim().match(/^(\d+)\s/);
        if (!match) continue;
        const pid = Number(match[1]);
        if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
          pids.push(pid);
        }
      }
      return pids;
    } catch {
      // Try the alternate ps option ordering.
    }
  }
  return [];
}

function killCliProcessTree(
  child: ReturnType<typeof spawn>,
  signal: NodeJS.Signals,
): Promise<void> {
  const pid = child.pid;
  if (!pid) return Promise.resolve();
  if (process.platform === "win32") {
    // Windows needs taskkill /T to reach spawned descendants; child.kill() only
    // terminates the direct process. Resolve only after taskkill exits (or its
    // bounded fallback fires) so settlement cannot race surviving descendants.
    return new Promise((resolve) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finishKiller = () => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        resolve();
      };
      timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // process already gone
        }
        finishKiller();
      }, CLI_KILL_GRACE_MS);
      timer.unref?.();
      try {
        const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
        killer.once("close", finishKiller);
        killer.once("error", () => {
          try {
            child.kill("SIGKILL");
          } catch {
            // process already gone
          }
          finishKiller();
        });
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          // process already gone
        }
        finishKiller();
      }
    });
  }
  try {
    // The child is spawned detached as its own group leader, so a negative pid
    // reaches the CLI and any descendants it spawned.
    process.kill(-pid, signal);
    return Promise.resolve();
  } catch {
    // Fall back to the direct child when the group is already gone.
  }
  if (child.exitCode === null) {
    try {
      child.kill(signal);
    } catch {
      // process already gone
    }
  }
  return Promise.resolve();
}

/**
 * Run one CLI process and only report completion after the process tree is
 * quiescent. Abort, timeout and output-limit stops escalate SIGTERM -> SIGKILL
 * for the process group and captured descendants; a successful exit with
 * leftover group members cleans them up before resolving.
 */
function runCliProcess(options: CliProcessOptions): Promise<string> {
  return new Promise((resolve, reject) => {
    const runId = randomUUID();
    const child = spawn(options.binary, options.args, {
      cwd: options.cwd,
      env: {
        ...process.env,
        AGY_CLI_GRAPHICS: "off",
        PI_DESKTOP_CLI_RUN_ID: runId,
      },
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    let out = "";
    let err = "";
    let settled = false;
    let childClosed = false;
    let terminationError: Error | null = null;
    let successOutput: string | undefined;
    let killerPending = false;
    const trackedDescendants = new Set<number>();
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
    let groupPollTimer: ReturnType<typeof setTimeout> | undefined;
    let terminationDeadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const clearTimers = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      if (groupPollTimer) clearTimeout(groupPollTimer);
      if (terminationDeadlineTimer) clearTimeout(terminationDeadlineTimer);
      timeoutTimer = forceKillTimer = groupPollTimer = terminationDeadlineTimer = undefined;
    };
    const finish = (error: Error | null, value?: string) => {
      if (settled) return;
      settled = true;
      clearTimers();
      options.signal?.removeEventListener("abort", onAbort);
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (error) reject(error);
      else resolve(value ?? "");
    };
    const rememberDescendants = () => {
      if (process.platform === "win32") return;
      if (child.pid !== undefined) {
        for (const pid of listDescendantPids(child.pid)) {
          if (pid !== child.pid) trackedDescendants.add(pid);
        }
      }
      for (const pid of listMarkedPids(runId)) trackedDescendants.add(pid);
    };
    const trackedDescendantsAlive = () => {
      for (const pid of [...trackedDescendants]) {
        try {
          process.kill(pid, 0);
        } catch {
          trackedDescendants.delete(pid);
        }
      }
      return trackedDescendants.size > 0;
    };
    const killTracked = (signal: NodeJS.Signals) => {
      for (const pid of [...trackedDescendants]) {
        try {
          process.kill(pid, signal);
        } catch {
          trackedDescendants.delete(pid);
        }
      }
    };
    const completePending = () => {
      if (terminationError) finish(terminationError);
      else finish(null, successOutput ?? "");
    };
    const settlePending = () => {
      if (settled || !childClosed) return;
      if (!terminationError && successOutput === undefined) return;
      if (process.platform === "win32") {
        if (terminationError && killerPending) return;
        completePending();
        return;
      }
      const pid = child.pid;
      const alive =
        (pid !== undefined && processGroupAlive(pid)) || trackedDescendantsAlive();
      if (!alive) {
        completePending();
        return;
      }
      if (forceKillTimer) {
        clearTimeout(forceKillTimer);
        forceKillTimer = undefined;
      }
      if (groupPollTimer) {
        clearTimeout(groupPollTimer);
        groupPollTimer = undefined;
      }
      // Force-kill remaining processes and wait briefly for them to disappear.
      void killCliProcessTree(child, "SIGKILL");
      killTracked("SIGKILL");
      const deadline = Date.now() + CLI_KILL_GRACE_MS;
      const poll = () => {
        if (settled) return;
        const stillAlive =
          (pid !== undefined && processGroupAlive(pid)) || trackedDescendantsAlive();
        if (!stillAlive) {
          completePending();
          return;
        }
        if (Date.now() >= deadline) {
          if (terminationError) finish(terminationError);
          else finish(new Error("Antigravity CLI left descendant processes running"));
          return;
        }
        groupPollTimer = setTimeout(poll, 50);
        groupPollTimer.unref?.();
      };
      groupPollTimer = setTimeout(poll, 50);
      groupPollTimer.unref?.();
    };
    const armSettlementDeadline = () => {
      if (terminationDeadlineTimer) return;
      terminationDeadlineTimer = setTimeout(() => {
        if (settled) return;
        rememberDescendants();
        void killCliProcessTree(child, "SIGKILL");
        killTracked("SIGKILL");
        child.unref?.();
        if (terminationError) finish(terminationError);
        else if (successOutput !== undefined) {
          finish(new Error("Antigravity CLI left descendant processes running"));
        } else {
          finish(new Error("CLI process did not settle"));
        }
      }, CLI_TERMINATION_DEADLINE_MS);
      terminationDeadlineTimer.unref?.();
    };
    const startTreeKill = (signal: NodeJS.Signals) => {
      const pending = killCliProcessTree(child, signal);
      if (process.platform !== "win32") return;
      killerPending = true;
      void pending.then(() => {
        killerPending = false;
        settlePending();
      });
    };
    const terminate = (error: Error) => {
      if (settled || terminationError) return;
      terminationError = error;
      successOutput = undefined;
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      rememberDescendants();
      startTreeKill("SIGTERM");
      killTracked("SIGTERM");
      forceKillTimer = setTimeout(() => {
        forceKillTimer = undefined;
        rememberDescendants();
        if (process.platform === "win32" && killerPending) return;
        startTreeKill("SIGKILL");
        killTracked("SIGKILL");
      }, CLI_KILL_GRACE_MS);
      forceKillTimer.unref?.();
      armSettlementDeadline();
      if (childClosed) settlePending();
    };
    const onAbort = () => {
      const error = new Error(options.abortErrorMessage);
      error.name = "AbortError";
      terminate(error);
    };
    if (options.timeoutMs && options.timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        terminate(
          new Error(
            options.timeoutErrorMessage ??
              `CLI process timed out after ${options.timeoutMs}ms`,
          ),
        );
      }, options.timeoutMs);
      timeoutTimer.unref?.();
    }
    options.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (chunk: Buffer) => {
      if (settled || terminationError) return;
      out += chunk.toString("utf8");
      if (out.length > options.maxBufferBytes) {
        terminate(new Error(options.outputLimitErrorMessage));
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (settled || terminationError) return;
      err += chunk.toString("utf8");
      if (err.length > CLI_STDERR_LIMIT) err = err.slice(-CLI_STDERR_LIMIT);
    });
    child.on("error", (error) => {
      if (terminationError) {
        childClosed = true;
        settlePending();
      } else {
        finish(error);
      }
    });
    child.on("exit", () => {
      // Exit fires before close and even while stdio is still held open by a
      // descendant. Snapshot descendants now, arm the settlement deadline, and
      // kill anything left behind so inherited pipes can close.
      rememberDescendants();
      armSettlementDeadline();
      if (settled) return;
      const leftoverAlive =
        trackedDescendantsAlive() ||
        (process.platform !== "win32" &&
          child.pid !== undefined &&
          processGroupAlive(child.pid));
      if (!leftoverAlive) return;
      // Normal, failing or aborted exit with leftover processes: kill them now
      // so a late writer cannot survive into fallback/worktree settlement.
      if (process.platform !== "win32" && child.pid !== undefined) {
        void killCliProcessTree(child, "SIGKILL");
      }
      killTracked("SIGKILL");
    });
    child.on("close", (code) => {
      childClosed = true;
      if (settled) return;
      if (terminationError) {
        settlePending();
        return;
      }
      const leftoverAlive =
        process.platform !== "win32" &&
        (trackedDescendantsAlive() ||
          (child.pid !== undefined && processGroupAlive(child.pid)));
      if (code !== 0) {
        const error = new Error(
          `Antigravity CLI exited with code ${code}${err.trim() ? `: ${err.trim().slice(0, 500)}` : ""}`,
        );
        if (leftoverAlive) {
          terminationError = error;
          successOutput = undefined;
          armSettlementDeadline();
          settlePending();
          return;
        }
        finish(error);
        return;
      }
      if (leftoverAlive) {
        // The CLI exited successfully but left processes behind. Kill them
        // before reporting success so worktree merge cannot race a late writer.
        successOutput = out;
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = undefined;
        }
        armSettlementDeadline();
        settlePending();
        return;
      }
      finish(null, out);
    });
    if (options.signal?.aborted) onAbort();
  });
}

function runProcess(
  binary: string,
  args: string[],
  options: { cwd: string; signal?: AbortSignal; timeoutMs: number },
): Promise<string> {
  return runCliProcess({
    binary,
    args,
    cwd: options.cwd,
    ...(options.signal ? { signal: options.signal } : {}),
    timeoutMs: options.timeoutMs,
    timeoutErrorMessage: `CLI delegation timed out after ${options.timeoutMs}ms`,
    maxBufferBytes: 8 * 1024 * 1024,
    abortErrorMessage: "CLI delegation aborted",
    outputLimitErrorMessage: "CLI delegation output exceeded the size limit",
  });
}

export type AntigravityCliDelegationInput = {
  task: string;
  cwd: string;
  modelId?: string;
  thinkingLevel?: ThinkingLevel;
  binaryPath?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** CLI tool categories denied for this run (e.g. subagent tool restrictions). */
  denyPermissions?: string[];
};

/**
 * Delegate one task to Antigravity CLI as a black-box worker: tools stay
 * enabled (the CLI's own permission preset governs them), cwd is the caller's
 * workspace, and the shell is killed on abort or timeout.
 */
export async function delegateWithAntigravityCli(
  input: AntigravityCliDelegationInput,
): Promise<CliDelegationRunResult> {
  const started = Date.now();
  const binary = resolveAntigravityCliBinary(input.binaryPath);
  if (!binary) {
    return {
      ok: false,
      output: "",
      error: "Antigravity CLI binary not found; install it or configure its path",
      durationMs: Date.now() - started,
    };
  }
  if (!input.task.trim()) {
    return { ok: false, output: "", error: "task is empty", durationMs: 0 };
  }
  if (input.signal?.aborted) {
    return { ok: false, output: "", error: "aborted", durationMs: Date.now() - started };
  }
  const denySettings = input.denyPermissions?.length
    ? JSON.stringify({ permissions: { deny: input.denyPermissions } })
    : undefined;
  const args = [
    "--print",
    input.task,
    "--output-format",
    "json",
    "--no-server",
    "--disable-slash-commands",
    // Delegation runs non-interactively with stdio ignored, so a permission
    // prompt can never be answered. Grant the CLI its workspace directory and
    // auto-approve its tool requests; deny rules still block disallowed tools.
    // The MoA one-shot path above keeps its deny-all sandbox settings.
    "--add-dir",
    input.cwd,
    "--dangerously-skip-permissions",
    ...(denySettings ? ["--settings", denySettings] : []),
    ...(input.modelId?.trim()
      ? antigravityCliModelArgs(input.modelId.trim(), input.thinkingLevel)
      : []),
  ];
  const timeoutMs =
    input.timeoutMs && input.timeoutMs > 0 ? input.timeoutMs : DEFAULT_DELEGATION_TIMEOUT_MS;
  try {
    const stdout = await runProcess(binary, args, {
      cwd: input.cwd,
      ...(input.signal ? { signal: input.signal } : {}),
      timeoutMs,
    });
    const payload = parseCliJsonResult(stdout);
    if (payload.status && payload.status.toUpperCase() !== "SUCCESS") {
      return {
        ok: false,
        output: "",
        error: payload.error?.trim() || `Antigravity CLI failed with status ${payload.status}`,
        durationMs: Date.now() - started,
      };
    }
    const output =
      typeof payload.response === "string"
        ? payload.response
        : payload.structured_output !== undefined
          ? JSON.stringify(payload.structured_output)
          : "";
    const usage = usageFromCli(payload);
    return {
      ok: true,
      output: output.trim(),
      ...(usage
        ? {
            usage: {
              inputTokens: usage.inputTokens,
              outputTokens: usage.outputTokens,
              ...(usage.reasoningTokens !== undefined
                ? { thinkingTokens: usage.reasoningTokens }
                : {}),
              ...(usage.cacheReadTokens !== undefined
                ? { cacheReadTokens: usage.cacheReadTokens }
                : {}),
              totalTokens: usage.totalTokens,
            },
          }
        : {}),
      durationMs: Date.now() - started,
    };
  } catch (error) {
    return {
      ok: false,
      output: "",
      error: error instanceof Error ? error.message : String(error),
      durationMs: Date.now() - started,
    };
  }
}
