/**
 * CLI delegation panel.
 *
 * One place to configure external CLI backends (Antigravity CLI today; the
 * registry in `@pi-desktop/shared` and the adapter registry make more CLIs
 * pluggable) and to delegate a one-off task to an enabled backend from the
 * panel. The main agent delegates through the `DelegateCli` tool using the
 * same backend configuration.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  CLI_BACKENDS,
  type CliBackendId,
  type CliBackendSettings,
  type CliBackendStatus,
  type CliDelegationRunResult,
  type CliDelegationSettings,
  type ThinkingLevel,
} from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { useAppStore } from "../../stores/app-store";
import { Button, Input, SettingsToggle, Textarea } from "../ui";
import { SettingsMenuSelect } from "./SettingsMenuSelect";

type BackendDraft = {
  enabled: boolean;
  binaryPath: string;
  modelId: string;
  thinkingLevel: ThinkingLevel;
  allowedModels: string[];
  allowedThinkingLevels: ThinkingLevel[];
};

function allThinkingLevelsFor(status: CliBackendStatus): ThinkingLevel[] {
  const union = new Set<ThinkingLevel>();
  for (const model of status.models) {
    for (const level of model.thinkingLevels) union.add(level);
  }
  return [...union];
}

function draftFor(status: CliBackendStatus): BackendDraft {
  const settings = status.settings;
  if (status.models.length === 0) {
    // Model discovery failed (missing binary / signed out). Preserve the stored
    // selection and scope so a save still persists a corrected binary path.
    return {
      enabled: settings.enabled === true,
      binaryPath: settings.binaryPath ?? "",
      modelId: settings.modelId ?? "",
      thinkingLevel: settings.thinkingLevel ?? "off",
      allowedModels: [...(settings.allowedModels ?? [])],
      allowedThinkingLevels: [...(settings.allowedThinkingLevels ?? [])],
    };
  }
  const allModels = status.models.map((item) => item.id);
  const allowedModels =
    settings.allowedModels && settings.allowedModels.length > 0
      ? allModels.filter((id) => settings.allowedModels?.includes(id))
      : allModels;
  const allLevels = allThinkingLevelsFor(status);
  const allowedThinkingLevels =
    settings.allowedThinkingLevels && settings.allowedThinkingLevels.length > 0
      ? allLevels.filter((level) => settings.allowedThinkingLevels?.includes(level))
      : allLevels;
  const scopedModels = status.models.filter((item) => allowedModels.includes(item.id));
  const model =
    scopedModels.find((item) => item.id === settings.modelId) ?? scopedModels[0];
  const levels = (model?.thinkingLevels ?? []).filter((level) =>
    allowedThinkingLevels.includes(level),
  );
  const level = settings.thinkingLevel && levels.includes(settings.thinkingLevel)
    ? settings.thinkingLevel
    : model?.defaultThinkingLevel && levels.includes(model.defaultThinkingLevel)
      ? model.defaultThinkingLevel
      : levels[0] ?? "off";
  return {
    enabled: settings.enabled === true,
    binaryPath: settings.binaryPath ?? "",
    modelId: model?.id ?? "",
    thinkingLevel: level,
    allowedModels,
    allowedThinkingLevels,
  };
}

function draftsFromStatuses(statuses: CliBackendStatus[]): Record<string, BackendDraft> {
  return Object.fromEntries(statuses.map((status) => [status.id, draftFor(status)]));
}

function settingsFromDrafts(
  drafts: Record<string, BackendDraft>,
  statuses: CliBackendStatus[],
  editedId?: string,
): CliDelegationSettings {
  const backends: Partial<Record<CliBackendId, CliBackendSettings>> = {};
  for (const backend of CLI_BACKENDS) {
    const status = statuses.find((item) => item.id === backend.id);
    if (!status) continue;
    if (editedId && backend.id !== editedId) {
      // Save only the backend that was edited; other backends keep their
      // persisted settings untouched (their draft may lack discovery data).
      if (Object.keys(status.settings).length > 0) backends[backend.id] = status.settings;
      continue;
    }
    const draft = drafts[backend.id];
    if (!draft) continue;
    backends[backend.id] = {
      enabled: draft.enabled,
      ...(draft.binaryPath.trim() ? { binaryPath: draft.binaryPath.trim() } : {}),
      ...(draft.modelId ? { modelId: draft.modelId } : {}),
      thinkingLevel: draft.thinkingLevel,
      ...(draft.allowedModels.length > 0 ? { allowedModels: [...draft.allowedModels] } : {}),
      ...(draft.allowedThinkingLevels.length > 0
        ? { allowedThinkingLevels: [...draft.allowedThinkingLevels] }
        : {}),
    };
  }
  return { backends };
}

export function CliDelegationPage() {
  const { t } = useTranslation();
  const showToast = useAppStore((state) => state.showToast);
  const workspacePath = useAppStore((state) => state.workspace?.path ?? "");
  const [statuses, setStatuses] = useState<CliBackendStatus[]>([]);
  const [drafts, setDrafts] = useState<Record<string, BackendDraft>>({});
  const [loading, setLoading] = useState(true);
  const [savingId, setSavingId] = useState<string | null>(null);

  const [delegateBackendId, setDelegateBackendId] = useState("");
  const [delegateModelId, setDelegateModelId] = useState("");
  const [delegateThinking, setDelegateThinking] = useState<ThinkingLevel | "">("");
  const [delegateTask, setDelegateTask] = useState("");
  const [delegateCwd, setDelegateCwd] = useState(workspacePath);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<CliDelegationRunResult | null>(null);
  const [runError, setRunError] = useState<string | null>(null);

  const applyStatuses = useCallback((next: CliBackendStatus[]) => {
    setStatuses(next);
    setDrafts(draftsFromStatuses(next));
  }, []);

  const load = useCallback(async (refresh = false) => {
    setLoading(true);
    try {
      const response = await api.cliBackendsStatus({ refresh });
      applyStatuses(response.backends);
    } catch {
      applyStatuses([]);
    } finally {
      setLoading(false);
    }
  }, [applyStatuses]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!delegateCwd && workspacePath) setDelegateCwd(workspacePath);
  }, [delegateCwd, workspacePath]);

  const enabledBackends = useMemo(
    () =>
      statuses.filter(
        (status) => status.settings.enabled === true && status.installed && status.signedIn,
      ),
    [statuses],
  );

  useEffect(() => {
    if (enabledBackends.length === 0) {
      setDelegateBackendId("");
      return;
    }
    if (!enabledBackends.some((status) => status.id === delegateBackendId)) {
      setDelegateBackendId(enabledBackends[0].id);
    }
  }, [enabledBackends, delegateBackendId]);

  const delegateBackend = enabledBackends.find((status) => status.id === delegateBackendId);
  const scopedDelegateModels = useMemo(() => {
    const models = delegateBackend?.models ?? [];
    const allowed = delegateBackend?.settings.allowedModels;
    return allowed && allowed.length > 0
      ? models.filter((model) => allowed.includes(model.id))
      : models;
  }, [delegateBackend]);
  const delegateModel = scopedDelegateModels.find((model) => model.id === delegateModelId);
  const delegateThinkingLevels = useMemo(() => {
    const allowed = delegateBackend?.settings.allowedThinkingLevels;
    const base = delegateModel
      ? delegateModel.thinkingLevels
      : [...new Set(scopedDelegateModels.flatMap((model) => model.thinkingLevels))];
    return allowed && allowed.length > 0
      ? base.filter((level) => allowed.includes(level))
      : base;
  }, [delegateBackend, delegateModel, scopedDelegateModels]);

  const [touchedEnabled, setTouchedEnabled] = useState<Record<string, boolean>>({});

  const updateDraft = (id: string, patch: Partial<BackendDraft>) => {
    setDrafts((current) => {
      const base = current[id];
      if (!base) return current;
      return { ...current, [id]: { ...base, ...patch } };
    });
  };

  const save = async (id: string) => {
    setSavingId(id);
    try {
      const status = statuses.find((item) => item.id === id);
      const draft = drafts[id];
      const available =
        status?.installed === true && status.signedIn === true && status.models.length > 0;
      // Saving a configured, available backend turns it on unless the user
      // explicitly flipped the switch off in this session.
      const payloadDrafts =
        draft && !draft.enabled && available && !touchedEnabled[id]
          ? { ...drafts, [id]: { ...draft, enabled: true } }
          : drafts;
      const response = await api.cliBackendsSave(settingsFromDrafts(payloadDrafts, statuses, id));
      applyStatuses(response.backends);
      showToast(t("settings.cliDelegation.saved"), { variant: "success" });
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
    } finally {
      setSavingId(null);
    }
  };

  const runDelegation = async () => {
    if (!delegateBackendId || !delegateTask.trim() || !delegateCwd.trim()) return;
    setRunning(true);
    setResult(null);
    setRunError(null);
    try {
      const response = await api.cliDelegationRun({
        backendId: delegateBackendId as CliBackendId,
        task: delegateTask.trim(),
        cwd: delegateCwd.trim(),
        ...(delegateModelId ? { modelId: delegateModelId } : {}),
        ...(delegateThinking ? { thinkingLevel: delegateThinking } : {}),
      });
      setResult(response);
    } catch (error) {
      setRunError(error instanceof Error ? error.message : String(error));
    } finally {
      setRunning(false);
    }
  };

  const statusText = (status: CliBackendStatus): string => {
    if (!status.installed) {
      return status.settings.binaryPath
        ? t("settings.cliDelegation.binaryNotFound", { path: status.settings.binaryPath })
        : t("settings.cliDelegation.notInstalled");
    }
    const version = status.version ? ` v${status.version}` : "";
    if (!status.signedIn) {
      return t("settings.cliDelegation.notSignedIn", { version });
    }
    return t("settings.cliDelegation.signedInAs", { version, account: status.account ?? "" });
  };

  return (
    <div className="settings-page-content">
      <section className="settings-card-block moa-settings">
        <div className="settings-panel model-default-panel">
          <div className="settings-row model-default-row">
            <div className="settings-row-copy model-default-copy">
              <div className="settings-row-title model-default-label">
                {t("settings.cliDelegationTitle")}
              </div>
              <div className="settings-row-detail model-default-value">
                {t("settings.cliDelegation.subtitle")}
              </div>
            </div>
            <Button size="sm" disabled={loading} onClick={() => void load(true)}>
              {t("settings.cliDelegation.refresh")}
            </Button>
          </div>
        </div>
      </section>

      {loading && statuses.length === 0 ? (
        <section className="settings-card-block moa-settings">
          <div className="settings-panel model-default-panel">
            <div className="settings-row model-default-row">
              <span className="settings-row-detail">{t("common.loading")}</span>
            </div>
          </div>
        </section>
      ) : null}

      {statuses.map((status) => {
        const draft = drafts[status.id] ?? draftFor(status);
        const allModels = status.models;
        const allLevels = allThinkingLevelsFor(status);
        const scopedModels = allModels.filter((item) => draft.allowedModels.includes(item.id));
        const model = scopedModels.find((item) => item.id === draft.modelId);
        const levels = (model?.thinkingLevels ?? ["off"]).filter((level) =>
          draft.allowedThinkingLevels.includes(level),
        );
        const saving = savingId === status.id;
        return (
          <section className="settings-card-block moa-settings" key={status.id}>
            <div className="settings-panel model-default-panel">
              <div className="settings-row model-default-row">
                <div className="settings-row-copy model-default-copy">
                  <div className="settings-row-title model-default-label">
                    {status.displayName}
                  </div>
                  <div className="settings-row-detail model-default-value" role="status">
                    {statusText(status)}
                  </div>
                </div>
                <div className="settings-cli-enable">
                  <span>{t("settings.cliDelegation.enabled")}</span>
                  <SettingsToggle
                    checked={draft.enabled}
                    label={t("settings.cliDelegation.enabled")}
                    disabled={saving}
                    onChange={() => {
                      setTouchedEnabled((current) => ({ ...current, [status.id]: true }));
                      updateDraft(status.id, { enabled: !draft.enabled });
                    }}
                  />
                </div>
              </div>

              {status.installed && !status.signedIn ? (
                <div className="settings-row model-default-row">
                  <div className="settings-row-copy model-default-copy">
                    <div className="settings-row-detail model-default-value">
                      {t("settings.cliDelegation.loginHint")}
                    </div>
                  </div>
                </div>
              ) : null}

              <div className="settings-row model-default-row">
                <div className="settings-row-copy model-default-copy">
                  <div className="settings-row-title model-default-label">
                    {t("settings.cliDelegation.binaryPath")}
                  </div>
                  <div className="settings-row-detail model-default-value">
                    {t("settings.cliDelegation.binaryPathDesc")}
                  </div>
                </div>
                <Input
                  value={draft.binaryPath}
                  disabled={saving}
                  placeholder={status.binaryPath ?? "~/.local/bin/agy"}
                  onChange={(event) =>
                    updateDraft(status.id, { binaryPath: event.target.value })
                  }
                />
              </div>

              <div className="settings-row model-default-row">
                <div className="settings-row-copy model-default-copy">
                  <div className="settings-row-title model-default-label">
                    {t("settings.cliDelegation.defaultModel")}
                  </div>
                  <div className="settings-row-detail model-default-value">
                    {t("settings.cliDelegation.defaultModelDesc")}
                  </div>
                </div>
                <SettingsMenuSelect
                  label={t("settings.cliDelegation.defaultModel")}
                  value={draft.modelId}
                  disabled={saving || status.models.length === 0}
                  busy={saving}
                  options={scopedModels.map((item) => ({
                    id: item.id,
                    label: item.displayName,
                  }))}
                  onChange={(value) => {
                    const nextModel = scopedModels.find((item) => item.id === value);
                    const nextLevels = (nextModel?.thinkingLevels ?? []).filter((level) =>
                      draft.allowedThinkingLevels.includes(level),
                    );
                    updateDraft(status.id, {
                      modelId: value,
                      thinkingLevel:
                        nextModel?.defaultThinkingLevel &&
                        nextLevels.includes(nextModel.defaultThinkingLevel)
                          ? nextModel.defaultThinkingLevel
                          : nextLevels[0] ?? "off",
                    });
                  }}
                />
              </div>

              <div className="settings-row model-default-row">
                <div className="settings-row-copy model-default-copy">
                  <div className="settings-row-title model-default-label">
                    {t("settings.cliDelegation.defaultThinking")}
                  </div>
                  <div className="settings-row-detail model-default-value">
                    {t("settings.cliDelegation.defaultThinkingDesc")}
                  </div>
                </div>
                <SettingsMenuSelect
                  label={t("settings.cliDelegation.defaultThinking")}
                  value={draft.thinkingLevel}
                  disabled={saving || levels.length === 0}
                  busy={saving}
                  options={levels.map((level) => ({ id: level, label: level }))}
                  onChange={(value) =>
                    updateDraft(status.id, { thinkingLevel: value as ThinkingLevel })
                  }
                />
              </div>

              <div className="settings-row model-default-row settings-row-stack">
                <div className="settings-row-copy model-default-copy">
                  <div className="settings-row-title model-default-label">
                    {t("settings.cliDelegation.allowedModels")}
                  </div>
                  <div className="settings-row-detail model-default-value">
                    {t("settings.cliDelegation.allowedModelsDesc")}
                  </div>
                </div>
                <div className="settings-cli-scope">
                  {allModels.map((item) => (
                    <label key={item.id} className="settings-cli-scope-item">
                      <input
                        type="checkbox"
                        checked={draft.allowedModels.includes(item.id)}
                        disabled={saving}
                        onChange={() => {
                          const next = draft.allowedModels.includes(item.id)
                            ? draft.allowedModels.filter((id) => id !== item.id)
                            : [...draft.allowedModels, item.id];
                          const nextScoped = allModels.filter((entry) => next.includes(entry.id));
                          const nextModel = nextScoped.some((entry) => entry.id === draft.modelId)
                            ? draft.modelId
                            : nextScoped[0]?.id ?? "";
                          const nextModelEntry = nextScoped.find((entry) => entry.id === nextModel);
                          const nextLevels = (nextModelEntry?.thinkingLevels ?? ["off"]).filter((level) =>
                            draft.allowedThinkingLevels.includes(level),
                          );
                          updateDraft(status.id, {
                            allowedModels: next,
                            modelId: nextModel,
                            ...(nextLevels.includes(draft.thinkingLevel)
                              ? {}
                              : { thinkingLevel: nextLevels[0] ?? "off" }),
                          });
                        }}
                      />
                      <span>{item.displayName}</span>
                    </label>
                  ))}
                </div>
              </div>

              <div className="settings-row model-default-row settings-row-stack">
                <div className="settings-row-copy model-default-copy">
                  <div className="settings-row-title model-default-label">
                    {t("settings.cliDelegation.allowedThinking")}
                  </div>
                  <div className="settings-row-detail model-default-value">
                    {t("settings.cliDelegation.allowedThinkingDesc")}
                  </div>
                </div>
                <div className="settings-cli-scope">
                  {allLevels.map((level) => (
                    <label key={level} className="settings-cli-scope-item">
                      <input
                        type="checkbox"
                        checked={draft.allowedThinkingLevels.includes(level)}
                        disabled={saving}
                        onChange={() => {
                          const next = draft.allowedThinkingLevels.includes(level)
                            ? draft.allowedThinkingLevels.filter((item) => item !== level)
                            : [...draft.allowedThinkingLevels, level];
                          updateDraft(status.id, {
                            allowedThinkingLevels: next,
                            ...(next.includes(draft.thinkingLevel)
                              ? {}
                              : { thinkingLevel: next[0] ?? "off" }),
                          });
                        }}
                      />
                      <span>{level}</span>
                    </label>
                  ))}
                </div>
              </div>

              <div className="settings-row model-default-row">
                <div className="settings-row-copy model-default-copy" />
                <Button
                  variant="primary"
                  size="sm"
                  disabled={
                    saving ||
                    // Only require an explicit scope when models were discovered
                    // and rendered; an uninstalled/signed-out backend must still
                    // allow saving a corrected binary path.
                    (status.models.length > 0 &&
                      (draft.allowedModels.length === 0 ||
                        draft.allowedThinkingLevels.length === 0))
                  }
                  onClick={() => void save(status.id)}
                >
                  {t("settings.cliDelegation.save")}
                </Button>
              </div>
            </div>
          </section>
        );
      })}

      <section className="settings-card-block moa-settings">
        <div className="settings-panel model-default-panel">
          <div className="settings-row model-default-row">
            <div className="settings-row-copy model-default-copy">
              <div className="settings-row-title model-default-label">
                {t("settings.cliDelegation.delegateTitle")}
              </div>
              <div className="settings-row-detail model-default-value">
                {t("settings.cliDelegation.delegateDesc")}
              </div>
            </div>
          </div>

          {enabledBackends.length === 0 ? (
            <div className="settings-row model-default-row">
              <div className="settings-row-copy model-default-copy">
                <div className="settings-row-detail model-default-value">
                  {t("settings.cliDelegation.noBackends")}
                </div>
              </div>
            </div>
          ) : (
            <>
              <div className="settings-row model-default-row">
                <div className="settings-row-copy model-default-copy">
                  <div className="settings-row-title model-default-label">
                    {t("settings.cliDelegation.backend")}
                  </div>
                </div>
                <SettingsMenuSelect
                  label={t("settings.cliDelegation.backend")}
                  value={delegateBackendId}
                  disabled={running}
                  busy={running}
                  options={enabledBackends.map((status) => ({
                    id: status.id,
                    label: status.displayName,
                  }))}
                  onChange={(value) => {
                    setDelegateBackendId(value);
                    setDelegateModelId("");
                    setDelegateThinking("");
                    setResult(null);
                    setRunError(null);
                  }}
                />
              </div>

              <div className="settings-row model-default-row">
                <div className="settings-row-copy model-default-copy">
                  <div className="settings-row-title model-default-label">
                    {t("settings.cliDelegation.modelLabel")}
                  </div>
                </div>
                <SettingsMenuSelect
                  label={t("settings.cliDelegation.modelLabel")}
                  value={delegateModelId}
                  disabled={running}
                  busy={running}
                  options={[
                    { id: "", label: t("settings.cliDelegation.backendDefault") },
                    ...scopedDelegateModels.map((item) => ({
                      id: item.id,
                      label: item.displayName,
                    })),
                  ]}
                  onChange={(value) => {
                    setDelegateModelId(value);
                    setDelegateThinking("");
                  }}
                />
              </div>

              <div className="settings-row model-default-row">
                <div className="settings-row-copy model-default-copy">
                  <div className="settings-row-title model-default-label">
                    {t("settings.cliDelegation.thinkingLabel")}
                  </div>
                </div>
                <SettingsMenuSelect
                  label={t("settings.cliDelegation.thinkingLabel")}
                  value={delegateThinking}
                  disabled={running}
                  busy={running}
                  options={[
                    { id: "", label: t("settings.cliDelegation.backendDefault") },
                    ...delegateThinkingLevels.map((level) => ({
                      id: level,
                      label: level,
                    })),
                  ]}
                  onChange={(value) => setDelegateThinking(value as ThinkingLevel | "")}
                />
              </div>

              <div className="settings-row model-default-row">
                <div className="settings-row-copy model-default-copy">
                  <div className="settings-row-title model-default-label">
                    {t("settings.cliDelegation.workdir")}
                  </div>
                  <div className="settings-row-detail model-default-value">
                    {t("settings.cliDelegation.workdirDesc")}
                  </div>
                </div>
                <Input
                  value={delegateCwd}
                  disabled={running}
                  placeholder="/path/to/workspace"
                  onChange={(event) => setDelegateCwd(event.target.value)}
                />
              </div>

              <div className="settings-row model-default-row settings-row-stack">
                <div className="settings-row-copy model-default-copy">
                  <div className="settings-row-title model-default-label">
                    {t("settings.cliDelegation.task")}
                  </div>
                </div>
                <Textarea
                  value={delegateTask}
                  disabled={running}
                  placeholder={t("settings.cliDelegation.taskPlaceholder")}
                  onChange={(event) => setDelegateTask(event.target.value)}
                />
              </div>

              <div className="settings-row model-default-row">
                <div className="settings-row-copy model-default-copy" />
                <Button
                  variant="primary"
                  size="sm"
                  disabled={running || !delegateTask.trim() || !delegateCwd.trim()}
                  onClick={() => void runDelegation()}
                >
                  {running
                    ? t("settings.cliDelegation.running")
                    : t("settings.cliDelegation.run")}
                </Button>
              </div>

              {runError ? (
                <div className="settings-row model-default-row" role="alert">
                  <div className="settings-row-copy model-default-copy">
                    <div className="settings-row-detail model-default-value">
                      {runError}
                    </div>
                  </div>
                </div>
              ) : null}

              {result ? (
                <div className="settings-row model-default-row">
                  <div className="settings-row-copy model-default-copy">
                    <div className="settings-row-title model-default-label">
                      {t("settings.cliDelegation.result")}
                    </div>
                    <div className="settings-row-detail model-default-value">
                      {result.ok
                        ? t("settings.cliDelegation.resultMeta", {
                            ms: result.durationMs,
                          })
                        : result.error ?? t("settings.cliDelegation.failed")}
                    </div>
                    {result.ok ? (
                      <pre className="cli-delegation-output">{result.output}</pre>
                    ) : null}
                  </div>
                </div>
              ) : null}
            </>
          )}
        </div>
      </section>
    </div>
  );
}
