# ADR 0351: Strategy mode runs MoA orchestration over model groups

- Status: Accepted for implementation
- Date: 2026-12-17
- Related: [03-runtime/02-agent-runtime](../spec/03-runtime/02-agent-runtime.md) ·
  [03-runtime/04-data-storage](../spec/03-runtime/04-data-storage.md) ·
  [03-runtime/06-host-rpc-protocol](../spec/03-runtime/06-host-rpc-protocol.md) ·
  [04-ux/06-settings-ia](../spec/04-ux/06-settings-ia.md) ·
  ADR 0350 (superseded)

## Context

ADR 0350 added `strategy` as an Agent-level mode with one reference model
(`settings.strategyReference`) and a failure/stall heuristic in
`packages/agent-runtime/src/consult.ts`. That shape consulted late, produced
only one candidate, could not be configured per session, and left no durable
record of whether asking helped.

The product requirement (REQ-20261217-pi-moa-mode) upgrades the inside of the
same `strategy` mode to Mixture of Agents: a named model group with one
primary model and several reference routes, an independent decision model for
periodic checks and candidate scoring, a request-only ranked injection, and a
telemetry/experience loop. No new operating mode is added and Agent / Plan /
Goal stay unchanged.

## Decision

1. **Configuration lives in `settings.moa` (`MoaConfig`, shared contract).**
   It holds `modelGroups[]` (routes with `id`, `providerId`, `modelId`,
   `thinkingLevel`, `enabled`), `defaultGroupId`, `decisionModel`
   (`follow-primary` by default, or `explicit` with provider/model), thresholds
   (`executionScoreThreshold` 0.5, `proposalScoreThreshold` 0.7, inclusive
   `>=`), `verifier.interval` (default 10), `referenceLimits`, the one-time
   `legacyMigration` marker, and the optimistic-lock `revision`. Inside a
   group, routes are filtered by `enabled`, the first remaining route is the
   primary/aggregator, and the rest are references; route ids must be unique
   per group and thinking levels are clamped to the model ladder.

2. **`strategyReference` is a migration input only.** When no model groups are
   configured, the pure `resolveMoaConfig` synthesizes the
   `legacy-strategy-reference` group (primary = the session's main model,
   reference = the legacy `strategyReference`, decision = follow-primary). The
   migration is applied in memory at launch resolution and never rewrites user
   data automatically; `legacyMigration` is an informational marker
   (`{ from: "strategyReference", migratedAt, groupId? }`) that the settings
   page recognizes when present and that `moa_config_update` stamps on the
   first write-back of a config carrying the migrated group. With neither
   configured, a strategy session
   runs as a plain Agent. The field stays readable and portable for old builds
   but no longer drives the runtime trigger.

3. **Only `moa_config_update` validates and writes the MoA config blob.** It
   validates the config and compares `expectedRevision` against the stored
   `revision` inside one host transaction, returning `CONFLICT` on a stale
   revision and incrementing `revision` on success. The generic `settings.set`
   path strips the `moa` key silently instead of failing, so unrelated settings
   saves cannot overwrite or stale the blob. The one additional writer is the
   `setAsGlobalDefault` half of `session.setMoaGroup`, which rewrites only
   `defaultGroupId` and bumps `revision` the same way so a settings page
   holding an older revision gets `CONFLICT`. `settings.moa` is deliberately
   **not** in the
   config-sync portable application fields: sync cannot enforce the revision
   CAS or validate `providerId` references, so syncing it could delete local
   groups or import dangling providers. `strategyReference` keeps syncing.

4. **Per-session selection uses `sessions.moa_group_id`.** `session.setMoaGroup`
   writes the nullable override (`NULL` follows the default) and, when asked,
   also promotes the group to `defaultGroupId` (rewriting that field and
   bumping `settings.moa.revision`). The two writes are sequential
   and non-atomic: a failed second step returns `PARTIAL_FAILURE` carrying the
   applied session override so the caller retries only the default. Launch
   resolution order is session override → global default → legacy migration.
   A removed/disabled group falls back to the default, and an unusable primary
   disables MoA for that session. Headless launches skip routes they cannot
   authenticate (no OAuth/vendor binding or missing secret) with a WARN.

