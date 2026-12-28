# ADR 0353 — CLI delegation panel over pluggable CLI backends

## Status

Accepted for implementation.

## Context

ADR 0352 added Antigravity CLI (`agy`) as an MoA one-shot source: tools denied,
used only for reference/decision answers. Users also want to hand a real task
to an external CLI agent — one that can read, edit and run commands in the
workspace — and more than one CLI is expected over time. PI-Desktop core must
not hardcode a single vendor CLI into the UI or the runtime.

## Decision

1. **Backend registry**: `packages/shared/src/cli-delegation.ts` defines the
   backend ids (`CLI_BACKENDS`, currently `antigravity-cli` with
   `supportsMoa: true`), settings/status/run contracts, and a launch-backend
   reducer. Adding a CLI means extending this registry and registering one
   adapter; core code (panel, IPC, runtime tool) stays unbiased.
2. **Settings**: `settings.cliDelegation.backends[id] = { enabled?, binaryPath?,
   modelId?, thinkingLevel?, allowedModels?, allowedThinkingLevels? }`.
   `allowedModels` / `allowedThinkingLevels` (absent or empty = unrestricted) scope
   which discovered models and reasoning efforts MoA pickers, the delegation
   form and `DelegateCli` accept; the core enforces the same scope at launch and
   in the runtime tool. Antigravity MoA settings now read the
   `antigravity-cli` entry from this map instead of a standalone
   `settings.antigravityCli`.
3. **Adapter transport**: `packages/agent-runtime/src/cli-delegation.ts` owns an
   adapter registry (`runCliDelegation`); the Antigravity adapter spawns
   `agy --print <task> --output-format json --no-server --disable-slash-commands
   [--model <base> --effort <level>]` in the chosen cwd **without** the deny-all
   `--settings` used by MoA one-shot calls, so the delegated CLI can use its
   own tools under its own permission preset. Output and usage are parsed into
   `CliDelegationRunResult`. Abort/timeout kill the child.
4. **Panel**: Settings gains a `cliDelegation` page (`CliDelegationPage.tsx`)
   listing every probed backend (install/version/login state, enable toggle,
   binary path, default model, default reasoning effort) and a delegation form
   (backend, optional model/effort override, working directory, task) that runs
   through the main-process IPC (`cliBackendsStatus`, `cliBackendsSave`,
   `cliDelegationRun`) and shows the result.
5. **Main-agent tool**: the runtime builds `DelegateCli` whenever the launch
   carries enabled backends (`RuntimeParams.cliDelegation`, reduced by
   `cliDelegationLaunchBackends` in both Electron main and headless launch).
   The tool takes `{ backend, task, model?, thinkingLevel? }`, runs
   synchronously in `extensionCwd()` (the session workspace), and returns the
   CLI's final report plus duration/usage details. It is sequential, never
   parallel, and advisory like other tools.
6. **Security**: enabling a backend is explicit; manual IPC requires the
   backend to be enabled and `cwd` to be an absolute existing directory. The
   runtime tool only accepts ids in the launch's enabled list. No CLI
   credentials or tokens are stored or proxied by PI-Desktop.

## Consequences

- Antigravity CLI is one registered adapter; adding Claude Code, Codex or
  OpenCode later only adds registry entries + adapter functions + UI labels.
- Delegation gives the external CLI its own tool loop and permissions; its
  actions are not individually approved in PI-Desktop's UI. Users opt in per
  backend.
- MoA one-shot calls remain deny-all; delegation runs allow tools. The two
  modes share the backend configuration but not the permission profile.
