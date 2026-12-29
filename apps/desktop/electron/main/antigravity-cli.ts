/**
 * External CLI backend probing for the CLI delegation panel.
 *
 * Detection runs local read-only commands (`--version`, `login --status`,
 * `models`); no credentials or tokens are read or returned — only the account
 * label and the model families the CLI lists.
 */
import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  CLI_BACKENDS,
  THINKING_LEVELS,
  parseAntigravityCliLoginStatus,
  parseAntigravityCliModels,
  parseAntigravityCliVersion,
  type CliBackendId,
  type CliBackendSettings,
  type CliBackendStatus,
  type CliDelegationSettings,
  type ThinkingLevel,
} from "@pi-desktop/shared";
import { resolveAntigravityCliBinary } from "@pi-desktop/agent-runtime";

const COMMAND_TIMEOUT_MS = 15_000;

function runCli(
  binary: string,
  args: string[],
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      binary,
      args,
      {
        timeout: COMMAND_TIMEOUT_MS,
        maxBuffer: 2 * 1024 * 1024,
        env: { ...process.env, AGY_CLI_GRAPHICS: "off" },
      },
      (error, stdout, stderr) => {
        resolve({
          ok: !error,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? "") || (error ? String(error.message ?? error) : ""),
        });
      },
    );
  });
}

export function normalizeCliBackendSettings(raw: unknown): CliBackendSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const source = raw as Record<string, unknown>;
  const result: CliBackendSettings = {};
  if (typeof source.enabled === "boolean") result.enabled = source.enabled;
  if (typeof source.binaryPath === "string") {
    const trimmed = source.binaryPath.trim();
    if (trimmed) result.binaryPath = trimmed.slice(0, 1024);
  }
  if (typeof source.modelId === "string") {
    const trimmed = source.modelId.trim();
    if (trimmed) result.modelId = trimmed.slice(0, 200);
  }
  if (
    typeof source.thinkingLevel === "string" &&
    (THINKING_LEVELS as readonly string[]).includes(source.thinkingLevel)
  ) {
    result.thinkingLevel = source.thinkingLevel as ThinkingLevel;
  }
  if (Array.isArray(source.allowedModels)) {
    const models = [
      ...new Set(
        source.allowedModels
          .filter((item): item is string => typeof item === "string")
          .map((item) => item.trim())
          .filter(Boolean),
      ),
    ].slice(0, 200);
    if (models.length > 0) result.allowedModels = models;
  }
  if (Array.isArray(source.allowedThinkingLevels)) {
    const allowed = new Set<string>(THINKING_LEVELS);
    const levels = [
      ...new Set(
        source.allowedThinkingLevels.filter(
          (item): item is ThinkingLevel => typeof item === "string" && allowed.has(item),
        ),
      ),
    ];
    if (levels.length > 0) result.allowedThinkingLevels = levels;
  }
  return result;
}

export function normalizeCliDelegationSettings(raw: unknown): CliDelegationSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const source = raw as Record<string, unknown>;
  const rawBackends =
    source.backends && typeof source.backends === "object" && !Array.isArray(source.backends)
      ? (source.backends as Record<string, unknown>)
      : {};
  const backends: Partial<Record<CliBackendId, CliBackendSettings>> = {};
  for (const backend of CLI_BACKENDS) {
    const value = rawBackends[backend.id];
    if (value === undefined) continue;
    backends[backend.id] = normalizeCliBackendSettings(value);
  }
  return Object.keys(backends).length > 0 ? { backends } : {};
}

async function probeAntigravityBackend(settings: CliBackendSettings): Promise<CliBackendStatus> {
  const base: CliBackendStatus = {
    id: "antigravity-cli",
    displayName: "Antigravity CLI",
    installed: false,
    signedIn: false,
    models: [],
    settings,
  };
  const binary = resolveAntigravityCliBinary(settings.binaryPath);
  if (!binary) {
    return settings.binaryPath
      ? { ...base, binaryPath: settings.binaryPath, error: "binary-not-found" }
      : { ...base, error: "binary-not-found" };
  }
  const [versionRun, loginRun] = await Promise.all([
    runCli(binary, ["--version"]),
    runCli(binary, ["login", "--status"]),
  ]);
  const version = parseAntigravityCliVersion(versionRun.stdout || versionRun.stderr);
  const login = parseAntigravityCliLoginStatus(`${loginRun.stdout}\n${loginRun.stderr}`);
  let models: CliBackendStatus["models"] = [];
  let error: string | undefined;
  if (login.signedIn) {
    const modelsRun = await runCli(binary, ["models"]);
    if (modelsRun.ok) {
      models = parseAntigravityCliModels(modelsRun.stdout);
    } else {
      error = "models-unavailable";
    }
  }
  return {
    ...base,
    installed: true,
    binaryPath: binary,
    ...(version ? { version } : {}),
    signedIn: login.signedIn,
    ...(login.account ? { account: login.account } : {}),
    models,
    ...(error ? { error } : {}),
  };
}

