import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../../lib/api";
import { Badge, Button } from "../ui";
import { SettingsCard, SettingsRow } from "../../features/settings/primitives";

/**
 * Workspace file sync and conversation snapshots.
 *
 * Both features publish into the vault configuration sync already unlocked, so
 * this panel never asks for a second credential: when the vault is locked the
 * host answers `CONFIG_SYNC_LOCKED` and the panel says what to do instead.
 *
 * File sync is deliberately two buttons, not a background process. A push or a
 * pull only runs after the user has seen the change list, and any conflicting
 * path needs an explicit decision first — the same shape as resolving a git
 * merge, and the reason nothing here can silently pick a winner.
 */

type RootRecord = { id: string; relScope: string; enabled: boolean };
type ChangeRecord = {
  kind: string;
  direction: "push" | "pull" | "conflict" | string;
  relPath: string;
  localSize?: number | null;
  remoteSize?: number | null;
};
type SkippedRecord = { relPath: string; reason: string };
type RootChanges = {
  root: RootRecord;
  projectPath?: string;
  error?: string;
  report?: {
    changes: ChangeRecord[];
    pushCount: number;
    pullCount: number;
    conflictCount: number;
  };
  blocked?: boolean;
  skipped?: SkippedRecord[];
};
type RemoteSnapshot = {
  sessionId: string;
  title: string;
  messageCount: number;
  deviceId: string;
  imported: boolean;
};
type Resolution = { action: "useLocal" | "useRemote" | "keepBoth" };

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function hostMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text;
}

function toRoot(value: unknown): RootRecord {
  const record = asRecord(value);
  return {
    id: String(record.id ?? ""),
    relScope: String(record.relScope ?? ""),
    enabled: Boolean(record.enabled),
  };
}

function toRootChanges(value: unknown): RootChanges {
  const record = asRecord(value);
  const report = asRecord(record.report);
  return {
    root: toRoot(record.root),
    projectPath: typeof record.projectPath === "string" ? record.projectPath : undefined,
    error: typeof record.error === "string" ? record.error : undefined,
    report: {
      changes: asArray(report.changes).map((entry) => {
        const change = asRecord(entry);
        return {
          kind: String(change.kind ?? ""),
          direction: String(change.direction ?? ""),
          relPath: String(change.relPath ?? ""),
          localSize: typeof change.localSize === "number" ? change.localSize : null,
          remoteSize: typeof change.remoteSize === "number" ? change.remoteSize : null,
        };
      }),
      pushCount: Number(report.pushCount ?? 0),
      pullCount: Number(report.pullCount ?? 0),
      conflictCount: Number(report.conflictCount ?? 0),
    },
    blocked: Boolean(record.blocked),
    skipped: asArray(record.skipped).map((entry) => {
      const skipped = asRecord(entry);
      return {
        relPath: String(skipped.relPath ?? ""),
        reason: String(skipped.reason ?? ""),
      };
    }),
  };
}

function toSnapshots(value: unknown): RemoteSnapshot[] {
  return asArray(asRecord(value).sessions).map((entry) => {
    const snapshot = asRecord(entry);
    return {
      sessionId: String(snapshot.sessionId ?? ""),
      title: String(snapshot.title ?? ""),
      messageCount: Number(snapshot.messageCount ?? 0),
      deviceId: String(snapshot.deviceId ?? ""),
      imported: Boolean(snapshot.imported),
    };
  });
}

