/**
 * MoA model-group editor on the Model configuration page
 * (REQ-20261217-pi-moa-mode, design 6.1 / 6.3 / 6.4, T-23).
 *
 * Reads `window.piDesktop.moa.getConfig()` through the typed API and saves
 * through `moa.updateConfig(config, revision)`. A stale revision (`CONFLICT`)
 * shows the reload hint and keeps the draft; it never re-saves blindly.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { MoaConfig, MoaModelGroup, MoaRoute, ThinkingLevel } from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { useAppStore } from "../../stores/app-store";
import { clampedStrategyReferenceThinking } from "../../lib/strategy-reference";
import { Button, Field, Input, SettingsToggle } from "../ui";
import { IconPlus } from "../icons";
import { SettingsMenuSelect } from "./SettingsMenuSelect";
import {
  addModelGroup,
  addRoute,
  decisionModelOf,
  effectiveDecisionModel,
  isPrimaryRoute,
  loadMoaConfig,
  removeModelGroup,
  removeRoute,
  saveMoaConfig,
  setDecisionModelMode,
  setDecisionModelRoute,
  setDefaultGroupId,
  showLegacyMigrationNotice,
  updateModelGroup,
  updateRoute,
} from "./moa-settings";

const MODEL_VALUE_SEPARATOR = "\u0000";

function decodeModelValue(value: string): { providerId: string; modelId: string } {
  const separator = value.indexOf(MODEL_VALUE_SEPARATOR);
  if (separator < 0) return { providerId: "", modelId: "" };
  return {
    providerId: value.slice(0, separator),
    modelId: value.slice(separator + 1),
  };
}

function encodeModelValue(providerId: string, modelId: string): string {
  return providerId && modelId ? `${providerId}${MODEL_VALUE_SEPARATOR}${modelId}` : "";
}

export type MoaSettingsSectionProps = {
  /** Chat models offered by configured providers; ids are `provider\u0000model`. */
  modelOptions: ReadonlyArray<{ id: string; label: string }>;
  /** Thinking ladder for one model, clamped by the caller's provider data. */
  thinkingLevelsFor: (providerId: string, modelId: string) => ThinkingLevel[];
  /** A legacy `settings.strategyReference` still exists for migration input. */
  hasLegacyStrategyReference: boolean;
  /** Opens the MoA insights panel; omitted until the panel is mounted. */
  onOpenPanel?: () => void;
};

