import { useCallback, useEffect, useState } from "react";
import type { SessionResumeState } from "@pi-desktop/shared";
import { api } from "../lib/api";

const IDLE: SessionResumeState = {
  runId: "",
  phase: "idle",
  unsettled: false,
  overSelectionLimit: false,
  sessions: [],
};

/**
 * The launch's restart-resume offer, as the card shows it.
 *
 * The decision belongs to Electron main — it is made once per launch and must
 * outlive a renderer reload — so this hook owns no state of its own beyond the
 * copy on screen: it reads once on mount (a window that opens late still sees
 * the offer) and then follows the pushed updates.
 */
export function useSessionResume() {
  const [state, setState] = useState<SessionResumeState>(IDLE);

  useEffect(() => {
    let alive = true;
    const apply = (next: SessionResumeState) => {
      if (alive) setState(next);
    };
    void api
      .sessionResume()
      .then(apply)
      // A card that cannot be read is not worth failing the shell over; the
      // push below still delivers every later change.
      .catch(() => undefined);
    const off = api.onSessionResumeChanged(apply);
    return () => {
      alive = false;
      off();
    };
  }, []);

  const resume = useCallback(async (sessionIds: string[]) => {
    setState(await api.resumeSessions(sessionIds));
  }, []);

  const dismiss = useCallback(async () => {
    setState(await api.dismissSessionResume());
  }, []);

  return { state, resume, dismiss };
}