export function SyncFileTransferPanel() {
  const { t } = useTranslation();
  const [projectId, setProjectId] = useState<number | null>(null);
  const [projects, setProjects] = useState<Array<{ id: number; name: string; path: string }>>([]);
  const [roots, setRoots] = useState<RootChanges[]>([]);
  const [snapshots, setSnapshots] = useState<RemoteSnapshot[]>([]);
  const [decisions, setDecisions] = useState<Record<string, Resolution>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadProjects = useCallback(async () => {
    try {
      const result = await api.listProjects();
      const list = result.projects.map((project) => ({
        id: project.id,
        name: project.name || project.path,
        path: project.path,
      }));
      setProjects(list);
      setProjectId((current) => current ?? list[0]?.id ?? null);
    } catch (cause) {
      setError(hostMessage(cause));
    }
  }, []);

  const loadRoots = useCallback(async (id: number) => {
    const raw = await api.syncWorkspaceRootsGet(id);
    const known = asArray(asRecord(raw).roots).map(toRoot);
    const registered = new Set(known.map((root) => root.relScope));
    const changes = asArray(asRecord(await api.syncWorkspaceChanges(id)).roots).map(toRootChanges);
    // A registered root missing from the change list still needs a row.
    const missing = known.filter((root) => !changes.some((entry) => entry.root.id === root.id));
    setRoots([
      ...changes,
      ...missing.map((root) => ({ root, report: undefined, skipped: [] })),
    ]);
    void registered;
  }, []);

  const loadSnapshots = useCallback(async () => {
    try {
      setSnapshots(toSnapshots(await api.syncSessionsList()));
    } catch (cause) {
      setError(hostMessage(cause));
    }
  }, []);

  useEffect(() => {
    void loadProjects();
  }, [loadProjects]);

  useEffect(() => {
    if (projectId === null) return;
    setDecisions({});
    setError(null);
    void loadRoots(projectId).catch((cause) => setError(hostMessage(cause)));
    void loadSnapshots();
  }, [projectId, loadRoots, loadSnapshots]);

  const conflicts = useMemo(() => {
    const rows: Array<{ rootId: string; scope: string; change: ChangeRecord }> = [];
    for (const entry of roots) {
      for (const change of entry.report?.changes ?? []) {
        if (change.direction === "conflict") {
          rows.push({ rootId: entry.root.id, scope: entry.root.relScope, change });
        }
      }
    }
    return rows;
  }, [roots]);

  const unresolved = conflicts.filter((row) => !decisions[row.change.relPath]);

  const decide = (relPath: string, action: Resolution["action"]) => {
    setDecisions((current) => ({ ...current, [relPath]: { action } }));
  };

  const refresh = async () => {
    if (projectId === null) return;
    await loadRoots(projectId);
    await loadSnapshots();
  };

  const runDirection = async (direction: "push" | "pull") => {
    if (projectId === null) return;
    setBusy(direction);
    setError(null);
    setNotice(null);
    try {
      const scopes = Array.from(new Set(roots.map((entry) => entry.root.relScope)));
      const summary: string[] = [];
      for (const scope of scopes) {
        const resolutions = conflicts
          .filter((row) => row.scope === scope && decisions[row.change.relPath])
          .map((row) => ({
            relPath: row.change.relPath,
            action: decisions[row.change.relPath].action,
          }));
        const outcome = asRecord(
          await api.syncWorkspaceRun({ projectId, scope, direction, resolutions }),
        );
        const pushed = asArray(outcome.pushed).length;
        const pulled = asArray(outcome.pulled).length;
        const parked = asArray(outcome.removedLocal).length;
        summary.push(
          `+${pushed} / -${pulled}${parked ? ` / ${parked} parked` : ""}`.trim(),
        );
      }
      setNotice(summary.join(" · "));
      setDecisions({});
      await refresh();
    } catch (cause) {
      setError(hostMessage(cause));
    } finally {
      setBusy(null);
    }
  };

  const addProjectRoot = async () => {
    if (projectId === null) return;
    setBusy("root");
    try {
      await api.syncWorkspaceRootsSet({ projectId, scope: "", enabled: true });
      await refresh();
    } catch (cause) {
      setError(hostMessage(cause));
    } finally {
      setBusy(null);
    }
  };

  /**
   * Pick a folder in the file system and register its project-relative scope.
   * A folder outside the project has no portable relative name, so it is
   * refused instead of silently syncing by absolute path.
   */
  const pickFolder = async () => {
    if (projectId === null) return;
    const project = projects.find((entry) => entry.id === projectId);
    if (!project) return;
    setBusy("pick");
    setError(null);
    try {
      const picked = await api.pickProjectFolders();
      const folder = picked.folders?.[0];
      if (!folder) return;
      const normalized = folder.replace(/\\/g, "/").replace(/\/+$/, "");
      const root = project.path.replace(/\\/g, "/").replace(/\/+$/, "");
      if (normalized === root) {
        await api.syncWorkspaceRootsSet({ projectId, scope: "", enabled: true });
      } else if (normalized.startsWith(`${root}/`)) {
        await api.syncWorkspaceRootsSet({
          projectId,
          scope: normalized.slice(root.length + 1),
          enabled: true,
        });
      } else {
        setError(t("settings.configSync.fileSyncOutsideProject"));
        return;
      }
      await refresh();
    } catch (cause) {
      setError(hostMessage(cause));
    } finally {
      setBusy(null);
    }
  };

  const toggleRoot = async (scope: string, enabled: boolean) => {
    if (projectId === null) return;
    setBusy(scope);
    try {
      await api.syncWorkspaceRootsSet({ projectId, scope, enabled });
      await refresh();
    } catch (cause) {
      setError(hostMessage(cause));
    } finally {
      setBusy(null);
    }
  };

  const publishSnapshots = async () => {
    setBusy("snapshots");
    setError(null);
    try {
      const outcome = asRecord(await api.syncSessionsPublish());
      setNotice(
        `${t("settings.configSync.fileSyncPublished")}: ${asArray(outcome.published).length}`,
      );
      await loadSnapshots();
    } catch (cause) {
      setError(hostMessage(cause));
    } finally {
      setBusy(null);
    }
  };

  const importSnapshot = async (sessionId: string) => {
    setBusy(sessionId);
    setError(null);
    try {
      await api.syncSessionsImport(sessionId);
      setNotice(t("settings.configSync.fileSyncSnapshotImported"));
      await loadSnapshots();
    } catch (cause) {
      setError(hostMessage(cause));
    } finally {
      setBusy(null);
    }
  };

  const skipLabel = (reason: string) => {
    switch (reason) {
      case "tooLarge":
        return t("settings.configSync.fileSyncSkipTooLarge");
      case "symlink":
        return t("settings.configSync.fileSyncSkipSymlink");
      case "denied":
        return t("settings.configSync.fileSyncSkipDenied");
      case "unsupportedPath":
        return t("settings.configSync.fileSyncSkipUnsupported");
      default:
        return t("settings.configSync.fileSyncSkipUnreadable");
    }
  };

  const locked = error?.includes("CONFIG_SYNC_LOCKED") ?? false;

  return (
    <SettingsCard
      title={t("settings.configSync.fileSyncTitle")}
      description={t("settings.configSync.fileSyncHint")}
    >
      {projects.length > 1 ? (
        <SettingsRow title={t("settings.configSync.fileSyncProject")}>
          <div className="settings-config-sync-categories">
            {projects.map((project) => (
              <Button
                key={project.id}
                variant={project.id === projectId ? "primary" : "secondary"}
                onClick={() => setProjectId(project.id)}
              >
                {project.name}
              </Button>
            ))}
          </div>
        </SettingsRow>
      ) : null}

      {locked ? (
        <SettingsRow title={t("settings.configSync.fileSyncLocked")}>{null}</SettingsRow>
      ) : (
        <>
          <SettingsRow title={t("settings.configSync.fileSyncRoots")}>
            <div className="settings-config-sync-categories">
              <Button variant="secondary" onClick={() => void pickFolder()} disabled={busy !== null}>
                {t("settings.configSync.fileSyncPickFolder")}
              </Button>
              <Button variant="secondary" onClick={() => void addProjectRoot()} disabled={busy !== null}>
                {t("settings.configSync.fileSyncAddRoot")}
              </Button>
            </div>
          </SettingsRow>

          {roots.map((entry) => (
            <SettingsRow
              key={entry.root.id}
              title={entry.root.relScope || t("settings.configSync.fileSyncRootProject")}
            >
              <div className="settings-config-sync-categories">
                <Badge tone={entry.error ? "error" : "neutral"}>
                  {entry.error
                    ? t("settings.configSync.fileSyncError")
                    : `↑${entry.report?.pushCount ?? 0} ↓${entry.report?.pullCount ?? 0} !${entry.report?.conflictCount ?? 0}`}
                </Badge>
                <Button
                  variant="secondary"
                  onClick={() => void toggleRoot(entry.root.relScope, !entry.root.enabled)}
                  disabled={busy !== null}
                >
                  {entry.root.enabled ? t("settings.configSync.fileSyncDisable") : t("settings.configSync.fileSyncEnable")}
                </Button>
              </div>
            </SettingsRow>
          ))}

          {conflicts.length > 0 ? (
            <SettingsRow title={t("settings.configSync.fileSyncConflicts")}>
              <div className="settings-config-sync-categories">
                {conflicts.map((row) => (
                  <div key={`${row.rootId}:${row.change.relPath}`}>
                    <span>{row.change.relPath}</span>
                    <Button variant="secondary" onClick={() => decide(row.change.relPath, "useLocal")}>
                      {t("settings.configSync.fileSyncUseLocal")}
                    </Button>
                    <Button variant="secondary" onClick={() => decide(row.change.relPath, "useRemote")}>
                      {t("settings.configSync.fileSyncUseRemote")}
                    </Button>
                    <Button variant="secondary" onClick={() => decide(row.change.relPath, "keepBoth")}>
                      {t("settings.configSync.fileSyncKeepBoth")}
                    </Button>
                    <Badge tone={decisions[row.change.relPath] ? "success" : "warning"}>
                      {decisions[row.change.relPath]?.action ?? "?"}
                    </Badge>
                  </div>
                ))}
              </div>
            </SettingsRow>
          ) : null}

          <SettingsRow
            title={
              unresolved.length > 0
                ? t("settings.configSync.fileSyncConflictsPending")
                : t("settings.configSync.fileSyncReady")
            }
          >
            <div className="settings-config-sync-categories">
              <Button
                variant="primary"
                onClick={() => void runDirection("push")}
                disabled={busy !== null || unresolved.length > 0}
              >
                {busy === "push" ? t("settings.configSync.fileSyncRunning") : t("settings.configSync.fileSyncPush")}
              </Button>
              <Button
                variant="secondary"
                onClick={() => void runDirection("pull")}
                disabled={busy !== null || unresolved.length > 0}
              >
                {busy === "pull" ? t("settings.configSync.fileSyncRunning") : t("settings.configSync.fileSyncPull")}
              </Button>
            </div>
          </SettingsRow>

          {roots.some((entry) => (entry.skipped ?? []).length > 0) ? (
            <SettingsRow title={t("settings.configSync.fileSyncSkipped")}>
              <div className="settings-config-sync-history-list">
                {roots.flatMap((entry) =>
                  (entry.skipped ?? []).map((skipped) => (
                    <div key={`${entry.root.id}:${skipped.relPath}`}>
                      {skipped.relPath} — {skipLabel(skipped.reason)}
                    </div>
                  )),
                )}
              </div>
            </SettingsRow>
          ) : null}

          <SettingsRow title={t("settings.configSync.fileSyncSnapshots")}>
            <div className="settings-config-sync-categories">
              <Button variant="secondary" onClick={() => void publishSnapshots()} disabled={busy !== null}>
                {t("settings.configSync.fileSyncPublishSnapshots")}
              </Button>
              <Button variant="secondary" onClick={() => void loadSnapshots()} disabled={busy !== null}>
                {t("settings.configSync.fileSyncRefresh")}
              </Button>
            </div>
          </SettingsRow>

          {snapshots.length === 0 ? (
            <SettingsRow title={t("settings.configSync.fileSyncSnapshotEmpty")}>{null}</SettingsRow>
          ) : (
            snapshots.map((snapshot) => (
              <SettingsRow
                key={snapshot.sessionId}
                title={`${snapshot.title} · ${snapshot.messageCount}`}
              >
                <div className="settings-config-sync-categories">
                  <Badge tone={snapshot.imported ? "success" : "neutral"}>
                    {snapshot.imported ? t("settings.configSync.fileSyncSnapshotImported") : snapshot.deviceId.slice(0, 8)}
                  </Badge>
                  <Button
                    variant="secondary"
                    onClick={() => void importSnapshot(snapshot.sessionId)}
                    disabled={busy !== null}
                  >
                    {t("settings.configSync.fileSyncSnapshotImport")}
                  </Button>
                </div>
              </SettingsRow>
            ))
          )}
        </>
      )}

      {notice ? <SettingsRow title={notice}>{null}</SettingsRow> : null}
      {error ? (
        <SettingsRow title={t("settings.configSync.fileSyncError")}>
          <span>{error}</span>
        </SettingsRow>
      ) : null}
    </SettingsCard>
  );
}