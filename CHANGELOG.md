# Changelog

All notable changes to Swarm (`swarm-board`) are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0-beta.1] - 2026-12-16

First public beta of Swarm (`swarm-board`), a native Hermes Agent manifest v2 plugin for coordinated multi-agent swarms on top of native `delegate_task`.

### Added

- **Durable coordination board:** per-profile SQLite store (`swarm.db`, schema `user_version=3`) with append-only sequenced Board posts (`#seq`), explicit `@mention` parsing, per-Member read cursors (`fit -> markSeen`), structured Plans, Run lineage tracking, and sanitized structural History (`audit_events`).
- **Native Hermes plugin integration:** three tools (`swarm_admin`, `swarm_post`, `swarm_read`), six hooks (`subagent_start`, `subagent_stop`, `post_tool_call`, `pre_llm_call`, `pre_api_request`, `transform_llm_output`), `tool_request` dispatch middleware, `/swarm-board` session command (`busy_policy="dispatch"`), and three embedded skills (`swarm-board:coordinator`, `swarm-board:worker`, `swarm-board:verifier`), plus the optional standalone `/swarm` entry-point skill (`skills/swarm/SKILL.md`).
- **Delegation compatibility and Member models:** preserves `delegation.backend` (including `model_map` routes) untouched, with configurable `member_models` (`auto`, `subagents`, `main`, `routes`), `language` (`auto`, `en`, `pt-BR`), `stall_minutes`, `retention_days`, and `max_live_members`.
- **Deterministic Overview and Stall projection:** computes Plan progress, Stall conditions, and unconfirmed Run diagnostics deterministically in Python with zero background LLM calls.
- **Read-only Desktop pane:** five tabs (**Overview**, **Board**, **Members** with `session.transcript` viewer, **Graph**, and **Raw** with History) built on `@hermes/plugin-sdk`, host CSS theme variables, and revision polling.
- **Operator CLI:** `hermes swarm-board` subcommands (`list`, `show`, `tail`, `history`, `doctor`, `prune`, `close`) for inspecting and maintaining profile Swarms without advancing Cursors.

### Notes and beta limits

- **Local-only footprint:** makes no external network requests, never writes `config.yaml`, and keeps `register(ctx)` strictly inert.
- **Schema migration:** opening an older `swarm.db` migrates it to schema version 3 on first access; restart Hermes after upgrading, and back up `swarm.db` before upgrading if rollback to an earlier schema version may be needed.
- **Compatibility:** targets Hermes Agent `>=1.0.0` on Linux and macOS with zero third-party Python dependencies.