5. **Runtime orchestration is strategy-only.** At a request boundary
   (`prepareNextTurn`, counted as a 1-based `round`), the runtime consults when
   the primary model emitted the `[[second-opinion]]` marker (consumed once,
   `trigger_source = main_requested`) or when `round % interval === 0` and the
   decision model's periodic verifier reports `off_track` / `no_progress`
   (`trigger_source = verifier`). One consultation runs at a time per session;
   concurrent boundaries merge into the in-flight consultation. Reference
   routes are called concurrently; transient errors retry at most 3 attempts
   (first try included) with exponential backoff and jitter. The decision
   model scores candidates (`executionScore`, `proposalScore`), thresholds are
   inclusive, kept candidates are ranked and capped at 3, and the block is
   injected as a request-only user message carrying `[MoA#1]…[MoA#k]` markers.
   It never enters the transcript. A completed assistant reply citing any
   injected marker records `adopted=true`; the first reply after injection
   without a citation records `false`. That citation is an observable proxy,
   not proof of adoption.

6. **Failure skips the consultation, never the legacy heuristic.** All routes
   failing, scoring failing, abort, or budget exhaustion records a `skipped`
   outcome (`failed_all_routes`, `decision_failed`, `aborted`, `budget`) and
   the turn continues with no injection. The legacy heuristic bridge in
   `consult.ts` remains only for a strategy session launched with a bare
   `strategyReference` and no resolved MoA config; it is no longer the default
   trigger. Stop, session teardown and leaving `strategy` abort in-flight
   reference/decision calls, discard late results, finalize the task outcome,
   and destroy the bridge so MoA state never leaks into Agent / Plan / Goal.

7. **Usage and telemetry.** Every MoA call emits the normal `usage` event with
   `source: "moa.reference" | "moa.decision"`, so session usage accounting
   includes reference and decision spend; an omitted provider usage is marked
   `usageUnknown` rather than zero. Runtime events are appended to
   `<dataDir>/logs/moa-telemetry.jsonl` (single writer, rotates to `.1` at
   4 MiB, per-session monotonic `eventSeq`, secret redaction and truncated
   summaries only — no prompt text). Events cover consultation requested,
   progress, candidate completed, scored, injected, adopted, task outcome,
   skipped, experience recorded, plus host-side policy publish/rollback audit.
   The legacy `moa-consult.jsonl` remains for the legacy heuristic path.

8. **Experience and policy are host-core SQLite tables (schema 36).**
   `moa_experience` stores one fact per consultation keyed by unique
   `consultation_id = <sessionId>:<round>:<seq>:<trigger>`. Writes are
   two-stage: `moa_experience_record` (`INSERT OR IGNORE`, `adopted=NULL`,
   `outcome='pending'`) then `moa_experience_finalize` (UPSERT of only the
   supplied fields; inserts a synthetic `missed_scan` row when absent). On
   task end, pending rows converge and timing classes are assigned
   (`duplicate`, `too_early`, `too_late`, `normal`, and a synthetic `missed`
   row when a failed/abandoned task never injected and went at least
   `interval` rounds without consulting). `moa_policy_revision` stores
   immutable policy revisions (`policy_key = consult-reference-models`,
   `draft | active | archived`, one `active` per key via a partial unique
   index). Publish and rollback switch the active pointer in one transaction;
   rollback validates the stored content hash (`HASH_MISMATCH`) and does not
   introduce a `rolled_back` status. The schema step is additive
   (`CREATE TABLE IF NOT EXISTS` + indexes + nullable `sessions.moa_group_id`)
   inside one transaction after a pre-migration backup.