export function MoaSettingsSection({
  modelOptions,
  thinkingLevelsFor,
  hasLegacyStrategyReference,
  onOpenPanel,
}: MoaSettingsSectionProps) {
  const { t } = useTranslation();
  const showToast = useAppStore((state) => state.showToast);
  const [config, setConfig] = useState<MoaConfig | null>(null);
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [errorKey, setErrorKey] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const requestSeq = useRef(0);

  const reload = useCallback(async () => {
    const seq = requestSeq.current + 1;
    requestSeq.current = seq;
    setLoading(true);
    setErrorKey(null);
    setConflict(false);
    const outcome = await loadMoaConfig(api.moa);
    if (requestSeq.current !== seq) return;
    setLoading(false);
    if (!outcome.ok) {
      setErrorKey(outcome.errorKey);
      return;
    }
    setConfig(outcome.config);
    setRevision(outcome.revision);
    setDirty(false);
  }, []);

  useEffect(() => {
    void reload();
    return () => {
      // A response that lands after unmount must not touch state.
      requestSeq.current += 1;
    };
  }, [reload]);

  const edit = (update: (current: MoaConfig) => MoaConfig) => {
    setConfig((current) => (current ? update(current) : current));
    setDirty(true);
    setErrorKey(null);
    setConflict(false);
  };

  const save = async () => {
    if (!config || saving) return;
    setSaving(true);
    setErrorKey(null);
    const outcome = await saveMoaConfig(api.moa, config, revision);
    setSaving(false);
    if (!outcome.ok) {
      setErrorKey(outcome.errorKey);
      setConflict(outcome.conflict);
      return;
    }
    setConfig(outcome.config);
    setRevision(outcome.revision);
    setDirty(false);
    setConflict(false);
    showToast(t("settings.moa.saved"), { variant: "success" });
  };

  const labelForModel = (providerId: string, modelId: string): string => {
    const id = encodeModelValue(providerId, modelId);
    return modelOptions.find((option) => option.id === id)?.label ?? modelId;
  };

  const optionsForModel = (currentValue: string) => [
    ...(currentValue && !modelOptions.some((option) => option.id === currentValue)
      ? [
          {
            id: currentValue,
            label: t("settings.strategyReferenceUnavailable", {
              label: currentValue.replace(MODEL_VALUE_SEPARATOR, " · "),
            }),
          },
        ]
      : []),
    { id: "", label: t("settings.moa.routeModelNone") },
    ...modelOptions,
  ];

  const thinkingFor = (
    providerId: string,
    modelId: string,
    level: ThinkingLevel | undefined,
  ): { levels: ThinkingLevel[]; value: ThinkingLevel } => {
    const levels: ThinkingLevel[] =
      providerId && modelId ? thinkingLevelsFor(providerId, modelId) : ["off"];
    return { levels, value: clampedStrategyReferenceThinking(level, levels) };
  };

  const changeRouteModel = (groupId: string, route: MoaRoute, value: string) => {
    const { providerId, modelId } = decodeModelValue(value);
    const nextThinking = route.thinkingLevel
      ? thinkingFor(providerId, modelId, route.thinkingLevel).value
      : undefined;
    edit((current) =>
      updateRoute(current, groupId, route.id, {
        providerId,
        modelId,
        ...(nextThinking ? { thinkingLevel: nextThinking } : {}),
      }),
    );
  };

  const changeRouteThinking = (groupId: string, route: MoaRoute, value: ThinkingLevel) => {
    const clamped = thinkingFor(route.providerId, route.modelId, value).value;
    edit((current) => updateRoute(current, groupId, route.id, { thinkingLevel: clamped }));
  };

  const header = (
    <div className="settings-row-copy model-default-copy">
      <div className="settings-row-title model-default-label">{t("settings.moa.title")}</div>
      <div className="settings-row-detail model-default-value">{t("settings.moa.desc")}</div>
    </div>
  );

  if (loading && !config) {
    return (
      <section className="settings-card-block moa-settings" aria-busy="true">
        <div className="settings-panel model-default-panel">
          <div className="settings-row model-default-row">
            {header}
            <span className="settings-row-detail">{t("common.loading")}</span>
          </div>
        </div>
      </section>
    );
  }

  if (!config) {
    return (
      <section className="settings-card-block moa-settings">
        <div className="settings-panel model-default-panel">
          <div className="settings-row model-default-row">
            {header}
            <div className="flex items-center gap-2">
              <span role="alert" className="settings-row-detail">
                {t(errorKey ?? "moa.errors.MOA_RPC_FAILED")}
              </span>
              <Button size="sm" onClick={() => void reload()}>
                {t("moa.panel.retry")}
              </Button>
            </div>
          </div>
        </div>
      </section>
    );
  }

  const decision = decisionModelOf(config);
  const followedDecision = effectiveDecisionModel(config);
  const legacyNotice = showLegacyMigrationNotice(config, hasLegacyStrategyReference);

  return (
    <section className="settings-card-block moa-settings" aria-busy={saving}>
      <div className="settings-panel model-default-panel">
        <div className="settings-row model-default-row">
          {header}
          {onOpenPanel ? (
            <Button size="sm" onClick={onOpenPanel}>
              {t("settings.moa.openPanel")}
            </Button>
          ) : null}
        </div>

        {legacyNotice ? (
          <div className="settings-row model-default-row moa-legacy-notice" role="note">
            <div className="settings-row-copy model-default-copy">
              <div className="settings-row-title model-default-label">
                {t("settings.moa.legacyMigrationTitle")}
              </div>
              <div className="settings-row-detail model-default-value">
                {t("settings.moa.legacyMigrationDesc")}
              </div>
            </div>
            <details>
              <summary>{t("settings.moa.legacyMigrationUndo")}</summary>
              <p className="settings-row-detail">{t("settings.moa.legacyMigrationUndoDesc")}</p>
            </details>
          </div>
        ) : null}

        <div className="settings-row model-default-row">
          <div className="settings-row-copy model-default-copy">
            <div className="settings-row-title model-default-label">
              {t("settings.moa.modelGroups")}
            </div>
            <div className="settings-row-detail model-default-value">
              {t("settings.moa.modelGroupsDesc")}
            </div>
          </div>
          <Button
            size="sm"
            onClick={() => {
              const next = addModelGroup(config);
              edit(() => next.config);
            }}
          >
            <span className="model-config-btn-inner">
              <IconPlus size={13} />
              <span>{t("settings.moa.addGroup")}</span>
            </span>
          </Button>
        </div>

        {config.modelGroups.length > 0 ? (
          <div className="settings-stack">
            {config.modelGroups.map((group: MoaModelGroup) => (
              <div
                key={group.id}
                className="moa-group-editor"
                role="group"
                aria-label={group.name.trim() || group.id}
              >
                <div className="flex flex-wrap items-end gap-2">
                  <div className="min-w-48 flex-1">
                    <Field label={t("settings.moa.groupName")}>
                      <Input
                        value={group.name}
                        placeholder={t("settings.moa.groupNamePlaceholder")}
                        onChange={(event) =>
                          edit((current) =>
                            updateModelGroup(current, group.id, { name: event.target.value }),
                          )
                        }
                      />
                    </Field>
                  </div>
                  <div className="flex items-center gap-2">
                    <SettingsToggle
                      checked={group.enabled !== false}
                      label={t("settings.moa.groupEnabled")}
                      onChange={() =>
                        edit((current) =>
                          updateModelGroup(current, group.id, {
                            enabled: group.enabled === false,
                          }),
                        )
                      }
                    />
                    {group.enabled === false ? (
                      <span className="settings-row-detail">{t("settings.moa.groupDisabled")}</span>
                    ) : null}
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        const name = group.name.trim() || group.id;
                        if (!window.confirm(t("settings.moa.removeGroupConfirm", { name }))) return;
                        edit((current) => removeModelGroup(current, group.id));
                      }}
                    >
                      {t("settings.moa.removeGroup")}
                    </Button>
                  </div>
                </div>

                <div className="settings-row-detail">{t("settings.moa.routesDesc")}</div>
                <ul className="space-y-2">
                  {group.routes.map((route: MoaRoute) => {
                    const primary = isPrimaryRoute(group, route.id);
                    const modelValue = encodeModelValue(route.providerId, route.modelId);
                    const thinking = thinkingFor(
                      route.providerId,
                      route.modelId,
                      route.thinkingLevel,
                    );
                    const modelLabel = labelForModel(route.providerId, route.modelId);
                    return (
                      <li key={route.id} className="moa-route-row flex flex-wrap items-end gap-2">
                        <span className="moa-route-badge">
                          {t(
                            primary
                              ? "settings.moa.routePrimaryBadge"
                              : "settings.moa.routeReferenceBadge",
                          )}
                        </span>
                        <div className="min-w-28">
                          <Field label={t("settings.moa.routeId")}>
                            <Input
                              value={route.id}
                              onChange={(event) =>
                                edit((current) =>
                                  updateRoute(current, group.id, route.id, {
                                    id: event.target.value,
                                  }),
                                )
                              }
                            />
                          </Field>
                        </div>
                        <div className="min-w-48 flex-1">
                          <Field label={t("settings.moa.routeModel")}>
                            <SettingsMenuSelect
                              label={`${t("settings.moa.routeModel")} · ${route.id}`}
                              value={modelValue}
                              options={optionsForModel(modelValue)}
                              onChange={(value) => changeRouteModel(group.id, route, value)}
                              fullWidth
                            />
                          </Field>
                        </div>
                        <div>
                          <Field label={t("settings.moa.routeThinking")}>
                            <SettingsMenuSelect
                              label={`${t("settings.moa.routeThinking")} · ${route.id}`}
                              value={thinking.value}
                              options={thinking.levels.map((level) => ({
                                id: level,
                                label: level,
                              }))}
                              onChange={(value) =>
                                changeRouteThinking(group.id, route, value as ThinkingLevel)
                              }
                            />
                          </Field>
                        </div>
                        <Button
                          size="sm"
                          variant="secondary"
                          aria-label={t("settings.moa.removeRoute", { model: modelLabel })}
                          onClick={() => edit((current) => removeRoute(current, group.id, route.id))}
                        >
                          ×
                        </Button>
                      </li>
                    );
                  })}
                </ul>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => edit((current) => addRoute(current, group.id).config)}
                >
                  <span className="model-config-btn-inner">
                    <IconPlus size={13} />
                    <span>{t("settings.moa.addRoute")}</span>
                  </span>
                </Button>
              </div>
            ))}
          </div>
        ) : null}

        <div className="settings-row model-default-row">
          <div className="settings-row-copy model-default-copy">
            <div className="settings-row-title model-default-label">
              {t("settings.moa.defaultGroup")}
            </div>
            <div className="settings-row-detail model-default-value">
              {t("settings.moa.defaultGroupDesc")}
            </div>
          </div>
          <SettingsMenuSelect
            label={t("settings.moa.defaultGroup")}
            value={config.defaultGroupId ?? ""}
            onChange={(value) =>
              edit((current) => setDefaultGroupId(current, value === "" ? null : value))
            }
            options={[
              { id: "", label: t("settings.moa.defaultGroupNone") },
              ...config.modelGroups.map((group) => ({
                id: group.id,
                label: group.name.trim() || group.id,
                disabled: group.enabled === false,
              })),
            ]}
          />
        </div>

        <div className="settings-row model-default-row">
          <div className="settings-row-copy model-default-copy">
            <div className="settings-row-title model-default-label">
              {t("settings.moa.decisionModel")}
            </div>
            <div className="settings-row-detail model-default-value">
              {t("settings.moa.decisionModelDesc")}
            </div>
          </div>
          <SettingsMenuSelect
            label={t("settings.moa.decisionModel")}
            value={decision.mode}
            onChange={(value) =>
              edit((current) =>
                setDecisionModelMode(current, value === "explicit" ? "explicit" : "follow-primary"),
              )
            }
            options={[
              { id: "follow-primary", label: t("settings.moa.decisionFollowPrimary") },
              { id: "explicit", label: t("settings.moa.decisionExplicit") },
            ]}
          />
        </div>

        {decision.mode === "follow-primary" ? (
          followedDecision ? (
            <div className="settings-row model-default-row">
              <div className="settings-row-copy model-default-copy">
                <div className="settings-row-detail model-default-value">
                  {labelForModel(followedDecision.providerId, followedDecision.modelId)}
                </div>
              </div>
            </div>
          ) : null
        ) : (
          <>
            <div className="settings-row model-default-row">
              <div className="settings-row-copy model-default-copy">
                <div className="settings-row-title model-default-label">
                  {t("settings.moa.decisionModel")}
                </div>
              </div>
              <SettingsMenuSelect
                label={`${t("settings.moa.decisionModel")} · ${t("settings.moa.routeModel")}`}
                value={encodeModelValue(
                  decision.providerId ?? "",
                  decision.modelId ?? "",
                )}
                options={optionsForModel(
                  encodeModelValue(decision.providerId ?? "", decision.modelId ?? ""),
                )}
                onChange={(value) => {
                  const { providerId, modelId } = decodeModelValue(value);
                  const nextThinking = decision.thinkingLevel
                    ? thinkingFor(providerId, modelId, decision.thinkingLevel).value
                    : undefined;
                  edit((current) =>
                    setDecisionModelRoute(current, {
                      providerId,
                      modelId,
                      ...(nextThinking ? { thinkingLevel: nextThinking } : {}),
                    }),
                  );
                }}
              />
            </div>
            <div className="settings-row model-default-row">
              <div className="settings-row-copy model-default-copy">
                <div className="settings-row-title model-default-label">
                  {t("settings.moa.routeThinking")}
                </div>
              </div>
              <SettingsMenuSelect
                label={`${t("settings.moa.decisionModel")} · ${t("settings.moa.routeThinking")}`}
                value={
                  thinkingFor(
                    decision.providerId ?? "",
                    decision.modelId ?? "",
                    decision.thinkingLevel,
                  ).value
                }
                options={thinkingFor(
                  decision.providerId ?? "",
                  decision.modelId ?? "",
                  decision.thinkingLevel,
                ).levels.map((level) => ({ id: level, label: level }))}
                onChange={(value) => {
                  const clamped = thinkingFor(
                    decision.providerId ?? "",
                    decision.modelId ?? "",
                    value as ThinkingLevel,
                  ).value;
                  edit((current) =>
                    setDecisionModelRoute(current, {
                      providerId: decision.providerId ?? "",
                      modelId: decision.modelId ?? "",
                      thinkingLevel: clamped,
                    }),
                  );
                }}
              />
            </div>
          </>
        )}

        <div className="settings-row model-default-row">
          <div className="settings-row-copy model-default-copy">
            {errorKey ? (
              <div className="settings-row-detail" role="alert">
                {t(errorKey)}
              </div>
            ) : null}
          </div>
          {conflict ? (
            <Button size="sm" onClick={() => void reload()}>
              {t("moa.panel.retry")}
            </Button>
          ) : null}
          <Button
            variant="primary"
            size="sm"
            disabled={!dirty || saving}
            onClick={() => void save()}
          >
            {saving ? t("common.saving") : t("common.save")}
          </Button>
        </div>
      </div>
    </section>
  );
}
