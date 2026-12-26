# ADR 0016: Let a Member lead other Members

- **Status:** Accepted
- **Date:** 2026-12-24

## Context

ADR 0001 made every Member a direct child of the Lead. So every result comes back to the chat of the Lead, also when a second Member only checks the work of the first. Hermes can nest `delegate_task`: a subagent starts others, waits for them inside its call and gets their results. The Board refused those children, because it knew only the Lead as a parent.

This ADR changes that one rule. The Lead stays the hub: `delegation.backend`, the ban on a blocking wait and the ban on `transform_tool_result` stand.

## Decision

A Member has a **manager**: another Member, or nobody, which means the Lead. It is one column, `members.manager`, in schema 10. Nothing in the plugin sets it yet.

- **The host says who started whom.** `subagent_start` names the parent by its task. The start binds when that task is the manager of the Member in the marker and that manager runs at that moment. This is checked in the transaction that writes the Run. The marker only picks the slot, and no text of a model is proof.
- **Everything else is as before.** A child of a Member that does not lead it is recorded as a foreign child and gets no slot. It is refused at Check-in and at each Board call. It is not refused before the dispatch, because that refusal knows only the Lead.
- **The Lead can always act.** Its `continue` keeps the manager, or one step of help would break the lane. A new start by the Lead makes the Member direct, and History says so (`manager`).
- **Retiring a manager ends nobody.** Its Members become direct and work on until the Lead stops them, as a retired Member does today.
- **Work that was cut ends when its manager starts again.** A process that dies reports nothing. The `run_start` row of a Member has the Run of the manager that started it. When the manager gets its next Run, each Run that an earlier one of its Runs started and that is still open ends as `interrupted`, at every level below it. The first turn of that Run names the Members and the call to continue each one.
- **A manager that waits is at work.** Its silence counts from the newest sign of life of the Runs that it started and those started below them, so it is Stuck only when all of them are silent. A Member that the Lead continued says nothing about its manager: a dead manager would look alive.
- **In a lane a `[done]` ends "running".** A child whose Run waits for its siblings shows no work, and must not hide a Stall. A manager that acts on its Members after its `[done]` is at work, until it is silent.
- **A manager that waits takes no seat,** and going on is never refused. It waits while a Run is open that its own open Run started. The `run_start` row says so, and a Run without that note frees nothing. The count can pass the limit for a time.
- **One rule says who acts on a Member:** its manager while it runs and none of its Members does, also after its own `[done]`, otherwise the Lead. A manager that is silent or that a restart cut does not act. A manager starts repairs but accepts nothing: a delivery waits for the verdict of its verifiers, otherwise of the Lead. A Stall always names the Lead, because it needs that nobody runs. The Reject cap calls both, or the manager would start another round of fixes.
- **`[blocked]`** at the start of a post brings it to the Lead's next turn, from any Member. Without the permission `allow_gateway_injection`, nothing wakes the Lead before that turn. With it, the post also wakes an idle Lead (ADR 0002, update of 2026-12-24). Until he answers, he is the next actor for that Member in every reader, also while its manager is free. His answer is a post that calls the Member or its manager, or a later Run of one of them. For a verifier a new delivery of its producer ends the question too, because it checks that one anew. A scout would not be asked again, so its question stays until the Lead answers.

## Consequences

- The store moves to schema 10. An older build refuses it, so the gateway and every command line are updated together.
- `delegation.max_spawn_depth` of Hermes must be at least 2, and 3 for a manager below a manager. Its default is 1. The plugin does not check it.
- After a crash the Runs of a lane stay open, shown as interrupted, until the manager runs again.
- A finished child waits for its siblings before its manager can go on. That is how Hermes joins a batch.
- A child whose parent is stopped can be reported as `failed` instead of `interrupted`. That is the word of the host, and the Board keeps it.
- A Swarm without a manager answers as before, except for `[blocked]`.

## Rejected options

- **The marker or the text of the brief as proof of the parent.** Any subagent can write it.
- **"Another Hermes process" as the sign that a Run was cut.** A gateway and a command line can share a store, and it would end live work of the other one. The lifecycle model shows it.
- **Ending the Members when their manager is retired.** The Board cannot stop a subagent, so it would show ended work that goes on.
- **`confirmed_running` without a `[done]` for every Member.** Direct Members keep the rule that they have.
