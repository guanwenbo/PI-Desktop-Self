import { useRef, useState } from "react";

/**
 * Ids from a delete request that are not already being deleted, and that the
 * caller therefore owns. Claiming here rather than in the loop keeps a second
 * request for the same row from starting a duplicate delete.
 */
export function claimSessionDeletes(
  inFlight: Set<string>,
  ids: readonly string[],
): string[] {
  const queued = ids.filter((id) => !inFlight.has(id));
  for (const id of queued) inFlight.add(id);
  return queued;
}

/**
 * Delete the claimed ids one at a time, releasing each claim when the attempt
 * settles. Returns the ids that were deleted; a failure is reported and skipped
 * when a reporter is given, and rethrown otherwise.
 */
export async function runSessionDeletes(
  queued: readonly string[],
  inFlight: Set<string>,
  deleteSession: (id: string) => Promise<void>,
  reportError?: (error: unknown) => void,
): Promise<string[]> {
  const deleted: string[] = [];
  try {
    for (const id of queued) {
      try {
        await deleteSession(id);
        deleted.push(id);
      } catch (error) {
        if (!reportError) throw error;
        reportError(error);
      }
    }
    return deleted;
  } finally {
    for (const id of queued) inFlight.delete(id);
  }
}

export function useSessionDeleteProgress(deleteSession: (id: string) => Promise<void>) {
  const inFlight = useRef(new Set<string>());
  const [deletingSessionIds, setDeletingSessionIds] = useState<ReadonlySet<string>>(new Set());

  const deleteWithProgress = async (ids: readonly string[], reportError?: (error: unknown) => void) => {
    const queued = claimSessionDeletes(inFlight.current, ids);
    if (!queued.length) return [];
    setDeletingSessionIds(new Set(inFlight.current));
    try {
      return await runSessionDeletes(queued, inFlight.current, deleteSession, reportError);
    } finally {
      setDeletingSessionIds(new Set(inFlight.current));
    }
  };

  return { deletingSessionIds, deleteWithProgress };
}