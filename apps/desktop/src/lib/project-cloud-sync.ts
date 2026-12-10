import { api } from "./api";

/**
 * Push or pull one project from the place the project lives: the sidebar menu.
 *
 * The settings panel can show a change list and ask for a decision per conflict;
 * a menu entry cannot. So this does the one thing a menu entry can honestly do —
 * publish or fetch the project as it stands — and refuses, with a reason, the
 * moment a decision would be needed instead of picking a winner.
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

function scopesOf(value: unknown): string[] {
  return asArray(asRecord(value).roots)
    .map((entry) => asRecord(entry))
    .filter((root) => root.enabled !== false)
    .map((root) => String(root.relScope ?? ""));
}

function failure(cause: unknown): CloudSyncResult {
  const message = cause instanceof Error ? cause.message : String(cause);
  if (message.includes("CONFIG_SYNC_LOCKED")) return { ok: false, reason: "locked", message };
  if (message.includes("CONFIG_SYNC_INVALID")) {
    return { ok: false, reason: "notConfigured", message };
  }
  if (message.includes("SYNC_WORKSPACE_CONFLICT")) {
    return { ok: false, reason: "conflict", message };
  }
  return { ok: false, reason: "error", message };
}

async function projectIdFor(path: string): Promise<number | null> {
  const projects = (await api.listProjects()).projects;
  const match = projects.find((project) => project.path === path);
  return match ? match.id : null;
}

export async function syncProjectCloud(
  projectPath: string,
  direction: "push" | "pull",
): Promise<CloudSyncResult> {
  try {
    const projectId = await projectIdFor(projectPath);
    if (projectId === null) {
      return { ok: false, reason: "notFound", message: projectPath };
    }
    let scopes = scopesOf(await api.syncWorkspaceRootsGet(projectId));
    if (scopes.length === 0) {
      // Nobody ticked this project in yet. The menu entry is an explicit request,
      // so it opts the whole project in rather than doing nothing.
      await api.syncWorkspaceRootsSet({ projectId, scope: "", enabled: true });
      scopes = [""];
    }
    let pushed = 0;
    let pulled = 0;
    for (const scope of scopes) {
      const outcome = asRecord(
        await api.syncWorkspaceRun({ projectId, scope, direction, resolutions: [] }),
      );
      pushed += asArray(outcome.pushed).length;
      pulled += asArray(outcome.pulled).length;
    }
    return { ok: true, pushed, pulled };
  } catch (cause) {
    return failure(cause);
  }
}