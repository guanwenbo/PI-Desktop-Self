import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { AutoResumePolicy } from "@pi-desktop/shared";
import { SegmentedControl } from "../../components/ui";
import { api } from "../../lib/api";
import { useAppStore } from "../../stores/app-store";

/**
 * What the app does with work a restart interrupted.
 *
 * Host-owned, not an `AppSettings` field: resuming spends tokens, and the
 * choice has to survive plugin removal and apply before any renderer exists.
 * `ask` is the default and the fallback — a value the host cannot read must
 * never turn into an automatic resume.
 */
export function RestartResumeRow() {
  const { t } = useTranslation();
  const showToast = useAppStore((state) => state.showToast);
  const [policy, setPolicy] = useState<AutoResumePolicy | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let alive = true;
    void api
      .sessionResumeSettings()
      .then((settings) => {
        if (alive) setPolicy(settings.policy);
      })
      .catch(() => {
        if (alive) setPolicy("ask");
      });
    return () => {
      alive = false;
    };
  }, []);

  const save = async (next: AutoResumePolicy) => {
    const previous = policy;
    setPolicy(next);
    setSaving(true);
    try {
      const stored = await api.setSessionResumeSettings(next);
      setPolicy(stored.policy);
    } catch (error) {
      // The control must not claim a choice the host did not store.
      setPolicy(previous ?? "ask");
      showToast(error instanceof Error ? error.message : String(error), {
        variant: "error",
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <SegmentedControl<AutoResumePolicy>
      value={policy ?? "ask"}
      onChange={(next) => void save(next)}
      options={[
        { value: "ask", label: t("settings.restartResumeAsk") },
        { value: "resume", label: t("settings.restartResumeResume") },
        { value: "off", label: t("settings.restartResumeOff") },
      ]}
      label={t("settings.restartResume")}
      role="radiogroup"
      disabled={policy === null || saving}
    />
  );
}