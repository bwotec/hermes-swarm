# ADR 0011: Record the kind of a Member's last action

- **Status:** Accepted
- **Date:** 2026-12-23
- **Changed:** 2026-12-23, it is on by default (see [Change of the default](#change-of-the-default-2026-12-23)); 2026-12-24, it follows within seconds (see [A second place](#a-second-place-2026-12-24))

## Context

A Member can read, edit and test for minutes without a Board post. The plugin already records when a Run last used a tool, at most once per 60 s. The operator sees that the Member is alive, but not what it does.

Hermes calls `post_tool_call` after each tool with its name, arguments and result. The arguments and results can hold private data.

## Decision

- **Only a kind is stored:** `read`, `edit`, `run`, `search`, `delegate`, `board` or `other`. It comes from an exact match on the tool name (`swarm_board/core/actions.py`). Any other name, MCP tools included, is `other`. Arguments, paths, results, errors, the tool name itself and reasoning are never stored.
- **It is off by default.** The setting is `show_last_action`, and only `true` turns it on. When it is off, the activity write stores no kind and erases an old one, and the API leaves the fields out.
- **It adds no write.** The kind goes into the same statement as the activity time, with the same limit of one write per Run per 60 s.
- **The age belongs to it.** The API sends the kind with the recorded time. A newer action may exist, and no text may say that something is happening now, because the hook runs after the tool.
- **It has no expiry of its own.** The engine projects it only for a row whose state is `working`. A Run that stops, or is silent for long enough to be Stuck, loses it by that rule. The Stuck state uses the same rule, so the two never appear together.
- **It is sent in one place.** Only the Overview row of a working Member carries it. The Run rows of the detail and the Raw export keep the fields they had, so no reader can show the kind of a Run that is stopped or silent.
- **The post before the Run is derived, not stored.** Until the first step, the pane can name the newest post addressed to the Member before the Run started. That says who contacted the Member last, not what caused the Run.

## Change of the default (2026-12-23)

The owner decided that a new install shows the last action. This replaces the point "It is off by default" above, which stays as the record of the first decision.

- **It is on by default, and a value that says off turns it off:** `false`, `0`, or the text `false`, `off`, `no` or `0` in any case, with or without blanks around it. YAML gives an `off` typed by hand as text, and whoever wrote it means off. No stored value, `null`, any other value and a configuration that cannot be read all mean on.
- **One rule for every reader.** The hook and the API use the same function, `on_by_default` in `swarm_board/core/settings.py`, so they agree, and the pane follows the API.
- **Off works as before:** the activity write stores no kind and erases an old one, and the API leaves the fields out.
- **What is stored does not change:** one of seven words with a time, at most once a minute for each Run.
- **The accepted cost:** when a broken `config.yaml` is the reason, Hermes goes on with the last good settings, so off stays off. Only when Hermes gives no settings at all is an operator who turned it off recorded, until they can be read again. The next write after that erases the word.

## Where it is stored

Schema 6 does not change. The kind uses `member_runs.summary_redacted`, a column that was always empty because the plugin stores no summaries. Ending a Run already clears it, and a Run that the Member itself ended holds `awaits_stop` there until its stop comes (ADR 0009). Only the write and the row parser know the column: the parser reads it as `last_action_kind`, accepts nothing but the seven kinds, and keeps `summary_redacted` empty in every payload.

An older build that knows schema 6 can open the store, and clears the kind when a Run ends. Until then its Run rows show the word under the old field name, and its activity writes renew the time but not the word. The accepted cost is a column name that does not describe its content. If a later schema step rebuilds this table, the kind should get its own column.

## A second place (2026-12-24)

The operator has to see what a Member does now, also while a long tool runs. This replaces the points "It adds no write" and "no text may say that something is happening now" above, and the first two points under "Consequences" below. It also narrows "It has no expiry of its own" and "It is sent in one place": the kind is sent beside the rows too, in `live_actions`, the last result only for a working Member, a tool that still runs also for a silent one.

- **The start of a tool counts too.** The hook `on_tool_start` comes after the approval and before the tool. Only the same kind and the second are kept.
- **A silent Member names only a tool that still runs,** in words that do not call it work: `Started at 14:02, no result since · command`. That explains the silence, and the Member is Stuck as before.
- **What happens now lives in a small file beside `swarm.db`,** one for each Hermes process, not in the store. Each write of the store makes the next poll read everything again: on a large Swarm about 310 ms and 35 statements, against 45 ms and none. Once a second would undo the short write lock and the cheap poll. The store keeps its one write a minute, which the rules for Stuck and Stall read.
- **The file is a hint.** It has no lock and no sync, nothing but the pane reads it, and it may be deleted at any time.
- **One write and one wake of the panes a second,** for all Members of a process together. One short-lived thread writes, and the sender of the [event after a write](../operations.md#the-event-after-a-write) wakes the panes from its own. So no hook waits, and a client that takes nothing holds no write.
- **A tool only runs while its process lives.** That is judged as for the turn of the Lead. When it cannot be judged, the last result stands.

Rejected: a write a second in `swarm.db` (the cost above); a second SQLite file (a lock and a schema for a hint); sending the kind with the event (it reaches the Desktop clients of every profile).

## Consequences

- During a long command the recorded action is the previous one, with a growing age.
- After a restart or a skipped write, the recorded action can be almost two minutes behind.
- A new Hermes tool reads `other` until it is added to the table.

## Rejected options

- **A new column, `last_action_kind`, in schema 7.** The clean name, but a one-way step for the whole store, for a feature that starts off: a build that knows only schema 6 refuses the migrated file, and going back needs a copy of `swarm.db` made before it.
- **Read each transcript when the pane asks.** It needs no store, but one read per visible Member at each poll.
- **Show only the age.** It leaves the question open: reading, editing or testing.
- **One audit row per action.** It is a second write, and it fills History with rows that nobody asked for.
- **Keep the kind in memory.** A restart loses it, and the API reads the database.
- **Guess the kind of an unknown tool from its name.** Another plugin or server could then choose the word that the pane shows.
