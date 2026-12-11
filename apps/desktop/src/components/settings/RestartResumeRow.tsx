import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { AutoResumePolicy, SessionResumeSettings } from "@pi-desktop/shared";
import { SegmentedControl } from "../../components/ui";
import { api } from "../../lib/api";
import { useAppStore } from "../../stores/app-store";

const DEFAULT_SETTINGS: SessionResumeSettings = {
  policy: "ask",
  unsettledPolicy: "ask",
};

/**
 * One restart-resume decision, as a settings row's control.
 *
 * Host-owned, not an `AppSettings` field: resuming spends tokens, and the choice
 * has to survive plugin removal and apply before any renderer exists. `ask` is
 * both the default and the fallback — a value the host cannot read must never
 * turn into an automatic resume.
 *
 * `field` picks which of the two decisions this row edits:
 * - `policy`: what a normal restart does;
 * - `unsettledPolicy`: what a restart does when the previous run died inside its
 *   settle window, where the ordinary policy would repeat whatever broke it.
 *
 * Both rows read and write the same document, so a save re-reads the whole
 * settings value instead of assuming the other row is unchanged.
 */
export function RestartResumeRow({ field }: { field: keyof SessionResumeSettings }) {
  const { t } = useTranslation();
  const showToast = useAppStore((state) => state.showToast);
  const [settings, setSettings] = useState<SessionResumeSettings | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let alive = true;
    void api
      .sessionResumeSettings()
      .then((stored) => {
        if (alive) setSettings(stored);
      })
      .catch(() => {
        if (alive) setSettings(DEFAULT_SETTINGS);
      });
    return () => {
      alive = false;
    };
  }, []);

  const save = async (next: AutoResumePolicy) => {
    const previous = settings ?? DEFAULT_SETTINGS;
    setSettings({ ...previous, [field]: next });
    setSaving(true);
    try {
      setSettings(await api.setSessionResumeSettings({ [field]: next }));
    } catch (error) {
      // The control must not claim a choice the host did not store.
      setSettings(previous);
      showToast(error instanceof Error ? error.message : String(error), {
        variant: "error",
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <SegmentedControl<AutoResumePolicy>
      value={settings?.[field] ?? "ask"}
      onChange={(next) => void save(next)}
      options={[
        { value: "ask", label: t("settings.restartResumeAsk") },
        { value: "resume", label: t("settings.restartResumeResume") },
        { value: "off", label: t("settings.restartResumeOff") },
      ]}
      label={t(
        field === "policy"
          ? "settings.restartResumeWhen"
          : "settings.restartResumeCrash",
      )}
      role="radiogroup"
      disabled={settings === null || saving}
    />
  );
}