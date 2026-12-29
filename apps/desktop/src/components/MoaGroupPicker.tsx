/**
 * Per-session MoA model-group picker
 * (REQ-20261217-pi-moa-mode, design 6.1 / 6.3, AC-08, T-24).
 *
 * Lists the model groups from `moa.getConfig()`. Selecting a group overrides
 * the global default for this session only; "Follow the default group" clears
 * the override. "Set as global default" promotes the selected override through
 * `session.setMoaGroup(sessionId, groupId, true)`.
 *
 * When the session's stored override points at a removed or disabled group the
 * picker falls back to the global default and shows the fallback notice. When
 * the two-step write fails half-way (`PARTIAL_FAILURE`) the session override
 * is already in effect: the picker says so and offers a retry that repeats
 * only the global-default write.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { useTranslation } from "react-i18next";
import type { MoaConfig } from "@pi-desktop/shared";
import { imageGenerationBindings } from "@pi-desktop/shared";
import { api } from "../lib/api";
import { useAppStore } from "../stores/app-store";
import { AnchoredMenu } from "./settings/AnchoredMenu";
import { IconCheck, IconChevronDown, IconWorkflow } from "./icons";
import { Button, TooltipButton } from "./ui";
import {
  activeMoaGroupId,
  loadMoaGroupPicker,
  moaGroupLaunchable,
  resolveMoaGroupPicker,
  retryMoaGlobalDefault,
  setSessionMoaGroup,
  type MoaAppliedGroupUpdate,
  type MoaGroupPickerClient,
  type MoaGroupResolution,
} from "./moa-group-picker";

const FOLLOW_DEFAULT_ID = "";

export type MoaGroupPickerProps = {
  /** Active session id; the picker renders nothing without one. */
  sessionId?: string | null;
  /** The session's stored override (`SessionSummary.moaGroupId`); null follows default. */
  groupId?: string | null;
  /** Disable interaction while the composer blocks model configuration. */
  disabled?: boolean;
  /**
   * Compact composer-toolbar form: a single trigger chip only, no inline
   * notices / errors / retry / promote buttons. Renders nothing when no group
   * is available to pick.
   */
  compact?: boolean;
  /**
   * Reports whether a launchable model group is in effect for this session (a
   * valid override or the usable global default whose primary provider can
   * launch). The composer toolbar uses it to hide the model picker while the
   * group's primary model is the one that runs the task.
   */
  onActiveGroupChange?: (active: boolean) => void;
};

