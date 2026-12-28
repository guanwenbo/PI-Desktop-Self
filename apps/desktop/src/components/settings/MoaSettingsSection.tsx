/**
 * MoA model-group entry on the Model configuration page
 * (REQ-20261217-pi-moa-mode, design 6.1 / 6.3 / 6.4, T-23).
 *
 * Loads the saved MoA config and renders a compact summary card. Editing
 * happens in `MoaSettingsDialog.tsx`, which owns the draft and the save /
 * reload lifecycle. The section's public props stay unchanged for
 * `ModelConfigPage.tsx`.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { MoaConfig, ThinkingLevel } from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { useAppStore } from "../../stores/app-store";
import { MoaSettingsDialog } from "./MoaSettingsDialog";
import { MoaSettingsSummaryCard } from "./MoaSettingsSummaryCard";
import { loadMoaConfig, showLegacyMigrationNotice } from "./moa-settings";

export type MoaSettingsSectionProps = {
  /** Chat models offered by configured providers; ids are `provider\u0000model`. */
  modelOptions: ReadonlyArray<{ id: string; label: string }>;
  /** Thinking ladder for one model, clamped by the caller's provider data. */
  thinkingLevelsFor: (providerId: string, modelId: string) => ThinkingLevel[];
  /** Prefill for a newly added reference route (for example the Antigravity CLI default). */
  defaultRoute?: {
    providerId: string;
    modelId: string;
    thinkingLevel?: ThinkingLevel;
  };
  /** A legacy `settings.strategyReference` still exists for migration input. */
  hasLegacyStrategyReference: boolean;
  /** Opens the MoA insights panel; omitted until the panel is mounted. */
  onOpenPanel?: () => void;
};

export function MoaSettingsSection({
  modelOptions,
  thinkingLevelsFor,
  defaultRoute,
  hasLegacyStrategyReference,
  onOpenPanel,
}: MoaSettingsSectionProps) {
  const { t } = useTranslation();
  const showToast = useAppStore((state) => state.showToast);
  const [config, setConfig] = useState<MoaConfig | null>(null);
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [errorKey, setErrorKey] = useState<string | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const requestSeq = useRef(0);

  const reload = useCallback(async () => {
    const seq = requestSeq.current + 1;
    requestSeq.current = seq;
    setLoading(true);
    setErrorKey(null);
    const outcome = await loadMoaConfig(api.moa);
    if (requestSeq.current !== seq) return;
    setLoading(false);
    if (!outcome.ok) {
      setErrorKey(outcome.errorKey);
      return;
    }
    setConfig(outcome.config);
    setRevision(outcome.revision);
  }, []);

  useEffect(() => {
    void reload();
    return () => {
      // A response that lands after unmount must not touch state.
      requestSeq.current += 1;
    };
  }, [reload]);

  const legacyNotice =
    config !== null && showLegacyMigrationNotice(config, hasLegacyStrategyReference);

  return (
    <>
      <MoaSettingsSummaryCard
        config={config}
        loading={loading}
        errorKey={errorKey}
        legacyNotice={legacyNotice}
        modelOptions={modelOptions}
        onConfigure={() => setDialogOpen(true)}
        onOpenPanel={onOpenPanel}
        onRetry={() => void reload()}
      />
      {dialogOpen ? (
        <MoaSettingsDialog
          open={dialogOpen}
          modelOptions={modelOptions}
          thinkingLevelsFor={thinkingLevelsFor}
          {...(defaultRoute ? { defaultRoute } : {})}
          hasLegacyStrategyReference={hasLegacyStrategyReference}
          onClose={() => setDialogOpen(false)}
          onSaved={(nextConfig, nextRevision) => {
            setConfig(nextConfig);
            setRevision(nextRevision);
            showToast(t("settings.moa.saved"), { variant: "success" });
          }}
        />
      ) : null}
    </>
  );
}
