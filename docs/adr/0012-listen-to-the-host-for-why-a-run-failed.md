# ADR 0012: Listen to the host for why a Run failed

- **Status:** Accepted
- **Date:** 2026-12-23

## Context

`subagent_stop` says that a Run failed, never why. In one store 10 of 768 Runs failed, and the Lead could not tell an expired login from a limit that ends by itself. Hermes knows the reason as one word of its own closed list and gives it to plugins in other events.

## Decision

The plugin listens to three more events. They only observe.

| Event | What is read | Effect on the open Run |
| --- | --- | --- |
| `api_request_error` | `reason` | the last failed attempt |
| `post_api_request` | that it happened | the Run recovered: the reason goes |
| `on_session_end` | `failure_class`, `failure_resets_at` | the reason on the result of the turn wins |

Hermes 1.0.0 sends the last event without those two fields, so there the last failed attempt is the reason and no end of a limit is known.

- **They run for every conversation of the host, so the first check is in memory.** A session that is not an open Member Run ends there, with no store and no config read.
- **In memory: one word and one time for each open Run.** A new Run in the same session and the end of the Run drop them. A restart loses them, and the failure then reads as unknown.
- **In the store: one word of eight.** `auth`, `billing`, `limit`, `overload`, `timeout`, `provider`, `refusal` or `unknown`, in the `run_stop` audit entry of that exact Run, with the end of the limit and whether Hermes resumes it by itself. The schema does not change.
- **A stop on purpose has no reason.** A late stop of an earlier Run (ADR 0009) has none either, because its word went when the next Run started, unless that Run had ended by itself: then it keeps the reason stored with its own end.

## What is never kept

For the reason of a failure: the message of an error, the request, the answer, the address, the status code, the model, the provider and any credential. A word that is not in the plugin's table becomes `unknown`; the word itself is not stored.

`post_api_request` also names the active model of the host and, on some routes, the one in the answer. The plugin keeps those two names apart from the failure, as `docs/operations.md` says under "Who named the model of a Run".

## Rejected options

- **Read the result of the delegation in Hermes' own database.** It has the reason, but it is not an interface for plugins.
- **Read the reason in the text that the Lead receives.** That text holds what a Member and a provider wrote, so it is not trusted data.
