# ADR 0002: Batch completions, workspace isolation, and wake defaults

- **Status:** Accepted (v1)
- **Date:** 2026-12-09

## Context

Three operational defaults in Hermes directly affect how swarms behave without modifying `config.yaml`:

1. `delegation.independent_completions` defaults to `false` (`agent/subagents/batch.py:429-438`). When `false`, all tasks in one `delegate_task(tasks=[...])` call form a single unit, and both `subagent_stop` and parent completion fire only after **every** task in that call finishes.
2. `delegation.worktree_isolation` defaults to `false` and is profile-global (not per-task). Multiple concurrent writers on one checkout collide on `.git/index.lock`, build caches, and overlapping edits.
3. `ctx.inject_message` outside the CLI REPL requires an explicit operator opt-in (`plugins.entries.<id>.allow_gateway_injection: true`).

## Decision

Keep v1 100% functional with **zero required edits to `config.yaml`**:

1. **Wave separation under `independent_completions: false`:** Design the default workflow around distinct waves (e.g., producers wave → verifier wave → `continue` fix wave) and warn if a producer and a dependent verifier are mixed in the same batch while `independent_completions` is `false`. Support `independent_completions: true` automatically whenever the operator chooses to enable it.
2. **Safe write concurrency:** Use wide parallel fan-out for read-only work (research, audits, reviews, verification). For code edits in the same repository, default to **one writer per wave**, or use `delegation.worktree_isolation: true` when parallel writers are explicitly desired.
3. **Native completion + UI chip wake:** Rely on native `delegate_task` completion delivery, a Desktop status-bar chip, and `pre_llm_call` board summaries on the Lead's next turn. Keep `ctx.inject_message` (`allow_gateway_injection: true`) out of v1 requirements.

## Alternatives considered

- **Flip `delegation.independent_completions: true` globally now:** Rejected for v1 because it changes delegation semantics for every non-swarm workflow in the profile before the plugin is even proven.
- **Allow multiple concurrent writers on one checkout via prompt ownership rules:** Rejected due to real git/cache/file conflicts observed in community prior art.
- **Depend on `allow_gateway_injection: true` on day 1:** Rejected to keep first-run setup genuinely zero-config.

## Revisit triggers

- **Enable `delegation.independent_completions: true`** when interactive multi-stage swarms show measurable idle time waiting for slow siblings before dispatching verification or follow-up fixes.
- **Add per-task worktree orchestration** if upstream Hermes exposes fail-closed per-task `working_directory` / `worktree_isolation`.
- **Add opt-in `ctx.inject_message` auto-wake** if real usage shows idle Lead sessions missing urgent board updates outside active `delegate_task` completions.

> **Update 2026-12-16:** the revisit trigger for `delegation.independent_completions: true` was met by measurement. An internal 10-task benchmark found no review starting before its producing Wave had finished, with verification starting a median 215 s into a task against 77 s for a reference multi-agent tool. `hermes swarm-board doctor` now recommends `true` while the value is `false`. Decision 1 still holds: the plugin requires no configuration edit, never makes one, and works with either value.

> **Update 2026-12-24:** the revisit trigger for `ctx.inject_message` was met by ADR 0016. While a lane works the Lead is idle, and a Member that needs him waited until the whole lane ended. With `allow_gateway_injection: true`, a post that opens with `[blocked]` now puts one message in the chat of an idle Lead. Nothing else does. Decision 3 still holds: the permission is off by default, the plugin never sets it, and everything works without it.
>
> - **The claim comes before the send,** in the record of what the Lead does, in one transaction. A process that dies between the two loses the message. That is better than two messages, because the post still reaches the next turn.
> - **The end of a turn looks too,** for a post that was written during it and that the Board has not marked as read. The hook runs before Hermes counts the chat as idle; Hermes then queues the message. It goes out in a thread, so the hook waits for nothing. The claim also keeps up to which post it covers, so a turn that ends without reading starts no loop. A turn that was stopped sends nothing, because whoever presses Stop wants quiet.
> - **The key of the chat comes from the call of the Member,** which Hermes runs in the context of the Lead's chat. It is used only when it names the session that leads the Swarm. So a messenger is left out: its key names a place that can hold another conversation.
> - **Rejected:** a watcher that polls, a message for each Mention or `[done]` (each one costs a turn with the whole history), and the text of the post in the message (it would come in as words of the operator).
