# ADR 0006: Disjoint writers in one checkout

- **Status:** Accepted
- **Date:** 2026-12-16

## Context

ADR 0002 decided "one writer per wave" for code edits in one repository and rejected several concurrent writers on one checkout through prompt ownership rules. Two writers in one checkout collide when they edit the same file, when one rewrites a generated output the other reads, or when both run git (`.git/index.lock`, a commit that sweeps in the other writer's half-done files).

Serializing writers costs wall time when the slices are independent. The `paths` workspace policy already let the Lead store each Member's `owned_paths`, but the plugin checked nothing, and the roster warning told the Lead to dispatch one writer per Wave whenever two workers shared a checkout.

## Decision

Several Members may write in one checkout at the same time when the plugin has checked that their declared write sets are disjoint and exactly one participant runs git:

1. **Write set.** For a Member with `workspace_policy: "paths"`, `owned_paths` is its write set: every path it may create, change or delete, generated outputs included. An entry is a literal path relative to the checkout root and covers everything under it. `start` and `enlist` refuse an empty, absolute, `..` or glob entry. Entries are compared after normalisation (`./` and `.` segments, repeated and trailing `/`) and without regard to letter case, so the rule also holds on a case-insensitive file system.
2. **Refused overlaps.** `start` and `enlist` refuse, in the transaction that would create the Members, a `paths` Member with an empty write set and two `paths` Members that are not killed whose write sets overlap (an equal entry, or one entry inside another). A stopped Member counts because the Lead can resume it. `inherit` and `worktree` Members keep their `owned_paths` stored and unchecked. The rule does not depend on `delegation.worktree_isolation`.
3. **One git owner.** The git owner is the Member whose write set contains `.git/`; the overlap rule makes a second one impossible. When no Member claims `.git/`, the Lead is the git owner. Every other writer runs no git command. The envelope header of a `paths` Member lists its write set and says whether it owns git or who commits; `start` and `enlist` refuse a write set whose header would pass the post size limit.
4. **Warning and status.** The same-checkout roster warning fires only when the writers sharing the checkout are not all `paths` Members, and it names the three safe choices: disjoint write sets, one writer per Wave, or a worktree per writer. `notes` and `swarm_admin(action="status")` name the git owner (`git_owner`, a Member name or `coordinator`) when the Swarm has `paths` Members.

The plugin does not intercept commands: the no-git rule and the write-set boundary reach Members through the envelope header and the skills. Ownership boundaries coordinate Members; they add no constraint to the product being built.

This decision replaces the "safe write concurrency" item of ADR 0002 for writers with disjoint write sets. ADR 0002 stays unchanged as the record of the earlier decision; one writer per Wave and per-writer worktrees remain valid choices.

## Alternatives considered

- **Keep one writer per Wave.** Rejected: independent slices wait for each other and the Swarm takes longer for no safety gain once write sets are checked.
- **A `git_owner` flag per Member.** Rejected: it needs a schema change, and it could disagree with the write sets. Deriving the owner from `.git/` in a write set needs no new field, and the overlap rule already forbids two owners.
- **Glob patterns in write sets.** Rejected for now: overlap between two globs is hard to decide exactly, and a wrong answer lets two writers collide.
- **Enforce the no-git rule by intercepting tool calls.** Rejected: it would need the plugin to inspect every terminal command of every Member, a far larger surface than the Board it adds.

## Revisit triggers

- Members routinely need glob-shaped write sets (for example, one file type across many directories).
- Real Swarms show writers running git despite the envelope and skills.
