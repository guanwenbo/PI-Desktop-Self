/**
 * Presentational half of the MoA configuration dialog.
 *
 * `MoaSettingsDialog.tsx` owns the draft, save/reload side effects and the
 * modal lifecycle (focus, scroll lock, Escape). This file renders the
 * two-column editor: group list on the left, selected group on the right,
 * default group and decision model in the footer.
 */
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  isAntigravityCliOptionId,
  type MoaConfig,
  type MoaModelGroup,
  type ThinkingLevel,
} from "@pi-desktop/shared";
import { clampedStrategyReferenceThinking } from "../../lib/strategy-reference";
import { Button, Field, Input, OverlayBackdrop, SettingsToggle, Textarea, cx, portalOverlay } from "../ui";
import { IconPlus } from "../icons";
import { SettingsMenuSelect } from "./SettingsMenuSelect";
import { MoaRouteEditorRow } from "./MoaRouteEditorRow";
import {
  addRoute,
  decisionModelOf,
  effectiveDecisionModel,
  primaryRoute,
  setDecisionModelMode,
  setDecisionModelRoute,
  setDefaultGroupId,
  setMoaThreshold,
  setScoringGuidance,
  updateModelGroup,
} from "./moa-settings";
import {
  MOA_DEFAULT_EXECUTION_SCORE_THRESHOLD,
  MOA_DEFAULT_PROPOSAL_SCORE_THRESHOLD,
  decodeModelValue,
  encodeModelValue,
  modelLabelFor,
  modelSelectOptions,
  parseThresholdInput,
  referenceRoutes,
  thinkingChoice,
  thresholdText,
  type MoaTranslate,
  type ThinkingLevelsFor,
} from "./moa-dialog";

export type MoaSettingsDialogViewProps = {
  draft: MoaConfig;
  selectedGroupId: string | null;
  modelOptions: ReadonlyArray<{ id: string; label: string }>;
  thinkingLevelsFor: ThinkingLevelsFor;
  /** Prefill for a newly added reference route (for example the Antigravity CLI default). */
  defaultRoute?: {
    providerId: string;
    modelId: string;
    thinkingLevel?: ThinkingLevel;
  };
  errorKey: string | null;
  conflict: boolean;
  saving: boolean;
  dirty: boolean;
  reloading: boolean;
  onEdit: (update: (current: MoaConfig) => MoaConfig) => void;
  onSelectGroup: (groupId: string) => void;
  onAddGroup: () => void;
  onRemoveGroup: (group: MoaModelGroup) => void;
  onReload: () => void;
  onClose: () => void;
  onSave: () => void;
};

