import { useCallback, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { WorkspaceRemoteRoot } from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { Badge, Button } from "../ui";
import { SettingsCard, SettingsRow } from "../../features/settings/primitives";

/**
 * Workspace file sync, conversation snapshots, and restoring a project this
 * machine does not have.
 *
 * Both features publish into the vault configuration sync already unlocked, so
 * this panel never asks for a second credential: when the vault is locked the
 * host answers `CONFIG_SYNC_LOCKED` and the panel says what to do instead.
 *
 * A project joins the scope only when the user ticks it, and the tick is the
 * whole contract: an unticked project is never read, never written and never
 * published. Push and pull stay explicit buttons over the ticked projects, and
 * any conflicting path needs a decision first — the same shape as resolving a
 * git merge, and the reason nothing here can silently pick a winner.
 *
 * The remote list is the other half of that: a project only exists on another
 * machine until it is restored here, and restoring is one action that binds a
 * local folder to the root the other machine already published.
 */

type Project = { id: number; name: string; path: string };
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
  error?: string;
  /** The vault was locked, so this listing has no cloud half. */
  offline?: boolean;
  report?: {
    changes: ChangeRecord[];
    pushCount: number;
    pullCount: number;
    conflictCount: number;
  };
  skipped?: SkippedRecord[];
};
type ProjectEntry = {
  project: Project;
  roots: RootRecord[];
  changes: RootChanges[];
  scanned: boolean;
};
type RemoteEntry = { root: WorkspaceRemoteRoot; projectId?: number };
type RemoteSnapshot = {
  sessionId: string;
  title: string;
  messageCount: number;
  deviceId: string;
  imported: boolean;
};
type Resolution = { action: "useLocal" | "useRemote" | "keepBoth" };
type Filter = "all" | "selected" | "changed" | "conflict";

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function hostMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
    error: typeof record.error === "string" ? record.error : undefined,
    offline: Boolean(record.offline),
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

function isSelected(entry: ProjectEntry): boolean {
  return entry.roots.some((root) => root.enabled);
}

function counted(entry: ProjectEntry) {
  let push = 0;
  let pull = 0;
  let conflict = 0;
  for (const changes of entry.changes) {
    push += changes.report?.pushCount ?? 0;
    pull += changes.report?.pullCount ?? 0;
    conflict += changes.report?.conflictCount ?? 0;
  }
  return { push, pull, conflict };
}

