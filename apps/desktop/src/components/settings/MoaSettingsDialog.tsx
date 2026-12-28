/**
 * Modal half of the MoA configuration UI.
 *
 * Owns the editable draft, the load/save/reload side effects and the modal
 * lifecycle (Escape, focus trap/restore, body scroll lock). The visual editor
 * is `MoaSettingsDialogView.tsx`; `MoaSettingsSection.tsx` only renders the
 * summary card and opens this dialog.
 *
 * Saving goes through `moa.updateConfig(config, revision)` via
 * `saveMoaConfig`. A stale revision (`CONFLICT`) keeps the draft, surfaces the
 * reload hint and lets the user reload from the host instead of overwriting.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { MoaConfig, MoaModelGroup, ThinkingLevel } from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { Button, OverlayBackdrop, portalOverlay } from "../ui";
import { MoaSettingsDialogView } from "./MoaSettingsDialogView";
import {
  addModelGroup,
  loadMoaConfig,
  moaValidationErrorKey,
  prepareMoaConfigForSave,
  removeModelGroup,
  saveMoaConfig,
  validateMoaConfig,
} from "./moa-settings";
import {
  initialSelectedGroupId,
  selectedGroupAfterRemoval,
  type ThinkingLevelsFor,
} from "./moa-dialog";

export type MoaSettingsDialogProps = {
  open: boolean;
  modelOptions: ReadonlyArray<{ id: string; label: string }>;
  thinkingLevelsFor: ThinkingLevelsFor;
  /** Prefill for a newly added reference route. */
  defaultRoute?: {
    providerId: string;
    modelId: string;
    thinkingLevel?: ThinkingLevel;
  };
  /** A legacy `settings.strategyReference` still exists for migration input. */
  hasLegacyStrategyReference: boolean;
  onClose: () => void;
  /** Called after a successful save with the host-normalized config. */
  onSaved: (config: MoaConfig, revision: number) => void;
};

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

function focusableWithin(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (element) =>
      element.tabIndex >= 0 &&
      !element.hasAttribute("hidden") &&
      element.getAttribute("aria-hidden") !== "true",
  );
}

function findDialogElement(): HTMLElement | null {
  return document.querySelector<HTMLElement>(".moa-dialog");
}

