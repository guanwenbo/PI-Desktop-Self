# ADR: Workspace files and session snapshots ride the configuration vault

- Status: Accepted; implemented in the workspace/session sync change
- Related: ADR 0300 (host-owned encrypted portable configuration sync), the
  S3-only decision, `04-data-storage.md` §4.15, `22-config-sync.md`

## Context

Configuration sync covers preferences, providers, MCP, skills, subagents,
instructions, automations, memory, and plugin intent. It deliberately excludes
two things users keep asking for: the files in a project, and the conversations
they had about that project.

Both need the same three properties configuration sync already solved: a place to
write, an encryption key, and a publication rule that cannot silently lose
another device's work. Building a second transport, a second key, and a second
password would add a second failure mode and a second thing to configure.

## Decision

1. Workspace files and session snapshots are stored in the **same bucket under
   the same vault key** as configuration, in their own namespaces
   (`workspace/<vaultId>/…`, `sessions/<vaultId>/…`). The user configures one S3
   connection, sets one password, and unlocks once.
2. They are **not** configuration domains: they never enter the revision
   manifest of the configuration engine, so a workspace push cannot stage a
   configuration approval, and a configuration import cannot touch project files.
3. Every publication is a **single compare-and-swap** on a per-root or global
   index object. A lost race is a refusal, never an overwrite.
4. The user chooses the direction of a file sync (push or pull) and resolves every
   conflict explicitly (`useLocal`, `useRemote`, `keepBoth`). Nothing applies a
   silent "newer wins".
5. Conversation history travels as a **bounded snapshot**, not a transcript: the
   newest compaction summary when one exists (no model call), otherwise the first
   prompt plus the newest 20 messages with images, thinking, and tool
   arguments/results dropped. Snapshots are derived data, not a backup; an
   imported snapshot becomes a new local session.
6. Removals are recoverable: a file the remote deleted is parked under
   `<dataRoot>/workspace-sync-trash/<rootId>/<timestamp>/`.

## Consequences

- One credential, one password, one unlock state for everything that leaves the
  machine; a locked vault blocks all three categories with the same error.
- Project files inherit the vault's encryption, so a bucket leak exposes neither
  file contents nor a plaintext content hash (object ids are keyed).
- A full transcript never leaves the device, so "restore my machine" is not a
  supported use; the copy on the other device is a readable digest.
- Bucket permissions must allow `GetObject`, `PutObject`, and `DeleteObject`.
  The probe settles publication safety empirically before a category is enabled,
  and two paths can satisfy it: conditional headers (`If-Match` /
  `If-None-Match`, as AWS S3, MinIO, and R2 implement them) or, on a backend
  that answers `NotImplemented` for those headers — Aliyun OSS does — a lease
  built on the one atomic primitive it does offer, create-only
  (`x-oss-forbid-overwrite`). A backend that proves neither is refused; the
  proven mode is recorded so later runs never trust an ignored precondition.
- Because the manifest is the only publication point, a partially uploaded push
  leaves unreferenced objects behind. They are content-addressed, so a retry
  reuses them; a bucket lifecycle rule may expire them safely.