type CliProbeCache = { settings: CliDelegationSettings; backends: CliBackendStatus[] };

let cachedProbe: CliProbeCache | null | undefined;

async function probeCacheFile(): Promise<string | undefined> {
  try {
    const electron = (await import("electron")) as unknown as {
      app?: { getPath(name: string): string };
    };
    return electron.app
      ? join(electron.app.getPath("userData"), "cli-backends-cache.json")
      : undefined;
  } catch {
    return undefined;
  }
}

async function loadCachedProbe(): Promise<CliProbeCache | null> {
  if (cachedProbe !== undefined) return cachedProbe;
  cachedProbe = null;
  const file = await probeCacheFile();
  if (!file) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<CliProbeCache>;
    if (parsed && typeof parsed === "object" && Array.isArray(parsed.backends)) {
      cachedProbe = {
        settings: (parsed.settings ?? {}) as CliDelegationSettings,
        backends: parsed.backends,
      };
    }
  } catch {
    // Missing or corrupt cache: the next probe rewrites it.
  }
  return cachedProbe;
}

function storeCachedProbe(next: CliProbeCache): void {
  cachedProbe = next;
  void (async () => {
    const file = await probeCacheFile();
    if (!file) return;
    try {
      writeFileSync(file, JSON.stringify(next), "utf8");
    } catch {
      // Best-effort persistence; the in-memory cache still serves this session.
    }
  })();
}

/** Test hook: forget the cached probe result. */
export function resetCliProbeCache(): void {
  cachedProbe = null;
}

/**
 * Probe every registered CLI backend for the delegation panel.
 *
 * Probing runs local CLI commands (`--version`, `login --status`, `models`),
 * so the result is cached in memory and beside the app data for the user
 * profile: page switches, app restarts and the MoA/subagent pickers read the
 * cached status with the current saved settings overlaid. `refresh: true`
 * forces a fresh probe (the panel's Refresh button), and a changed
 * binaryPath invalidates the cache automatically.
 */
export async function probeCliBackends(
  rawSettings: unknown,
  options: { refresh?: boolean } = {},
): Promise<CliBackendStatus[]> {
  const settings = normalizeCliDelegationSettings(rawSettings);
  const cached = options.refresh ? null : await loadCachedProbe();
  const requestedBinary = settings.backends?.["antigravity-cli"]?.binaryPath ?? "";
  const cachedBinary = cached?.settings.backends?.["antigravity-cli"]?.binaryPath ?? "";
  const cachedCli = cached?.backends.find((status) => status.id === "antigravity-cli");
  // Reuse the cached probe only when it is a healthy signed-in result; a
  // missing binary, signed-out state or probe error is retried so a CLI
  // installed or logged in outside the app shows up on the next open.
  const cachedUsable =
    cachedCli?.installed === true && cachedCli.signedIn === true && !cachedCli.error;
  if (cached && cachedUsable && requestedBinary === cachedBinary) {
    return cached.backends.map((status) => ({
      ...status,
      settings: settings.backends?.[status.id as CliBackendId] ?? {},
    }));
  }
  const statuses: CliBackendStatus[] = [];
  for (const backend of CLI_BACKENDS) {
    if (backend.id === "antigravity-cli") {
      statuses.push(
        await probeAntigravityBackend(settings.backends?.["antigravity-cli"] ?? {}),
      );
    } else {
      statuses.push({
        id: backend.id,
        displayName: backend.displayName,
        installed: false,
        signedIn: false,
        models: [],
        settings: settings.backends?.[backend.id] ?? {},
        error: "unsupported-backend",
      });
    }
  }
  storeCachedProbe({ settings, backends: statuses });
  return statuses;
}

export const probeAntigravityCli = probeAntigravityBackend;
export const normalizeAntigravityCliSettings = normalizeCliBackendSettings;