export function MoaSettingsDialogView({
  draft,
  selectedGroupId,
  modelOptions,
  thinkingLevelsFor,
  defaultRoute,
  errorKey,
  conflict,
  saving,
  dirty,
  reloading,
  onEdit,
  onSelectGroup,
  onAddGroup,
  onRemoveGroup,
  onReload,
  onClose,
  onSave,
}: MoaSettingsDialogViewProps) {
  const { t } = useTranslation();
  const translate: MoaTranslate = (key, options) => t(key, options);
  const selectedGroup = draft.modelGroups.find((group) => group.id === selectedGroupId) ?? null;
  const primary = selectedGroup ? primaryRoute(selectedGroup) : undefined;
  const primaryModelOptions = modelOptions.filter(
    (option) => !isAntigravityCliOptionId(option.id),
  );
  const references = selectedGroup ? referenceRoutes(selectedGroup) : [];
  const decision = decisionModelOf(draft);
  const followedDecision = effectiveDecisionModel(draft);
  const decisionModelValue = encodeModelValue(decision.providerId ?? "", decision.modelId ?? "");
  const decisionThinking = thinkingChoice(
    thinkingLevelsFor,
    clampedStrategyReferenceThinking,
    decision.providerId ?? "",
    decision.modelId ?? "",
    decision.thinkingLevel,
  );
  const executionThreshold = draft.thresholds?.executionScoreThreshold;
  const proposalThreshold = draft.thresholds?.proposalScoreThreshold;
  const [executionText, setExecutionText] = useState(() => thresholdText(executionThreshold));
  const [proposalText, setProposalText] = useState(() => thresholdText(proposalThreshold));
  // Keep the inputs in sync when the draft changes from outside (reload),
  // without clobbering intermediate text like "0." that already parses to the
  // same number.
  useEffect(() => {
    setExecutionText((text) => {
      const parsed = parseThresholdInput(text);
      return parsed.ok && parsed.value === executionThreshold ? text : thresholdText(executionThreshold);
    });
  }, [executionThreshold]);
  useEffect(() => {
    setProposalText((text) => {
      const parsed = parseThresholdInput(text);
      return parsed.ok && parsed.value === proposalThreshold ? text : thresholdText(proposalThreshold);
    });
  }, [proposalThreshold]);

  const changeThreshold = (
    key: "executionScoreThreshold" | "proposalScoreThreshold",
    raw: string,
    setText: (value: string) => void,
  ) => {
    setText(raw);
    const parsed = parseThresholdInput(raw);
    if (!parsed.ok) return;
    onEdit((current) => setMoaThreshold(current, key, parsed.value));
  };

  const changeDecisionModel = (value: string) => {
    const { providerId, modelId } = decodeModelValue(value);
    const nextThinking = decision.thinkingLevel
      ? thinkingChoice(
          thinkingLevelsFor,
          clampedStrategyReferenceThinking,
          providerId,
          modelId,
          decision.thinkingLevel,
        ).value
      : undefined;
    onEdit((current) =>
      setDecisionModelRoute(current, {
        providerId,
        modelId,
        ...(nextThinking ? { thinkingLevel: nextThinking } : {}),
      }),
    );
  };

  const changeDecisionThinking = (value: ThinkingLevel) => {
    const clamped = thinkingChoice(
      thinkingLevelsFor,
      clampedStrategyReferenceThinking,
      decision.providerId ?? "",
      decision.modelId ?? "",
      value,
    ).value;
    onEdit((current) =>
      setDecisionModelRoute(current, {
        providerId: decision.providerId ?? "",
        modelId: decision.modelId ?? "",
        thinkingLevel: clamped,
      }),
    );
  };

  return portalOverlay(
    <OverlayBackdrop
      className="overlay moa-dialog-overlay"
      role="presentation"
      onClick={() => {
        if (!saving) onClose();
      }}
    >
      <div
        className="dialog moa-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="moa-dialog-title"
        tabIndex={-1}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="moa-dialog-head">
          <div className="moa-dialog-head-copy">
            <h3 id="moa-dialog-title" className="moa-dialog-title">
              {t("settings.moa.dialogTitle")}
            </h3>
            <p className="moa-dialog-desc">{t("settings.moa.dialogDesc")}</p>
          </div>
          <Button variant="ghost" size="sm" disabled={saving} onClick={onClose}>
            {t("common.close")}
          </Button>
        </div>

        <div className="moa-dialog-body">
          <aside className="moa-dialog-groups" aria-label={t("settings.moa.modelGroups")}>
            <div className="moa-dialog-col-title">{t("settings.moa.modelGroups")}</div>
            {draft.modelGroups.length > 0 ? (
              <ul className="moa-group-list">
                {draft.modelGroups.map((group) => {
                  const selected = group.id === selectedGroupId;
                  return (
                    <li key={group.id}>
                      <button
                        type="button"
                        className={cx("moa-group-item", selected && "is-selected")}
                        aria-pressed={selected}
                        onClick={() => onSelectGroup(group.id)}
                      >
                        <span className="moa-group-item-name">{group.name.trim() || group.id}</span>
                        {group.enabled === false ? (
                          <span className="moa-group-item-badge">
                            {t("settings.moa.groupDisabled")}
                          </span>
                        ) : null}
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="moa-dialog-empty">{t("settings.moa.groupsEmpty")}</p>
            )}
            <Button size="sm" variant="secondary" disabled={saving} onClick={onAddGroup}>
              <span className="model-config-btn-inner">
                <IconPlus size={13} />
                <span>{t("settings.moa.newGroup")}</span>
              </span>
            </Button>
          </aside>

          <div className="moa-dialog-editor">
            {selectedGroup ? (
              <>
                <div className="moa-editor-head">
                  <div className="moa-editor-name">
                    <Field label={t("settings.moa.groupName")}>
                      <Input
                        value={selectedGroup.name}
                        placeholder={t("settings.moa.groupNamePlaceholder")}
                        disabled={saving}
                        onChange={(event) =>
                          onEdit((current) =>
                            updateModelGroup(current, selectedGroup.id, {
                              name: event.target.value,
                            }),
                          )
                        }
                      />
                    </Field>
                  </div>
                  <div className="moa-editor-head-actions">
                    <SettingsToggle
                      checked={selectedGroup.enabled !== false}
                      label={t("settings.moa.groupEnabled")}
                      disabled={saving}
                      onChange={() =>
                        onEdit((current) =>
                          updateModelGroup(current, selectedGroup.id, {
                            enabled: selectedGroup.enabled === false,
                          }),
                        )
                      }
                    />
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={saving}
                      onClick={() => onRemoveGroup(selectedGroup)}
                    >
                      {t("settings.moa.removeGroup")}
                    </Button>
                  </div>
                </div>

                <div className="moa-editor-section">
                  <div className="moa-editor-section-title">{t("settings.moa.primaryModel")}</div>
                  {primary ? (
                    <ul className="moa-route-list">
                      <MoaRouteEditorRow
                        groupId={selectedGroup.id}
                        route={primary}
                        primary
                        modelOptions={primaryModelOptions}
                        thinkingLevelsFor={thinkingLevelsFor}
                        saving={saving}
                        onEdit={onEdit}
                      />
                    </ul>
                  ) : (
                    <p className="moa-dialog-empty">{t("settings.moa.noRoutes")}</p>
                  )}
                </div>

                <div className="moa-editor-section">
                  <div className="moa-editor-section-title">{t("settings.moa.referenceModels")}</div>
                  {references.length > 0 ? (
                    <ul className="moa-route-list">
                      {references.map((route) => (
                        <MoaRouteEditorRow
                          key={route.id}
                          groupId={selectedGroup.id}
                          route={route}
                          primary={false}
                          modelOptions={modelOptions}
                          thinkingLevelsFor={thinkingLevelsFor}
                          saving={saving}
                          onEdit={onEdit}
                        />
                      ))}
                    </ul>
                  ) : (
                    <p className="moa-dialog-empty">{t("settings.moa.referenceModelsEmpty")}</p>
                  )}
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={saving}
                    onClick={() =>
                      onEdit((current) => addRoute(current, selectedGroup.id, defaultRoute).config)
                    }
                  >
                    <span className="model-config-btn-inner">
                      <IconPlus size={13} />
                      <span>{t("settings.moa.addRoute")}</span>
                    </span>
                  </Button>
                </div>
              </>
            ) : (
              <div className="moa-dialog-empty moa-dialog-empty-editor">
                {t("settings.moa.groupsEmptyHint")}
              </div>
            )}

            <div className="moa-editor-section moa-scoring-section">
              <div className="moa-editor-section-title">{t("settings.moa.scoringSection")}</div>
              <p className="moa-scoring-desc">{t("settings.moa.scoringSectionDesc")}</p>
              <div className="moa-scoring-fields">
                <Field label={t("settings.moa.executionScoreThreshold")}>
                  <Input
                    type="number"
                    inputMode="decimal"
                    min={0}
                    max={1}
                    step={0.05}
                    value={executionText}
                    placeholder={String(MOA_DEFAULT_EXECUTION_SCORE_THRESHOLD)}
                    disabled={saving}
                    onChange={(event) =>
                      changeThreshold("executionScoreThreshold", event.target.value, setExecutionText)
                    }
                  />
                </Field>
                <Field label={t("settings.moa.proposalScoreThreshold")}>
                  <Input
                    type="number"
                    inputMode="decimal"
                    min={0}
                    max={1}
                    step={0.05}
                    value={proposalText}
                    placeholder={String(MOA_DEFAULT_PROPOSAL_SCORE_THRESHOLD)}
                    disabled={saving}
                    onChange={(event) =>
                      changeThreshold("proposalScoreThreshold", event.target.value, setProposalText)
                    }
                  />
                </Field>
              </div>
              <Field label={t("settings.moa.scoringGuidance")}>
                <Textarea
                  rows={3}
                  value={draft.scoringGuidance ?? ""}
                  placeholder={t("settings.moa.scoringGuidancePlaceholder")}
                  disabled={saving}
                  onChange={(event) =>
                    onEdit((current) => setScoringGuidance(current, event.target.value))
                  }
                />
              </Field>
              <p className="moa-scoring-desc">{t("settings.moa.scoringGuidanceDesc")}</p>
            </div>
          </div>
        </div>

        <div className="moa-dialog-footer">
          <div className="moa-dialog-footer-fields">
            <div className="moa-footer-field">
              <Field label={t("settings.moa.defaultGroup")}>
                <SettingsMenuSelect
                  label={t("settings.moa.defaultGroup")}
                  value={draft.defaultGroupId ?? ""}
                  disabled={saving}
                  busy={saving}
                  onChange={(value) =>
                    onEdit((current) => setDefaultGroupId(current, value === "" ? null : value))
                  }
                  options={[
                    { id: "", label: t("settings.moa.defaultGroupNone") },
                    ...draft.modelGroups.map((group) => ({
                      id: group.id,
                      label: group.name.trim() || group.id,
                      disabled: group.enabled === false,
                    })),
                  ]}
                />
              </Field>
            </div>
            <div className="moa-footer-field">
              <Field label={t("settings.moa.decisionModel")}>
                <SettingsMenuSelect
                  label={t("settings.moa.decisionModel")}
                  value={decision.mode}
                  disabled={saving}
                  busy={saving}
                  onChange={(value) =>
                    onEdit((current) =>
                      setDecisionModelMode(
                        current,
                        value === "explicit" ? "explicit" : "follow-primary",
                      ),
                    )
                  }
                  options={[
                    { id: "follow-primary", label: t("settings.moa.decisionFollowPrimary") },
                    { id: "explicit", label: t("settings.moa.decisionExplicit") },
                  ]}
                />
              </Field>
            </div>
            {decision.mode === "explicit" ? (
              <>
                <div className="moa-footer-field">
                  <Field label={t("settings.moa.routeModel")}>
                    <SettingsMenuSelect
                      label={`${t("settings.moa.decisionModel")} · ${t("settings.moa.routeModel")}`}
                      value={decisionModelValue}
                      disabled={saving}
                      busy={saving}
                      fullWidth
                      options={modelSelectOptions(modelOptions, decisionModelValue, translate)}
                      onChange={changeDecisionModel}
                    />
                  </Field>
                </div>
                <div className="moa-footer-field">
                  <Field label={t("settings.moa.routeThinking")}>
                    <SettingsMenuSelect
                      label={`${t("settings.moa.decisionModel")} · ${t("settings.moa.routeThinking")}`}
                      value={decisionThinking.value}
                      disabled={saving}
                      busy={saving}
                      options={decisionThinking.levels.map((level) => ({
                        id: level,
                        label: level,
                      }))}
                      onChange={(value) => changeDecisionThinking(value as ThinkingLevel)}
                    />
                  </Field>
                </div>
              </>
            ) : followedDecision ? (
              <div className="moa-footer-note">
                {t("settings.moa.decisionFollowPrimary")}:{" "}
                {modelLabelFor(modelOptions, followedDecision.providerId, followedDecision.modelId)}
              </div>
            ) : null}
          </div>

          <div className="moa-dialog-actions">
            {errorKey ? (
              <div className="moa-dialog-error" role="alert">
                {t(errorKey)}
              </div>
            ) : null}
            {conflict ? (
              <Button size="sm" disabled={reloading} onClick={onReload}>
                {t("moa.panel.retry")}
              </Button>
            ) : null}
            <Button variant="ghost" size="sm" disabled={saving} onClick={onClose}>
              {t("settings.cancel")}
            </Button>
            <Button variant="primary" size="sm" disabled={!dirty || saving} onClick={onSave}>
              {saving ? t("common.saving") : t("common.save")}
            </Button>
          </div>
        </div>
      </div>
    </OverlayBackdrop>,
  );
}
