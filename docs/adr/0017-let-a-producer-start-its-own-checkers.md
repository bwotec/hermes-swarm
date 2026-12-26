# ADR 0017: Let a producer start its own checkers

- **Status:** Accepted
- **Date:** 2026-12-24

## Context

[ADR 0016](0016-let-a-member-lead-other-members.md) lets a Member lead others, and nothing set a manager. Meanwhile each round of a review passes through the Lead: the delivery comes to its chat, it starts the verifiers, gets a result from each, and continues the producer.

The danger of a shorter way is plain. Whoever starts a check also writes its task, and a producer that writes the task of its own check can steer it.

## Decision

With the setting `division` on `checkers`, a producer leads the verifiers and scouts whose brief names it.

- **The brief decides, read by one function.** The names are read by the function that places Members in Groups. In one entry with `tasks` each checker goes by the shared part and its own part, while the pane keeps the whole entry in one Group. `start` and `enlist` write the manager in the transaction that creates the Member. No field of a call can name a manager.
- **When in doubt, the Lead leads.** A verifier stays with the Lead when its brief names no producer or two, when that producer is retired, when Hermes lets it start nobody, or when it writes in one checkout beside another writer with `paths`: its checker would test files that others still change. The answer says which one it is. When a second writer with `paths` joins later, the checkers of the first that never had a Run go back to the Lead in the same transaction, and the answer has their envelopes.
- **The answer names only whom the Lead dispatches,** and lists who starts the rest. A checker for a stopped producer comes with the call that continues that producer.
- **`lane` says what is next.** After its `[done]` and in each `swarm_read`, a producer gets one sentence and the exact calls. They come from the store each time, so they are the same after a compaction, a stop or a crash. A checker or a scout that a crash cut off has its call there too. A scout that failed is sent once more; one that was stopped on purpose, or that ended by itself without a `[done]`, is not. A check that can still be sent comes before a repair, because a repair opens a new delivery and nobody would judge this one.
- **The plugin writes the whole task text.** The producer sends the marker of the checker and the number of its own `[done]`. The `tool_request` middleware puts the text in their place, with the option of the checker's own record, and `pre_tool_call` compares. Anything else that could carry words is refused: another text, a field that is not known to be harmless, the old single-goal form of `delegate_task`, a steer. When the Board is too busy to compare, the call is refused with the word to send it again. A refusal names a Member only to a caller of the same Swarm: for any other, the id of a checker is an unknown one, and Hermes decides.
- **A blocked checker waits for the Lead.** Its `[blocked]` post asks him, and it can wake him (ADR 0002). A producer that started it again at once would use up one of its two Runs and wake the Lead a second time, with nothing changed. So `lane` has no call for it until the Lead answers: with a post that calls the checker or the producer, or with a new Run of one of them. A new `[done]` opens every check again.
- **A verdict counts as before.** Only a verifier gives one, and the author comes from the runtime. Every checker judges every delivery. `lane` asks the same rule as the state in the pane: a verdict is about the delivery that stood when the Run of the checker began. An ACCEPT of a Run that began in the second of the `[done]` does not count, and that checker is due once more. An ACCEPT of the Lead settles a REJECT, and then no repair is asked for. A continued Run that ends without a post counts as a new delivery, but not when the producer started checkers in it: then the older `[done]` stands with their verdicts, also when the Lead takes one of them over later. `lane` says the same as the pane, and asks an accepted producer that changes the work for a new `[done]`.
- **The Reject cap ends the checks of that Run.** `lane` has no more calls and the guard refuses any, also after a new `[done]`. A new Run, which the Lead starts, can go on with another approach. Two Runs of a checker without a verdict on one delivery end them too, when no other check is due and nobody rejected.
- **The Lead is told when a producer ends before its checks,** in the summary of its next turn: each such producer with its subagent id, who did not check, and the call that goes on. Only when that does not fit does a count stand for the rest.
- **The value at the start of a Swarm stays with it,** in its `swarm_start` row. Turned on, the setting changes no Swarm that runs. Turned off, new checkers stay with the Lead, and those that have a manager keep it, except beside a second writer: to take them away would leave a producer waiting for calls that are refused.

The setting is on by default, as `lanes` ([ADR 0018](0018-form-lanes-with-a-sub-coordinator.md)), as far as Hermes allows the depth. The operator decided this on 25 December 2026, after a trial. There is no new column.

**Quiet where Hermes does not allow it.** With the default and a depth of 1, or with the switch of Hermes off, a Swarm works as with `off`, and no answer says anything about it: nobody asked for a division. `doctor` has the form in effect, every reason and all that is needed to allow more. When the operator set the value himself, the answers of `start` and `enlist` say what is missing.

## Consequences

- The chat of the Lead gets one result for a piece of work and its checks, when the producer ends.
- The producer holds its context through all its checks. A check that outlasts the prompt cache of the provider makes its next request dearer.
- The first checks run side by side. A repair continues the checkers one after the other, because Hermes runs one `delegate_task` of a subagent at a time.
- **The plugin cannot make a producer do anything.** It cannot end a Run, and it cannot make a producer repair or start its checks. It says what is next, gives no other call and refuses the rest.
- With the setting off, a busy Board refuses nothing, so nothing changes for those who turned it off. That includes a Swarm that was divided before the setting went off: for that moment a free text of its producer can pass.
- A checker that already had a Run stays with its producer when a second writer joins, because the producer may be waiting for it. It can then test files that the other writer still changes.
- With the setting in effect, a Board that another program locks refuses a `continue` or a `steer` of any subagent for that moment, also of one in no Swarm. The same call goes through again after it.
- A producer that leads very many checkers gets calls so long that its `swarm_read` has no room for posts. With 80 checkers it still moved on, with 120 it did not.
- When Hermes builds a producer without `delegate_task` although its configuration allows it, its checkers go back to the Lead. A checker that is enlisted later in that Run still joins it, and the Lead has to start it.
- [ADR 0018](0018-form-lanes-with-a-sub-coordinator.md) adds the value `lanes`, for several producers in one call.
- `delegation.max_spawn_depth` must be 2 or more. Its default is 1, and then every checker stays with the Lead.
- After the update, new Swarms of an operator with a depth of 2 or more are divided, unless he set `off`. A Swarm that runs is not changed.

## Rejected options

- **The producer writes the task and the plugin checks it for bad words.** No list of bad words is complete.
- **A tool of the plugin that starts the checkers.** The plugin would need a dispatch of its own beside `delegate_task`, which [ADR 0001](0001-hub-and-spoke-over-delegate-task.md) rules out.
- **Only the checkers that rejected judge a repair.** It is cheaper, but an ACCEPT belongs to one delivery, and a repair can break what another checker had accepted.
- **Give the checkers back to the Lead when the setting goes off.** The producer is in the middle of a check at that moment.
