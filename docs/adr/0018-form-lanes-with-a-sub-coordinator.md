# ADR 0018: Form Lanes with a sub-coordinator

- **Status:** Accepted
- **Date:** 2026-12-25

## Context

[ADR 0017](0017-let-a-producer-start-its-own-checkers.md) gives the Lead one result for a piece of work and its checks. With six pieces he still starts six producers, gets six results in his chat, and holds all of them in mind at once.

## Decision

With the setting `division` on `lanes`, everything of `checkers` holds. When many subagents are at work and one call of `start` or `enlist` brings two or more pieces of work, the plugin also forms Lanes. A Lane is some producers under a sub-coordinator that the plugin enlists. The Lead starts only that one.

- **From `lane_size` subagents on, 8 by default.** From some number on one Lead loses the overview, and the operator chooses it. The count is over the Swarm, with the Members of the call: those that are enlisted and not started yet, or running. The Lead and the sub-coordinators do not count. In 510 recorded calls of `start` and `enlist` only 5 brought eight Members or more, so a count of one call would almost never apply. Below the number each producer starts its own checkers.
- **A piece counts only with a checker of the same call.** Producers without one stay with the Lead, so a small Swarm without checkers works as before. One entry with `tasks` is one Group and stays whole.
- **`lane_size` is also a size to aim at, never a refusal.** It counts the producers and the checkers that they lead in this call. Producers that name each other in their briefs, and those of one entry, stay in one Lane, also when they are more. A Lane has two pieces, also above the size: with one it would be none, and a small number would never form any. A last Lane with one piece gets a second one from the Lane before it, or its piece goes to the Lead. A later call forms its own Lanes, and a Lane that runs gets no new piece.
- **The plugin enlists and briefs it** in the transaction of the call: named after the job `orchestrate`, on the route of that name, or on the default one. Its brief is a public post that says what it does and does not do.
- **The store calls it a `scout`; every reader says "sub-coordinator".** A new role would need a schema step. It is known by one fact: a `scout` that leads a `worker`. A `scout` gives no verdict, and so neither does a sub-coordinator.
- **It takes no seat.** The Lead did not ask for it, so it never causes a refusal.
- **`lane` tells it what is next,** from the store each time: start its producers, as many at once as one call takes, continue one that stopped early, report. A producer is continued once for the same delivery, or once before the first one, and once more after an answer of the Lead. A Run that was interrupted is no try. It leaves alone who is blocked, who was stopped on purpose, who is at the Reject cap, and who failed for a reason that another try does not repair.
- **A stop on purpose lasts until the Lead continues that Member himself.** One rule holds for producers and scouts. An interrupted Run was cut, and goes on, when the plugin itself ended it because Hermes never reported its end, or when Hermes reported that the Run of the manager that started it broke off too, at most 150 seconds later. That is the longest that Hermes takes to end a manager that it interrupts. Any other interrupted Run counts as stopped on purpose, and the report has the call with which the Lead continues such a scout.
- **It writes to its producers and to nobody else.** The plugin puts the whole task text behind the marker and keeps the words that the sub-coordinator added. A start of anybody else, a message to a checker and every action of `swarm_admin` are refused, with who can do it.
- **What the Lead gives a Member of a Lane also reaches its sub-coordinator** before it judges the result. A post that calls the Member calls the working managers above it too. A `steer` or a `continue` leaves one system post that says that there was one, not what it said.
- **A question goes past it.** A `[blocked]` post asks the Lead at every depth (ADR 0016). Until he answers a producer or one of its checkers, `lane` continues nobody of that piece, before and after the delivery. A producer that still runs goes on with what does not need the answer.
- **Its report names each producer.** `lane` has the line of each one from the Board, with each scout that is still without findings: such a piece is never only "accepted". A `[done]` that leaves one of them out is asked for again. So is a report that is older than a verdict, a delivery, an answer of the Lead or the end of a Run of a producer. A read alone asks for nothing. Before that, the Lead reads the state of each Group with a new post once in the summary of his turn, under "work in progress" when nothing else needs him. A Group that was only counted there has its line in the next turn.
- **Every early end leaves a way on.** After a failure, a stop or a restart the Lead continues the sub-coordinator, and `lane` has the calls for the rest. The answer of `kill` lists its producers with the call for each, and each scout that is still without findings. The answer of `close` has one stop for a whole Lane.
- **One place says what is open.** `core/lane_state.py` gives each verifier and scout of a piece one state and the number of the post that led to it. The producer, the sub-coordinator and the report read it there.

The Swarm keeps the value that it began with, as in ADR 0017. `lane_size` is read at each call. `lanes` is the default of `division`: the operator decided so on 25 December 2026, after a trial. There is no new column.

## Consequences

- One more agent for each Lane. While it waits it uses no tokens, but it holds a thread and a session. A Lane of eight subagents is nine open sessions.
- It is no saving. In the trial, with three producers, the Swarm used about a third more tokens than with `checkers`. Larger Swarms were not measured.
- A Member that was enlisted and never started counts as at work until it is started or retired, also days later.
- A finished piece reaches the Lead with the report, so it waits for the slowest one of its Lane.
- `delegation.max_spawn_depth` must be 3 or more. With 2, or when the route of the sub-coordinator may start nobody, the division is that of `checkers`. With 1, the default of Hermes, it is that of `off`. The answer says why when the operator set `lanes` himself; `doctor` always does.
- A sub-coordinator that the Lead starts anew, instead of continuing it, has a new conversation, and Hermes lets it continue none of the older Members. The Lead continues those himself.
- When a Member is stopped on purpose and its manager breaks down within those 150 seconds, the store cannot tell the stop from a cut, and the Member goes on.
- After a crash in which Hermes still reported the end of a Member but not that of its manager, nothing proves a cut, and the Lead continues that Member himself.
- When a sub-coordinator is retired, its producers are the Lead's. Who led a finished Lane is then only in the History.
- An answer that the Lead gives only in the message that continues the sub-coordinator is not on the Board. The plugin then tells the producer to look for the answer, and to ask again when there is none.
- Findings of a scout can change work that was accepted already. When a producer comes back only for its scout, its checks open again in the same Run.
- As in ADR 0017, the plugin says what is next and refuses the rest. It cannot make an agent follow it.

## Rejected options

- **A Lane for every producer.** Three lone producers would cost one more agent and save nothing.
- **Pass on the text of a `steer`.** It can hold what the operator said in private. A changed task goes on the Board.
- **Let the sub-coordinator accept.** It leads the producers, and an ACCEPT must come from somebody who checked.
- **Lanes inside Lanes.** Each level costs one more agent that only waits, and no Swarm so far was that large.
