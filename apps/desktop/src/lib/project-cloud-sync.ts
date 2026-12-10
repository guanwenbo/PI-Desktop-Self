import { api } from "./api";
import type { CloudSyncFailure, CloudSyncResult } from "./project-cloud-sync-rules";
import { failureFor, reportedCount, scopesOf } from "./project-cloud-sync-rules";

export type { CloudSyncFailure, CloudSyncResult } from "./project-cloud-sync-rules";

/**
 * Push or pull one project from the place the project lives: the sidebar menu.
 *
 * The settings panel can show a change list and ask for a decision per conflict;
 * a menu entry cannot. So this does the one thing a menu entry can honestly do —
 * publish or fetch the project as it stands — and refuses, with a reason, the
 * moment a decision would be needed instead of picking a winner.
 */

function failure(cause: unknown): CloudSyncResult {
  const message = cause instanceof Error ? cause.message : String(cause);
  const reason: CloudSyncFailure = failureFor(message) ?? "error";
  return { ok: false, reason, message };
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
      const outcome = await api.syncWorkspaceRun({
        projectId,
        scope,
        direction,
        resolutions: [],
      });
      pushed += reportedCount(outcome, "pushed");
      pulled += reportedCount(outcome, "pulled");
    }
    return { ok: true, pushed, pulled };
  } catch (cause) {
    return failure(cause);
  }
}