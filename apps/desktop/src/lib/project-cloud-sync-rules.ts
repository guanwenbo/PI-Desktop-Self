/**
 * The parts of the sidebar cloud-sync action that are worth testing: what a
 * message means, which scopes a project opted into, and how many files a run
 * reported. Kept free of imports so it can be exercised directly by the node
 * test runner, while the desktop menu keeps doing the talking to the host.
 */

export type CloudSyncFailure = "locked" | "notConfigured" | "conflict" | "notFound" | "error";

export type CloudSyncResult =
  | { ok: true; pushed: number; pulled: number }
  | { ok: false; reason: CloudSyncFailure; message: string };

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** The scopes of a roots payload, skipping the ones the user unticked. */
export function scopesOf(value: unknown): string[] {
  return asArray(asRecord(value).roots)
    .map((entry) => asRecord(entry))
    .filter((root) => root.enabled !== false)
    .map((root) => String(root.relScope ?? ""));
}

/**
 * Which failure a host message represents, or `null` when the menu should show
 * the message itself. A conflict is deliberately its own reason: the menu must
 * send the user to the panel rather than pick a winner.
 */
export function failureFor(message: string): CloudSyncFailure | null {
  if (message.includes("CONFIG_SYNC_LOCKED")) return "locked";
  if (message.includes("CONFIG_SYNC_INVALID")) return "notConfigured";
  if (message.includes("SYNC_WORKSPACE_CONFLICT")) return "conflict";
  return null;
}

/** How many files a run reported for one direction. */
export function reportedCount(outcome: unknown, key: "pushed" | "pulled"): number {
  return asArray(asRecord(outcome)[key]).length;
}