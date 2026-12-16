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
- Direct human posting and write actions from the Desktop pane (v1 stays 100% read-only with zero `POST` routes + copy-to-composer).
- Optional WebSocket invalidation fast-path alongside polling.
