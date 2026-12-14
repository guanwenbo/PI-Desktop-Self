import { IPC } from "@pi-desktop/shared";
import { activeSessionAutoResume } from "../session-auto-resume";
import type { IpcRegistrar } from "./types";

/**
 * The recovery card's three calls. The decision behind them belongs to the
 * launch, so this module only reaches for the active runner: nothing here
 * decides what to resume.
 */
export function registerSessionResumeIpc({ registrar }: { registrar: IpcRegistrar }) {
  const runner = () => {
    const active = activeSessionAutoResume();
    if (!active) throw new Error("session auto-resume unavailable");
    return active;
  };
  registrar.handle(IPC.invoke.sessionResumeGet, async () => runner().state());
  registrar.handle(IPC.invoke.sessionResumeResume, async (sessionIds: unknown) =>
    runner().resume(sessionIds),
  );
  registrar.handle(IPC.invoke.sessionResumeDismiss, async () => runner().dismiss());
  registrar.handle(IPC.invoke.sessionResumeSettings, async () => runner().settings());
  registrar.handle(IPC.invoke.sessionResumeSettingsSet, async (policy: unknown) =>
    runner().saveSettings(policy),
  );
}