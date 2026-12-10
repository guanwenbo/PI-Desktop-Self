# ADR 0347: A workspace root has a remote identity both devices share

- Status: Accepted for implementation
- Date: 2026-12-10
- Supersedes: the vault layout described by ADR 0300's workspace extension
- Related: [03-runtime/22-config-sync](../spec/03-runtime/22-config-sync.md) ·
  ADR 0300 (host-owned encrypted portable configuration sync)

## Context

Workspace file sync published a root at `workspace/<vaultId>/<rootId>/…`, where
`rootId` was the row id the registering device generated. Two devices that opted
the same project in therefore wrote into two different directories, and neither
could read the other's manifest. The feature looked like cloud sync and behaved
like a per-machine versioned backup.

The vault also had no way to say what it contained. A device could list
`workspace/<vaultId>/` and see opaque ids; it could not tell a project called
`omni-tech-app-member` from a scratch directory, so it could not offer to restore
a project the machine never had.

## Decision

A root's vault directory is derived from what both devices can agree on:

```
remote_id = sha256("pi-desktop-workspace-root:v1" + logical_id + "\0" + scope)
```

`logical_id` is the project name normalized (case, spacing and `-`/`_` folded),
because the name is the one thing a person keeps the same across machines. The
id is stored on the root row (`sync_workspace_roots.remote_id`, schema v35) and
is what every remote call uses; the row id stays local.

Every publish also records the root in an encrypted index at
`workspace/<vaultId>/index`:

```
{ format, version, roots: [{ remoteId, logicalId, displayName, scope,
                             files, bytes, updatedAt, deviceId }] }
```

The index is written with the same compare-and-swap publication rule as a
manifest, retried three times, and it is metadata only: the manifest remains the
source of truth for which files exist. A failed index write costs the listing,
never the data.

With both in place a device can show the projects the vault holds, and bind one
to a local folder it just created — the adoption path. Adoption writes the
remote id it was given, so the binding survives later edits instead of being
re-derived from this machine's name.

## Consequences

- Two devices with the same project name (and the same scope) read and write the
  same remote directory. That is the property the feature was supposed to have.
- Restoring a project on a machine that never had it is: create the folder, adopt
  the remote id, pull. No second credential and no manual object browsing.
- Names are the identity. A project renamed on one device becomes a different
  project; renaming both keeps them apart until the new root is pushed and the
  old one is dropped. Adoption by id is the escape hatch.
- Existing roots are migrated to the derived id, which means files published
  under the previous per-device directories are no longer reachable. Nothing is
  deleted from the bucket; those directories simply stop being read.