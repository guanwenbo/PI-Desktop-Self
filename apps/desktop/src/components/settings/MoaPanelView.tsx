/**
 * Presentational half of the MoA insights panel
 * (REQ-20261217-pi-moa-mode, design 6.1 / 6.3, AC-06, T-25).
 *
 * Takes the already-loaded aggregate and policy as props so it can be rendered
 * without any IPC wiring; `MoaPanel.tsx` owns loading, confirmation and
 * rollback side effects. Every label is an i18n key.
 */
import { useTranslation } from "react-i18next";
import type { MoaExperienceSummary, MoaPolicySnapshot } from "@pi-desktop/shared";
import { Button } from "../ui";
import {
  formatPanelCost,
  formatPanelLatency,
  formatPanelPercent,
  formatPanelPublishedAt,
} from "./moa-panel";

const TIMING_ROWS = [
  { key: "tooEarly", labelKey: "moa.panel.timingTooEarly" },
  { key: "tooLate", labelKey: "moa.panel.timingTooLate" },
  { key: "missed", labelKey: "moa.panel.timingMissed" },
  { key: "duplicate", labelKey: "moa.panel.timingDuplicate" },
  { key: "normal", labelKey: "moa.panel.timingNormal" },
] as const;

export type MoaPanelViewProps = {
  loading: boolean;
  errorKey: string | null;
  summary: MoaExperienceSummary | null;
  policy: MoaPolicySnapshot | null;
  policyErrorKey: string | null;
  rollingBack: boolean;
  rollbackErrorKey: string | null;
  rollbackTarget: number | null;
  onRetry: () => void;
  onRollback: () => void;
};

export function MoaPanelView({
  loading,
  errorKey,
  summary,
  policy,
  policyErrorKey,
  rollingBack,
  rollbackErrorKey,
  rollbackTarget,
  onRetry,
  onRollback,
}: MoaPanelViewProps) {
  const { t } = useTranslation();

  const header = (
    <div className="settings-row-copy model-default-copy">
      <div className="settings-row-title model-default-label">{t("moa.panel.title")}</div>
      <div className="settings-row-detail model-default-value">{t("moa.panel.desc")}</div>
    </div>
  );

  if (loading && !summary) {
    return (
      <div className="settings-panel model-default-panel" aria-busy="true">
        <div className="settings-row model-default-row">
          {header}
          <span className="settings-row-detail">{t("common.loading")}</span>
        </div>
      </div>
    );
  }

  if (errorKey || !summary) {
    return (
      <div className="settings-panel model-default-panel" role="alert">
        <div className="settings-row model-default-row">
          {header}
          <div className="flex items-center gap-2">
            <span className="settings-row-detail">
              {t(errorKey ?? "moa.panel.loadFailed")}
            </span>
            <Button size="sm" onClick={onRetry}>
              {t("moa.panel.retry")}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  const avgCostText =
    summary.avgCostUsd === null
      ? t("moa.panel.valueUnavailable")
      : t("moa.panel.costUsd", { value: formatPanelCost(summary.avgCostUsd) });
  const publishedAt = formatPanelPublishedAt(policy?.publishedAt ?? null);

  return (
    <div
      className="settings-panel model-default-panel moa-panel"
      aria-busy={loading || rollingBack}
    >
      <div className="settings-row model-default-row">
        {header}
        <Button size="sm" variant="ghost" onClick={onRetry} disabled={loading}>
          {t("moa.panel.retry")}
        </Button>
      </div>

      {summary.total === 0 ? (
        <div className="settings-row model-default-row">
          <div className="settings-row-copy model-default-copy">
            <div className="settings-row-title model-default-label">{t("moa.panel.empty")}</div>
            <div className="settings-row-detail model-default-value">
              {t("moa.panel.emptyHint")}
            </div>
          </div>
        </div>
      ) : (
        <>
          <div className="settings-row model-default-row moa-panel-metrics">
            <div className="settings-row-copy model-default-copy">
              <div className="settings-row-title model-default-label">
                {t("moa.panel.totalConsultations")}
              </div>
              <div className="settings-row-detail model-default-value">
                {String(summary.total)}
              </div>
            </div>
            <div className="settings-row-copy model-default-copy">
              <div className="settings-row-title model-default-label">
                {t("moa.panel.successRate")}
              </div>
              <div className="settings-row-detail model-default-value">
                {t("moa.panel.percent", { value: formatPanelPercent(summary.successRate) })}
              </div>
            </div>
            <div className="settings-row-copy model-default-copy">
              <div className="settings-row-title model-default-label">
                {t("moa.panel.avgCost")}
              </div>
              <div className="settings-row-detail model-default-value">
                {t("moa.panel.avgCostValue", { value: avgCostText })}
              </div>
            </div>
            <div className="settings-row-copy model-default-copy">
              <div className="settings-row-title model-default-label">
                {t("moa.panel.p95Latency")}
              </div>
              <div className="settings-row-detail model-default-value">
                {t("moa.panel.durationMs", { value: formatPanelLatency(summary.p95LatencyMs) })}
              </div>
            </div>
          </div>

          <div className="settings-row model-default-row">
            <div className="settings-row-copy model-default-copy">
              <div className="settings-row-title model-default-label">{t("moa.panel.timing")}</div>
              <div className="settings-row-detail model-default-value">
                {t("moa.panel.timingDesc")}
              </div>
            </div>
          </div>
          <ul className="moa-panel-timing" aria-label={t("moa.panel.timing")}>
            {TIMING_ROWS.map((row) => (
              <li key={row.key} className="moa-panel-timing-item">
                <span className="settings-row-detail">{t(row.labelKey)}</span>
                <span className="settings-row-title">{String(summary.timing[row.key])}</span>
              </li>
            ))}
          </ul>
        </>
      )}

      <div className="settings-row model-default-row moa-panel-policy">
        <div className="settings-row-copy model-default-copy">
          <div className="settings-row-title model-default-label">{t("moa.panel.policy")}</div>
          {policy ? (
            <>
              <div className="settings-row-detail model-default-value">
                {t("moa.panel.policyRevision", { revision: policy.revision })}
              </div>
              <div className="settings-row-detail model-default-value">
                <span>{t("moa.panel.policyHash")}</span> <code>{policy.contentHash}</code>
              </div>
              {publishedAt ? (
                <div className="settings-row-detail model-default-value">
                  {t("moa.panel.policyPublishedAt", { when: publishedAt })}
                </div>
              ) : null}
            </>
          ) : policyErrorKey ? null : (
            <div className="settings-row-detail model-default-value">
              {t("moa.panel.policyNone")}
            </div>
          )}
          {policyErrorKey ? (
            <div className="settings-row-detail" role="alert">
              {t(policyErrorKey)}
            </div>
          ) : null}
          {rollbackErrorKey ? (
            <div className="settings-row-detail" role="alert">
              {t(rollbackErrorKey)}
            </div>
          ) : null}
        </div>
        {policy && rollbackTarget !== null ? (
          <Button size="sm" disabled={rollingBack} onClick={onRollback}>
            {t("moa.panel.rollbackPolicy", { revision: rollbackTarget })}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
