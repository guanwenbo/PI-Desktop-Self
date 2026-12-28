/**
 * External CLI backend probing for the CLI delegation panel.
 *
 * Detection runs local read-only commands (`--version`, `login --status`,
 * `models`); no credentials or tokens are read or returned — only the account
 * label and the model families the CLI lists.
 */
import { execFile } from "node:child_process";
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
  const versionRun = await runCli(binary, ["--version"]);
  const version = parseAntigravityCliVersion(versionRun.stdout || versionRun.stderr);
  const loginRun = await runCli(binary, ["login", "--status"]);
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

/** Probe every registered CLI backend for the delegation panel. */
export async function probeCliBackends(rawSettings: unknown): Promise<CliBackendStatus[]> {
  const settings = normalizeCliDelegationSettings(rawSettings);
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
  return statuses;
}

export const probeAntigravityCli = probeAntigravityBackend;
export const normalizeAntigravityCliSettings = normalizeCliBackendSettings;
