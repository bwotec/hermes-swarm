# ADR 0005: Apply Member models at dispatch with `tool_request` middleware

- **Status:** Accepted
- **Date:** 2026-12-12

## Context

Swarm Board resolves each Member's route under the configured Member models mode and tells the Lead which `option` to send. Instructions alone do not stop the Lead from omitting or changing `option` when it dispatches a Wave through `delegate_task`. Swarm Board needs to apply the mode at dispatch without modifying unmarked tasks or `advanced-delegation`.

## Decision

Apply the Member models mode at dispatch with a `tool_request` middleware instead of only instructing the Lead:

- **Dispatch scope.** Register one `tool_request` callback through `ctx.register_middleware` with zero I/O in `register(ctx)` and declare `provides_middleware: [tool_request]` in `plugin.yaml`. The callback modifies only `delegate_task` spawn calls from the Lead of an active Swarm, and only tasks whose `goal` carries a marker for the caller's active Swarm. Calls with no marker return at once with zero Board or config reads. For each marked task, the middleware resolves the route to set or remove `option` and returns a `swarm-board` trace entry when arguments change.
- **Fit with ADR 0001 and `AGENTS.md` rule 3.** The middleware only sets or removes the documented `delegate_task` task field `option`. It does not replace `delegation.backend`, register a `DelegationProvider`, or use `transform_tool_result`. `model_map` routing stays intact, and `post_tool_call` records each dispatched `option` on the Member's Run.
- **Fail-open behavior.** The middleware never raises, refuses a call, or drops a task. A config read that raises or returns nothing, or an unavailable Board database, leaves arguments unchanged. When Hermes cannot parse the config file it hands plugins its default settings, so the setting is the default `auto`, whose effective mode is `subagents` because the default `delegation.backend` is not `model_map`, and the middleware removes any `option` the Lead sent on a marked task. On a Hermes runtime without `ctx.register_middleware`, the plugin still loads and falls back to instructing the Lead only, and `doctor` reports that dispatch enforcement is absent.
- **Runtime limits.** Hermes disables both middleware and hooks in safe-mode workers, so those sessions fall back to instructing the Lead and record no Run. If a session stays pinned to a different delegation backend than live config, Hermes refuses any task carrying an `option` that backend does not declare. Hermes keeps the existing route on `continue` calls because the middleware edits spawn calls only.
- **Loader manifest warning.** `hermes plugins validate` requires `provides_middleware` once a plugin registers middleware, while Hermes' plugin loader omits it from `_KNOWN_MANIFEST_FIELDS`. Until Hermes adds the key there, the loader still logs `unknown manifest field(s) ignored: provides_middleware` on load.

## Alternatives considered

- **Instruction only.** Tell the Lead which `option` to send and leave dispatch unchanged. We rejected instruction only because the Lead can omit `option`, send an unconfigured route, or override `subagents` and `main` modes.
- **A `pre_tool_call` rewrite.** Modify `delegate_task` arguments inside a `pre_tool_call` hook. We rejected `pre_tool_call` because it runs after `tool_request` middleware and is not a documented API for rewriting tool arguments.
- **A `DelegationProvider`.** Control Member routes by replacing `delegation.backend`. We rejected a `DelegationProvider` because ADR 0001 and `AGENTS.md` rule 3 forbid it to keep `model_map` intact.
