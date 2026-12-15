import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { SessionResumeOutcome, SessionResumeRow } from "@pi-desktop/shared";
import { portalOverlay, OverlayBackdrop } from "./ui";
import { useSessionResume } from "../hooks/use-session-resume";

const OUTCOME_LABEL: Record<SessionResumeOutcome, string> = {
  resumed: "outcomeResumed",
  failed: "outcomeFailed",
  dismissed: "outcomeDismissed",
  skipped: "outcomeSkipped",
};

/**
 * The recovery card for a restart that interrupted work.
 *
 * One surface, three phases: the offer waits for a decision, the same list
 * becomes progress while the turns start, and it stays as the report of what
 * happened. All rows start selected — the user's own sessions, their own
 * unfinished work — and the list is capped by main's `selectionLimit`, above
 * which the choice collapses to all or nothing instead of hiding rows.
 */
export function SessionResumeCard() {
  const { t } = useTranslation();
  const { state, resume, dismiss } = useSessionResume();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);

  // Every new offer starts fully selected; a dismissed or finished one is
  // replaced by the next state, so holding the old selection would be wrong.
  useEffect(() => {
    setSelected(
      state.phase === "pending"
        ? new Set(state.sessions.map((row) => row.sessionId))
        : new Set(),
    );
  }, [state.runId, state.phase]);

  if (state.phase === "idle") return null;

  const title =
    state.phase === "running"
      ? t("sessionResume.titleRunning")
      : state.phase === "done"
        ? t("sessionResume.titleDone")
        : t("sessionResume.titleAsk");
  const body =
    state.phase === "running"
      ? t("sessionResume.bodyRunning")
      : state.phase === "done"
        ? t("sessionResume.bodyDone")
        : state.unsettled
          ? t("sessionResume.bodyUnsettled")
          : t("sessionResume.bodyAsk");
  const label = (row: SessionResumeRow) =>
    row.title?.trim() ? row.title : t("chat.untitledTask");
  const allSelected =
    state.sessions.length > 0 &&
    state.sessions.every((row) => selected.has(row.sessionId));

  const toggle = (sessionId: string) => {
    setSelected((previous) => {
      const next = new Set(previous);
      if (next.has(sessionId)) next.delete(sessionId);
      else next.add(sessionId);
      return next;
    });
  };

  const act = async (work: Promise<void>) => {
    setBusy(true);
    try {
      await work;
    } finally {
      // The state that follows the call is what retires this card; a failure
      // only re-enables the buttons so the user can try again or close it.
      setBusy(false);
    }
  };

  return portalOverlay(
    <OverlayBackdrop
      className="overlay session-resume-overlay"
      role="presentation"
      aria-labelledby="session-resume-title"
      aria-describedby="session-resume-body"
      data-testid="session-resume-card"
      data-phase={state.phase}
    >
      <div
        className="dialog session-resume-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="session-resume-title"
        aria-describedby="session-resume-body"
      >
        <h2 id="session-resume-title" className="session-resume-title">
          {title}
        </h2>
        <p id="session-resume-body" className="session-resume-body">
          {body}
        </p>
        <ul className="session-resume-list" role="list">
          {state.sessions.map((row) => {
            const checkboxId = `session-resume-${row.sessionId}`;
            const showCheckbox = state.phase === "pending" && !state.overSelectionLimit;
            return (
              <li
                key={row.sessionId}
                className="session-resume-row"
                data-session-id={row.sessionId}
                data-outcome={row.outcome}
              >
                {showCheckbox ? (
                  <input
                    id={checkboxId}
                    type="checkbox"
                    checked={selected.has(row.sessionId)}
                    onChange={() => toggle(row.sessionId)}
                    aria-label={t("sessionResume.checkboxAria", { title: label(row) })}
                  />
                ) : null}
                <label className="session-resume-name" htmlFor={showCheckbox ? checkboxId : undefined}>
                  {label(row)}
                </label>
                {state.phase === "pending" ? null : row.outcome ? (
                  <span
                    className={`session-resume-outcome is-${row.outcome}`}
                    title={row.error ?? undefined}
                  >
                    {t(`sessionResume.${OUTCOME_LABEL[row.outcome]}`)}
                  </span>
                ) : (
                  <span className="session-resume-outcome is-pending" aria-hidden>
                    …
                  </span>
                )}
              </li>
            );
          })}
        </ul>
        <div className="session-resume-actions">
          {state.phase === "pending" ? (
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy || selected.size === 0}
              onClick={() => void act(resume([...selected]))}
            >
              {state.overSelectionLimit || allSelected
                ? t("sessionResume.resumeAll")
                : t("sessionResume.resumeSelected", { count: selected.size })}
            </button>
          ) : null}
          <button
            type="button"
            className="btn btn-secondary"
            disabled={busy || state.phase === "running"}
            onClick={() => void act(dismiss())}
          >
            {state.phase === "pending" ? t("sessionResume.notNow") : t("sessionResume.close")}
          </button>
        </div>
      </div>
    </OverlayBackdrop>,
  );
}