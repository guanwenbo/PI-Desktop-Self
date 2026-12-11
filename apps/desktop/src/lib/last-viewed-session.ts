/**
 * The session the user was last looking at, so a relaunch opens it instead of
 * an empty draft.
 *
 * Renderer-local: it is a view preference, not host state, and losing it must
 * cost nothing. The stored id is validated on read because a relaunch can
 * outlive the session it names — the caller decides whether it still exists.
 */

const KEY = "pi-desktop:lastViewedSession";
/** Session ids are uuids or `remote:`/`native-pi:` prefixes; anything longer is not one. */
const MAX_ID_LENGTH = 200;

function storage(): Storage | null {
  try {
    return typeof globalThis !== "undefined" && "localStorage" in globalThis
      ? (globalThis.localStorage as Storage)
      : null;
  } catch {
    // A blocked store is not an error worth surfacing: the next launch simply
    // opens the empty draft it opened before this existed.
    return null;
  }
}

export function rememberLastViewedSession(sessionId: string): void {
  if (!sessionId || sessionId.length > MAX_ID_LENGTH) return;
  try {
    storage()?.setItem(KEY, sessionId);
  } catch {
    // Quota or a refused write leaves the previous value in place.
  }
}

export function readLastViewedSession(): string | null {
  try {
    const value = storage()?.getItem(KEY);
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    return trimmed && trimmed.length <= MAX_ID_LENGTH ? trimmed : null;
  } catch {
    return null;
  }
}

/** Drop the record when its session is deleted, so a relaunch does not chase it. */
export function forgetLastViewedSession(sessionId: string): void {
  try {
    if (storage()?.getItem(KEY) === sessionId) storage()?.removeItem(KEY);
  } catch {
    // Best effort: an unreadable record is already ignored on read.
  }
}