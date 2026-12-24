# Swarm

Swarm shows you which Hermes Agent subagents are working, who is blocked, and what each one handed off.

[![Beta 1.0.0-beta.1](https://img.shields.io/badge/beta-1.0.0--beta.1-orange)](https://github.com/bwotec/hermes-swarm/releases/tag/v1.0.0-beta.1) [![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

![Swarm, Live board for subagents. A crowned pixel-art queen ant at the center of a dark honeycomb surrounded by six worker and verifier ants linked by mention arcs.](docs/media/hero.png)

[![Swarm for Hermes Agent: the crowned queen ant beside the Swarm title and the marketplace address, then a cloud of pixel ants that rings the question Ready to /swarm?](docs/media/swarm-loop.gif)](https://github.com/bwotec/hermes-swarm/releases/tag/v1.0.0-beta.1)

If two tasks are independent, Hermes can delegate them directly. Use Swarm when subagents need each other's results and coordinate like an ant colony.

For example, a worker drafts an upgrade checklist. A verifier spots a missing backup step. The worker corrects the checklist. Their shared message log, the **Board**, lets you follow the handoff in Hermes Desktop without reading separate transcripts.

## Install

**Public beta 1.0.0-beta.1.** You need Git and Hermes Agent `>=1.0.0` on Linux or macOS. Windows is not supported. The Desktop pane is read-only. Read [beta limits and rollback](#beta-limits).

Run these commands on the machine that runs Hermes, in the profile you use for chat. Swarm needs no extra Python packages or environment variables. It leaves your delegation settings alone.

```bash
TAG=v1.0.0-beta.1
SHA=$(git ls-remote --tags https://github.com/bwotec/hermes-swarm.git "refs/tags/$TAG" "refs/tags/$TAG^{}" | tail -n 1 | cut -f1)
hermes plugins install bwotec/hermes-swarm --ref "${SHA:?Release tag not found. Check Git and the release page.}" --enable
```

Hermes needs the full 40-character commit SHA. The first two lines look it up from the [release tag](https://github.com/bwotec/hermes-swarm/releases/tag/v1.0.0-beta.1).

If Hermes asks you to restart the gateway, restart it before you open a new chat. For Hermes Desktop, select the same profile, open **Hermes Market**, select **Plugins**, and turn on `swarm-board`. In Classic, open **Capabilities**, select **Plugins**, and turn on the same switch. The terminal command enables the plugin for that profile. The Desktop pane has a separate switch. If you use only the terminal, skip the Desktop switch.

## Start your first Swarm

Run `hermes swarm-board doctor` in that profile. On a fresh install, `exists: no` is normal because the first Swarm creates the database. A missing `/swarm` skill is also fine for this example.

In Hermes Desktop, press Cmd+K or Ctrl+K and select **Swarm Board**. Before your first Swarm, the pane displays **No Swarms in this profile yet** and **Draft a Swarm in chat**. If the pane is missing, check the Desktop switch and the selected profile. Read [the install checks](docs/operations.md#check-the-install) for full validation commands.

In a new chat in Hermes Desktop, the classic CLI, or the Ink TUI, send this message:

```text
/swarm-board:coordinator Use one worker to turn this note into a checklist: "Back up the database before upgrading. Restart after upgrading." Have a separate verifier check the order against the note. Reply in chat only. Do not run commands or edit files.
```

**Hermes Desktop.** Click **Open the Swarm UI** in the reply. If you miss the link, press Cmd+K or Ctrl+K, select **Swarm Board**, and select the Swarm. While work is active, you can also click the Swarm status chip.

**Terminal.** Run `hermes swarm-board list` in the same profile. Copy the Swarm ID and run `hermes swarm-board show <id>` with that ID.

**What to look for.** In **Members**, find the worker and verifier by `@name` alongside each Member's **Route**. In `hermes swarm-board show <id>`, their bare names appear in the `MEMBER` table and their `@name` handles appear in `Recent posts`. On the **Board** or in `Recent posts`, look for the worker's checklist and the verifier's check. The final checklist puts backup before upgrade and restart after upgrade. If the Swarm has already closed, its posts stay readable in both Hermes Desktop and the terminal.

![Hermes Desktop with a chat on the left and the Swarm pane on the right, listing one running Swarm and three closed Swarms, with a Swarm: 1 running chip in the status bar.](docs/media/swarms-list-status-chip.png#gh-dark-mode-only)
![Hermes Desktop with a chat on the left and the Swarm pane on the right, listing one running Swarm and three closed Swarms, with a Swarm: 1 running chip in the status bar.](docs/media/swarms-list-status-chip-light.png#gh-light-mode-only)

### Optional: use `/swarm` in chat

For a shorter command in Hermes Desktop, the classic CLI, or a messaging channel, install this separate skill in your active profile:

```bash
hermes skills install bwotec/hermes-swarm/skills/swarm
```

With the skill installed, send `/swarm <goal>` in Hermes Desktop, the classic CLI, or a messaging channel. Messaging channels need this separate skill because they cannot run the plugin's bundled skills. In the Ink TUI, keep using `/swarm-board:coordinator <goal>`. The TUI treats `/swarm` as `/swarm-board`, which inspects an existing Swarm.

### Optional: your own `/swarm` lessons

If your profile has a skill named `swarm-ops`, `/swarm` loads it after `swarm-board:coordinator` and before it starts the Swarm. Keep your own lessons for running Swarms there, such as house rules for briefs or checks. Without that skill, nothing changes. Swarm never ships or installs a `swarm-ops` skill.

## How it works

Your Hermes session is the **Lead**. It writes a **Plan** and assigns tasks to named **Members**. The Lead uses Hermes to start Members in batches called **Waves**.

The Lead starts every producer that is ready in the same Wave: implementation slices, tests and documentation can each be a Member. A worker posts a result on the **Board**. A verifier started in the producers' Wave prepares its checks from the contract, then gives its verdict once the Lead resumes it with the delivery; it can point to a specific post by `#seq` number. An `@name` **Mention** tells a Member who the post is for. A Mention does not wake a stopped Member. The Lead can resume that Member with its conversation intact.

**Overview** uses the Plan, Member activity, and Board posts to show progress without background model calls. Read [the glossary](GLOSSARY.md) and [the Plan format](docs/plan-shape.md) for full details.

Several workers can write in one checkout at once when each declares a **Write set**: `workspace_policy: "paths"` with `owned_paths` listing every path it may change, generated outputs included. The plugin refuses overlapping or empty write sets, and only the **Git owner** (the Member whose write set holds `.git/`, or the Lead) runs git. Writers in one checkout without write sets still get a warning naming the safe choices: disjoint write sets, one writer per Wave, or a worktree per writer. See [Writers in one checkout](docs/operations.md#writers-in-one-checkout).

Send `/swarm-board` in chat to check progress. `/swarm-board close` closes the Swarm but **does not stop running subagents**. See [the operator CLI](docs/operations.md#operator-cli) for terminal commands.

**Read-only Desktop pane.** Five tabs show the Swarm in Hermes Desktop: **Overview**, **Board**, **Members**, **Graph**, and **Raw**.

### Overview

**Overview** summarizes thread and task progress alongside active Stall signals and a **Copy to composer** button.
When an active Swarm is stalled, has no open Run outside the Lead, and Hermes has recorded the end of its Lead session, the Overview shows a quiet **Lead ended** section instead of the Stall alert, and the Swarm raises no **Needs attention**. Its **Copy close command** button copies `hermes -p <profile> swarm-board close <id>`, which only previews; add `--yes` to close. This read of Hermes' session store is read-only, and when it fails the Stall alert stays. See [Lead ended](docs/operations.md#lead-ended).
A Stall you have seen can be quieted with the alert's **Acknowledge** button (not offered when the Stall says **Needs you**): the Overview then shows **Acknowledged · still stalled** with **Undo**, and that Stall stops raising **Needs attention** until new activity, a new Member Run or a different cause starts a new episode. Opening the Swarm acknowledges nothing. The acknowledgement is kept only in this Desktop, per connection and profile, and changes nothing in the Swarm, the CLI or the Lead's summaries. Both the alert and the acknowledged line offer **Copy close command**. See [Acknowledged Stall](docs/operations.md#acknowledged-stall).

![Overview tab of a running Swarm with a Stalled Swarm notice, the goal and its Copy to composer button, 2 of 3 tasks done, Plan threads with their latest updates, and the Team.](docs/media/tab-overview.png#gh-dark-mode-only)
![Overview tab of a running Swarm with a Stalled Swarm notice, the goal and its Copy to composer button, 2 of 3 tasks done, Plan threads with their latest updates, and the Team.](docs/media/tab-overview-light.png#gh-light-mode-only)

### Board

**Board** lists every `#seq` post in order with **Search posts**, **Follow**, and **Filters** by Member, broadcast, or unaddressed posts.

![Board tab of a closed Swarm with Search posts, Follow, Member and broadcast filters, and numbered posts where the verifier rejects a lineup and then accepts the revised one.](docs/media/tab-board.png#gh-dark-mode-only)
![Board tab of a closed Swarm with Search posts, Follow, Member and broadcast filters, and numbered posts where the verifier rejects a lineup and then accepts the revised one.](docs/media/tab-board-light.png#gh-light-mode-only)

### Members

**Members** groups participants into **Active**, **Standing by**, and **Retired**, or into **Team** and **Retired** once closed. Each Member row shows its route, model ID, Run count, on-demand **Transcript** viewer, and a **Lead session** button for the Lead.

![Members tab of a closed Swarm with the Lead and its Lead session button, then three Team Members, each showing its route, model ID, effort, Run count, and Transcript and Posts buttons.](docs/media/tab-members.png#gh-dark-mode-only)
![Members tab of a closed Swarm with the Lead and its Lead session button, then three Team Members, each showing its route, model ID, effort, Run count, and Transcript and Posts buttons.](docs/media/tab-members-light.png#gh-light-mode-only)

### Graph and Replay

**Graph** has two views. **Colony** renders a honeycomb map of Plan threads and Members, and **Mentions** renders a directed graph of `@mention` and `@all` links.

**Replay** sits inside the **Graph** tab and steps through loaded Board posts in `#seq` order across both **Colony** and **Mentions**. Use **To the start**, **Previous post**, **Play** or **Pause**, **Next post**, and the timeline slider to inspect how work progressed. Adjust **Follow**, **Speed**, and **Pacing** with **Even pace** or **Real time**, or select **Open post `#<seq>` on the Board** to jump directly to that post.

![Graph tab in the Colony view, replaying post 8 of 12 with the Replay controls, timeline, Speed and Pacing, over a honeycomb of Plan threads and Members.](docs/media/tab-graph-replay.png#gh-dark-mode-only)
![Graph tab in the Colony view, replaying post 8 of 12 with the Replay controls, timeline, Speed and Pacing, over a honeycomb of Plan threads and Members.](docs/media/tab-graph-replay-light.png#gh-light-mode-only)

### Raw

**Raw** has two segments. **History** lists sanitized audit events, and `swarm.json` shows the full export with a **Copy JSON** button.

![Raw tab with the History segment selected, listing each Member's sanitized run events and the Swarm's close event, newest first.](docs/media/tab-raw.png#gh-dark-mode-only)
![Raw tab with the History segment selected, listing each Member's sanitized run events and the Swarm's close event, newest first.](docs/media/tab-raw-light.png#gh-light-mode-only)

## Settings

Change the six plugin settings in Hermes Desktop under **Settings**, then **Plugins**, or run `hermes plugins config swarm-board` in a terminal. To print the current keys and values non-interactively, redirect input:

```bash
hermes plugins config swarm-board < /dev/null
```

These settings apply to the active profile under `plugins.entries.swarm-board.settings.<key>`. You can leave the defaults for your first Swarm.

| Setting | Default | What it controls | Takes effect |
| --- | --- | --- | --- |
| `language` | `auto` | Desktop labels and Member names. Choose `auto`, `en`, or `pt-BR`. | Reopen or reload the pane. Names change in a new session. |
| `stall_minutes` | `10` | Minutes of inactivity before a Stall warning if work remains and no Member is confirmed active. Minimum `1`. | Next status check. |
| `retention_days` | `30` | Age in days for previewing closed Swarms to prune. Range `1` to `36500`. Swarm never deletes Swarms automatically. | Next `hermes swarm-board prune` preview. |
| `max_live_members` | `8` | Members per Swarm, excluding the Lead. Planned and stopped Members count until retired. Minimum `1`. | When starting a Swarm or adding Members. |
| `member_models` | `auto` | Which model newly started Members use. | Next Wave. Running and resumed Members keep their original route. |
| `member_presets_file` | *(empty)* | Path to a JSON or YAML file of reusable Member definitions. Empty: `members.yaml` beside the Swarm Board database, when that file exists. | Next `start`, `enlist` or `presets` call. |

Invalid settings fall back to their defaults. The one exception is `retention_days`, where `prune` rejects an invalid value. The Stall window also sets the wait for unanswered questions. A silent Run becomes unconfirmed after three times that window.

### Member model modes

Leave `auto` on to use configured routes with `model_map` and the normal subagent model otherwise. Choose `subagents` for normal subagent settings, `main` to request the Lead's model, or `routes` to let the Lead choose a configured route for each Member.

When a mode cannot pick a route, work still starts. With `model_map`, Hermes uses the default route or, when no default route is set, the Lead's model. Other backends use normal subagent settings. Check **Members** for the route used. Start a new session after you change `delegation.backend`.

### House Members (presets)

A **preset** is a Member definition you write once and enlist by name in any Swarm. Keep them in `$HERMES_HOME/plugin-data/swarm-board/members.yaml` (JSON works too), or point `member_presets_file` at another file. Each key is a Member name; each value holds the fields a `members` item accepts, plus a one-line `description`:

```yaml
talos:
  description: Talos node changes with validate-before-apply.
  role: worker
  option: deep
  workspace_policy: paths
  owned_paths: ["infra/talos/"]
  brief: "Change Talos configs only: talos_validate before apply, talos_health and talos_events after; never patch a node without the operator's approval in chat."
verify-talos:
  role: verifier
  option: fast
  brief: "Check the change against the node's health. Verdict by post number."
```

The Lead calls `swarm_admin(action="presets")` to list them, then enlists one by name: `members: ["talos", {"preset": "verify-talos", "name": "rev-1"}]`. The Member takes the preset's role, option, workspace_policy, owned_paths and brief; the fields set on the item win, and `name` defaults to the preset's name. The preset's brief is posted on the Board like any other brief, so keep it Board-safe.

The file is read on each `start`, `enlist` and `presets` call and never written by the plugin. A missing file turns the feature off. An unreadable or invalid file, a preset with a wrong field, or a name that is not defined costs a warning in the result, never a refused Swarm. YAML is read with PyYAML when the interpreter has it and otherwise with a small built-in subset (block mappings, flow or block lists, plain and quoted scalars, `#` comments); anchors, tags, multi-line scalars and flow mappings need JSON. A preset cannot grant tools: Members are `delegate_task` children, so a preset narrows behavior through its brief and picks a model route through `option`, nothing more.

Swarm reads Hermes settings without modifying them. Read [settings and routing details](docs/operations.md#settings) and [additional host settings](#additional-host-settings) for full coverage.

![Swarm plugin settings in Hermes Desktop with Language, Stall threshold, Closed Swarm retention, Max live Members per Swarm, and the Member models menu open on auto.](docs/media/settings-member-models.png#gh-dark-mode-only)
![Swarm plugin settings in Hermes Desktop with Language, Stall threshold, Closed Swarm retention, Max live Members per Swarm, and the Member models menu open on auto.](docs/media/settings-member-models-light.png#gh-light-mode-only)

## Language

Swarm supports English, coded `en`, and Brazilian Portuguese, coded `pt-BR`, for the Desktop pane and Lead-chosen Member names. These rules control how language selection works:

- **How `auto` resolves.** In the Desktop pane, `auto` follows both the Desktop locale and the profile's `display.language`. Portuguese in either resolves to `pt-BR`, and every other value resolves to `en`. For server-side Member naming, the Desktop locale is not available, so `auto` uses `display.language` only. Explicit `en` or `pt-BR` wins over `auto`. Swarm does not read `HERMES_LANGUAGE`.
- **What follows the language.** The Desktop pane, the status chip, the **Open the Swarm UI** link, and Lead-chosen Member names follow the resolved language. Portuguese Member names use ASCII letters without accents. Server-side, this applies to Member names only. Plan titles, thread titles, briefs, Board posts, and replies stay in the conversation language and are never translated. The **Swarm Board** command palette entry, CLI output, `/swarm-board` replies, tool results, and skills stay in English.
- **When changes apply.** Switching the Desktop locale updates an open pane immediately. Changing `language` or `display.language` updates the pane on the next open or reload. Member naming applies from the next session because Hermes renders the Lead's system prompt once per session.

## What the plugin reads and writes

Swarm stores Board posts and Plans in clear text in the active Hermes profile. Keep secrets out of both. The plugin makes no external requests of its own. Subagents still use your Hermes configuration and may incur usage charges.

- **Database file.** Swarm writes only `$HERMES_HOME/plugin-data/swarm-board/swarm.db` plus SQLite WAL, SHM, or rollback journal files. The file is created lazily on the first Swarm write with mode `0600`.
- **Journal mode and schema.** Hermes' `plugin_db` policy chooses the SQLite journal mode. It selects `WAL` where Hermes allows it or where the file is already in `WAL`, and `DELETE` otherwise. This build uses SQLite schema version `3`, stored as `user_version = 3`, across six tables: `swarms`, `members`, `member_runs`, `messages`, `cursors`, and `audit_events`. Opening an older schema `1` or `2` database runs a one-way migration to schema `3`, including on reads or `doctor` when active Swarms exist.
- **Desktop viewer storage.** In Hermes Desktop, the pane stores only two kinds of viewer-local keys through `ctx.storage`: `readMark.<swarm_id>` for the read mark, and `stallAck.` keys for an [acknowledged Stall](docs/operations.md#acknowledged-stall), scoped to the connection, profile and Swarm. It never sends them to the backend.
- **No external network or host edits.** Swarm makes no external network requests and imports no Python network modules. The Desktop pane calls only local `GET` routes and `session.transcript` on the active Hermes gateway. Swarm never edits Hermes core files or `config.yaml`. Plugin registration in `register(ctx)` performs zero file writes, network calls, threads, or subprocesses, except that Hermes checks that each bundled `SKILL.md` file exists.
- **Doctor.** `hermes swarm-board doctor` never creates a missing database. With the current schema, it changes no Board data. If an older database has active Swarms, even `doctor` upgrades it to schema `3`, so [back up before upgrading](docs/operations.md#upgrade). Hermes may refresh its skill cache during the check.
- **Redaction and transcripts.** Board posts in `messages` and live Plans in `swarms.plan_json` stay local in clear text inside the `0600` database. **History** rows in `audit_events` store structural fields only: IDs, validated Member handles, route names, counts, and `plan_sha256` hashes. History never stores free text, raw prompts, or transcripts. Member transcripts stay in Hermes and are read on demand without copying them into `swarm.db`.

### When the gateway is offline

The Desktop pane polls `GET` routes every `1.5` seconds while visible with an active Swarm, or every `10` seconds otherwise. It uses no WebSockets. When the gateway goes offline, the pane and CLI behave as follows:

- Before any Swarms load, an unreachable gateway leaves the header at **Connecting…** and shows **Could not reach the Swarm Board backend. Retrying.**
- After Swarms load, the pane keeps the last loaded list on screen. After `3` consecutive failed polls, the header changes from **Live** to **Reconnecting · last update `<time>`**. While the list poll fails, an open Swarm stays on screen with that header. If the list poll succeeds while the detail poll fails, the detail panel clears and shows the retrying alert.
- An open **Transcript** panel keeps loaded rows, shows **Could not reach the gateway. Retrying.**, and retries every `3` seconds.
- HTTP `401`, `403`, and `404` responses clear the list or detail view immediately instead of holding stale data.
- When the gateway returns, polling resets and the header returns to **Live**.
- The `hermes swarm-board` CLI accesses `swarm.db` directly in-process, so all seven subcommands keep working while the gateway is offline: `list`, `show`, `tail`, `history`, `doctor`, `prune`, and `close`.

## Beta limits

Before you upgrade, [back up the database](docs/operations.md#upgrade). Older builds cannot open a database that Swarm has upgraded to schema `3`. To stop using Swarm, [disable the plugin](#disable). To return to an earlier build, follow the [rollback steps](#rollback).

- **Supported versions and platforms.** Requires Hermes Agent `>=1.0.0` on Linux and macOS. Windows is not supported in this beta.
- **Limits:**
  - Read-only Desktop pane. The pane exposes no write routes. Send instructions from chat, or use **Draft a Swarm in chat** and **Copy to composer**.
  - Single Board per Swarm, with no multi-channel rooms yet.
  - Polling only, with no WebSocket push updates, and no GIF or video export from **Graph** or **Replay**.
  - Deterministic **Overview** and **Stall** projection only, with no model-assisted narrator or semantic monitor.
  - One active Swarm per Lead session. Closing a Swarm or retiring a Member updates the Board and stops no running subagent.
  - With `compression.in_place: false`, a compression changes the Lead session ID and the Lead loses its Swarm. The default `compression.in_place: true` setting is unaffected. Recover an orphaned Swarm with `hermes swarm-board close <id> --yes`.
  - In the Ink TUI, started with `hermes chat --tui`, start Swarms with `/swarm-board:coordinator <goal>` because Hermes rewrites `/swarm <goal>` to `/swarm-board`. Plugin skills run in the CLI, the Ink TUI, and Hermes Desktop only, not on messaging platforms.
  - Changes to `member_models` apply on the next Wave, and running or resumed Members keep their starting route. In `main` mode with `model_map` enabled, Members use the matched route's reasoning effort. Changing `delegation.backend` takes effect in a new session. On Hermes builds without plugin middleware, `member_models` acts as an instruction to the Lead only.
  - Schema version `3` migration is one-way. Older builds on schema `1` or `2` refuse a migrated `swarm.db`.

### Upgrade

Before upgrading, confirm no Swarm is active:

```bash
hermes swarm-board list --state active
```

Back up `$HERMES_HOME/plugin-data/swarm-board/swarm.db` first using [the upgrade backup steps](docs/operations.md#upgrade).

For a Git install pinned with `--ref`, `hermes plugins update swarm-board` refuses to overwrite the pinned install. Reinstall with `--force --ref` pointing to the target release commit SHA:

```bash
TAG=v1.0.0-beta.1
SHA=$(git ls-remote --tags https://github.com/bwotec/hermes-swarm.git "refs/tags/$TAG" "refs/tags/$TAG^{}" | tail -n 1 | cut -f1)
hermes plugins install bwotec/hermes-swarm --force --ref "${SHA:?Release tag not found. Check Git and the release page.}" --enable
```

Replace `v1.0.0-beta.1` in `TAG` with the target release tag, or pass the 40-character commit SHA directly.

If you installed the separate `/swarm` skill, update it with:

```bash
hermes skills update swarm
```

Restart Hermes after upgrading across a schema migration so no older running process opens the migrated database.

### Disable

Disable the Python half in the active profile:

```bash
hermes plugins disable swarm-board
```

Run `hermes gateway restart` if Hermes reports that a running gateway needs a restart. In Hermes Desktop, open **Hermes Market**, select **Plugins**, and turn off the `swarm-board` switch. In Classic, open **Capabilities**, select **Plugins**, and turn off the same switch.

### Rollback

Disabling removes the `hermes swarm-board` command and leaves `$HERMES_HOME/plugins/swarm-board` and `$HERMES_HOME/plugin-data/swarm-board/swarm.db` untouched on disk. Re-enable the plugin at any time to restore access to the same Swarms:

```bash
hermes plugins enable swarm-board
```

To roll back a Git-pinned install to an earlier release commit, reinstall with `hermes plugins install bwotec/hermes-swarm --force --ref <40-char-sha> --enable`. Because schema version `3` migration is one-way, rolling back to a schema `1` or `2` build requires restoring a backup taken before schema `3` opened `swarm.db`. Restoring that backup discards every Swarm, post and Run recorded since it was taken. Do not restore from this summary: follow [the rollback guide](docs/operations.md#roll-back) step by step.

## Additional host settings

Beyond the Hermes routing and language keys covered in [the operations guide](docs/operations.md#settings), Swarm inspects these settings read-only and never modifies them:

| Key | Default | Scope | Role and when it applies |
| --- | --- | --- | --- |
| `delegation.backends.model_map.options` | `[]` | Profile | Route list read live at dispatch and `/health`. The Lead prompt sees routes present at session start. |
| `delegation.independent_completions` | `false` | Profile | Drives Wave completion warnings on the next `swarm_admin` call, `doctor`, and `/health`. Recommended `true`: each Member's result then reaches the Lead as it finishes, so a checker or a dependent Member need not wait for the slowest Member of its Wave. `doctor` recommends it while the value is `false`; set it yourself in the Hermes configuration. |
| `delegation.worktree_isolation` | `false` | Profile | Drives parallel-writer warnings on the next `swarm_admin` call, `doctor`, and `/health`. Writers that all declare disjoint write sets get no warning. |
| `model`, `model.default`, or `model.model` | Unset | Profile | Used by `member_models: main` live at dispatch and `/health`. The runtime Lead model is also cached in memory on `pre_llm_call`. |
| `plugins.entries.swarm-board.allow_gateway_injection` | `false` | Profile | Read-only diagnostic flag checked on the next `doctor` or `/health` call. |
| `compression.in_place` | `true` | Profile | Checked on the next `doctor` call. `doctor` warns only when set to `false`. |
| `timezone` | Unset, uses system zone | Profile | Formats terminal timestamps on the next CLI or `/swarm-board board` call. |
| Desktop host locale, `hostLocale` | `en` | App | Drives `language: auto` immediately in an open Desktop pane. |
| `plugins.entries.swarm-board.config.retention_days` | Unset | Profile | Legacy fallback read by `hermes swarm-board prune` when `plugins.entries.swarm-board.settings.retention_days` is absent. |

## Roadmap and links

Planned work after v1 beta covers these areas:

- Multi-channel Board visibility with `@#channel` rooms for larger Swarms.
- Optional WebSocket push invalidation alongside polling.
- Exportable Replay captures from **Graph**.
- Opt-in model-assisted Overview summaries and semantic Stall checks.
- Direct write actions from Hermes Desktop.

Read the project documentation or report issues through these links:

- [Changelog](CHANGELOG.md) for release notes and migration notices.
- [Operations guide](docs/operations.md) for full CLI output, troubleshooting, backup, and restore steps.
- [Plan JSON shape](docs/plan-shape.md) for structured threads, tasks, and derived state rules.
- [Glossary](GLOSSARY.md) for product terms used across tools and the Desktop pane.
- [Architecture decision records](docs/adr/) for design rationale.
- [GitHub issues](https://github.com/bwotec/hermes-swarm/issues) for bug reports and feature requests.
- [Contributing guide](CONTRIBUTING.md) for contributor workflow.
- [Security policy](SECURITY.md) for private vulnerability reporting.
- [MIT License](LICENSE).