export function MoaGroupPicker({
  sessionId,
  groupId,
  disabled = false,
  compact = false,
  onActiveGroupChange,
}: MoaGroupPickerProps) {
  const { t } = useTranslation();
  const showToast = useAppStore((state) => state.showToast);
  const providers = useAppStore((state) => state.providers);
  const providerModels = useAppStore((state) => state.providerModels);
  const settings = useAppStore((state) => state.settings);
  const imageGeneration = useMemo(
    () => imageGenerationBindings(settings?.imageGenerationModels, settings?.imageGeneration),
    [settings?.imageGenerationModels, settings?.imageGeneration],
  );
  const activeGroupCallbackRef = useRef(onActiveGroupChange);
  activeGroupCallbackRef.current = onActiveGroupChange;
  const client = useMemo<MoaGroupPickerClient>(
    () => ({
      getConfig: () => api.moa.getConfig(),
      setMoaGroup: (targetSession, targetGroup, setAsGlobalDefault) =>
        api.setMoaGroup(targetSession, targetGroup, setAsGlobalDefault),
    }),
    [],
  );

  const [config, setConfig] = useState<MoaConfig | null>(null);
  const [overrideId, setOverrideId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadErrorKey, setLoadErrorKey] = useState<string | null>(null);
  const [actionErrorKey, setActionErrorKey] = useState<string | null>(null);
  const [partial, setPartial] = useState<MoaAppliedGroupUpdate | null>(null);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);
  const [activeId, setActiveId] = useState(FOLLOW_DEFAULT_ID);

  const requestSeq = useRef(0);
  const sessionRef = useRef<string | null>(sessionId ?? null);
  sessionRef.current = sessionId ?? null;
  const optionRefs = useRef(new Map<string, HTMLButtonElement>());

  useEffect(() => {
    requestSeq.current += 1;
    const seq = requestSeq.current;
    const session = sessionId ?? null;
    const requested = typeof groupId === "string" && groupId.trim() ? groupId : null;
    setConfig(null);
    setOverrideId(requested);
    setLoadErrorKey(null);
    setActionErrorKey(null);
    setPartial(null);
    setBusy(false);
    setOpen(false);
    setLoading(Boolean(session));
    if (!session) return;
    void (async () => {
      const outcome = await loadMoaGroupPicker(client, requested);
      if (requestSeq.current !== seq) return;
      setLoading(false);
      if (!outcome.ok) {
        setLoadErrorKey(outcome.errorKey);
        return;
      }
      setConfig(outcome.config);
      setOverrideId(outcome.resolution.overrideId);
    })();
  }, [sessionId, groupId, client, reloadToken]);

  const resolution = useMemo<MoaGroupResolution | null>(
    () => (config ? resolveMoaGroupPicker(config, overrideId) : null),
    [config, overrideId],
  );

  const activeGroupId = resolution ? activeMoaGroupId(resolution) : null;
  const activeGroup = useMemo(
    () =>
      config && activeGroupId
        ? config.modelGroups.find((group) => group.id === activeGroupId)
        : undefined,
    [config, activeGroupId],
  );
  const activeGroupLaunchable = moaGroupLaunchable(activeGroup, providers, {
    imageGeneration,
    providerModels,
  });
  useEffect(() => {
    activeGroupCallbackRef.current?.(activeGroupLaunchable);
    return () => activeGroupCallbackRef.current?.(false);
  }, [activeGroupLaunchable]);

  /** Refresh the config without touching the local override (stale-safe). */
  const refreshConfig = useCallback(
    async (session: string, currentOverride: string | null) => {
      const seq = ++requestSeq.current;
      const outcome = await loadMoaGroupPicker(client, currentOverride);
      if (requestSeq.current !== seq || sessionRef.current !== session) return;
      if (!outcome.ok) {
        setLoadErrorKey(outcome.errorKey);
        return;
      }
      setLoadErrorKey(null);
      setConfig(outcome.config);
    },
    [client],
  );

  const labelForGroupId = (id: string | null): string => {
    if (!id) return "";
    const group = config?.modelGroups.find((candidate) => candidate.id === id);
    return group ? group.name.trim() || group.id : id;
  };

  const choose = async (nextId: string) => {
    setOpen(false);
    if (!sessionId || busy) return;
    const targetGroupId = nextId === FOLLOW_DEFAULT_ID ? null : nextId;
    setBusy(true);
    setActionErrorKey(null);
    setPartial(null);
    const outcome = await setSessionMoaGroup(client, sessionId, targetGroupId, false);
    if (sessionRef.current !== sessionId) return;
    setBusy(false);
    if (outcome.ok) {
      setOverrideId(outcome.groupId);
      await refreshConfig(sessionId, outcome.groupId);
      return;
    }
    if (outcome.partial) {
      const applied = outcome.applied ?? { sessionId, groupId: targetGroupId };
      setOverrideId(applied.groupId);
      setActionErrorKey(outcome.errorKey);
      setPartial(applied);
      await refreshConfig(sessionId, applied.groupId);
      return;
    }
    setActionErrorKey(outcome.errorKey);
    if (outcome.refresh) {
      setOverrideId(null);
      await refreshConfig(sessionId, null);
    }
  };

  const promoteToGlobalDefault = async (
    targetGroupId: string,
    retryApplied?: MoaAppliedGroupUpdate,
  ) => {
    if (!sessionId || busy) return;
    if (retryApplied && retryApplied.sessionId !== sessionId) return;
    setBusy(true);
    setActionErrorKey(null);
    setPartial(null);
    const outcome = retryApplied
      ? await retryMoaGlobalDefault(client, retryApplied)
      : await setSessionMoaGroup(client, sessionId, targetGroupId, true);
    if (sessionRef.current !== sessionId) return;
    setBusy(false);
    if (outcome.ok) {
      setOverrideId(outcome.groupId);
      const name = labelForGroupId(outcome.groupId ?? targetGroupId);
      showToast(t("session.moa.globalDefaultSet", { name }), { variant: "success" });
      await refreshConfig(sessionId, outcome.groupId);
      return;
    }
    if (outcome.partial) {
      const applied = outcome.applied ?? { sessionId, groupId: targetGroupId };
      setOverrideId(applied.groupId);
      setActionErrorKey(outcome.errorKey);
      setPartial(applied);
      await refreshConfig(sessionId, applied.groupId);
      return;
    }
    setActionErrorKey(outcome.errorKey);
    if (outcome.refresh) {
      setOverrideId(null);
      await refreshConfig(sessionId, null);
    }
  };

  // Compact mode has no inline error slot, so failures surface as toasts.
  useEffect(() => {
    if (!compact || !loadErrorKey) return;
    showToast(t(loadErrorKey), { variant: "error" });
  }, [compact, loadErrorKey, showToast, t]);

  useEffect(() => {
    if (!compact || !actionErrorKey) return;
    showToast(t(actionErrorKey), { variant: "error" });
  }, [compact, actionErrorKey, showToast, t]);

  if (!sessionId) return null;

  const resolutionOptions = resolution?.options ?? [];
  // The composer toolbar has no room for the "no model group" hint: stay out
  // of the toolbar until there is a configured group to pick.
  if (
    compact &&
    (!resolution ||
      (resolutionOptions.length === 0 &&
        !resolution.defaultGroupId &&
        !resolution.overrideId))
  ) {
    return null;
  }

  const selectOptions: Array<{ id: string; label: string; disabled: boolean }> = resolution
    ? [
        {
          id: FOLLOW_DEFAULT_ID,
          label: resolution.defaultGroupLabel
            ? `${t("session.moa.followDefault")} · ${t("session.moa.followDefaultHint", {
                name: resolution.defaultGroupLabel,
              })}`
            : t("session.moa.followDefault"),
          disabled: false,
        },
        ...resolution.options,
      ]
    : [];

  const currentValue = resolution?.overrideId ?? FOLLOW_DEFAULT_ID;
  const currentOption = selectOptions.find((option) => option.id === currentValue);
  const fullTriggerLabel = loading && !resolution
    ? t("session.moa.loading")
    : (currentOption?.label ?? t("session.moa.followDefault"));
  // The compact chip shows only the short group name; the full
  // "follows default <name>" phrasing stays in the menu and accessible name.
  const triggerLabel = compact
    ? resolution?.overrideId
      ? labelForGroupId(resolution.overrideId) || t("session.moa.followDefault")
      : t("session.moa.followDefault")
    : fullTriggerLabel;
  const notices = resolution?.notices ?? [];
  const overrideTarget = resolution?.overrideId ?? null;
  const canPromote = overrideTarget !== null && overrideTarget !== resolution?.defaultGroupId;
  const showPartialRetry = partial !== null && actionErrorKey === "moa.errors.PARTIAL_FAILURE";

  const moveActive = (from: string, delta: number) => {
    const selectable = selectOptions.filter((option) => !option.disabled);
    if (selectable.length === 0) return;
    const index = selectable.findIndex((option) => option.id === from);
    const next =
      index === -1
        ? delta > 0
          ? 0
          : selectable.length - 1
        : (index + delta + selectable.length) % selectable.length;
    const target = selectable[next];
    if (!target) return;
    setActiveId(target.id);
    optionRefs.current.get(target.id)?.focus();
  };

  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    moveActive(activeId, event.key === "ArrowDown" ? 1 : -1);
  };

  return (
    <div
      className={`moa-group-picker${compact ? " is-compact" : ""} flex flex-wrap items-center gap-1`}
      role="group"
      aria-label={t("session.moa.pickerLabel")}
      aria-busy={loading || busy}
    >
      {loadErrorKey && !config && !loading ? (
        compact ? null : (
          <>
            <span className="settings-row-detail" role="alert">
              {t(loadErrorKey)}
            </span>
            <Button size="sm" variant="secondary" onClick={() => setReloadToken((value) => value + 1)}>
              {t("errors.action.retry")}
            </Button>
          </>
        )
      ) : (
        <>
          <AnchoredMenu
            open={open}
            onClose={() => setOpen(false)}
            menuClassName="settings-menu-select-menu moa-group-picker-menu"
            label={t("session.moa.pickerLabel")}
            align="end"
            side="top"
            onMenuKeyDown={onMenuKeyDown}
            trigger={(ref) => (
              <TooltipButton
                ref={ref}
                type="button"
                className={`icon-btn composer-model-thinking-chip moa-group-picker-trigger${open ? " active" : ""}`}
                tooltip={t("session.moa.pickerDesc")}
                ariaLabel={`${t("session.moa.pickerLabel")}: ${fullTriggerLabel}`}
                aria-haspopup="listbox"
                aria-expanded={open}
                disabled={disabled || busy || (loading && !resolution)}
                onClick={() => {
                  setActiveId(currentValue);
                  setOpen((current) => !current);
                }}
              >
                <span className="composer-model-thinking-icon" aria-hidden="true">
                  <IconWorkflow size={14} />
                </span>
                <span className="composer-model-thinking-model">{triggerLabel}</span>
                <IconChevronDown size={12} aria-hidden="true" />
              </TooltipButton>
            )}
          >
            <div className="settings-menu-select-results">
              <ul className="settings-menu-select-list">
                {selectOptions.map((option) => {
                  const isCurrent = option.id === currentValue;
                  return (
                    <li key={option.id === FOLLOW_DEFAULT_ID ? "__follow_default" : option.id}>
                      <button
                        ref={(node) => {
                          if (node) optionRefs.current.set(option.id, node);
                          else optionRefs.current.delete(option.id);
                        }}
                        type="button"
                        role="option"
                        tabIndex={-1}
                        aria-selected={isCurrent}
                        disabled={option.disabled}
                        className={`settings-menu-select-option${isCurrent ? " is-current" : ""}${option.id === activeId ? " is-active" : ""}`}
                        onMouseEnter={() => setActiveId(option.id)}
                        onFocus={() => setActiveId(option.id)}
                        onClick={() => void choose(option.id)}
                      >
                        <span className="settings-menu-select-option-label">{option.label}</span>
                        {isCurrent ? (
                          <IconCheck
                            size={14}
                            className="settings-menu-select-check"
                            aria-hidden="true"
                          />
                        ) : null}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          </AnchoredMenu>
          {!compact && canPromote && overrideTarget ? (
            <Button
              size="sm"
              variant="secondary"
              className="moa-group-picker-promote"
              disabled={disabled || busy}
              onClick={() => void promoteToGlobalDefault(overrideTarget)}
            >
              {t("session.moa.setAsGlobalDefault")}
            </Button>
          ) : null}
        </>
      )}

      {!compact
        ? notices.map((key) => (
            <span key={key} className="settings-row-detail moa-group-picker-notice" role="status">
              {t(key)}
            </span>
          ))
        : null}

      {!compact && actionErrorKey ? (
        <span className="settings-row-detail moa-group-picker-error" role="alert">
          {t(actionErrorKey)}
        </span>
      ) : null}

      {!compact && showPartialRetry && partial ? (
        <Button
          size="sm"
          variant="secondary"
          className="moa-group-picker-retry"
          disabled={busy}
          onClick={() => void promoteToGlobalDefault(partial.groupId ?? "", partial)}
        >
          {t("errors.action.retry")}
        </Button>
      ) : null}
    </div>
  );
}
