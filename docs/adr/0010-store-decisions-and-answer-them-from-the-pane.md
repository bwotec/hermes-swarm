# ADR 0010: Store Decisions and answer them from the pane

- **Status:** Accepted
- **Date:** 2026-12-21
- **Changes:** ADR 0003, which kept the Desktop pane read-only with no `POST` route

## Context

A Lead often needs choices from the operator that can wait: which option to build, whether to install something, what to leave out. Today those questions sit in the chat transcript or in Board posts. They scroll away, nothing counts them, and an answer given in one place is hard to match to its question.

The operator wants every open question of a Swarm in one tab, answered in one Send that reaches the Lead.

## Decision

A **Decision** is a row in the profile's `swarm.db`: title, summary, options, the Lead's recommendation, optional details and evidence, a status (`open`, `answered` or `withdrawn`) and a revision. Only the Lead asks, revises and withdraws. Only the operator answers.

### Schema 6 is a one-way door

- Schema 6 adds the `decisions` and `decision_images` tables and one index. It changes no existing row.
- The first process that opens a schema 5 store migrates it, whether that is the gateway, the dashboard or the CLI. The step runs in one `BEGIN IMMEDIATE` transaction, so a second process waits and then finds schema 6.
- A build that knows only schema 5 refuses the migrated file. Going back needs a copy of `swarm.db` made before the upgrade, and loses what was written after that copy (`docs/operations.md`, "Restore a pre-upgrade backup"). The plugin does not make that copy itself.

### Each write is one transaction

- A write changes the row, appends one Board post, raises the Swarm revision and adds one audit row. All of it commits or none of it does. The audit row holds numbers only, never text.
- The Board stays the readable history. A title or withdrawal reason appears in its post; the text of a note does not, and the post shows only `(note)`.
- Mentions and refs on these posts are set by the code, never read from the text. A title that contains `@all` notifies nobody. The answer post mentions exactly `@coordinator`.
- Closing or abandoning a Swarm withdraws its open Decisions in the same transaction.

### An answer is recorded once

- Each item of a Send names the revision the operator saw. It is stored only if the Decision is still open at that revision. Other items are skipped and reported, and the rest commit.
- A Send carries a batch key. Repeating it returns the stored result and writes nothing, even after the Swarm closed, so a lost response is safe to retry.
- A stored answer is final. To reopen the subject, the Lead asks a new Decision.

### A request for context is not an answer

- The operator can ask the Lead for more context on one open Decision. The Decision stays open; the request belongs to the revision the operator saw, and the next revision ends it.
- It is a Send with that one item, so it has the same key, the same check on the revision and the same safe retry. Its Board post mentions exactly `@coordinator` and never shows the operator's text.
- Schema 6 does not change. The request is stored as JSON in the row's `batch_key`, which is empty on an open Decision and names the last Send that wrote to it. An answer overwrites it. A key of its own in `body_json` was tried and dropped: a build that knows schema 6 but not requests then refuses every revision of that Decision.
- A question of the operator is one of the wishes, `question`, and the only one that needs a text. It got no kind of its own, because it has the life of a request: the Lead answers it by revising the Decision. A build that knows requests but not this wish stores and revises it like the others, and refuses a new one with `400`.

### Refusing every option

- The operator can refuse all the options of a Decision in two ways, and neither needs a new route, column or schema.
- **Other options** is a request for context with one more wish, `options`. The Decision stays open until the Lead revises it. The pane offers it apart from the other wishes, because the Lead must then write new options, not explain the old ones.
- **A discard** is an answer whose choice is `discard`, which is no option key. It is final and stored like any answer, so a repeated Send, a race with another answer and a closed Swarm need no rule of their own. A build that knows schema 6 but not discards lists it as an answer, will not revise or answer it again, and can close its Swarm. Its pane shows the bare word `discard`, and its route refuses to take or repeat a discard with `400`.
- A discard is the only item of its Send. The pane sends it at once, while answers wait in a staged Send with a key of its own, and one Send that mixes both is refused.

### A check is asked by the operator and answered by the Lead

- The operator can ask whether 1 to 50 open Decisions still hold. It answers nothing. The request has a Send of its own that holds nothing else, with the same key, the same check on each revision and the same safe retry.
- Each Decision gets one of three results, with a sentence. "Still holds" keeps the revision and its time, so marked answers stay valid. "Changed" is a revision and "no longer holds" a withdrawal, both the ordinary ones. The Lead says that they come from a check with one field, `check`. A result is accepted only while a check waits, so an ordinary revision or withdrawal never passes for one.
- A result is about one revision. The next one drops it, whichever build writes it.
- Schema 6 does not change. A check and a request for context can wait on one Decision, so the check cannot take the place of the request in `batch_key`. It is an object in the `earlier` list of that request, beside the keys. A build that knows requests but not checks copies that list whole when it revises or takes another request. Without a request, an empty one carries the check. The accepted cost: after a downgrade that build shows a waiting check as a request for context without wishes.
- No route and no Member can record a result: it goes through the same Lead-only call as a revision.

### Classifying is not revising

- The Lead may give a Decision a subject and list what it unblocks. Neither is part of the question, so a revision of only these keeps the revision number, the time of the last update, a request for context and a check. An answer the operator marked before it stays valid. It still runs in one transaction with the same checks, raises the Swarm revision so that panes refresh, and adds one audit row (`decision_classify`), but no Board post.
- Schema 6 does not change. What a Decision unblocks keeps its stored text, with one item per line, so every build that knows schema 6 can read and revise it.
- The subject is an optional key of `body_json`, written only when it is set. A request for context could not live there, because the operator writes it and it would block the Lead's next revision after a downgrade. For a subject the cost is accepted: a build that knows schema 6 but not subjects lists, answers and withdraws such a Decision and closes its Swarm, and refuses only to revise it. The Lead can withdraw it and ask again.
- Order and filters belong to one pane. They are stored on that Desktop, and no route knows about them.

### One write route

The pane gets one route that writes: `POST /swarms/{id}/decisions/answers`. It answers or discards open Decisions of the Swarm in the URL, asks for context or other options on one of them, or asks the Lead to check some of them, and does nothing else. Every other route stays read-only, and the pane still cannot post to the Board, start, kill or close.

## Trust boundary

- A Member cannot write an answer through any plugin tool. `swarm_post` always writes as the runtime Member, and `system` is a reserved name.
- The route trusts Hermes' dashboard login. Whoever the dashboard admits can answer.
- A process that runs as the same operating system user as Hermes is outside this boundary. It could already edit the database file, so the route gives it nothing new, and the plugin does not claim to stop it.
- An answer is recorded consent, not an authorization. When the Lead acts on it, Hermes' own approval prompts still appear. A Decision can carry a guard that says so on the card.

## Rejected options

- **Decisions as marker posts, answers as a chat message.** This needs no schema change and keeps the pane read-only. It was rejected because nothing on the server can then tell an answer to an old revision from a current one, the answered state depends on the Lead writing it back, and an answer waits in one Desktop's local storage until the chat accepts it.
- **A new Board message kind.** `messages.kind` has a `CHECK` constraint, so this means rebuilding the largest table, and the Board is append-only while a Decision changes state.
- **Answers written by an `operator` author.** That name would have to become reserved, and a Member may already have it.
- **Waking the Lead from the server.** Hermes gives a dashboard route no way to start a turn. The pane sends the wake-up through the chat composer, and the stored answer waits for the Lead's next turn when that fails.
- **A blocking wait for the answer.** ADR 0001 rules it out. The Lead asks, goes on with other work and ends its turn.
