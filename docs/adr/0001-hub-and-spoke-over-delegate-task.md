# ADR 0001: Hub-and-spoke swarm over native `delegate_task` + `model_map` (Option D)

- **Status:** Accepted (v1)
- **Date:** 2026-12-09

## Context

We want Antigravity's core Swarm strengths (a durable coordination board with `#seq` cursors and `@mentions`, clear roles, and a read-only visual board) as a native Hermes Agent plugin, without editing Hermes core and without breaking `advanced-delegation` (`delegation.backend: model_map` with per-role `option`, `reasoning_effort`, and `service_tier`).

Static audit and adversarial review against the installed Hermes runtime (`v1.0.0+639.g0186568`, commit `0186568670`) uncovered three structural mismatches when trying to emulate Antigravity's zero-cost peer park/wake inside a pure plugin:

1. **Blocking `swarm_wait` collides with Hermes loop guardrails.** `agent/tool_guardrails.py:38-41,406-411` does not exempt `swarm_wait`: it warns on the 3rd identical timeout call and blocks execution on the 5th (even with `hard_stop_enabled: false`). Each timeout resends the full worker context to the LLM, and `delegate_task(action="stop")` abandons blocked tool threads after 3 seconds (`agent/tool_executor.py:977-1019`).
2. **Mid-run mention footers via `transform_tool_result` corrupt Hermes tool JSON.** `tools/calls.py:377,499` runs `transform_tool_result` even for `execute_code` RPC calls (`tools/code_execution_rpc.py:34`), causing `JSONDecodeError`, breaking `exit_code` failure detection (`agent/display.py:1037-1076`) and `/rollback` mutation tracking (`tools/results.py:1215-1229`), and colliding with other plugins ("first string wins").
3. **`delegation.backend` is single-slot per session.** Registering a custom `DelegationProvider` would displace `model_map` and break existing route-dependent workflows.

### Correction, 2026-12-23

Point 1 gives a reason that no longer holds. Hermes does not end a turn, or refuse the call, because of identical calls: since v0.23.6, and so in every version this plugin supports, a repeated call only gets advice inside its result (`agent/tool_guardrails.py`, module docstring). The reason against a waiting call is that it holds the turn of the caller while nothing happens, and that each repetition spends its iteration limit and sends its context again. The rule stays: no blocking `swarm_wait`.

## Decision

Build v1 on **Option D**: a lean, explicitly hub-and-spoke coordination plugin layered **above** native `delegate_task`:

- Keep `delegation.backend` untouched so every worker keeps `model_map` (`option`, `reasoning_effort`, `service_tier`, fallback providers), `delegate_task(action="continue")`, live transcripts, `session.transcript`, approvals, and the completion ledger.
- Do **not** implement blocking `swarm_wait` in v1. Workers complete their slice, post `[checkpoint]` or `[done]` with `#seq` references, and exit cleanly; follow-ups and fix rounds resume warm via `delegate_task(action="continue")` from the Lead.
  - **Update (ADR 0016):** a Member is no longer always a direct child of the Lead. Another Member can lead it, and then starts and continues it. The rest of this decision stands.
- Do **not** hook `transform_tool_result`. Urgent mid-run redirection uses native `delegate_task(action="steer")`.
- Persist authoritative state in a per-profile SQLite database (`plugin_db("swarm-board", "swarm.db")`, journal mode chosen by Hermes' policy), resolving member identity from runtime `task_id` / validated check-in rather than model arguments.

## Alternatives considered

- **Option A (`delegate_task` + blocking `swarm_wait` + `transform_tool_result`):** Rejected due to the verified runtime failures above.
- **Option B (`ctx.subagent_lifecycle`, as in `KLari1994/hermes-swarm`):** Offers an atomic single tool, native `steer`, and per-worker completion, but `SubagentLaunchRequest` currently drops `reasoning_effort`, `service_tier`, `fallback_providers`, and `daybreak`, has no `continue`, caps at an 8-thread pool, and loses handles on restart.
- **Custom ReAct worker runtime (as in `ezzarw/hermes_swarm`):** Achieves peer wake-up, but reimplements the agent loop outside `AIAgent`, losing `model_map`, `session.transcript`, compaction, guardrails, and approvals.
- **Custom `DelegationProvider`:** Displaces `model_map`.
- **Kanban Swarm v1 / Bot Mode:** Static cross-session DAG or permanent named profiles — different lifecycle than ephemeral in-session squads.

## Revisit triggers

Re-evaluate moving execution to `ctx.subagent_lifecycle` (Option B) if upstream Hermes adds first-class `option` (or `reasoning_effort` + `service_tier` + fallbacks) and `continue` support to `SubagentLaunchRequest`, or adds a public durable park/input primitive for subagents.
