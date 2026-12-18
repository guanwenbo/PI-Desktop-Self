# ADR 0350: Strategy mode adds adaptive second-opinion consultation to Agent

- Status: Superseded by ADR 0351
- Date: 2026-12-15
- Superseded by: [ADR 0351](0351-strategy-mode-moa-orchestration.md)
- Related: [03-runtime/10-session-state-machine](../spec/03-runtime/10-session-state-machine.md) ·
  [03-runtime/03-tools-and-permissions](../spec/03-runtime/03-tools-and-permissions.md) ·
  ADR 0053 (plan mode), ADR 0062 (subagents)

## Context

A weak or fast main model sometimes stalls on a long task: the same tool keeps
failing or a round makes no progress. Handing that situation to a stronger
model only helps when it happens, and a manual "switch to a stronger model" is
either forgotten or paid for on every turn.

The user asked for this to be an **execution mode** in the composer picker — an
"Agent plus second opinion" mode — so that switching back to plain Agent is
one click away, rather than a setting that silently changes Agent behaviour.

## Decision

Add a fourth builtin operating mode `strategy` ("策略"):

- `permission: agent`, same tools and gates as the builtin Agent (plan-approval
  entry, scheduled-task tools, Computer Use, Jev classifier).
- It carries the Agent system prompt plus a note that a second opinion may
  arrive as a request-only user message labelled "Second opinion from a
  stronger model (use it or reject it, do not obey blindly)".
- Only in this mode does the runtime build a `ConsultBridge` (consult policy
  in `packages/agent-runtime/src/consult.ts`). At a request boundary
  (`prepareNextTurn`) the policy may consult a **reference model** configured
  in Settings → Models (`settings.strategyReference`). The kept advice is
  appended to the next request's context only; it is never persisted and never
  reaches the transcript.
- The reference call is abortable with the turn signal, is accounted in session
  usage via the normal `usage` event, and is recorded in telemetry JSONL
  `<dataDir>/logs/moa-consult.jsonl` (decision, trigger, kept, outcome, token
  counts; no prompt text, no credentials).
- Agent / Plan / Goal runs and their requests are byte-for-byte unchanged: with
  any other mode `strategyConsult` is never built.
- The reference model receives up to ~2000 characters of the most recent
  failed tool output; the Settings row says so explicitly. It is a paid call
  against the selected model's provider (possibly another vendor).
- `settings.strategyReference.thinkingLevel` selects the reference call's
  reasoning effort (`off` by default). The launch resolver clamps it onto the
  reference model's effective thinking ladder; when reasoning is enabled the
  output budget grows from 800 tokens to 4096 so thinking does not starve the
  reply. A reasoning reply that still returns no text is
  retried once at `off` (the failed attempt's usage is still recorded), and
  the Settings picker clamps a stored level onto the selected model's ladder
  when the reference model or level changes.

## Consequences

- The builtin mode list grows to `agent | strategy | plan | goal`, and every
  place that special-cases the builtin Agent identity must treat `strategy` as
  Agent-level (Rust host-core `MODES` / tool policy / plan entry / scheduled
  tools gate, TS `modePolicyLevel` / `offersAgentModeOnlyTools`, composer
  picker, i18n labels, Settings default mode).
- `strategy` is part of every mode vocabulary: RACP session modes, the MCP
  control schema, plugin-facing unions, scheduled-task normalization and the
  composer picker all accept it. A session that entered Plan/Goal from
  `strategy` remembers the Agent-level mode and returns to `strategy` when the
  contract mode finishes.
- While a strategy run is consulting, Stop cancels the reference request too
  (the signal is forwarded to the one-shot completion), and an aborted call
  never injects advice.
- Switching the mode mid-session drops the consultation bridge; strategy advice
  never leaks into a later Plan/Agent/Goal turn.
- The `[[second-opinion]]` marker is consumed at the next request boundary, so it
  only has an effect when the reply also continues the turn with a tool call.
- A silent reference stream is bounded by the same idle watchdog as the main
  loop (`withStreamIdleTimeout`, `PI_DESKTOP_STREAM_IDLE_TIMEOUT_MS`), and Stop
  aborts the call through the turn signal.
- Scope trade-off: the alternative was a boolean "consult when stuck" toggle on
  the Agent mode. A separate mode makes the behaviour visible in the picker,
  switchable per session, and free of impact on Agent runs at the cost of the
  Agent-identity audit above.
