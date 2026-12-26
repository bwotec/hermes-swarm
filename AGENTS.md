# AGENTS.md — Swarm (`swarm-board`)

## Product

Swarm (`swarm-board`) is a native Hermes Agent plugin (`manifest_version: 2`) that adds a durable coordination board (`@mentions`, cursors, structured plan, run lineage), deterministic stall/overview projection, and a Desktop pane (read-only except for the Decisions tab) on top of native `delegate_task` — while keeping `delegation.backend` (such as `advanced-delegation` / `model_map`) completely untouched.

Canonical vocabulary lives in [`GLOSSARY.md`](GLOSSARY.md) and permanent architectural records live in [`docs/adr/`](docs/adr/).

## Layout

- `plugin.yaml`: Hermes manifest (v2).
- `__init__.py`: Hermes entry point; strictly inert `register(ctx)` re-exporting `swarm_board.register`.
- `swarm_board/`: plugin package (relative imports only; `core/` stays pure stdlib Python with zero Hermes imports).
- `skills/`: embedded plugin skills `coordinator`, `worker`, `verifier` (`swarm-board:<name>`), plus the optional standalone `swarm` skill (`skills/swarm/SKILL.md`).
- `dashboard/`: thin hot-reload shim `plugin_api.py` + `manifest.json`.
- `desktop/`: Desktop Plugin SDK UI `plugin.js`.
- `docs/adr/`: Architecture Decision Records.
- `docs/operations.md` and `docs/plan-shape.md`: operational runbook and Plan schema contract.
- `docs/routes.md`: route setup, descriptions and standing instructions.
- `tests/`: stdlib `unittest` suite (zero third-party Python test dependencies).
- `tests/desktop/`: `node --test` suite against a thin fake of `@hermes/plugin-sdk`. It adds no dependency to this repository: `react`, `react-dom`, `jsdom`, and the built Desktop CSS come from a local Hermes Desktop source tree (`SWARM_BOARD_DESKTOP_DIR`). A packaged-only Desktop installation cannot run these tests.
- `scripts/check.sh`: full local pre-PR gate (requires an installed Hermes Agent checkout).

## Commands

```bash
# Portable checks (no Hermes checkout required)
python3 -I -m unittest discover -s tests -t . -v
node --input-type=module --check < desktop/plugin.js

# Full local gate (requires Hermes Agent checkout + Desktop sources)
scripts/check.sh          # ruff, mypy --strict, unit tests, desktop tests, doctor, validate, diff rules
scripts/check.sh --fast   # same without hermes plugins doctor/validate
```

## Hard rules

1. **Original implementation.** Keep all code, assets, CSS, and skill instructions original and clean; never copy third-party plugin code, assets, or proprietary sidecar sources into this repository.
2. **Never touch Hermes core.** Work only through `ctx`, documented plugin hooks, public plugin APIs, and the `hermes` CLI.
3. **Never replace `delegation.backend`.** Do not register a `DelegationProvider`. `advanced-delegation` (`model_map` and `option`) stays completely intact.
4. **No `transform_tool_result` and no blocking `swarm_wait` in v1** (ADR 0001). Do not append text to arbitrary tool results and do not build blocking poll loops that collide with Hermes tool-loop guardrails.
5. **Strictly inert `register(ctx)`.** Zero file I/O, zero network, zero threads or subprocesses during `register(ctx)`; open SQLite (`plugin_db` with Hermes' journal-mode policy + `BEGIN IMMEDIATE`) lazily on first use. The one exception is Hermes' own `ctx.register_skill`, which checks that each bundled `SKILL.md` exists.
6. **Never trust model-supplied author identity.** Resolve the calling Member from runtime `task_id` / validated Check-in, never from an `author`/`as` tool parameter.
7. **Desktop UI standards.** Use only `@hermes/plugin-sdk` and host CSS theme variables (no hardcoded colors), with one scoped exception: the ant sprite palette (its hue ramps, tile tints, and fixed inks in `ANT_INKS`) and the three empty-state scenes (embedded PNG pictures) live inside the single block marked `// <ant-sprite-palette>` … `// </ant-sprite-palette>` in the Ant sprite section of `desktop/plugin.js`, and no color literal, color function, color name, or embedded picture may appear anywhere else. Use buttons instead of stealing Tab/Enter/Esc (the tab strip's `ArrowLeft`, `ArrowRight`, `Home`, and `End` keys are the only keys the pane handles). Polling fallback always works without WebSockets; first screen needs zero setup; keep Activity/History sanitized and preserve `auto|en|pt-BR` language support (English fallback).
8. **TDD and gate discipline.** Write the failing test first, watch it fail for the right reason, then implement. Run the test suite (and `scripts/check.sh` when a Hermes checkout is available) before opening or updating any PR.
9. **Test isolation.** Keep temporary `HERMES_HOME` and `TMPDIR` strictly inside isolated temporary directories, never under `~/.hermes`. Make no network calls in unit tests. Desktop tests never hand a DOM node, document, or window to an `assert` call (`tests/desktop/dom-assert-guard.mjs` enforces this at run time); compare strings, numbers, or booleans instead.
10. **Language and git hygiene.** Write all repository text, code, comments, ADRs, and commit messages in English (Conventional Commits). Never commit `.env` files, secrets, keys, or local SQLite databases/journals.