9. **Cross-process contract.** host-core exposes `moa_config_get`,
   `moa_config_update`, `moa_experience_record`, `moa_experience_finalize`,
   `moa_experience_summary`, `moa_experience_list`, `moa_policy_get`,
   `moa_policy_publish`, `moa_policy_rollback`, `moa_policy_import_approved`
   and `session.setMoaGroup`. Electron main registers thin IPC forwarders
   (`pi-desktop/moa/*`, `pi-desktop/session/setMoaGroup`) and preload exposes
   typed `window.piDesktop.moa.*` and `session.setMoaGroup`; resolved MoA
   providers and credentials ride only the internal sidecar launch payload
   (`moa`), never the renderer. `session/setMoaGroup` is local-only (refused
   on remote sessions). `session.get` / `session.list` summaries carry
   `moaGroupId`, and session snapshots add optional `moaGroupId` (absent in
   old snapshots reads as follow the local default).

10. **Settings and CLI.** Settings → Models gains a MoA section (model groups,
    default group, decision model, thresholds, verifier interval, legacy
    migration notice, insights panel with success rate / cost / P95 / timing
    classes and policy version + rollback) and the Composer toolbar gains a
    per-session model-group picker with “Set as global default”.
    `scripts/moa-report.mjs` reads telemetry and host-core RPCs without
    opening SQLite; `scripts/moa-policy.mjs` sanitizes trajectories (≤256 KiB
    each) and publishes/rolls back through RPC; `scripts/moa-eval-compare.mjs`
    runs the pre-release 30-task three-arm comparison (`old-strategy`, `moa`,
    `strong-ref`) with hard pass lines (MoA success ≥ old and ≥ strong-ref ×
    0.95; cost ≤ old × 1.2 and ≤ strong-ref × 0.50; P95 latency ≤ old × 1.5;
    70-trajectory policy loop gains ≥ 5pp on 30 target tasks with cost not
    rising) and `--dry-run`. CI regressions (6 JS + 1 Rust + 1 site) run
    against a loopback stub provider and never call a paid API.

## Consequences

- **Compatibility / migration.** Existing `strategyReference` users keep
  working: each strategy launch resolves the migrated group in memory when no
  model groups are configured, without rewriting stored settings; saving MoA
  settings writes the user's own model groups. Existing `modelGroups` are
  never overwritten. Non-strategy modes build no MoA state and their requests
  are unchanged.
- **Schema 36 is not downgradable.** Older builds reject a schema-36 database
  (`database schema version 36 is newer than supported 35`), so rollback is
  restoring the pre-migration `pi.sqlite.v35.bak` backup (or data directory);
  upgrade notes and logs must say a downgrade cannot open the same data
  directory. The v35→v36 step is additive and replay-safe; existing rows are
  not rewritten.
- **Configuration sync.** `settings.moa` does not travel in config-sync
  bundles; a user configures model groups per device (or through a future
  revision-aware domain). Session snapshot `moaGroupId` may name a group the
  receiving device does not have; launch falls back to the local default.
- **Error surface.** MoA RPC/IPC failures use structured codes
  (`VALIDATION_FAILED`, `CONFLICT`, `PARTIAL_FAILURE`, `PERSIST_FAILED`,
  `DB_ERROR`, `MOA_RPC_FAILED`, `SESSION_NOT_FOUND`, `GROUP_NOT_FOUND`,
  `GROUP_DISABLED`, `NOT_FOUND`, `REVISION_CONFLICT`, `REVISION_NOT_FOUND`,
  `HASH_MISMATCH`, `ALREADY_ACTIVE`, `INVALID_CONTENT`); `moa_config_get` at
  the IPC layer maps transport failures to `MOA_RPC_FAILED`.
- **Cost and latency.** Strategy sessions may issue extra paid calls
  (reference routes, scoring, periodic checks) even when the decision model
  follows the primary model; the settings copy and telemetry expose the
  trade-off, and `persistReferenceProposals` can keep summaries out of
  telemetry.
- **Supersedes ADR 0350.** The `strategy` mode identity, Agent-level tool
  policy and `[[second-opinion]]` request-boundary semantics carry over; the
  single-reference heuristic configuration and trigger are replaced by the
  MoA model group, verifier and scoring loop.
