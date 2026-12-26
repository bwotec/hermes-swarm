# ADR 0007: Record derived thread transitions instead of asking agents to mark them

- **Status:** Accepted
- **Date:** 2026-12-17

## Context

The Plan never stores progress: thread and task states are derived from the owners' live state. Operators still need to know exactly when a thread started and finished, and the Desktop pane's Overview shows each thread's state but not when it changed or how long it has been going. Estimating from Members' Runs would be inexact, and the maintainer chose exact times.

## Decision

Record the moment the derived state of each thread and task changes (leaves Queued, reaches Done, leaves Done) as append-only events, written on the server during Board writes in the same transaction as the write that moved it. The Plan itself stays free of status keys, and agents do nothing new. The Swarm detail answer exposes each thread's and task's first start, last end and reopened flag from those events. Swarms created before this change show no thread times, because the transitions cannot be reconstructed safely from history: some inputs to the derived state are not historized.

A thread keeps its identity across Plan replacements through an optional `id` that the Lead may write. Without an `id`, the thread's title is its identity. Tasks follow the same rule within their thread. A Plan in which two threads, or two tasks of one thread, share an identity is refused, so recorded times never mix. A new thread or task added to the Plan starts fresh, and a task moved to another thread starts fresh too.

## Alternatives considered

- **Explicit start and done marks from the Lead or Members.** They would be exact per task, but every missed mark becomes a missing or wrong time, and the skills would need another rule that agents must remember. The cost of our choice is that a task's times are its owner's: when one Member owns several tasks, those tasks share times. In 45 real Swarms this affected 6 of 133 tasks, always within one thread.
- **Reconstructing times from existing history.** Inputs to the derived state are not all historized with exact transition times, so a backfill would guess. Existing Swarms stay without times; the plugin records only transitions caused by writes after the upgrade.
- **Storing status keys in the Plan.** Rejected from the start: the Plan stays free of status fields, and derived state remains deterministic from live state.

## Revisit triggers

- Agents begin marking work directly in the Plan instead of on the Board, so explicit marks become reliable enough to outweigh their upkeep.
- A shown state gains a write path whose transitions cannot be captured in the write that caused them, or a derived state needs a fourth transition kind.
- One Member routinely owning tasks in several threads makes shared task times misleading.
