# ADR 0007: Member presets resolved at enlist time

- **Status:** Accepted
- **Date:** 2026-12-23

## Context

A Member is defined per Swarm: the Lead writes each `members` item, including its brief, in the
`start` or `enlist` call. Operators who run the same kind of Swarm repeatedly, for example a
Talos node change checked by an independent verifier, restate the same role, route, write set and
brief every time, with drift between runs. The plugin already keeps the operator's conventions
out of the system prompt (the prompt section stays byte-stable, and `/swarm` lessons live in an
optional `swarm-ops` skill), and ADR 0003 defers features that add state until real v1 usage.

## Decision

Add a read-only **presets file** per profile: a mapping of Member name to definition in JSON or
YAML, `members.yaml` beside the Swarm Board database unless `member_presets_file` names another
path. `swarm_admin(action="presets")` lists it. In `start` and `enlist`, a `members` entry that is
a bare string, or an object with a `preset` key, expands to that definition: the preset supplies
`role`, `option`, `workspace_policy`, `owned_paths` and `brief`; the entry's own fields win; `name`
defaults to the preset's name. Expansion happens before the existing validation, so a preset can
never produce a Member the plain contract would refuse.

- **Fail-open, with a warning.** A missing file turns the feature off. An unreadable or
  unparseable file, a definition with an unknown or mistyped field, and a preset name that is not
  defined each add a warning to the tool result; none refuses a Swarm. A preset with a wrong field
  is dropped whole rather than enlisting with a silent default.
- **No new state.** The file is read on each call that needs it and never written. Nothing is
  cached, nothing runs in `register(ctx)`, and `swarm_board/core/` stays untouched.
- **No tool grants.** Members are `delegate_task` children (ADR 0001), so a preset shapes behavior
  through its brief and picks a model route through `option`. Per-Member toolsets would need a
  per-task toolset argument on `delegate_task` or a move to the subagent lifecycle API, and are
  out of scope.

## Consequences

- The Lead learns presets from the tool result, not from the system prompt: the `coordinator`
  skill asks for one `presets` call before the first `start` of a session, and prompt caching is
  unaffected.
- The Desktop pane shows a preset-built Member like any other; its brief is a Board post.
- Reusable procedures still belong in skills. A preset says who a Member is and what it is asked
  to do here; a skill says how the work is done.
