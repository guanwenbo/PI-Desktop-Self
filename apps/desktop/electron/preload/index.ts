import { contextBridge, ipcRenderer, webUtils } from "electron";
import { IPC, IPC_WHITELIST } from "@pi-desktop/shared/protocol";
// Narrow subpath, not the package barrel: the preload is a single bundled file
// for a sandboxed renderer, so it must not pull the whole shared surface in.
import { decodeStartupAnimationArgument } from "@pi-desktop/shared/startup-animation";
// Type-only MoA contract import: erased at build time, so the preload bundle
// still pulls no runtime code from the shared barrel.
import type {
  MoaConfig,
  MoaConfigGetResult,
  MoaConfigUpdateResult,
  MoaExperienceListQuery,
  MoaExperienceListResult,
  MoaExperienceQuery,
  MoaExperienceSummary,
  MoaPolicyPublishInput,
  MoaPolicyRevisionResult,
  MoaPolicyRollbackInput,
  MoaPolicySnapshot,
  MoaSessionGroupUpdateResult,
} from "@pi-desktop/shared/types/moa";

const LOCALE_ARGUMENT_PREFIX = "--pi-desktop-locale=";

function readOsLocale(): string | undefined {
  return process.argv
    .find((argument) => argument.startsWith(LOCALE_ARGUMENT_PREFIX))
    ?.slice(LOCALE_ARGUMENT_PREFIX.length);
}

function assertChannel(channel: string) {
  if (!IPC_WHITELIST.has(channel)) {
    throw new Error(`IPC channel not allowed: ${channel}`);
  }
}
type InvokeEnvelope<T> =
  | { ok: true; data: T }
  | { ok: false; error?: { code?: string; message?: string; details?: unknown } };

/**
 * Typed forwarding for the MoA channels: unwraps Main's `Result` envelope so
 * callers receive the RPC payload or an Error carrying `code` (the MoA error
 * code) and `details`. Only ids and config values cross this bridge; no
 * credentials are exposed.
 */
async function invokeTyped<T>(channel: string, ...args: unknown[]): Promise<T> {
  assertChannel(channel);
  const result = (await ipcRenderer.invoke(channel, ...args)) as InvokeEnvelope<T>;
  if (result && typeof result === "object" && result.ok === true) return result.data;
  const failure =
    result && typeof result === "object" && result.ok === false ? result.error : undefined;
  const error = new Error(
    typeof failure?.message === "string" && failure.message ? failure.message : "MoA IPC failed",
  ) as Error & { code?: string; errorCode?: string; details?: unknown };
  if (typeof failure?.code === "string") {
    error.code = failure.code;
    error.errorCode = failure.code;
  }
  if (failure?.details !== undefined) error.details = failure.details;
  throw error;
}

const api = {
  invoke: async <T = unknown>(channel: string, ...args: unknown[]): Promise<T> => {
    assertChannel(channel);
    return ipcRenderer.invoke(channel, ...args) as Promise<T>;
  },
  on: (channel: string, listener: (...args: unknown[]) => void) => {
    assertChannel(channel);
    const wrapped = (_event: Electron.IpcRendererEvent, ...args: unknown[]) =>
      listener(...args);
    ipcRenderer.on(channel, wrapped);
    return () => ipcRenderer.removeListener(channel, wrapped);
  },
  onLiveVoicePort: () => {
    const listener = (event: Electron.IpcRendererEvent, payload: unknown) => {
      const value = payload && typeof payload === "object" ? payload as { callId?: unknown; nonce?: unknown } : null;
      const port = event.ports[0];
      if (!port || typeof value?.callId !== "string" || typeof value.nonce !== "string") return;
      window.postMessage({ kind: "pi-desktop-live-voice-port", callId: value.callId, nonce: value.nonce }, "*", [port]);
    };
    ipcRenderer.on(IPC.event.liveVoicePort, listener);
    return () => ipcRenderer.removeListener(IPC.event.liveVoicePort, listener);
  },
  /** MoA config, experience and policy forwarders (design 6.3). */
  moa: {
    getConfig: () => invokeTyped<MoaConfigGetResult>(IPC.invoke.moaConfigGet),
    updateConfig: (config: MoaConfig, revision: number) =>
      invokeTyped<MoaConfigUpdateResult>(IPC.invoke.moaConfigUpdate, config, revision),
    experienceSummary: (query?: MoaExperienceQuery) =>
      invokeTyped<MoaExperienceSummary>(IPC.invoke.moaExperienceSummary, query ?? {}),
    experienceList: (query?: MoaExperienceListQuery) =>
      invokeTyped<MoaExperienceListResult>(IPC.invoke.moaExperienceList, query ?? {}),
    policyGet: (policyKey: string) =>
      invokeTyped<MoaPolicySnapshot>(IPC.invoke.moaPolicyGet, policyKey),
    policyPublish: (input: MoaPolicyPublishInput) =>
      invokeTyped<MoaPolicyRevisionResult>(IPC.invoke.moaPolicyPublish, input),
    policyRollback: (input: MoaPolicyRollbackInput) =>
      invokeTyped<MoaPolicyRevisionResult>(IPC.invoke.moaPolicyRollback, input),
  },
  session: {
    setMoaGroup: (sessionId: string, groupId: string | null, setAsGlobalDefault = false) =>
      invokeTyped<MoaSessionGroupUpdateResult>(
        IPC.invoke.sessionSetMoaGroup,
        sessionId,
        groupId,
        setAsGlobalDefault,
      ),
  },
  channels: IPC,
  // Synchronous platform info so the renderer can style window chrome
  // (traffic lights on macOS vs. controls overlay on Windows/Linux)
  // before first paint, without an IPC round-trip.
  platform: process.platform,
  // `app.getLocale()` is resolved in the main process and passed as a renderer
  // creation argument. This keeps the locale available before first paint
  // without importing Electron's main-only `app` module in the sandbox.
  locale: readOsLocale(),
  // The boot animation must be on screen in the renderer's first frame, so it
  // arrives the same way the locale does: resolved in main, passed as a
  // creation argument, read synchronously here (D679). Null — no file, the
  // setting off, a later window of the same process — means the brand splash.
  startupAnimation: decodeStartupAnimationArgument(process.argv),
  /** Resolve a real dropped File without exposing Node or Electron to the page. */
  getDroppedFilePath: (file: File): string | null => {
    try {
      return webUtils.getPathForFile(file) || null;
    } catch {
      return null;
    }
  },
};

contextBridge.exposeInMainWorld("piDesktop", api);

export type PiDesktopPreloadApi = typeof api;
