# 0348 — Pi packages ship from a fork's release tarballs

## Context

Three `@earendil-works` packages (`pi-ai`, `pi-agent-core`, `pi-coding-agent`)
carried organization-specific changes that upstream had not published. They were
delivered as `pnpm.patchedDependencies`: three patch files, 1486 lines total,
applied to a dist we do not build. Every upstream release meant re-applying the
patches by hand against a new dist, and a missed hunk failed at runtime rather
than at install.

These packages are not UI dependencies. `pi-ai` is the provider SDK the app
streams through, and the patches inside it decide whether hosted web search
works, whether a request that fails while being built is classified as a local
preparation error, and how usage is estimated. Owning that code path was the
point; owning it as an unreviewed binary delta was not.

## Decision

The three packages are published as release tarballs from a fork,
`guanwenbo/pi-ai-fork` (public, MIT, contents are the upstream npm dist plus our
changes), and pinned in the main repository through `pnpm.overrides`. Upgrading
upstream becomes `git merge upstream/<tag>` inside the fork, with a visible
conflict list, instead of a patch re-application.

`blockExoticSubdeps` is disabled repository-wide. pnpm 12 refuses url-resolved
packages in subdependencies, and `pi-coding-agent` depends on `pi-ai`, so the
override cannot be expressed while the guard stands.

Two gates replace the guarantees the patch checks used to provide:

- `check:pi-dependencies` asserts the declared pins still name the fork release
  and that the installed trees match it, so a silent drift back to the registry
  fails here rather than shipping.
- `check:pi-contracts` asserts the installed dist still contains the audited
  markers (`hostedSearch`, `withLocalRequestErrors`, `Retry-After`,
  `hosted_search_update`, and the analytics opt-out). The tarball is now the only
  evidence, so the check reads the artifact instead of a patch file.

## Consequences

**Accepted:** integrity is still bounded — `pnpm-lock.yaml` records `sha512` for
all three tarballs, so a replaced asset fails the install. What is not bounded is
**availability**: if the fork repository, the `v1.9.1-port.1` release, or one
asset disappears, a fresh install fails. Every existing `node_modules` keeps
working, and CI with a warm store is unaffected, but a cold clone is not.
Recovery is to re-create the release from the fork's history, which lives in the
same account; a second offsite copy is not part of this decision.

**Accepted:** the `overrides` pin the *source*, not the instance count. pnpm may
still emit one peer-resolved copy of the tarball per distinct peer set, so
"exactly one build in the tree" is not a property we have; "never the registry's
copy of the same version number" is.

**Accepted:** `blockExoticSubdeps: false` also stops the guard from rejecting a
url, git, or file subdependency introduced by any other package. Vendoring 8.8 MB
of tarballs keeps the guard, and was rejected as the larger ongoing cost.

**Revisit if:** upstream publishes the changes we carry (then drop the fork), or
pnpm ships a per-package allowlist for exotic subdependencies (then restore the
guard).

## Alternatives considered

- **Keep patching.** Same per-release cost as the fork, worse reviewability: a
  patch against generated dist is read by nobody, and a fork's README can state
  what the divergence is.
- **Vendor the tarballs into the repository.** Hermetic and keeps the pnpm guard,
  at 8.8 MB in the tree and a binary blob to commit on every upstream bump.
- **Rewriting imports to a different package name.** Not viable: the names are
  imported across the runtime, and upstream types cross the boundary.