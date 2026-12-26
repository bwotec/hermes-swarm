# ADR 0015: Ask the operator's advisor for a worker

- **Status:** Accepted
- **Date:** 2026-12-24

## Context

A worker that is stuck often tries the same thing again. In a replay of 63 recorded moments, a second model that read the worker's history gave a useful next step in 10 of them. A model that watched every Member on its own found nothing, so only the advice that a worker asks for is built.

The plugin made no model call before. This one sends a part of a conversation out, so what goes, where and when has to be fixed.

## Decision

A worker calls `swarm_read(action="advice")`, with a question if it has one, and gets one suggestion in the same call. The operator turns it on with a route named `advisor` in `model_map`, and off by renaming or removing it. There is no other setting.

- **Only where the history goes already.** The provider of the Run, of the route and of the main model must be the same. Unknown counts as different. So does another address, letter by letter, and, for `openrouter` and `custom`, another provider in `fallback_providers`. The main model counts twice, as saved and as in use (`ctx.models.route()`), because the two can differ.
- **One door before each request.** The configuration does not say where Hermes sends: logins, environment variables, entries with the name of a provider and the fallback to the main model decide that too. So the plugin stands in `pre_auxiliary_call`, which Hermes calls before each attempt with its provider, address and model, and stops every attempt that does not go to the place of the worker with the model of the advisor. It is registered for one call only.
- **The door is tried before every call.** Hermes documents that hook for watching and passes over an `Exception` in it. The plugin raises a `BaseException`, which ends the call today and could stop doing so. A harmless text goes first, with the door closed. If it is not stopped, only that text has left, and advice is off until the plugin is loaded again. The same step tells where the request would go.
- **Where a Run went is kept apart from its history**, from the start of the Run, also while the route does not exist. A change stays for the whole Run. A Run whose start the plugin did not see, as after a restart, gets no advice.
- **Who answered is checked.** An answer from another provider or model is recorded as `other_model` and not given out. A name may differ by the name of the vendor, a size of the context or a date.
- **What goes out is named, not filtered.** Texts, tool calls and tool results of the four request formats that Hermes gives to a plugin. System prompts, private thinking and pictures are not read. A part or a format that is not known is left out.
- **Redaction first, then the cut.** Each text goes through Hermes' redaction for text that leaves the machine, then it is shortened, then the whole is redacted again. A cut first could split a key so that it is no longer recognised. Without that function nothing is sent.
- **The newest history comes from `pre_api_request`.** The plugin keeps one reference for each working Member, in memory, only while the route exists. It goes with the end of the Run.
- **One registration for each call.** The route is registered as an auxiliary task under a random name and removed after the call. `register(ctx)` stays inert, a changed route counts from the next call, and no saved block of the configuration can lead the call elsewhere.
- **The Member waits 115 seconds at most.** Hermes counts its time limit for each attempt, so the request runs in a thread and the plugin keeps its own time. A late answer is dropped.
- **Counted before it goes out.** One short write counts the calls of the Run (3) and of the Swarm in 24 hours (50) and adds the new one. No lock is held during the call.
- **Only workers.** A verifier must judge on its own.
- **A suggestion, never an order.** The advisor has no tools. The history is marked as data with a random mark. The answer is cut and says that it may contain mistakes.
- **Numbers are kept, texts are not.** One audit row for each call: time, Member, result, model, tokens and seconds. Until the call ends its result is `end_unknown`, so a row that a restart left behind does not read as running.
- **Only the brief speaks of it.** `register(ctx)` cannot read the configuration, so the text of the tool cannot depend on the route. The brief of a worker offers advice when the route exists at the provider of its own route. The parameter `action` therefore names its values in words and not as a closed list, which some providers enforce.

## Consequences

- Whoever already has a route named `advisor` gets the feature with the update.
- Hermes recognises common shapes of keys and passwords. Other private text in the history goes out, to the provider that has it already.
- After a dropped answer, Hermes can still finish or repeat that request at the same address, and it costs tokens.
- When the advisor fails, no other model answers in its place.
- Another login of the same provider at the same address counts as the same place, because Hermes does not tell a plugin which login it uses.
- A provider that always repeats the name it was asked for hides a change of the model behind it. The plugin for the Claude subscription does so.
- Hermes runs the hook in a thread with a limit of 30 seconds, and goes on without it when that thread cannot start. If that happens between the trial and the request, nothing stops the request. It would still need a change of the place in the same moment. The plugin sees it afterwards, withholds the answer and turns advice off.
- Hermes writes its own log: the provider, the model and the tokens of the call, and for a failed one also what the provider said.
- A named custom provider (`custom:<name>`) gets no advice: the store keeps no provider name with a colon, and what is not recorded counts as unknown.
- `openai` and other short names that Hermes replaces by another provider get no advice either.

## Rejected options

- **A model that watches on its own.** No hit in the replay, and a cost for each Run.
- **A setting for the model.** The operator's table of routes already says it.
- **The address of the Run as a default of the task.** Some providers of Hermes ignore it, and the fallback never reads it.
- **Checks of the configuration alone.** Two reviews and one harness found five ways around them.
- **`ctx.llm` with a provider and a model of our choice.** It needs a permission from the operator, and the route is already his choice.
- **The session store of Hermes as the source.** It lags behind the request, and a compaction changes the session.
