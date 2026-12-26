# 0008. Refuse unrostered dispatches by an active Lead

Status: accepted

## Context

In a live Swarm the Lead dispatched eight review, QA, design and debugging subagents without enlisting them. The operator could not see their work on the Board, in Members or in the Colony. Instructions in the coordinator skill alone did not prevent this.

## Decision

After the routing middleware, a `pre_tool_call` hook checks the Lead's `delegate_task` spawn. Every task needs a marker for a non-killed Member of this active Swarm. An otherwise unmarked goal may carry `[swarm:outside]` for unrelated work. The plugin does not record that child. Members' own delegations are outside the guard.

One missing marker blocks the whole batch before dispatch. The result lists zero-based task indexes, suggests an `enlist` call with unused job names and routes, and offers Plan threads and ownerless tasks. The Lead can change the suggested placement, enlist, then resend the goals with the returned envelope headers. The hook never enlists or changes arguments.

This reverses the v1 observe-only hook precaution. ADR 0001 and AGENTS.md rule 4 still stand: no blocking wait, no tool-result transformation and no replacement delegation backend. ADR 0005 still owns route selection.

## Failure boundary

Hermes runs this hook for every tool. It fails closed on a 30-second timeout, then suppresses the callback for 60 seconds, blocking tools across the profile. Other tools and non-spawn actions return immediately. Successful admin calls and the existing pre-LLM lookup maintain a profile-scoped, in-memory Lead hint, including after a restart. The guard checks the runtime caller, not arguments. Without a hint it passes without opening SQLite.

A hint never authorizes a veto. The hook rechecks the active session and roster through the initialized Board with a 50 ms SQLite busy timeout and no retries. A short empty immediate transaction detects an existing writer even in WAL mode. Errors, locks and missing state all pass without a directive. This is a coordination aid, not an authorization boundary: a busy Board or a cold process before its first Lead observation can miss a dispatch.

## Check-in after a missed dispatch guard

The guard remains advisory. Check-in enforces assignment independently. At `subagent_start` the Board records the direct child and, if the goal marker names this Swarm, its Member name in the same `lead_child` History entry. The Board still records unmarked direct children to classify their descendants, not to give them a slot.

A direct child may claim a planned slot only if its recorded marker names the slot or the slot's latest `member_dispatch` identifies that task. The task may also check in again to its own slot. The runtime supplies the task id. The `member` argument only selects the slot to check. If an older child missed binding and has neither a recorded name nor a matching dispatch, the Lead must dispatch it again.

**Update (ADR 0016):** a child that the manager of a Member started has the same rights as a direct child, for that Member only. It is recorded as `managed_child`.

## Alternatives

- Recording and showing Helpers would leave a second class of agents without Member coordination.
- Auto-enlisting at dispatch would choose assignments for the Lead and start children without the corresponding envelope.
- A skill-only rule leaves the observed gap open.