export function MoaSettingsDialog({
  open,
  modelOptions,
  thinkingLevelsFor,
  defaultRoute,
  onClose,
  onSaved,
}: MoaSettingsDialogProps) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<MoaConfig | null>(null);
  const [revision, setRevision] = useState(0);
  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadErrorKey, setLoadErrorKey] = useState<string | null>(null);
  const [reloading, setReloading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [errorKey, setErrorKey] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);

  const requestSeq = useRef(0);
  const savingRef = useRef(false);
  const mountedRef = useRef(true);
  const onCloseRef = useRef(onClose);
  const onSavedRef = useRef(onSaved);
  onCloseRef.current = onClose;
  onSavedRef.current = onSaved;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const load = useCallback(async (mode: "initial" | "reload") => {
    const seq = requestSeq.current + 1;
    requestSeq.current = seq;
    if (mode === "initial") {
      setLoading(true);
      setLoadErrorKey(null);
    } else {
      setReloading(true);
    }
    setErrorKey(null);
    setConflict(false);
    const outcome = await loadMoaConfig(api.moa);
    if (requestSeq.current !== seq || !mountedRef.current) return;
    if (mode === "initial") setLoading(false);
    else setReloading(false);
    if (!outcome.ok) {
      if (mode === "initial") setLoadErrorKey(outcome.errorKey);
      else setErrorKey(outcome.errorKey);
      return;
    }
    setDraft(outcome.config);
    setRevision(outcome.revision);
    setSelectedGroupId((current) => {
      if (
        mode === "reload" &&
        current &&
        outcome.config.modelGroups.some((group) => group.id === current)
      ) {
        return current;
      }
      return initialSelectedGroupId(outcome.config);
    });
    setDirty(false);
  }, []);

  useEffect(() => {
    if (!open) return;
    setDraft(null);
    setDirty(false);
    setErrorKey(null);
    setConflict(false);
    void load("initial");
    return () => {
      // A response that lands after close/unmount must not touch state.
      requestSeq.current += 1;
    };
  }, [open, load]);

  // Modal lifecycle: scroll lock, initial focus, Tab trap, Escape, focus restore.
  useEffect(() => {
    if (!open) return;
    const previouslyFocused =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const frame = window.requestAnimationFrame(() => {
      const dialog = findDialogElement();
      if (!dialog) return;
      (focusableWithin(dialog)[0] ?? dialog).focus();
    });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (savingRef.current) return;
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      const dialog = findDialogElement();
      if (!dialog) return;
      const focusables = focusableWithin(dialog);
      if (focusables.length === 0) {
        event.preventDefault();
        dialog.focus();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      const inside = active instanceof Node && dialog.contains(active);
      if (event.shiftKey) {
        if (!inside || active === first) {
          event.preventDefault();
          last.focus();
        }
      } else if (!inside || active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = previousOverflow;
      if (previouslyFocused?.isConnected) previouslyFocused.focus();
    };
  }, [open]);

  // Once the loading shell is replaced by the editor, put focus back inside.
  const loaded = draft !== null;
  useEffect(() => {
    if (!open || !loaded) return;
    const frame = window.requestAnimationFrame(() => {
      const dialog = findDialogElement();
      if (!dialog) return;
      const active = document.activeElement;
      if (active instanceof Node && dialog.contains(active)) return;
      (focusableWithin(dialog)[0] ?? dialog).focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, loaded]);

  const close = useCallback(() => {
    if (savingRef.current) return;
    onCloseRef.current();
  }, []);

  const edit = (update: (current: MoaConfig) => MoaConfig) => {
    setDraft((current) => (current ? update(current) : current));
    setDirty(true);
    setErrorKey(null);
    setConflict(false);
  };

  const addGroup = () => {
    if (!draft) return;
    const next = addModelGroup(draft);
    setDraft(next.config);
    setSelectedGroupId(next.groupId);
    setDirty(true);
    setErrorKey(null);
    setConflict(false);
  };

  const removeGroup = (group: MoaModelGroup) => {
    if (!draft) return;
    const name = group.name.trim() || group.id;
    if (!window.confirm(t("settings.moa.removeGroupConfirm", { name }))) return;
    setDraft(removeModelGroup(draft, group.id));
    setSelectedGroupId((current) => selectedGroupAfterRemoval(draft, group.id, current));
    setDirty(true);
    setErrorKey(null);
    setConflict(false);
  };

  const reload = () => {
    if (savingRef.current || reloading) return;
    void load("reload");
  };

  const save = async () => {
    if (!draft || savingRef.current) return;
    const issue = validateMoaConfig(draft);
    if (issue) {
      setErrorKey(moaValidationErrorKey(issue));
      setConflict(false);
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setErrorKey(null);
    setConflict(false);
    const outcome = await saveMoaConfig(api.moa, prepareMoaConfigForSave(draft), revision);
    savingRef.current = false;
    if (!mountedRef.current) return;
    setSaving(false);
    if (!outcome.ok) {
      setErrorKey(outcome.errorKey);
      setConflict(outcome.conflict);
      return;
    }
    setDraft(outcome.config);
    setRevision(outcome.revision);
    setDirty(false);
    onSavedRef.current(outcome.config, outcome.revision);
    onCloseRef.current();
  };

  if (!open) return null;

  if (loading || !draft) {
    return portalOverlay(
      <OverlayBackdrop
        className="overlay moa-dialog-overlay"
        role="presentation"
        onClick={close}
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
            <Button variant="ghost" size="sm" onClick={close}>
              {t("common.close")}
            </Button>
          </div>
          <div className="moa-dialog-body">
            <div className="moa-dialog-empty moa-dialog-empty-editor">
              {loading ? (
                <span>{t("common.loading")}</span>
              ) : (
                <>
                  <div role="alert">{t(loadErrorKey ?? "moa.errors.MOA_RPC_FAILED")}</div>
                  <Button size="sm" onClick={() => void load("initial")}>
                    {t("moa.panel.retry")}
                  </Button>
                </>
              )}
            </div>
          </div>
        </div>
      </OverlayBackdrop>,
    );
  }

  return (
    <MoaSettingsDialogView
      draft={draft}
      selectedGroupId={selectedGroupId}
      modelOptions={modelOptions}
      thinkingLevelsFor={thinkingLevelsFor}
      {...(defaultRoute ? { defaultRoute } : {})}
      errorKey={errorKey}
      conflict={conflict}
      saving={saving}
      dirty={dirty}
      reloading={reloading}
      onEdit={edit}
      onSelectGroup={setSelectedGroupId}
      onAddGroup={addGroup}
      onRemoveGroup={removeGroup}
      onReload={reload}
      onClose={close}
      onSave={() => void save()}
    />
  );
}
