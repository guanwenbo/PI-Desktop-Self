/**
 * MoA insights panel on the Model configuration page
 * (REQ-20261217-pi-moa-mode, design 6.1 / 6.3, AC-06, T-25).
 *
 * Container half: loads the experience aggregate and active consultation policy
 * through `api.moa.*` on mount, confirms and rolls the policy back, and shows
 * loading / failure states. All labels are i18n keys; the layout lives in
 * `MoaPanelView.tsx`.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { MoaExperienceSummary, MoaPolicySnapshot } from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { useAppStore } from "../../stores/app-store";
import { MoaPanelView } from "./MoaPanelView";
import {
  MOA_PANEL_POLICY_KEY,
  confirmAndRollbackMoaPolicy,
  loadMoaPanel,
  rollbackTargetRevision,
  type MoaPanelClient,
} from "./moa-panel";

export type MoaPanelProps = {
  /** Defaults to `api.moa`; tests inject a stub client. */
  client?: MoaPanelClient;
  /** Defaults to `window.confirm`; tests inject the answer. */
  confirm?: (message: string) => boolean;
};

export function MoaPanel({ client, confirm }: MoaPanelProps = {}) {
  const { t } = useTranslation();
  const showToast = useAppStore((state) => state.showToast);
  const [loading, setLoading] = useState(true);
  const [errorKey, setErrorKey] = useState<string | null>(null);
  const [summary, setSummary] = useState<MoaExperienceSummary | null>(null);
  const [policy, setPolicy] = useState<MoaPolicySnapshot | null>(null);
  const [policyErrorKey, setPolicyErrorKey] = useState<string | null>(null);
  const [rollingBack, setRollingBack] = useState(false);
  const [rollbackErrorKey, setRollbackErrorKey] = useState<string | null>(null);
  const requestSeq = useRef(0);

  const moaClient = client ?? api.moa;

  const reload = useCallback(async () => {
    const seq = requestSeq.current + 1;
    requestSeq.current = seq;
    setLoading(true);
    setErrorKey(null);
    const outcome = await loadMoaPanel(moaClient);
    if (requestSeq.current !== seq) return;
    setLoading(false);
    if (!outcome.ok) {
      setErrorKey(outcome.errorKey);
      setSummary(null);
      setPolicyErrorKey(null);
      return;
    }
    setSummary(outcome.summary);
    setPolicy(outcome.policy);
    setPolicyErrorKey(outcome.policyErrorKey);
  }, [moaClient]);

  useEffect(() => {
    void reload();
    return () => {
      // A response that lands after unmount must not touch state.
      requestSeq.current += 1;
    };
  }, [reload]);

  const rollback = async () => {
    if (rollingBack) return;
    const ask = confirm ?? ((message: string) => window.confirm(message));
    setRollingBack(true);
    setRollbackErrorKey(null);
    // Claim a fresh sequence number: a reload() that lands while the rollback
    // is in flight bumps `requestSeq`, so this call's stale landing takes the
    // early return below and still clears `rollingBack` instead of leaving the
    // button disabled forever.
    const seq = ++requestSeq.current;
    const result = await confirmAndRollbackMoaPolicy(
      moaClient,
      policy,
      MOA_PANEL_POLICY_KEY,
      (target) => ask(t("moa.panel.rollbackConfirm", { revision: target })),
    );
    if (requestSeq.current !== seq) {
      setRollingBack(false);
      return;
    }
    setRollingBack(false);
    if (result.status === "cancelled") return;
    if (result.status === "failed") {
      setRollbackErrorKey(result.errorKey);
      return;
    }
    showToast(t(result.toastKey), { variant: "success" });
    await reload();
  };

  return (
    <MoaPanelView
      loading={loading}
      errorKey={errorKey}
      summary={summary}
      policy={policy}
      policyErrorKey={policyErrorKey}
      rollingBack={rollingBack}
      rollbackErrorKey={rollbackErrorKey}
      rollbackTarget={rollbackTargetRevision(policy)}
      onRetry={() => void reload()}
      onRollback={() => void rollback()}
    />
  );
}
