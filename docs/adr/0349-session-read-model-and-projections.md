# ADR 0349: One session read model, with versioned projections

- Status: Accepted for the host half (stage A: the projections module,
  `session.projections.get`, and the auto-resume candidate query moved onto it).
  The renderer `SessionDataPort` and `session.catalog.get` are stage B.
- Related: ADR 0348 (restart resume reads turn state), `04-data-storage.md`
  (indexes are a cache of the JSONL), `10-session-state-machine.md` (turn
  vocabulary), `06-host-rpc-protocol.md` (`session.list`, `session.get`)

## Context

Answering "what is this session's state right now" is spread across the layers
that happen to be nearby: host-core derives `latestTurnState` from `turns` when a
restart decides what to resume, Electron main decorates session summaries for
the sidebar, and the renderer re-derives display status from that decoration. Each
site knows a different subset — one can see turn rows, one sees queue state, one
sees live stream events — and none of them is wrong, which is why the
duplication survives review.

The cost is not today's correctness, it is the next change. Adding a state
("compacting", "waiting for a queued approval") means finding every derivation,
and a session list of 200 sessions re-derives per row on every refresh. ADR 0348
already had to accept the SQL version of this: the auto-resume candidate query
derives latest-turn state itself, and its own consequences section notes that the
derivation should move once projections exist.

## Decision

1. **One read model, named.** `SessionDataPort` exposes the shape both sides
   need — session identity and title, project, last activity, the latest turn
   (state plus whether it can still be interrupted), live streaming state, the
   permission and plan prompts it is waiting on, and its title and activity. A
   `LiveSessionData` and an `ArchiveSessionData` implementation sit behind it;
   callers never reach past the port into the store.
2. **Host-core computes projections; the renderer consumes them.** A projection
   advertises a name and a version, and the store keeps a row per
   `(session_id, projection, version)` with the last sequence it applied. A
   version bump re-backfills only that projection, so an upgrade is incremental
   instead of a full rescan.
3. **Projections are derived, never authored.** Every projection is
   recomputable from the transcript, the turns table, and the queue. Losing the
   projection table costs one rescan and nothing else, which is why it may be
   created, dropped, or rebuilt without asking the user anything.
4. **The first set is small**: `latestTurnState`, `lastActivityAt`, and `title`.
   They are the three the list and the restart decision already need. New
   projections arrive with their first consumer, not in advance.
5. **One RPC exposes it**: `session.projections.get` for a set of session ids.
   It is read-only and answers from the same implementation the internal callers
   use — a caller that asks for a projection gets the same answer the host acts
   on. A separate `session.catalog.get` was dropped: `session.list` already
   serves the list, and a second list call would be a second thing to keep in
   step for no new data.
6. **Auto-resume's candidate query moves onto `latestTurnState`.** After this
   lands, the derivation exists once. Until then, the SQL version is the single
   implementation and is documented as such.

## Amendment: where the renderer half stands

The renderer `SessionDataPort` (decision 1) is **not** implemented, because
nothing would read it yet. The sidebar's per-row status is composed from live
store state — which session is running, which is selected, which outcome just
landed — not from host-derived session state, so a port over these projections
would add a second source next to the live one instead of replacing it. It lands
when a surface genuinely needs host-derived state per row (a "was interrupted"
marker in the list is the obvious first one), and `session.projections.get` is
already there for it.

## Consequences

- Adding a session state becomes one projection change plus one port field, and
  the compaction, queue, and plan paths stop each needing their own answer.
- A list refresh reads stored projections instead of re-deriving per session;
  the first launch after an upgrade pays for the backfill, resumably, in the
  background.
- A new table and a schema migration, both purely derived state. The migration
  must be safe against a partially backfilled table: a session with no
  projection row is "not yet computed", never "no state".
- The renderer gains a layer it did not have. That is the point — it is the
  place the decorations converge — but it is also where a wrong abstraction
  would be expensive, so the port's shape is deliberately limited to what call
  sites already read today.

## Alternatives

- **Keep deriving at each call site.** Rejected: it is the status quo that made
  ADR 0348 write SQL the plan expected a projection to own.
- **A single wide `session_state` table written by the turn lifecycle.**
  Rejected: every writer would have to maintain every field, and an interrupted
  writer leaves a row that looks authoritative while being stale. A projection
  is allowed to be missing; a lifecycle-maintained row is not.
- **Compute projections in the renderer.** Rejected: the renderer does not see
  the queue or the turn table, and the restart decision is made before any
  renderer exists.