function enabledScopes(entry: ProjectEntry): string[] {
  return entry.roots.filter((root) => root.enabled).map((root) => root.relScope);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

export function SyncFileTransferPanel() {
  const { t } = useTranslation();
  const [entries, setEntries] = useState<ProjectEntry[]>([]);
  const [remote, setRemote] = useState<RemoteEntry[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [expanded, setExpanded] = useState<Record<number, boolean>>({});
  const [decisions, setDecisions] = useState<Record<string, Resolution>>({});
  const [snapshots, setSnapshots] = useState<RemoteSnapshot[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");

  const scanProject = useCallback(async (projectId: number) => {
    try {
      const raw = await api.syncWorkspaceChanges(projectId);
      const changes = asArray(asRecord(raw).roots).map(toRootChanges);
      setEntries((current) =>
        current.map((entry) =>
          entry.project.id === projectId ? { ...entry, changes, scanned: true } : entry,
        ),
      );
    } catch (cause) {
      setError(hostMessage(cause));
    }
  }, []);

  const load = useCallback(async () => {
    try {
      const result = await api.listProjects();
      const list: Project[] = result.projects.map((project) => ({
        id: project.id,
        name: project.name || project.path,
        path: project.path,
      }));
      const next = await Promise.all(
        list.map(async (project): Promise<ProjectEntry> => {
          try {
            const raw = await api.syncWorkspaceRootsGet(project.id);
            return {
              project,
              roots: asArray(asRecord(raw).roots).map(toRoot),
              changes: [],
              scanned: false,
            };
          } catch {
            return { project, roots: [], changes: [], scanned: false };
          }
        }),
      );
      setEntries(next);
      setLoaded(true);
      // Only ticked projects are read: an unticked one costs nothing.
      for (const entry of next.filter(isSelected)) void scanProject(entry.project.id);
    } catch (cause) {
      setError(hostMessage(cause));
      setLoaded(true);
    }
  }, [scanProject]);

  const loadRemote = useCallback(async () => {
    try {
      const roots = await api.syncWorkspaceRemoteList();
      setRemote(roots.map((entry) => ({ root: entry.root, projectId: entry.projectId })));
    } catch {
      // A vault that is locked or not configured has no index to read; the
      // project list still works, so this is not worth a banner.
      setRemote([]);
    }
  }, []);

  const loadSnapshots = useCallback(async () => {
    try {
      setSnapshots(toSnapshots(await api.syncSessionsList()));
    } catch (cause) {
      setError(hostMessage(cause));
    }
  }, []);

  useEffect(() => {
    void load();
    void loadRemote();
    void loadSnapshots();
  }, [load, loadRemote, loadSnapshots]);

  const conflicts = useMemo(() => {
    const rows: Array<{
      projectId: number;
      scope: string;
      change: ChangeRecord;
    }> = [];
    for (const entry of entries) {
      if (!isSelected(entry)) continue;
      for (const changes of entry.changes) {
        for (const change of changes.report?.changes ?? []) {
          if (change.direction === "conflict") {
            rows.push({ projectId: entry.project.id, scope: changes.root.relScope, change });
          }
        }
      }
    }
    return rows;
  }, [entries]);

  const unresolved = conflicts.filter(
    (row) => !decisions[`${row.projectId}:${row.change.relPath}`],
  );
  const selectedEntries = entries.filter(isSelected);

  const decide = (projectId: number, relPath: string, action: Resolution["action"]) => {
    setDecisions((current) => ({ ...current, [`${projectId}:${relPath}`]: { action } }));
  };

  const setSelected = async (entry: ProjectEntry, next: boolean) => {
    const projectId = entry.project.id;
    setBusy(`project:${projectId}`);
    setError(null);
    setNotice(null);
    try {
      if (next) {
        const scopes = entry.roots.length
          ? entry.roots.filter((root) => !root.enabled).map((root) => root.relScope)
          : [""];
        for (const scope of scopes) {
          await api.syncWorkspaceRootsSet({ projectId, scope, enabled: true });
        }
      } else {
        for (const scope of enabledScopes(entry)) {
          await api.syncWorkspaceRootsSet({ projectId, scope, enabled: false });
        }
      }
      const raw = await api.syncWorkspaceRootsGet(projectId);
      const roots = asArray(asRecord(raw).roots).map(toRoot);
      setEntries((current) =>
        current.map((item) => (item.project.id === projectId ? { ...item, roots } : item)),
      );
      if (next) await scanProject(projectId);
    } catch (cause) {
      setError(hostMessage(cause));
    } finally {
      setBusy(null);
    }
  };

  const runDirection = async (direction: "push" | "pull", only?: ProjectEntry) => {
    const targets = (only ? [only] : selectedEntries).filter(isSelected);
    if (!targets.length) return;
    setBusy(direction);
    setError(null);
    setNotice(null);
    try {
      const summary: string[] = [];
      for (const entry of targets) {
        for (const scope of enabledScopes(entry)) {
          const resolutions = conflicts
            .filter((row) => row.projectId === entry.project.id && row.scope === scope)
            .map((row) => ({
              relPath: row.change.relPath,
              action: decisions[`${row.projectId}:${row.change.relPath}`]?.action,
            }))
            .filter((row): row is { relPath: string; action: Resolution["action"] } =>
              Boolean(row.action),
            );
          const outcome = asRecord(
            await api.syncWorkspaceRun({
              projectId: entry.project.id,
              scope,
              direction,
              resolutions,
            }),
          );
          summary.push(
            `${entry.project.name}: +${asArray(outcome.pushed).length} / -${asArray(outcome.pulled).length}`,
          );
        }
      }
      setNotice(summary.join(" · "));
      setDecisions({});
      for (const entry of targets) await scanProject(entry.project.id);
      if (direction === "push") await loadRemote();
    } catch (cause) {
      setError(hostMessage(cause));
    } finally {
      setBusy(null);
    }
  };

  /** Bind a folder on this machine to a project the vault already holds. */
  const restore = async (entry: RemoteEntry) => {
    setBusy(`remote:${entry.root.remoteId}`);
    setError(null);
    setNotice(null);
    try {
      const picked = await api.pickProjectFolders();
      const folder = picked.folders?.[0];
      if (!folder) return;
      const adopted = await api.syncWorkspaceAdopt({
        path: folder,
        remoteId: entry.root.remoteId,
        scope: entry.root.scope,
      });
      await api.syncWorkspaceRun({
        projectId: adopted.projectId,
        scope: entry.root.scope,
        direction: "pull",
        resolutions: [],
      });
      setNotice(`${entry.root.displayName} · ${t("settings.configSync.fileSyncRemoteRestored")}`);
      await load();
      await loadRemote();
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

  const visible = entries.filter((entry) => {
    const totals = counted(entry);
    const changed = totals.push > 0 || totals.pull > 0 || totals.conflict > 0;
    if (query) {
      const haystack = `${entry.project.name} ${entry.project.path}`.toLowerCase();
      if (!haystack.includes(query.toLowerCase())) return false;
    }
    if (filter === "selected") return isSelected(entry);
    if (filter === "changed") return changed;
    if (filter === "conflict") return totals.conflict > 0;
    return true;
  });

  const changedCount = entries.filter((entry) => {
    const totals = counted(entry);
    return totals.push > 0 || totals.pull > 0 || totals.conflict > 0;
  }).length;
  const conflictProjects = entries.filter((entry) => counted(entry).conflict > 0).length;
  const totalFiles = selectedEntries.reduce(
    (sum, entry) =>
      sum + entry.changes.reduce((inner, item) => inner + (item.report?.changes.length ?? 0), 0),
    0,
  );

  const unclaimed = remote.filter((entry) => entry.projectId === undefined);
  const locked = error?.includes("CONFIG_SYNC_LOCKED") ?? false;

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

  const changeSize = (change: ChangeRecord) => {
    if (change.direction === "conflict") {
      return `${t("settings.configSync.fileSyncLocalSide")} ${formatBytes(change.localSize ?? 0)} · ${t("settings.configSync.fileSyncRemoteSide")} ${formatBytes(change.remoteSize ?? 0)}`;
    }
    const bytes = change.direction === "push" ? change.localSize : change.remoteSize;
    return typeof bytes === "number" ? formatBytes(bytes) : "";
  };

  const tagsFor = (entry: ProjectEntry) => {
    const totals = counted(entry);
    const tags: ReactNode[] = [];
    if (totals.push) {
      tags.push(
        <span className="settings-sync-tag is-push" key="push">
          ↑ {totals.push}
        </span>,
      );
    }
    if (totals.pull) {
      tags.push(
        <span className="settings-sync-tag is-pull" key="pull">
          ↓ {totals.pull}
        </span>,
      );
    }
    if (totals.conflict) {
      tags.push(
        <span className="settings-sync-tag is-conflict" key="conflict">
          ! {totals.conflict}
        </span>,
      );
    }
    if (!totals.push && !totals.pull && !totals.conflict) {
      tags.push(
        <span className="settings-sync-tag is-idle" key="idle">
          {t("settings.configSync.fileSyncNoChanges")}
        </span>,
      );
    }
    return tags;
  };

  return (
    <SettingsCard
      title={t("settings.configSync.fileSyncTitle")}
      description={t("settings.configSync.fileSyncHint")}
    >
      {locked ? (
        <SettingsRow title={t("settings.configSync.fileSyncLocked")}>{null}</SettingsRow>
      ) : (
        <>
          <div className="settings-sync-toolbar">
            <input
              className="settings-sync-search"
              type="search"
              value={query}
              placeholder={t("settings.configSync.fileSyncSearch")}
              aria-label={t("settings.configSync.fileSyncSearch")}
              onChange={(event) => setQuery(event.target.value)}
            />
            <div className="settings-sync-filters" role="group">
              {(
                [
                  ["all", entries.length],
                  ["selected", selectedEntries.length],
                  ["changed", changedCount],
                  ["conflict", conflictProjects],
                ] as Array<[Filter, number]>
              ).map(([value, count]) => (
                <button
                  key={value}
                  type="button"
                  className="settings-sync-filter"
                  aria-pressed={filter === value}
                  onClick={() => setFilter(value)}
                >
                  {t(`settings.configSync.fileSyncFilter${value[0].toUpperCase()}${value.slice(1)}`)}
                  <b>{count}</b>
                </button>
              ))}
            </div>
          </div>

          <div className="settings-sync-list">
            {!loaded ? (
              <div className="settings-sync-empty">{t("common.loading")}</div>
            ) : visible.length === 0 ? (
              <div className="settings-sync-empty">
                {t("settings.configSync.fileSyncNoProjects")}
              </div>
            ) : (
              visible.map((entry) => {
                const projectId = entry.project.id;
                const selected = isSelected(entry);
                const open = expanded[projectId] ?? false;
                const projectConflicts = entry.changes.flatMap((item) =>
                  (item.report?.changes ?? [])
                    .filter((change) => change.direction === "conflict")
                    .map((change) => ({ scope: item.root.relScope, change })),
                );
                const scopeLabel =
                  entry.roots.length === 0 ||
                  (entry.roots.length === 1 && entry.roots[0].relScope === "")
                    ? t("settings.configSync.fileSyncWholeProject")
                    : t("settings.configSync.fileSyncSubfolders", { count: entry.roots.length });
                return (
                  <div
                    key={projectId}
                    className={[
                      "settings-sync-row",
                      selected ? "is-selected" : "",
                      open ? "is-open" : "",
                    ]
                      .filter(Boolean)
                      .join(" ")}
                  >
                    <input
                      className="settings-sync-check"
                      type="checkbox"
                      checked={selected}
                      aria-label={`${t("settings.configSync.fileSyncProject")} ${entry.project.name}`}
                      disabled={busy !== null}
                      onChange={(event) => void setSelected(entry, event.target.checked)}
                    />
                    <button
                      type="button"
                      className="settings-sync-main"
                      onClick={() =>
                        setExpanded((current) => ({ ...current, [projectId]: !open }))
                      }
                      aria-expanded={open}
                    >
                      <span className="settings-sync-name">{entry.project.name}</span>
                      <span className="settings-sync-path">{entry.project.path}</span>
                    </button>
                    <span className="settings-sync-scope">{scopeLabel}</span>
                    <span className="settings-sync-tags">
                      {tagsFor(entry)}
                      {!selected && entry.roots.length > 0 ? (
                        <span className="settings-sync-tag is-off">
                          {t("settings.configSync.fileSyncUnselected")}
                        </span>
                      ) : null}
                    </span>
                    <span
                      className="settings-sync-caret"
                      aria-hidden
                      onClick={() =>
                        setExpanded((current) => ({ ...current, [projectId]: !open }))
                      }
                    >
                      ›
                    </span>

                    {open ? (
                      <div className="settings-sync-detail">
                        <div className="settings-sync-detail-head">
                          <Button
                            variant="secondary"
                            onClick={() => void scanProject(projectId)}
                            disabled={busy !== null}
                          >
                            {t("settings.configSync.fileSyncRefresh")}
                          </Button>
                          <span className="settings-sync-detail-spacer" />
                          <Button
                            variant="secondary"
                            onClick={() => void runDirection("push", entry)}
                            disabled={
                              busy !== null ||
                              !selected ||
                              projectConflicts.some(
                                (row) => !decisions[`${projectId}:${row.change.relPath}`],
                              )
                            }
                          >
                            {t("settings.configSync.fileSyncOnlyPush")}
                          </Button>
                          <Button
                            variant="secondary"
                            onClick={() => void runDirection("pull", entry)}
                            disabled={
                              busy !== null ||
                              !selected ||
                              projectConflicts.some(
                                (row) => !decisions[`${projectId}:${row.change.relPath}`],
                              )
                            }
                          >
                            {t("settings.configSync.fileSyncOnlyPull")}
                          </Button>
                        </div>

                        <div className="settings-sync-files">
                          {entry.changes.some((item) => item.offline) ? (
                            <div className="settings-sync-file-empty">
                              {t("settings.configSync.fileSyncOffline")}
                            </div>
                          ) : null}
                          {entry.changes.every(
                            (item) => (item.report?.changes ?? []).length === 0,
                          ) ? (
                            <div className="settings-sync-file-empty">
                              {t("settings.configSync.fileSyncNoChanges")}
                            </div>
                          ) : (
                            entry.changes.flatMap((item) =>
                              (item.report?.changes ?? []).map((change) => {
                                const key = `${projectId}:${change.relPath}`;
                                const chosen = decisions[key];
                                if (change.direction !== "conflict") {
                                  return (
                                    <div className="settings-sync-file" key={key}>
                                      <span
                                        className={`settings-sync-file-dir is-${change.direction}`}
                                        aria-hidden
                                      >
                                        {change.direction === "push" ? "↑" : "↓"}
                                      </span>
                                      <span className="settings-sync-file-path">
                                        {change.relPath}
                                      </span>
                                      <span className="settings-sync-file-size">
                                        {changeSize(change)}
                                      </span>
                                    </div>
                                  );
                                }
                                return (
                                  <div className="settings-sync-file is-conflict" key={key}>
                                    <span className="settings-sync-file-dir is-conflict" aria-hidden>
                                      !
                                    </span>
                                    <span className="settings-sync-file-path">
                                      {change.relPath}
                                    </span>
                                    <span className="settings-sync-file-size is-conflict">
                                      {changeSize(change)}
                                    </span>
                                    <span className="settings-sync-decide">
                                      {(
                                        [
                                          ["useLocal", "fileSyncUseLocal"],
                                          ["useRemote", "fileSyncUseRemote"],
                                          ["keepBoth", "fileSyncKeepBoth"],
                                        ] as Array<[Resolution["action"], string]>
                                      ).map(([action, label]) => (
                                        <button
                                          key={action}
                                          type="button"
                                          aria-pressed={chosen?.action === action}
                                          onClick={() => decide(projectId, change.relPath, action)}
                                        >
                                          {t(`settings.configSync.${label}`)}
                                        </button>
                                      ))}
                                    </span>
                                  </div>
                                );
                              }),
                            )
                          )}
                        </div>

                        {entry.changes.some((item) => (item.skipped ?? []).length > 0) ? (
                          <div className="settings-sync-skipped">
                            {entry.changes.flatMap((item) =>
                              (item.skipped ?? []).map((skipped) => (
                                <div key={`${projectId}:${item.root.id}:${skipped.relPath}`}>
                                  {skipped.relPath} — {skipLabel(skipped.reason)}
                                </div>
                              )),
                            )}
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                );
              })
            )}
          </div>

          <div className="settings-sync-footer">
            <Button
              variant="secondary"
              onClick={() => {
                for (const entry of visible) {
                  if (!isSelected(entry)) void setSelected(entry, true);
                }
              }}
              disabled={busy !== null || visible.every(isSelected)}
            >
              {t("settings.configSync.fileSyncFilterAll")}
            </Button>
            <Button
              variant="secondary"
              onClick={() => {
                for (const entry of selectedEntries) void setSelected(entry, false);
              }}
              disabled={busy !== null || selectedEntries.length === 0}
            >
              {t("settings.configSync.fileSyncClear")}
            </Button>
            <span className="settings-sync-summary">
              {selectedEntries.length
                ? t("settings.configSync.fileSyncSelectedCount", {
                    count: selectedEntries.length,
                    files: totalFiles,
                  })
                : t("settings.configSync.fileSyncNothingSelected")}
              {unresolved.length ? (
                <b className="settings-sync-blocking">
                  {" "}
                  {t("settings.configSync.fileSyncUnresolved", { count: unresolved.length })}
                </b>
              ) : null}
            </span>
            <span className="settings-sync-footer-spacer" />
            <Button
              variant="secondary"
              onClick={() => void runDirection("pull")}
              disabled={busy !== null || selectedEntries.length === 0 || unresolved.length > 0}
            >
              {busy === "pull"
                ? t("settings.configSync.fileSyncRunning")
                : t("settings.configSync.fileSyncPull")}
            </Button>
            <Button
              variant="primary"
              onClick={() => void runDirection("push")}
              disabled={busy !== null || selectedEntries.length === 0 || unresolved.length > 0}
            >
              {busy === "push"
                ? t("settings.configSync.fileSyncRunning")
                : t("settings.configSync.fileSyncPush")}
            </Button>
          </div>

          <div className="settings-sync-remote">
            <div className="settings-sync-remote-head">
              <strong>{t("settings.configSync.fileSyncRemoteTitle")}</strong>
              <span>{t("settings.configSync.fileSyncRemoteHint")}</span>
            </div>
            {unclaimed.length === 0 ? (
              <div className="settings-sync-empty">
                {t("settings.configSync.fileSyncRemoteEmpty")}
              </div>
            ) : (
              unclaimed.map((entry) => (
                <div className="settings-sync-remote-row" key={entry.root.remoteId}>
                  <span className="settings-sync-name">{entry.root.displayName}</span>
                  <span className="settings-sync-remote-meta">
                    {t("settings.configSync.fileSyncRemoteFiles", {
                      count: entry.root.files,
                      size: formatBytes(entry.root.bytes),
                    })}
                  </span>
                  <Button
                    variant="secondary"
                    onClick={() => void restore(entry)}
                    disabled={busy !== null}
                  >
                    {busy === `remote:${entry.root.remoteId}`
                      ? t("settings.configSync.fileSyncRunning")
                      : t("settings.configSync.fileSyncRemoteRestore")}
                  </Button>
                </div>
              ))
            )}
          </div>
        </>
      )}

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
                {snapshot.imported
                  ? t("settings.configSync.fileSyncSnapshotImported")
                  : snapshot.deviceId.slice(0, 8)}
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

      {notice ? <SettingsRow title={notice}>{null}</SettingsRow> : null}
      {error ? (
        <SettingsRow title={t("settings.configSync.fileSyncError")}>
          <span>{error}</span>
        </SettingsRow>
      ) : null}
    </SettingsCard>
  );
}