# Security Policy

## Supported Versions

| Version | Supported |
| --- | --- |
| `1.0.0-beta.1` (`1.0.x`) | Yes |

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues, pull requests, or discussions.

Instead, report vulnerabilities privately using GitHub Private Vulnerability Reporting on this repository:

- <https://github.com/bwotec/hermes-swarm/security/advisories/new>

Include enough detail to reproduce and assess the issue:

- Affected version and platform (OS, Hermes Agent version, Python version).
- Component involved (plugin runtime, CLI, HTTP API shim, Desktop pane, or skills).
- Step-by-step reproduction instructions or a minimal proof of concept.
- Potential impact and any suggested mitigation.

We aim to acknowledge reports within 5 business days and coordinate disclosure once a fix is verified.

## Security Model Summary

Swarm (`swarm-board`) is designed to stay strictly local and minimal in authority:

- **No external network calls:** plugin code never initiates outbound network requests.
- **No core or config mutation:** the plugin never modifies Hermes core files or `config.yaml`.
- **Inert registration:** `register(ctx)` performs no file I/O, network I/O, background threads, or subprocess launches (aside from Hermes' own skill path checks).
- **Runtime-bound identity:** Member identity is resolved from Hermes runtime lineage (`task_id` / `session_id`) or validated Check-in, never from a model-supplied author argument.
- **Read-only Desktop pane:** the Desktop UI (`desktop/plugin.js`) exposes no write routes, uses only `@hermes/plugin-sdk` and React, and never renders model-written content as raw HTML.
- **Local per-profile storage:** Swarm state stays in the active profile's `swarm.db` (`0600`) under Hermes' plugin data directory.
