/**
 * Compact MoA summary card on the Model configuration page.
 *
 * Presentational only: `MoaSettingsSection.tsx` owns loading/saving and opens
 * `MoaSettingsDialog.tsx` when the user asks to configure. Renders one line
 * describing the saved config instead of the full editor.
 */
import { useTranslation } from "react-i18next";
import type { MoaConfig } from "@pi-desktop/shared";
import { Button } from "../ui";
import { formatMoaSummary, modelLabelFor, summarizeMoaConfig } from "./moa-dialog";

export type MoaSettingsSummaryCardProps = {
  config: MoaConfig | null;
  loading: boolean;
  errorKey: string | null;
  /** A legacy `settings.strategyReference` migration notice applies. */
  legacyNotice: boolean;
  modelOptions: ReadonlyArray<{ id: string; label: string }>;
  onConfigure: () => void;
  onOpenPanel?: () => void;
  onRetry: () => void;
};

export function MoaSettingsSummaryCard({
  config,
  loading,
  errorKey,
  legacyNotice,
  modelOptions,
  onConfigure,
  onOpenPanel,
  onRetry,
}: MoaSettingsSummaryCardProps) {
  const { t } = useTranslation();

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
            <div className="moa-settings-actions">
              <span role="alert" className="settings-row-detail">
                {t(errorKey ?? "moa.errors.MOA_RPC_FAILED")}
              </span>
              <Button size="sm" onClick={onRetry}>
                {t("moa.panel.retry")}
              </Button>
            </div>
          </div>
        </div>
      </section>
    );
  }

  const summary = summarizeMoaConfig(config, (providerId, modelId) =>
    modelLabelFor(modelOptions, providerId, modelId),
  );
  const summaryText = formatMoaSummary(summary, (key, options) => t(key, options));

  return (
    <section className="settings-card-block moa-settings">
      <div className="settings-panel model-default-panel">
        <div className="settings-row model-default-row">
          {header}
          <div className="moa-settings-actions">
            {onOpenPanel ? (
              <Button size="sm" onClick={onOpenPanel}>
                {t("settings.moa.openPanel")}
              </Button>
            ) : null}
            <Button variant="primary" size="sm" onClick={onConfigure}>
              {t("settings.moa.configure")}
            </Button>
          </div>
        </div>

        <div className="settings-row model-default-row">
          <div className="settings-row-copy model-default-copy">
            <div className="settings-row-detail moa-settings-summary">{summaryText}</div>
          </div>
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
      </div>
    </section>
  );
}
