# Security Policy

## Supported Versions

Only the newest beta receives fixes.

| Version | Supported |
| --- | --- |
| `1.0.0-beta.3` | Yes |
| `1.0.0-beta.2` | No |
| `1.0.0-beta.1` | No |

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

- Trust dashboard users to read the profile’s data and answer Decisions. Desktop stores drafts locally. A response can create a Board post and start a paid Lead turn. It does not grant a Hermes approval.
- Desktop requests GitHub details while the Members list is visible; an authenticated dashboard client can also call `GET /swarms/<id>/work?github=1` with the tab closed and see private titles available to the service’s `gh` login. Work links use local Git remotes and send only repository names, issue and pull request numbers, and commit IDs. The plugin passes no provider keys or GitHub token variables to `gh`. Set `show_work_links: false` to disable links and lookups.
- Swarm adds a naming rule to main chats and Board instructions and content to participating conversations. It can adjust routes or refuse unassigned work. `call_notice: false` stops new model reminders. Only with the Hermes permission `plugins.entries.swarm-board.allow_gateway_injection` can a Member’s `[blocked]` post start a Lead turn automatically.
- A worker can ask the `advisor` route for a paid answer using recent history, including file and command output. Only the worker’s provider and address are eligible. Redaction is incomplete. Remove or rename the route to disable this. See [Advice for a worker](docs/operations.md#advice-for-a-worker).
- The profile’s `swarm.db` (`0600`) stores posts, Plans, Decisions, responses and copies of local attachments without encryption. Protect it and its backups. `work_pictures: false` hides post pictures but does not erase them. `show_last_action: false` stops new tool categories, not activity times. Live activity files sit beside the database.
- Swarm uses runtime identity or validated check-in, not model-supplied authors. Declared write sets and the Git owner instruction are not OS restrictions. Registration does not open the database or launch processes. Hermes checks the bundled skill paths. Swarm does not edit Hermes core or `config.yaml`.
