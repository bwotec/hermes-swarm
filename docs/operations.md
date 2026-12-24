# Swarm Board operations

Slash commands and Desktop steps below are reference; every `hermes` command shows output from a real run.

## Requirements

The `swarm-board` manifest declares `manifest_version: 2` and `kind: standalone`.
It supports `linux` and `macos` and requires Hermes Agent `>=1.0.0`.
The plugin declares `python_dependencies: []` and `requires_env: []`, so no extra Python packages or environment variables are needed.

Installing from Git requires Git access to the repository.

## Install

Install `swarm-board` pinned to one immutable 40-character Git commit SHA and enable it in the active profile.
Set `SHA` first with the release tag lookup in the [README install steps](../README.md#install).

```bash
hermes plugins install bwotec/hermes-swarm --ref "${SHA:?}" --enable
```

```text
Warning: custom (unreviewed) source — not from the Hermes catalog.
Cloning https://github.com/bwotec/hermes-swarm.git...

╭───────────────────────── ✓ Installed ──────────────────────────╮
│ Plugin installed: bwotec/hermes-swarm   │
│ Location: $HERMES_HOME/plugins/swarm-board │
╰────────────────────────────────────────────────────────────────╯

✓ Plugin swarm-board enabled.
Change its settings any time: hermes plugins config swarm-board
```

Hermes prints the custom-source warning for any plugin outside its catalog.
The insecure or local URL scheme warning appears for `file://` and `http://` sources, not `https://` or `git@`.

When enabled, the Python half registers the following plugin components:

- Three tools (`swarm_admin`, `swarm_post`, and `swarm_read`).
- Six hooks (`subagent_start`, `subagent_stop`, `post_tool_call`, `pre_llm_call`, `pre_api_request`, and `transform_llm_output`).
- One conditional subagent system prompt section (`swarm-board.protocol`).
- The `hermes swarm-board` CLI command and the `/swarm-board` slash command (falling back to `/swarmboard` if Hermes refuses `/swarm-board`, such as a reserved built-in command; when another plugin already registers `/swarm-board`, Hermes can replace that entry rather than refusing the name).
- Three embedded skills (`swarm-board:coordinator`, `swarm-board:worker`, and `swarm-board:verifier`).

Registration creates no file, database, thread, or subprocess, except that Hermes checks that each bundled `SKILL.md` file exists.
Adding `swarm-board` to `plugins.enabled` in `config.yaml` turns on only the Python half.

## Turn on the Desktop half

The Desktop half lives in `desktop/plugin.js` and is opt-in in Hermes Desktop.

1. In Classic, open **Capabilities** and select **Plugins**. In the redesign, open **Hermes Market** and select **Plugins**.
2. Turn on the row switch for `swarm-board` to enable both the Python half for the selected profile and the Desktop half.
3. In Classic, open the package details to switch the app-wide **Desktop** half and the per-profile **Agent** half separately. In the redesign, package details hold the **Desktop** switch only, and the per-profile **Agent** half is switched in that agent's own **Plugins** settings.

The pane opens as a tool-panel tab in the redesigned shell and as a tile to the right of the workspace in Classic.
It renders five tabs: **Overview** (`overview`), **Board** (`board`), **Members** (`members`), **Graph** (`graph`), and **Raw** (`history`, which contains History).
The pane is read-only because `dashboard/plugin_api.py` exposes only `GET` routes.

## Check the install

Confirm that Hermes lists `swarm-board` as enabled and pinned to your commit.

```bash
hermes plugins list --plain --no-bundled | grep swarm-board
```

```text
enabled      git pinned@<sha8> 1.0.0-beta.1 swarm-board
```

By default, Hermes resolves the default profile to `~/.hermes` and a named profile to `~/.hermes/profiles/<profile>`, and does not export `HERMES_HOME` to your shell.
Export the active profile directory before running commands that use `$HERMES_HOME`, passing `-p <profile>` before `config path` for a named profile.
In printed output throughout this document, `$HERMES_HOME` stands for that directory.

```bash
export HERMES_HOME="$(dirname "$(hermes config path)")"
```

Validate the installed plugin directory.

```bash
hermes plugins validate "$HERMES_HOME/plugins/swarm-board"
```

```text
✓ manifest — plugin.yaml parses
✓ manifest fields — name, version, description present
✓ requires_hermes — spec '>=1.0.0' parses
✓ config schema — shape valid
✓ requires_env — all entries UPPER_SNAKE
✓ oauth — not declared
✓ loadable — entry: __init__.py, desktop/plugin.js
✓ python dependencies — none declared
✓ capability probe — register() ran in isolation
✓ declared tools — matches registrations
✓ declared hooks — matches registrations
✓ declared middleware — matches registrations
✓ built-in tool collisions — no collisions
✓ security scan — safe
✓ no core override — no runtime rebinds of Hermes core
✓ desktop surface — stays inside the plugin SDK surface
◆ Isolation — runs in the plugin host (plugins.isolation: host)
  · dashboard backend API is served through the plugin host (buffered responses)
  · ctx.register_cli_command() is skipped in the host (`hermes <command>` 
subcommands are wired into the local CLI parser)

Validation passed.
```

Run Hermes plugin doctor in CI mode.
Passing the installed path `"$HERMES_HOME/plugins/swarm-board"` prints the same output.

```bash
hermes plugins doctor swarm-board --ci
```

```text
Plugin Doctor: $HERMES_HOME/plugins/swarm-board
  manifest: swarm-board 1.0.0-beta.1 (standalone)
  OK: runtime discovery, manifest parsing, import, and registration passed
  registrations: 3 tool(s), 6 hook(s)
```

Run Swarm Board doctor before starting any Swarm.

```bash
hermes swarm-board doctor
```

```text
Swarm Board doctor (plugin 1.0.0-beta.1)
Database: $HERMES_HOME/plugin-data/swarm-board/swarm.db
  exists: no (created by the first swarm_admin start)
Unconfirmed Runs in active Swarms: 0
Config (read-only):
  delegation.independent_completions: false
    recommended: true (each Member's result reaches the Lead as it finishes; Swarm Board never changes this setting, so set it in your Hermes configuration)
  delegation.worktree_isolation: false
  plugins.entries.swarm-board.allow_gateway_injection: false
  stall_minutes: 10
  language: auto
  display.language: en
  member_models: auto (subagents)
  member_models_available: true (subagents)
  default route: n/a (model routes off)
Swarm skill (/swarm): missing (run: hermes skills install bwotec/hermes-swarm/skills/swarm)
```

Every `hermes swarm-board` command reads the active Hermes profile.
Pass `-p <profile>` before `swarm-board` to inspect a named profile.

```bash
hermes -p default swarm-board doctor
```

```text
Swarm Board doctor (plugin 1.0.0-beta.1)
Database: $HERMES_HOME/plugin-data/swarm-board/swarm.db
  exists: no (created by the first swarm_admin start)
Unconfirmed Runs in active Swarms: 0
Config (read-only):
  delegation.independent_completions: false
    recommended: true (each Member's result reaches the Lead as it finishes; Swarm Board never changes this setting, so set it in your Hermes configuration)
  delegation.worktree_isolation: false
  plugins.entries.swarm-board.allow_gateway_injection: false
  stall_minutes: 10
  language: auto
  display.language: en
  member_models: auto (subagents)
  member_models_available: true (subagents)
  default route: n/a (model routes off)
Swarm skill (/swarm): missing (run: hermes skills install bwotec/hermes-swarm/skills/swarm)
```

## Where the data lives

Each Hermes profile stores its state in one SQLite file at `$HERMES_HOME/plugin-data/swarm-board/swarm.db`.
The first `swarm_admin` start creates this file lazily.
Neither plugin registration nor CLI read commands create a missing database, though a `swarm_admin` `status` tool call can initialize it first.

```bash
hermes swarm-board list
```

```text
No Swarm Board database yet at $HERMES_HOME/plugin-data/swarm-board/swarm.db.
```

When created, `swarm.db` uses file mode `0600`. Check it on Linux with GNU `stat`:

```bash
stat -c '%a %n' "$HERMES_HOME/plugin-data/swarm-board/swarm.db"
```

```text
600 $HERMES_HOME/plugin-data/swarm-board/swarm.db
```

On macOS, run `stat -f "%Lp %N" "$HERMES_HOME/plugin-data/swarm-board/swarm.db"` for the same output.

Hermes' `plugin_db` policy chooses the SQLite journal mode.
It uses `WAL` where Hermes allows `WAL` or where the file is already in `WAL`, and `DELETE` otherwise.
If the database is not in `WAL` mode, `hermes swarm-board doctor` prints a warning.

This build writes schema `user_version` `3`.
The first open of a schema `1` or `2` file, including a read or `doctor` with active Swarms, runs a one-way migration to version `3`.
After migration, an older schema `1` or `2` build refuses the file with `Unsupported swarm.db schema user_version=3 (max supported 2)` (or `max supported 1` on a schema `1` build).
On a file with `user_version` higher than `3`, normal opens fail with `Unsupported swarm.db schema user_version=<n> (max supported 3)` without changing Swarm data.
However, `doctor` and `/health` still read a newer file that has no active Swarms, and a write command can apply `0600` permissions or the journal policy before refusing.

The database contains six tables: `swarms`, `members`, `member_runs`, `messages`, `cursors`, and `audit_events`.
Board posts in `messages` and Plans in `swarms.plan_json` are stored in clear text as written.
History rows in `audit_events` store structural fields only, including IDs, validated Member handles, counts, and Plan hashes.
They store no free text, raw prompts, or full transcripts.
Member transcripts stay inside Hermes.
The Desktop pane reads them on demand through `session.transcript` without copying them into `swarm.db`.

Member presets live in their own file, `$HERMES_HOME/plugin-data/swarm-board/members.yaml` (or the file `member_presets_file` names), which you write and the plugin only reads: see [House Members (presets)](../README.md#house-members-presets). It is read on each `start`, `enlist` and `presets` call and holds Board-safe briefs in clear text.

## What the plugin does not do

The plugin itself writes no files outside its own profile database:

- It makes no external network requests and imports no Python network modules (`urllib`, `requests`, `socket`, or `http`).
- It never edits Hermes core files, plugin settings, or `config.yaml`. It reads configuration through `ctx.get_config` and Hermes' read-only loader; when `hermes swarm-board doctor` lists skills, Hermes may refresh its own skill scan cache without changing Board data, settings, or `config.yaml`.
- It makes no background model calls and starts no background ticker thread. It computes Overview and Stall status deterministically in Python.
- It registers no `DelegationProvider`, so normal `delegate_task` calls keep using their configured `delegation.backend` and `model_map` routes.
- It exposes no write endpoint to the Desktop pane.
- It reads Hermes' session store read-only, through Hermes' storage interface, only to learn whether the Lead session of a stalled Swarm has ended (see [Lead ended](#lead-ended)). It never creates, changes or repairs that store.

## Settings

Run `hermes plugins config swarm-board` in an interactive terminal to open the settings editor for the six plugin settings, or redirect input or output to print the plain listing and configuration keys.
You can also change them in Hermes Desktop under **Settings**, then **Plugins**.

```bash
hermes plugins config swarm-board < /dev/null
```

```text
swarm-board settings:
  Language: auto
    plugins.entries.swarm-board.settings.language
  Stall threshold (minutes): 10
    plugins.entries.swarm-board.settings.stall_minutes
  Closed Swarm retention (days): 30
    plugins.entries.swarm-board.settings.retention_days
  Max live Members per Swarm: 8
    plugins.entries.swarm-board.settings.max_live_members
  Member models: auto
    plugins.entries.swarm-board.settings.member_models — Which model Swarm Members run on. The coordinator is always this chat, on its own model. auto (default): follows the delegation backend; with model routes on, fits each Member to a configured route, falling back to the default route; otherwise uses the subagent configuration. subagents: the subagent configuration; with model routes on, that is the default route. main: the main model; with model routes on, Members run on the route that carries the main model, at that route's effort. routes: the best model route for each Member's kind of work (needs model routes).
  Member presets file: (empty)
    plugins.entries.swarm-board.settings.member_presets_file — Optional path to a JSON or YAML file of reusable Member definitions. Empty: members.yaml beside the Swarm Board database, when that file exists.
Run `hermes plugins config swarm-board` in a terminal to change them.
```

The six settings control the following behavior:

- `language` accepts `auto` (default), `en`, or `pt-BR`, and treats any other value as `auto`. In `auto`, Portuguese in the Desktop locale or Hermes `display.language` resolves to `pt-BR`, and every other value resolves to `en`. Only the Desktop pane and its Desktop entry points translate. CLI output, `/swarm-board` replies, tools, skills, and authored Swarm content stay untranslated.
- `stall_minutes` defaults to `10`. A Stall occurs on an active Swarm when unfinished work remains and no Member has a confirmed active Run. It also requires at least `stall_minutes` since the latest Swarm creation, Board post, or Run end. A silent open Run past three times this window reads as unconfirmed (`run_unconfirmed`), not completed.
- `max_live_members` defaults to `8`. This limit excludes the Lead (`coordinator`) and counts every other Member whose state is not `killed`, including `planned` and `stopped` Members, until they are killed.
- `retention_days` defaults to `30`. This value sets only the dry-run age threshold for `hermes swarm-board prune` on closed Swarms and never triggers automatic deletion.
- `member_models` accepts `auto` (default), `subagents`, `main`, or `routes`, and reads any other value as `auto`. Stored explicit values (`subagents`, `main`, `routes`) always win over `auto`. The Lead session always stays on its own model. `auto` reads `delegation.backend` live on every resolve: when `delegation.backend` is `model_map`, it acts as `routes` (fitting each Member to a configured route by name and description, with `start` and `enlist` returning a `notes` line to the Lead); on any other backend (`default`, unset, `profile_routes`, or others), it acts as `subagents` with no `routes` backend warning. `subagents` sends no `option`, so Members use Hermes' normal subagent model or default route. `main` inherits the Lead's model when `delegation.model`, `delegation.provider`, and `delegation.base_url` are unset on the default backend. With `model_map` enabled, `main` picks the route running the Lead's model (`delegation.backends.model_map.default` first, else config order), using that route's reasoning effort. `routes` uses each Member's `option` chosen by the Lead in `swarm_admin` when `delegation.backend` is `model_map`. When the mode cannot name a configured route, dispatch omits `option` and the Wave starts on the marked default route (`delegation.backends.model_map.default`) when `model_map` is enabled, on the Lead's model when no default route is marked, or on the subagent model otherwise. `/health` reports `member_models_effective` alongside `config.member_models`, dispatch middleware trace reasons read `Member models 'auto (routes)': ...` or `Member models 'auto (subagents)': ...`, and the Desktop pane chip shows `Models: model routes (auto)` or `Models: subagent model (auto)`. Running or resumed Members keep their starting route, and the Lead sees only routes that existed when its session started. Start a new session after changing `delegation.backend`, because Hermes pins the delegation backend per session. Until then, Hermes refuses a route named by the setting and that Member does not start.
- `member_presets_file` is empty by default: the Lead's presets are then looked for in `members.yaml` beside the Swarm Board database. Set a path (JSON or YAML) to keep them elsewhere. See [House Members (presets)](../README.md#house-members-presets); the file is read on each `start`, `enlist` and `presets` call, and every problem in it is a warning in the tool result.

Any non-positive or non-integer numeric setting falls back to its built-in default, except that `prune` refuses an unusable `retention_days` value instead of substituting `30`.
`hermes swarm-board doctor` prints `stall_minutes`, `language`, `member_models` (formatted as `auto (routes)`, `auto (subagents)`, or `auto (unknown)` when `auto`, and the configured value for explicit modes), `member_models_available` with its reason, `default route`, any `note`, and a `Swarm skill (/swarm)` line (`installed (<active skill folder>)`, `missing (run: hermes skills install bwotec/hermes-swarm/skills/swarm)`, `unavailable (requires Hermes runtime)`, or `unavailable (lookup failed)`), not `max_live_members` or `retention_days`.

A `tool_request` dispatch middleware applies the configured `member_models` mode to marked `delegate_task` spawn calls from the Lead of an active Swarm by setting or removing `option`, leaving unmarked tasks and `continue` calls unchanged (see `docs/adr/0005-apply-member-models-at-dispatch.md`). On a Hermes build without plugin middleware, the plugin falls back to instructing the Lead and `hermes swarm-board doctor` prints `member_models_enforced: no (this Hermes has no plugin middleware; the mode is an instruction to the Lead only)`.

## Writers in one checkout

A Member enlisted with `workspace_policy: "paths"` declares its **Write set** in `owned_paths`: every path it may create, change or delete, generated outputs included (build output, caches, lock files, snapshots). Each entry is relative to the checkout root and covers that path and everything under it (see `docs/adr/0006-disjoint-writers-in-one-checkout.md`).

`swarm_admin` `start` and `enlist` refuse, and create nothing, when:

- an entry is empty, absolute, has a `..` segment, or has a glob character (`*`, `?`, `[`) (`validation_error`);
- a `paths` Member has an empty write set (`validation_error`);
- the envelope header listing a write set would pass the 4096-byte post limit (`validation_error`);
- two `paths` Members that are not killed have overlapping write sets: an equal entry, or one entry inside another (`conflict`, naming both Members and both entries). Entries are compared after removing `./`, repeated `/` and a trailing `/`, and without regard to letter case, so `src/a` and `src/ab` do not overlap while `Src/A` and `src/a/x.py` do. A stopped Member counts; a killed one does not.

`inherit` and `worktree` Members keep their `owned_paths` stored and unchecked.

The **Git owner** is the Member whose write set contains `.git/`, or the Lead (`coordinator`) when no Member claims it; two Members cannot both claim it. A `paths` Member's envelope header lists its write set and either tells it that it owns git (stage only the paths it names, never everything) or tells it to run no git command and names who commits. `start` and `enlist` add a `notes` line naming the Git owner, and `swarm_admin(action="status")` reports `git_owner` when the Swarm has `paths` Members.

With `delegation.worktree_isolation: false`, two or more live `worker` Members sharing the checkout produce this warning unless all of them are `paths` Members:

```text
2 writer Members (impl-1, impl-2) would write to the same checkout while delegation.worktree_isolation is false, which risks git lock and build-cache collisions. Choose one: declare disjoint write sets (workspace_policy "paths" with owned_paths for every writer), dispatch one writer per wave, or use a worktree per writer (workspace_policy "worktree", or enable delegation.worktree_isolation).
```

The plugin does not intercept commands: the write-set boundary and the no-git rule reach Members through the envelope header and the bundled skills.

## `/swarm`, `/swarm-board`, and the skills

Install the separate `swarm` skill (`skills/swarm/SKILL.md`, not registered by the plugin) with `hermes skills install bwotec/hermes-swarm/skills/swarm` (and update it with `hermes skills update`) so `/swarm <goal>` starts a Swarm in one step:

```text
/swarm <goal>
```

`/swarm` is a short regular Hermes skill that routes the typed goal to `swarm-board:coordinator` via `skill_view` (with no text it answers `/swarm <goal>` and starts nothing; when the plugin is not enabled it prints install/enable instructions and stops).
Desktop, the classic CLI, and messaging (if the skill is installed) take `/swarm <goal>`.
In the Ink TUI (`hermes chat --tui`), Hermes rewrites `/swarm <goal>` to `/swarm-board` (its command matching leaves skills out), so start there with `/swarm-board:coordinator <goal>`.
On a profile without the `swarm` skill installed, start a Swarm with the long form on CLI, TUI, and Desktop (messaging platforms do not run plugin skills):

```text
/swarm-board:coordinator <goal>
```

The plugin registers `/swarm-board` in Hermes chat sessions, falling back to `/swarmboard` if Hermes refuses `/swarm-board` (such as a reserved built-in command); when another plugin already registers `/swarm-board`, Hermes can replace that plugin's entry rather than refusing the name.
It uses `busy_policy="dispatch"`, so it executes even while the Lead's turn is in progress.

The control slash command provides four subcommands over the current session's active Swarm:

- `/swarm-board` or `/swarm-board status` prints a compact summary of the active Swarm.
- `/swarm-board board [--tail N]` prints the latest `N` Board posts (`1` to `100`, default `20`) without advancing any Cursor.
- `/swarm-board open` prints the `::swarm-board{id="<id>"}` directive line, a `hermes -p <profile> swarm-board tail <id> --follow` command that must run under the Lead's profile, and a note pointing to the Desktop command palette (Cmd+K or Ctrl+K). It opens no pane.
- `/swarm-board close` closes the active Swarm on the Board with a system `[done]` post, stops no Member, and lists any still-running Members.

Any unknown subcommand prints the usage ending with `/swarm <goal>` (and the long form `/swarm-board:coordinator <goal>`).

The plugin bundles three skills that agents load with `skill_view`:

- `swarm-board:coordinator` guides the Lead to accept a plain goal, start every producer that is ready in one Wave, dispatch Members through `delegate_task`, resume them with `continue`, and close with `[done]`. A verifier in the producers' Wave does only its independent first pass until the Lead resumes it with the delivery.
- `swarm-board:worker` guides a `worker` Member to claim its slot with Check-in if needed, post `[checkpoint]` and `[done]` with `#seq` references, and end its turn.
- `swarm-board:verifier` guides a `verifier` Member to check deliverables independently and post defects with `#seq` evidence.

### Verdicts and the Reject cap

A verifier gives each finding a severity (Blocking or Warning) and a blast radius, and ends with one verdict per producer in its `[done]` post:

```text
[done] @coordinator
ACCEPT @impl-2 (#16; advisories #21)
REJECT @impl-1 ac-3 (#19, #20)
not exercised: live install.
```

- Each verdict on its own line: `ACCEPT @<member>` when no finding for that producer is Blocking; `REJECT @<member> <criterion-key>` (several keys separated by commas without spaces) when at least one is.
- Criterion keys are the short keys the Lead gives each acceptance criterion in the brief (`ac-1`, `perf`, ...), matching `[a-z0-9][a-z0-9._-]{0,31}`. A REJECT without a valid key counts under `unkeyed`.
- The plugin counts REJECT entries per producer and key from the Board posts themselves (no extra table). Only `[done]` posts by a Member with role `verifier` count, once per post and pair; a verdict counts only as a whole line starting with upper-case `REJECT` (a verdict inside prose counts nothing), lines inside fenced code blocks are ignored, and the producer must be an exact handle on the roster. The count never resets within a Swarm.
- When a verifier's post brings a producer and key to exactly three (the Reject cap), the same transaction appends one system post that names the producer, the key and the three post numbers, mentions `@coordinator`, and gives the two choices: accept with a recorded caveat, or change strategy. Later REJECTs for that pair add no further system post. The Lead's next-turn summary counts its Mention like any other unread `@coordinator` Mention.
- `swarm_admin(action="status")` and `swarm_read(status=true)` return `reject_rounds`: one entry per producer and key with `producer`, `key`, `count`, `seqs` and `capped` (an empty list when no REJECT was posted). The `swarm_post` result of a verdict that changed a count carries the same entries for the pairs it changed.

## Operator CLI

The `hermes swarm-board` CLI exposes seven subcommands over the active profile:

- `list [--state {active,closed,abandoned,all}] [--json]` lists Swarms (default `--state all`).
- `show <id> [--json]` prints Overview, Plan, Member roster, Stall, and up to `10` recent Board posts in text, or up to `200` in `--json`.
- `tail <id> [--tail N] [--follow] [--interval S]` prints recent Board posts (`--tail` `0` to `100`, default `20`). With `--follow`, it polls every `--interval` positive seconds (default `1.5`) until Ctrl-C without advancing any Cursor.
- `history [<id>] [--limit N] [--json]` prints sanitized History events (`--limit` `1` to `200`, default `50`).
- `doctor [--json]` prints database and configuration health plus `Swarm skill (/swarm)` status (`installed (<active skill folder>)`, `missing` with install command, `unavailable (requires Hermes runtime)`, or `unavailable (lookup failed)`). Once the schema is current, `doctor` never changes Board data, settings, or `config.yaml`; listing skills may let Hermes refresh its own skill scan cache. `--json` returns the HTTP `/health` payload plus `db.path` and `legacy_compression` (`true` when `compression.in_place` is `false`, else `false`).
- `prune [--older-than <N>d] [--apply]` previews closed Swarms older than `<N>d` (`1d` to `36500d`). It deletes only when both `--older-than <N>d` and `--apply` are given.
- `close <id> [--yes] [--summary TEXT]` previews closing an active Swarm by default. With `--yes`, it closes the Swarm as actor `operator` with a system `[done]` post.

When no database exists, `list --json` and unscoped `history --json` return empty JSON collections and exit `0`.
The text forms of `list`, `show`, `tail`, and `history`, plus `show --json` and `history <id> --json`, print `No Swarm Board database yet at <path>.` and exit `0`.
In the same state, `prune` appends `Nothing to prune.` and exits `0`, `doctor` reports `exists: no` and exits `0`, and `close` exits `1`.
Argument errors on any subcommand and `prune` flag or retention-config errors exit `2`, while handler failures print `swarm-board: <message>` on stderr and exit `1`.
Pressing Ctrl-C exits `130`, except in `tail --follow`, where Ctrl-C stops polling and exits `0`.

List up to 100 latest Swarms by update, filter by state, or output JSON.

```bash
hermes swarm-board list
```

```text
ID               STATE   MEMBERS  HEAD  LAST ACTIVITY              TITLE
sw_fe8d28ffece3  closed  1        #2    2026-12-12 19:44:02-03:00  Audit config defaults
sw_402185988fe3  active  2        #3    2026-12-12 19:44:02-03:00  Fix checkout validation
```

```bash
hermes swarm-board list --state active
```

```text
ID               STATE   MEMBERS  HEAD  LAST ACTIVITY              TITLE
sw_402185988fe3  active  2        #3    2026-12-12 19:44:02-03:00  Fix checkout validation
```

```bash
hermes swarm-board list --json
```

```json
{
  "rev": "f3b0f0c36ea7738f",
  "unchanged": false,
  "state": "all",
  "swarms": [
    {
      "id": "sw_fe8d28ffece3",
      "title": "Audit config defaults",
      "state": "closed",
      "head_seq": 2,
      "rev": 4,
      "running_count": 0,
      "member_count": 1,
      "stalled": false,
      "reason": null,
      "next_actor": null,
      "needs_you": false,
      "stall_episode": null,
      "lead_ended": false,
      "needs_attention": 0,
      "created_at": 1797115442,
      "updated_at": 1797115442,
      "closed_at": 1797115442
    },
    {
      "id": "sw_402185988fe3",
      "title": "Fix checkout validation",
      "state": "active",
      "head_seq": 3,
      "rev": 5,
      "running_count": 0,
      "member_count": 2,
      "stalled": false,
      "reason": null,
      "next_actor": null,
      "needs_you": false,
      "stall_episode": null,
      "lead_ended": false,
      "needs_attention": 0,
      "created_at": 1797115442,
      "updated_at": 1797115442,
      "closed_at": null
    }
  ]
}
```

Inspect one Swarm in text or JSON format.

```bash
hermes swarm-board show sw_402185988fe3
```

```text
Swarm sw_402185988fe3: Fix checkout validation
State: active  head #3  rev 5
Goal: Keep input checks predictable and covered by tests
Created: 2026-12-12 19:44:02-03:00  Updated: 2026-12-12 19:44:02-03:00  Closed: -
Stall: not stalled (idle 14s, threshold 600s)
Overview: done 0, review 0, working 0, needs_attention 0, idle 0, queued 2

MEMBER       ROLE         RUN      STATUS   RULE            UNREAD  LAST POST
coordinator  coordinator  running  working  run_active      0       #1
impl-1       worker       planned  queued   awaiting_start  1       #2
verify-1     verifier     planned  queued   awaiting_start  0       #3

Plan:
  {
    "goal": {
      "title": "Fix checkout validation",
      "summary": "Keep input checks predictable and covered by tests."
    },
    "threads": [
      {
        "title": "Checkout form",
        "goal": "Reject blank fields before submit",
        "tasks": [
          {
            "title": "Update form validator",
            "owner": "impl-1"
          },
          {
            "title": "Verify edge cases",
            "owner": "verify-1"
          }
        ]
      }
    ]
  }

Recent posts (3 of #3):
  #1 2026-12-12 19:44:02-03:00 @coordinator: @impl-1 Update the form validator for blank fields and post a checkpoint.
  #2 2026-12-12 19:44:02-03:00 @impl-1: [checkpoint] Updated form validator to reject blank fields.
  #3 2026-12-12 19:44:02-03:00 @verify-1: Checked blank-field edge cases against #2; tests pass.
```

```bash
hermes swarm-board show sw_402185988fe3 --json
```

```json
{
  "id": "sw_402185988fe3",
  "rev": 5,
  "unchanged": false,
  "mode": "full",
  "head_seq": 3,
  "swarm": {
    "id": "sw_402185988fe3",
    "title": "Fix checkout validation",
    "goal": "Keep input checks predictable and covered by tests",
    "state": "active",
    "lead_session_id": "lead-demo",
    "lead_conversation_id": "conv-demo",
    "surface": null,
    "profile": "default",
    "head_seq": 3,
    "rev": 5,
    "created_at": 1797115442,
    "updated_at": 1797115442,
    "closed_at": null
  },
[…]
  "has_more": false
}
```

Follow Board posts by `#seq`.
With `--follow`, the command keeps polling every `--interval` seconds until you press Ctrl-C.

```bash
hermes swarm-board tail sw_402185988fe3 --follow --interval 1
```

```text
#1 2026-12-12 19:44:02-03:00 @coordinator: @impl-1 Update the form validator for blank fields and post a checkpoint.
#2 2026-12-12 19:44:02-03:00 @impl-1: [checkpoint] Updated form validator to reject blank fields.
#3 2026-12-12 19:44:02-03:00 @verify-1: Checked blank-field edge cases against #2; tests pass.
```

Read sanitized History events across the profile or for one Swarm.

```bash
hermes swarm-board history
```

```text
#  AT                         SWARM            ACTOR        ACTION       DETAIL
5  2026-12-12 19:44:02-03:00  sw_402185988fe3  coordinator  enlist       {"count": 2, "members": ["impl-1", "verify-1"]}
4  2026-12-12 19:44:02-03:00  sw_402185988fe3  coordinator  swarm_start  {"byte_size": 299, "key_count": 2, "member_count": 0, "plan_sha256": "ed75b5badaf73977faef308ca74bb3621259298d595150e099faf59e96737b07", "surface": null, "task_count": 2, "thread_count": 1}
3  2026-12-12 19:44:02-03:00  sw_fe8d28ffece3  coordinator  close        {"has_summary": true, "head_seq": 2}
2  2026-12-12 19:44:02-03:00  sw_fe8d28ffece3  coordinator  enlist       {"count": 1, "members": ["check-1"]}
1  2026-12-12 19:44:02-03:00  sw_fe8d28ffece3  coordinator  swarm_start  {"byte_size": 130, "key_count": 2, "member_count": 0, "plan_sha256": "9a40208e0cf9792d28133c182a907f2a119f1d12ac2e57744613138824eedd58", "surface": null, "task_count": 1, "thread_count": 1}
```

```bash
hermes swarm-board history sw_402185988fe3 --json
```

```json
{
  "swarm_id": "sw_402185988fe3",
  "limit": 50,
  "events": [
    {
      "id": 5,
      "swarm_id": "sw_402185988fe3",
      "at": 1797115442,
      "actor": "coordinator",
      "action": "enlist",
      "detail": {
        "count": 2,
        "members": [
          "impl-1",
          "verify-1"
        ]
      }
    },
    {
      "id": 4,
      "swarm_id": "sw_402185988fe3",
      "at": 1797115442,
      "actor": "coordinator",
      "action": "swarm_start",
      "detail": {
        "byte_size": 299,
        "key_count": 2,
        "member_count": 0,
        "plan_sha256": "ed75b5badaf73977faef308ca74bb3621259298d595150e099faf59e96737b07",
        "surface": null,
        "task_count": 2,
        "thread_count": 1
      }
    }
  ]
}
```

Check database and configuration health in text or JSON format.

```bash
hermes swarm-board doctor
```

```text
Swarm Board doctor (plugin 1.0.0-beta.1)
Database: $HERMES_HOME/plugin-data/swarm-board/swarm.db
  exists: yes
  journal_mode: wal
  user_version: 3
  foreign_keys: true
  Swarms: 1 active of 2
Unconfirmed Runs in active Swarms: 0
Config (read-only):
  delegation.independent_completions: false
    recommended: true (each Member's result reaches the Lead as it finishes; Swarm Board never changes this setting, so set it in your Hermes configuration)
  delegation.worktree_isolation: false
  plugins.entries.swarm-board.allow_gateway_injection: false
  stall_minutes: 10
  language: auto
  display.language: en
  member_models: auto (subagents)
  member_models_available: true (subagents)
  default route: n/a (model routes off)
Swarm skill (/swarm): missing (run: hermes skills install bwotec/hermes-swarm/skills/swarm)
```

```bash
hermes swarm-board doctor --json
```

```json
{
  "ok": true,
  "plugin": "swarm-board",
  "version": "1.0.0-beta.1",
  "db": {
    "path": "$HERMES_HOME/plugin-data/swarm-board/swarm.db",
    "exists": true,
    "journal_mode": "wal",
    "foreign_keys": true,
    "user_version": 3,
    "active_swarms": 1,
    "total_swarms": 2
  },
  "config": {
    "independent_completions": false,
    "worktree_isolation": false,
    "allow_gateway_injection": false,
    "stall_minutes": 10,
    "language": "auto",
    "hermes_language": "en",
    "member_models": "auto"
  },
  "unconfirmed_runs": 0,
  "member_models_effective": "subagents",
  "member_models_available": true,
  "member_models_reason": "subagents",
  "member_models_message": null,
  "default_route": null,
  "model_routes": false,
  "member_models_values": null,
  "legacy_compression": false
}
```

Preview old closed Swarms with `prune`.
Running `--apply` without `--older-than` exits `2` and deletes nothing.

```bash
hermes swarm-board prune
```

```text
No closed Swarms older than 30 days (from the built-in default, closed before 2026-11-12 19:44:42-03:00). Nothing to delete.
```

```bash
hermes swarm-board prune --older-than 30d
```

```text
No closed Swarms older than 30 days (from the --older-than flag, closed before 2026-11-12 19:44:46-03:00). Nothing to delete.
```

```bash
hermes swarm-board prune --apply
```

```text
swarm-board: deleting needs an explicit threshold: pass --older-than <N>d --apply (the retention_days setting and the 30-day default only drive the dry run)
```

Preview closing an active orphaned Swarm, then close it with `--yes`.
Closing stops no Member, and running `close` on a missing database, an unknown ID, a closed Swarm, or an abandoned Swarm exits `1`.

```bash
hermes swarm-board close sw_402185988fe3
```

```text
Swarm sw_402185988fe3: Fix checkout validation
Lead session: lead-demo
Posts: 3
Running Members: none
Closing stops no Member. The Board will no longer serve this Swarm to its Members, and late stop hooks will still end their Runs.
Nothing changed. Add --yes to close.
```

```bash
hermes swarm-board close sw_402185988fe3 --yes --summary "Handed off after operator check"
```

```text
Closed Swarm sw_402185988fe3: Fix checkout validation (post #4, actor operator)
Lead session: lead-demo
Running Members: none
No Member was stopped. The Board no longer serves this Swarm to its Members, and late stop hooks still end their Runs.
```

```bash
hermes swarm-board close sw_402185988fe3
```

```text
swarm-board: ConflictError: Swarm 'sw_402185988fe3' is closed, not active
```

## When something fails

Start troubleshooting with `hermes swarm-board doctor`.

- When `Unconfirmed Runs in active Swarms` is greater than `0`, `doctor` prints the next step. Resume the Member with `delegate_task(action="continue", ...)` from the Lead session, or retire it with `swarm_admin` `kill`.
- When `journal_mode` is not `wal`, `doctor` prints `warning: the database is not in WAL mode`.
- When `Swarm skill (/swarm)` reports `missing`, install the regular skill with `hermes skills install bwotec/hermes-swarm/skills/swarm` (or re-enable `swarm` if it is installed and disabled, or use `/swarm-board:coordinator <goal>` on CLI, TUI, and Desktop). When it reports `unavailable (requires Hermes runtime)` or `unavailable (lookup failed)`, run `hermes swarm-board doctor` through the Hermes runtime and check `hermes skills list`.
- When `swarm.db` has a `user_version` higher than `3`, normal opens fail with `Unsupported swarm.db schema user_version=<n> (max supported 3)` without changing Swarm data. `doctor` and `/health` still read a newer file with no active Swarms, and a write command can apply `0600` permissions or the journal policy before refusing.
- When a Lead session is gone, preview the orphaned Swarm with `hermes swarm-board close <id>` and close it on the Board with `--yes`. The Desktop pane shows such a Swarm as **Lead ended** once it is stalled, no Run outside the Lead is open, and Hermes has recorded the session's end.

### Lead ended

A stalled active Swarm whose Lead session Hermes recorded as ended, with no open Run outside the Lead, is in the **Lead ended** state. Nobody will continue it, so the Desktop pane does not raise **Needs attention** or **Needs you** for it, whatever the Stall reason. The Overview shows a quiet **Lead ended** section in place of the Stall alert, and the Lead's row reads **Lead ended**. The section's **Copy close command** button copies `hermes -p <profile> swarm-board close <id>` for the profile the pane reads. That command only prints a preview. Check the ID, then add `--yes` to close the Swarm on the Board. Nothing closes a Swarm automatically.

The dashboard API reports this as `lead_ended` in each `/swarms` summary and in every `/swarms/<id>` answer, `unchanged` included, and the list token changes when it does. `lead_ended` is `true` only with positive evidence from Hermes, `false` for a Swarm that is closed, not stalled, has an open Run outside the Lead or whose Lead session is open, and `null` when the lookup is not possible. The lookup is read-only and fail-open: a missing session, a missing or busy store, or a Hermes without the storage interface means `null`, and the Swarm keeps its Stall alert. A session that Hermes reopens reads as not ended again, and the alert comes back. With `compression.in_place: false`, a compression ends the Lead session the Board stored, so the Swarm reads as **Lead ended**. The CLI does not show this state, and its `--json` output, which has no session lookup, reports `false`, or `null` for a stalled Swarm.
- After `hermes plugins disable swarm-board`, run `hermes gateway restart` only when Hermes says a restart is needed because a running gateway refused or did not answer the reload, or because platform hooks remain wired up.

### Acknowledged Stall

A Stall you have already looked at can be acknowledged in the Desktop pane. The Overview's Stall alert has an **Acknowledge** button, offered only when the Stall does not say **Needs you**. Opening the Swarm or the pane acknowledges nothing. After the click, the alert becomes a quiet **Acknowledged · still stalled** line with **Undo**, and this Stall no longer counts towards **Needs attention** in the status chip and the Swarm list. A Member that needs attention, **Needs you**, and every other Swarm still raise it. **Undo** brings the alert and the chip back at once. The alert and the acknowledged line both offer **Copy close command**, the same preview command as the [Lead ended](#lead-ended) section.

An acknowledgement covers one Stall episode: the same last activity, newest Member Run, reason and evidence post. The dashboard API reports its key as `stall_episode`, a short opaque string, in each `/swarms` summary and in every `/swarms/<id>` answer, `unchanged` included, and the list token changes when it does. It is `null` when the Swarm is not stalled, and it does not change as idle time passes, when a Cursor moves, or on a write that leaves those four unchanged. A recovery followed by a later Stall, new activity, or a different cause gives a new key, so the alert and the chip come back.

The pane keeps the acknowledged key in the Desktop's plugin storage, like the viewer's read mark, per Swarm and per connection and profile the pane reads that Board from. The copied close command names that same profile. It stays on this Desktop across reloads, is not shared with other devices, and is never sent to the plugin. It does not change the Stall, the CLI, the Lead's summaries or anything stored on the Board, and it does not close the Swarm.

## Upgrade

Confirm that no Swarm is active with `hermes swarm-board list --state active` before upgrading.
Create a consistent online backup of `swarm.db` with Python's `sqlite3` module.
Set `HERMES_HOME` to the home of the profile you upgrade first; the command stops when it is unset or when that profile has no `swarm.db`, so it never backs up an empty database.
It opens `swarm.db` read-only and writes a new `swarm.db.bak-<UTC time>` file with mode `0600` on every run, refusing a name that already exists.
It then checks the copy with `PRAGMA integrity_check`, its schema version and its six tables, and deletes a copy that fails.
Keep the first backup made before the upgrade: it is your rollback copy, and later runs never replace it.

```bash
(umask 077 && DB="${HERMES_HOME:?Set HERMES_HOME to the home of the profile you upgrade}/plugin-data/swarm-board/swarm.db" &&
  /usr/bin/python3 -I - "$DB" "$DB.bak-$(date -u +%Y%m%dT%H%M%SZ)" <<'PY'
import os, sqlite3, sys
from pathlib import Path
src, dst = sys.argv[1], sys.argv[2]
if not Path(src).is_file():
    sys.exit(f"no database at {src}")
try:
    os.close(os.open(dst, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600))
except FileExistsError:
    sys.exit(f"{dst} already exists; run the command again")
try:
    s = sqlite3.connect(Path(src).resolve().as_uri() + "?mode=ro", uri=True)
    d = sqlite3.connect(dst)
    s.backup(d)
    s.close()
    check = d.execute("PRAGMA integrity_check").fetchone()[0]
    version = d.execute("PRAGMA user_version").fetchone()[0]
    tables = {row[0] for row in d.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
    d.close()
    missing = {"swarms", "members", "member_runs", "messages", "cursors", "audit_events"} - tables
    if check != "ok" or version < 1 or missing:
        sys.exit(f"backup check failed: {check}, user_version={version}, missing {sorted(missing)}")
except BaseException:
    os.unlink(dst)
    raise
print(f"ok user_version={version} {dst}")
PY
)
```

```text
ok user_version=3 $HERMES_HOME/plugin-data/swarm-board/swarm.db.bak-20261216T193706Z
```

Set `SHA` to the target release commit with the release tag lookup in the [README upgrade steps](../README.md#upgrade), then reinstall from the same source with `--force --enable`.

```bash
hermes plugins install bwotec/hermes-swarm --ref "${SHA:?}" --force --enable
```

```text
Warning: custom (unreviewed) source — not from the Hermes catalog.
Cloning https://github.com/bwotec/hermes-swarm.git...

╭───────────────────────── ✓ Installed ──────────────────────────╮
│ Plugin installed: bwotec/hermes-swarm   │
│ Location: $HERMES_HOME/plugins/swarm-board │
╰────────────────────────────────────────────────────────────────╯

Replacement installed; plugin selection was not changed.
Change its settings any time: hermes plugins config swarm-board
```

Reinstalling never modifies `swarm.db` by itself.
This build writes schema version `3` and runs a one-way migration from schema `1` or `2` on the first open, including reads.
Restart Hermes after upgrading from a schema `1` or `2` build, because an older running build refuses the migrated file with `Unsupported swarm.db schema user_version=3 (max supported 2)` (or `max supported 1` on a schema `1` build).
On a newer file, normal opens fail with `Unsupported swarm.db schema user_version=<n> (max supported 3)`.
However, `doctor` and `/health` still read a newer file with no active Swarms, and a write command can apply `0600` permissions or the journal policy before refusing.

## Roll back

Disable the Python half in the active profile.

```bash
hermes plugins disable swarm-board
```

```text
⊘ Plugin swarm-board disabled.
No running gateway answered. If one is running, restart it for this to take 
effect:
  hermes gateway restart
```

In Hermes Desktop, turn off the Desktop half on the same **Plugins** page.
Open **Capabilities** and select **Plugins** in Classic, or open **Hermes Market** and select **Plugins** in the redesign.

After disabling, `hermes swarm-board` is no longer registered and exits `2`.

```bash
hermes swarm-board doctor
```

```text
hermes: 'swarm-board' is not a `hermes` command.
Did you mean: dashboard?
Run `hermes --help` to see all commands.
```

Disabling leaves the installed plugin directory and `swarm.db` untouched on disk.

```bash
ls "$HERMES_HOME/plugins/swarm-board" "$HERMES_HOME/plugin-data/swarm-board"
```

```text
$HERMES_HOME/plugin-data/swarm-board:
swarm.db
swarm.db.bak-20261216T193706Z

$HERMES_HOME/plugins/swarm-board:
AGENTS.md
dashboard
desktop
docs
GLOSSARY.md
__init__.py
LICENSE
plugin.yaml
pyproject.toml
README.md
scripts
skills
swarm_board
tests
```

Re-enable the plugin to restore access to the same Swarms in `swarm.db`.

```bash
hermes plugins enable swarm-board
```

```text
✓ Plugin swarm-board enabled.
```

```bash
hermes swarm-board list
```

```text
ID               STATE   MEMBERS  HEAD  LAST ACTIVITY              TITLE
sw_402185988fe3  closed  2        #4    2026-12-12 19:44:57-03:00  Fix checkout validation
sw_fe8d28ffece3  closed  1        #2    2026-12-12 19:44:02-03:00  Audit config defaults
```

Rolling back to an older schema `1` or `2` build requires restoring the pre-upgrade backup made before schema `3` opened `swarm.db`.
Without that backup, the older build refuses the migrated file with `Unsupported swarm.db schema user_version=3 (max supported 2)` (or `max supported 1` on a schema `1` build).
The backup holds only what `swarm.db` held when it was made: every Swarm, post and Run written after it is lost when the backup replaces the file.
Before restoring, run the backup command above again to copy the current `swarm.db` aside; it writes a new file and leaves the pre-upgrade backup untouched, and only a schema `3` or newer build can read the new copy.
When replacing `swarm.db` with the backup, make sure no Hermes process has it open and remove any `swarm.db-wal` and `swarm.db-shm` sidecar files first so SQLite does not replay newer WAL frames onto the restored file.
