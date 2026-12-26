# Contributing to Swarm (`swarm-board`)

Thank you for contributing to Swarm. This project is a native Hermes Agent manifest v2 plugin (`swarm-board`) with zero third-party Python dependencies.

## Before You Start

Read these project references first:

- [`AGENTS.md`](AGENTS.md) — architecture boundaries, coding rules, and test conventions.
- [`GLOSSARY.md`](GLOSSARY.md) — canonical domain vocabulary (**Swarm**, **Lead**, **Member**, **Board**, **Wave**, **Run**, **Plan**, **Overview**, **Stall**, **History**).
- [`docs/adr/`](docs/adr/) — permanent Architecture Decision Records.
- [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) — community standards expected of all participants.

## Development Workflow

1. **Test-driven changes:** write a failing test first, confirm it fails for the expected reason, then implement the smallest clean fix.
2. **Keep core boundaries intact:**
   - Never replace `delegation.backend` or register a `DelegationProvider`.
   - Keep `register(ctx)` inert: no I/O, threads, network or subprocesses of your own. Hermes itself checks each bundled `SKILL.md` when you call `ctx.register_skill`.
   - Keep `swarm_board/core/` pure Python stdlib with zero Hermes imports.
   - Keep `desktop/plugin.js` read-only except for the Decisions tab, and strictly within `@hermes/plugin-sdk` and host CSS theme variables (apart from the single marked ant sprite palette block).
   - Never hard-code user home paths or touch live Hermes profiles (`~/.hermes`).

## Running Tests

### Portable checks (no Hermes checkout required)

```bash
# Python unit tests (Python 3.11+, stdlib unittest only)
python3 -I -m unittest discover -s tests -t . -v

# Desktop module syntax check (Node 20+)
node --input-type=module --check < desktop/plugin.js
```

### Full local gate (requires an installed Hermes Agent checkout)

```bash
scripts/check.sh          # ruff, mypy --strict, unit tests, desktop tests, hermes plugins doctor/validate
scripts/check.sh --fast   # skip hermes plugins doctor/validate for faster inner loops
```

Desktop behavioral tests (`tests/desktop/*.test.mjs`) run via `node --test` against a lightweight fake of `@hermes/plugin-sdk`. They resolve `react`, `react-dom`, `jsdom`, and the built Desktop CSS from a local Hermes Desktop source tree (`SWARM_BOARD_DESKTOP_DIR`). A packaged-only Desktop installation does not include those source dependencies.

## Pull Request Guidelines

- Use [Conventional Commits](https://www.conventionalcommits.org/) in English (for example, `fix(board): preserve cursor watermark on empty read`).
- Keep changes focused on one concern and include tests for every code change.
- Update [`docs/operations.md`](docs/operations.md) or [`README.md`](README.md) when user-visible behavior changes.
- Never commit secrets, `.env` files, keys, or SQLite database files.

## Security Issues

For potential security vulnerabilities, follow [`SECURITY.md`](SECURITY.md) instead of opening a public issue or pull request.
