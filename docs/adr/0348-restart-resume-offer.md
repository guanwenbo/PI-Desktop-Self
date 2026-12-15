# ADR 0348: A restart offers to resume what it interrupted

- Status: Accepted for implementation
- Related: `10-session-state-machine.md` §2.1, `04-data-storage.md` (turn status
  vocabulary), `06-host-rpc-protocol.md` (session RPCs), `08-error-codes.md`
  (`TURN_INTERRUPTED_BY_RESTART`), decision D691 (last-viewed session)

## Context

A launch never knew what it had been doing. Startup landed on an empty draft, and
a turn that was running when the process died was recorded exactly like a user
Stop — `aborted` / `TURN_ABORTED`. After the fact nothing could tell "the user
cancelled this" from "the machine died in the middle of it", so there was
nothing to base a resume offer on, and no policy to ask about one.

Resuming is also the only place in the product where a launch can spend the
user's tokens without a keystroke. That makes the default, the crash-loop case,
and who may write the policy part of the decision, not an implementation detail.

## Decision

1. **A restart marks the turn instead of aborting it.** Boot writes
   `interrupted` + `TURN_INTERRUPTED_BY_RESTART` for every turn it finds
   `running`. User Stop keeps `aborted` / `TURN_ABORTED`. Historical rows keep
   `aborted`: for them the truth is not recoverable, and rewriting it would
   invent it. `turns.status` is plain TEXT with no CHECK constraint, so this
   needs no migration and no version bump.
2. **A resume is a normal turn seeded with a recorded message.** The synthetic
   user row carries its origin in the transcript's existing provenance channel —
   `meta.autoResume = { reason, runId, resumedAt }`, surfaced as
   `UiMessage.autoResume`. No column, no migration. The model request stays
   reproducible from the log, and the row is never mistaken for user input.
3. **The policy is host-owned and read by the host.** Three RPCs:
   `session.autoResume.state` (the previous run, the unfinished sessions, the
   stored policy and the last report), `session.autoResume.report` (write the
   launch's decision), and `session.autoResume.settings` ± `.set` (read/write the
   policy without rotating the run marker). The policy matrix has one
   implementation — `packages/host-runtime` — so the hosts stay data sources.
4. **The decision runs once per launch, in Electron main.** `ask` is both the
   default and the fallback for a policy the host cannot read; the crash-loop
   guard applies `unsettledPolicy` when the previous run died inside its settle
   window. The renderer holds no decision state, so a reload cannot replay one.
5. **Three renderer IPC calls and one event** (`session/resume/get|resume|dismiss`
   plus `session/resume/event/changed`) drive a recovery card that lists the
   sessions, starts the selected ones, and reports one outcome each.
6. **Candidates are sessions this host owns.** The list is joined against the
   local `sessions` table, so a paired host's session and a native Pi session
   cannot be offered or resumed by a local launch. Remote resume, if it ever
   exists, belongs to the side that runs the turns.

## Consequences

- The transcript gains one optional `meta` key and one turn status value; both
  are additive, and older builds read historical rows unchanged.
- `turn_queue` is still not replayed, and nothing resumes without a policy that
  says so. A restart does not silently re-run work the user stopped.
- A resumed turn inherits the side effects of interrupted tool calls. The
  continuation text asks the model to verify an outcome before repeating a call,
  and the runtime already rebuilds a still-`running` tool row as "interrupted
  before a result was recorded", so the model sees it.
- The report is stored in host settings rather than a table: one small document
  per launch, nothing queries inside it. It doubles as the "already answered"
  record, which is what keeps a dismissed or failed session from being offered
  again on every boot.
- `latestTurnState` is derived by SQL in host-core's candidate query. When the
  session-data projections land, that derivation moves into the projection so
  there is one implementation rather than two.
- The settings surface exposes the policy only; `unsettledPolicy` and the
  numeric bounds keep their documented defaults until something needs them.

## Alternatives

- **Reuse `aborted` and infer from `error_code`.** Rejected: `error_code` is
  also used for provider and tool failures, and the inference would have to run
  in every reader rather than once at boot.
- **Resume without recording an origin.** Rejected: the row would read as
  something the user typed, and the model request would stop being reproducible
  from the transcript.
- **A dedicated `auto_resume` table.** Rejected: the marker is `turns.status`,
  the report is one document, and a table would need a migration for both.
- **Resume remote sessions locally.** Deferred: the decision needs the owner of
  the turns, not the launching renderer.
