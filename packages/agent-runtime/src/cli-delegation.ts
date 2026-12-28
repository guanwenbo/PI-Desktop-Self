/**
 * Registry for external CLI delegation adapters.
 *
 * PI-Desktop core knows only this interface; each backend (Antigravity CLI
 * today, more CLIs later) registers one adapter here. The registry is shared by
 * the runtime tool (`DelegateCli`) and the Electron main-process delegation IPC.
 */
import {
  CLI_BACKENDS,
  cliBackendInfo,
  type CliBackendId,
  type CliDelegationRunInput,
  type CliDelegationRunResult,
} from "@pi-desktop/shared";
import { delegateWithAntigravityCli } from "./antigravity-cli.js";

export type CliDelegationAdapter = {
  id: CliBackendId;
  displayName: string;
  delegate: (
    input: CliDelegationRunInput & {
      binaryPath?: string;
      signal?: AbortSignal;
      denyPermissions?: string[];
    },
  ) => Promise<CliDelegationRunResult>;
  /** True when this backend can also serve MoA one-shot reference/decision calls. */
  supportsMoa: boolean;
  /** MoA one-shot deny-tools sandbox settings only apply to this backend. */
};

const ADAPTERS: readonly CliDelegationAdapter[] = [
  {
    id: "antigravity-cli",
    displayName: "Antigravity CLI",
    supportsMoa: true,
    delegate: (input) =>
      delegateWithAntigravityCli({
        task: input.task,
        cwd: input.cwd,
        ...(input.modelId ? { modelId: input.modelId } : {}),
        ...(input.thinkingLevel ? { thinkingLevel: input.thinkingLevel } : {}),
        ...(input.binaryPath ? { binaryPath: input.binaryPath } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
        ...(input.denyPermissions?.length ? { denyPermissions: input.denyPermissions } : {}),
        ...(input.timeoutMs ? { timeoutMs: input.timeoutMs } : {}),
      }),
  },
];

export function cliDelegationAdapter(id: string): CliDelegationAdapter | undefined {
  return ADAPTERS.find((adapter) => adapter.id === id);
}

export function registeredCliBackends(): readonly CliDelegationAdapter[] {
  return ADAPTERS;
}

/** Validate and run one delegation through the registered adapter. */
export async function runCliDelegation(
  input: CliDelegationRunInput & {
    binaryPath?: string;
    signal?: AbortSignal;
    denyPermissions?: string[];
  },
): Promise<CliDelegationRunResult> {
  const started = Date.now();
  const backend = cliBackendInfo(input.backendId);
  const adapter = cliDelegationAdapter(input.backendId);
  if (!backend || !adapter) {
    return {
      ok: false,
      output: "",
      error: `unknown CLI backend: ${String(input.backendId)}`,
      durationMs: 0,
    };
  }
  if (!input.cwd?.trim()) {
    return { ok: false, output: "", error: "working directory is required", durationMs: 0 };
  }
  return adapter.delegate(input);
}

export { CLI_BACKENDS };
