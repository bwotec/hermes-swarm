# ADR 0003: Lean v1 scope and deferred v2 features

- **Status:** Accepted (v1)
- **Date:** 2026-12-09

## Context

The initial pre-adversarial design mirrored nearly the entire Antigravity surface on day 1 (13 SQLite tables, temporal multi-channel visibility, 5 tools, 7 hooks, background ticker thread, 5 Desktop tabs including hexagonal Hive graph + Mentions graph + timeline Replay + GIF export, WebSocket invalidation, and 8 spikes). Much of that solves scale problems (>8 live workers, long-lived multi-area rooms) before validating the core coordination loop on Hermes.

## Decision

Cut v1 to the minimum complete, high-trust slice. The Desktop pane still has to follow the host theme, navigate with buttons without taking over Tab, Enter or Esc, support `auto|en|pt-BR`, and keep working by polling without WebSockets:

- **Tools (3):** `swarm_admin` (Lead), `swarm_post` (all), `swarm_read` (all, including first-class check-in).
- **Hooks (4):** `subagent_start`, `subagent_stop`, `pre_llm_call` (Lead only), `post_tool_call` (`delegate_task` on Lead only). No background ticker thread; compute stall state on demand in API reads and `pre_llm_call`.
- **Storage (6 SQLite tables):** `swarms`, `members`, `member_runs`, `messages` (single `main` channel in v1), `cursors`, and `audit_events` (sanitized History).
- **Monitor & Overview:** 100% deterministic Python (zero LLM worker for Monitor, zero LLM worker for Narrator).
- **Desktop UI (4 tabs):** **Overview**, **Board**, **Members** (with `session.transcript` viewer for workers and `host.openSession` for Lead), and **History / Raw**. Uses host CSS theme variables, button navigation (no Tab/Enter/Esc hijacking), `auto|en|pt-BR` language support, and revision polling.
- **Validation before implementation:** packaging, `hermes plugins validate`, WAL and health; child tool visibility, `subagent_start`/`stop` and `continue` with `independent_completions` `false` and `true`; the Desktop pane and `session.transcript` for active and completed children.

> **Update at release 1.0.0-beta.1:** this ADR records the original v1 cut. The beta shipped more than listed above: six hooks (adding `pre_api_request` and `transform_llm_output`) and five Desktop tabs, including **Graph** with the Colony and Mentions views and timeline **Replay**. Those graph views are no longer deferred. See `docs/operations.md` for the current surface.

## Deferred to v2 / Later (revisit after real v1 usage)

- Multi-channel visibility (`@#channel`, temporal `channel_memberships`) — revisit once swarms regularly exceed ~8 concurrent members across 2+ areas.
- Visual graph views (**Hive** hexagonal map, **Mentions** DAG, timeline **Replay**, **GIF** export) — build on real recorded swarm data once v1 mechanics are proven.
- Opt-in LLM **Narrator** (`ctx.llm.complete_structured`, declaring `llm.*` capability) and semantic LLM **Monitor**.
  - **Update (ADR 0015):** a worker can now ask for advice, and that is a model call. Monitor and Overview still use no model.
- Direct human posting and write actions from the Desktop pane (v1 stays 100% read-only with zero `POST` routes + copy-to-composer).
  - ADR 0010 later added one write route, which only answers open Decisions.
- Optional WebSocket invalidation fast-path alongside polling.
  - Built later, without a socket of our own: after a write the plugin sends one event without content through the public plugin event of Hermes, and a pane on screen polls at once. Polling stays complete without it. See `docs/operations.md`, "The event after a write".

## Refused

- **An `Error` state for a Member whose tool call failed** (2026-12-23). A failed command is often a normal attempt: a test that must fail first, a search with no match, a probe. The state would raise an alarm for work that goes well, and it would need a new stored fact from tool results. A Member shows as **Stuck** only for a long silence: its Run is open, with no post and no tool activity for the time that `GLOSSARY.md` gives. That is projected from facts already stored (`state_reason: "silent_run"`).
