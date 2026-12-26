## Summary

<!-- Briefly describe what changed and why. -->

## Verification

<!-- List the test commands you ran and their results. -->
- [ ] `python3 -I -m unittest discover -s tests -t . -v`
- [ ] `node --input-type=module --check < desktop/plugin.js`
- [ ] `scripts/check.sh` (if a Hermes Agent checkout is available)

## Checklist

- [ ] Tests added or updated for every code change (TDD).
- [ ] `register(ctx)` remains strictly inert (no I/O, network, threads, or subprocesses).
- [ ] `delegation.backend` remains untouched (no `DelegationProvider`, no `transform_tool_result`).
- [ ] Desktop changes use only `@hermes/plugin-sdk` and host CSS theme variables (read-only except for the Decisions tab, no Tab/Enter/Esc capture).
- [ ] No secrets, `.env` files, keys, personal paths, or local SQLite files included.
- [ ] Documentation updated if user-visible behavior changed.
