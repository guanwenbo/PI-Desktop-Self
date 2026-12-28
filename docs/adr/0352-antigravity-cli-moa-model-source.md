# ADR 0352 — Antigravity CLI is an MoA one-shot model source

## Status

Accepted for implementation.

## Context

Users with a Google AI Pro subscription install the Antigravity CLI (`agy`)
and sign in with Google. The CLI is a complete agent harness: it owns its tool
loop, permissions, sessions and conversation state. PI-Desktop's runtime needs
token-level model output and function calls bound to its own tools, workspace
and session state, so the CLI cannot replace a session's primary model.

MoA reference calls and the periodic decision-model call are different: both are
one-shot text completions that ask for analysis or a JSON verdict. Those calls
can be served by `agy --print` without handing PI-Desktop's session to another
agent.

## Decision

1. **Scope**: Antigravity CLI models are selectable as MoA reference routes and
   as an explicit decision model. They are not accepted as the primary route of
   a model group (the primary route is also the session's main model).
2. **Configuration**: `settings.cliDelegation.backends["antigravity-cli"] = { enabled?,
   binaryPath?, modelId?, thinkingLevel? }`. It is a synthetic provider
   (`antigravity-cli`, `apiStyle: "antigravity_cli"`): no provider row, no
   secret, no OAuth token in PI-Desktop.
3. **Transport** (`packages/agent-runtime/src/antigravity-cli.ts`): one-shot
   `agy --print <prompt> --output-format json --no-server
   --disable-slash-commands --settings <deny-all-tools> --model <id>
   [--effort <level>]` in an isolated temp cwd, killed on abort, parsed for
   `response` and `usage`.
4. **Model ids**: the CLI's `models` output encodes effort in the id
   (`claude-opus-5-5-high`). The settings card groups them into base families
   (`claude-opus-5-5` with `low|medium|high`) and the runtime passes the base
   id plus `--effort`; an id that already carries a suffix is passed through
   without `--effort` because the CLI rejects a conflicting pair.
5. **Safety**: every tool namespace is denied per run (read/write/command/mcp/
   url), the cwd is an empty temp directory that is removed afterwards. The CLI
   login (Google account) stays in the CLI's own store; PI-Desktop only reads
   the status label (account email) and model listing.
6. **Failures**: disabled settings or a missing binary drop the route with a
   WARN; CLI errors fail the individual MoA call (advisory, never a turn
   error).

## Consequences

- No OAuth token or credential is stored or proxied by PI-Desktop for this
  source; the AI Pro subscription is used through the official CLI binary.
- One-shot CLI calls carry the CLI's system prompt overhead (roughly 18k input
  tokens per call, mostly cached); reference limits and per-round budgets still
  apply.
- The protocol surface is only `--print --output-format json`; if the CLI
  changes that surface, only the transport module needs updating.
