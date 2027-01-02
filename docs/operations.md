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

This example installs directly from Git rather than by catalog name.
The insecure or local URL scheme warning appears for `file://` and `http://` sources, not `https://` or `git@`.

When enabled, the Python half registers the following plugin components:

- Three tools (`swarm_admin`, `swarm_post`, and `swarm_read`).
- Thirteen hooks (`pre_tool_call`, `subagent_start`, `subagent_stop`, `on_tool_start`, `post_tool_call`, `pre_llm_call`, `pre_api_request`, `post_api_request`, `api_request_error`, `on_session_end`, `on_human_input_request`, `on_human_input_resolved`, and `transform_llm_output`).
- One system prompt section (`swarm-board.protocol`) for Member naming in main chats and the protocol in participating subagents.
- `tool_request` middleware at registration, `llm_request` middleware during work for reminders and the `pre_auxiliary_call` hook only during advice.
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
It renders six tabs: **Overview** (`overview`), **Board** (`board`), **Decisions** (`decisions`), **Members** (`members`), **Graph** (`graph`), and **Raw** (`history`, which contains History).
The text of the list and of the tabs can be selected with the mouse and copied, also across several posts or cards; labels of action buttons, such as **Show more**, and the maps of **Graph** cannot. A title that folds what is under it can be copied when it is a name from the Swarm, such as the title of a Group. A folded post inside a selection is copied whole. Selecting opens, folds and marks nothing.
The pane reads through the `GET` routes of `dashboard/plugin_api.py`. It writes through one route only, which records Decision answers, discards and requests for context, alternatives or a check (see [Decision routes](#decision-routes)).

### Which Swarm the pane shows

An open pane follows the chat in focus:

- **The chat leads a Swarm:** the pane shows it, the active one first, else the one created last. The tab stays.
- **The chat leads none**, or is new and has no session yet: the pane stays as it is. For a chat with a session the header then says **From another chat**, see below.
- **A Swarm starts in the chat in focus:** the pane shows it when it reaches the list, also in place of a closed Swarm of the same chat.
- **You choose:** a Swarm from the list, **Swarms** (back to the list), an **Open the Swarm UI** link, or the status chip. Your choice stays until another chat comes into focus or you close the pane.
- **You are already looking at a Swarm of that chat**, for example an older closed one: it stays.
- **Command palette:** **Swarm Board** opens the pane on the Swarm of the chat, or on the list when the chat has none.
- **A chat of another profile or connection:** the pane starts again there, on **Overview**, with the Swarm of that chat, also when both have a chat with the same session ID. Hermes Desktop 1.0.0 to 1.0.2 gives the pane only the Swarms of its window: a chat of another connection then counts as one without a Swarm.

The pane never opens, comes to the front or takes the keyboard focus because the chat changed. Behind another tab it changes there, and a closed pane stays closed. Marks, notes and open forms in **Decisions** are kept for each Swarm.

**From another chat** stands on the row of the Lead, in the place of the label of the models, which comes back when the words go. It is there while the pane still shows the Swarm of an earlier chat, and says nothing about the chat in focus: that can be the chat of a Member, or one whose Swarms are too old for the list. It is absent on the list, on a Swarm that you chose since you came to this chat, and when no chat with a session is in focus.

The list holds 100 Swarms: the active ones, then the closed ones updated last. A chat whose Swarms are all older closed ones counts as one without a Swarm. With `compression.in_place: false`, a compression gives the chat a new session ID, and the pane stays as it is, with **From another chat** in the same conversation. The pane needs the session in focus from Hermes Desktop and `lead_session_id` in the Swarm list. Without either, it changes only when you choose.

### The conversation of a Swarm

Each row of the list has the title of the Swarm's Lead chat on a line above the title of the Swarm. A click on that line opens the chat, and a click anywhere else on the row opens the Swarm. The open pane then follows the chat, as above.

- A renamed chat has its new title at the next refresh of the list.
- The line is absent when the chat has no title, when Hermes no longer has it, or when Hermes cannot answer. The rest of the list is not affected.
- After an update from a build without this line, it appears once the Hermes backend has been restarted.

## Check the install

Confirm that Hermes lists `swarm-board` as enabled and pinned to your commit.

```bash
hermes plugins list --plain --no-bundled | grep swarm-board
```

```text
enabled      git pinned@<sha8> 1.0.0-beta.3 swarm-board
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
  manifest: swarm-board 1.0.0-beta.3 (standalone)
  OK: runtime discovery, manifest parsing, import, and registration passed
  registrations: 3 tool(s), 13 hook(s)
```

Run Swarm Board doctor before starting any Swarm. The examples below assume the default profile and default delegation depth. Despite the wording of `exists: no`, a status tool call can also create the database.

```bash
hermes swarm-board doctor
```

```text
Swarm Board doctor (plugin 1.0.0-beta.3)
Database: $HERMES_HOME/plugin-data/swarm-board/swarm.db
  exists: no (created by the first swarm_admin start)
Unconfirmed Runs in active Swarms: 0
Config (read-only):
  delegation.independent_completions: false
    recommended: true (each Member's result reaches the Lead as it finishes; Swarm Board never changes this setting, so set it in your Hermes configuration)
  delegation.worktree_isolation: false
  plugins.entries.swarm-board.allow_gateway_injection: false
    a [blocked] post does not wake an idle Lead (docs/operations.md: Waking the Lead)
  division: lanes (default), in effect: off
    delegation.max_spawn_depth is 1: a producer needs 2 to start its checkers, a sub-coordinator 3.
    To allow it: hermes -p default config set delegation.max_spawn_depth 3. Then start a new session and a new Swarm.
  lane_size: 8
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
Swarm Board doctor (plugin 1.0.0-beta.3)
Database: $HERMES_HOME/plugin-data/swarm-board/swarm.db
  exists: no (created by the first swarm_admin start)
Unconfirmed Runs in active Swarms: 0
Config (read-only):
  delegation.independent_completions: false
    recommended: true (each Member's result reaches the Lead as it finishes; Swarm Board never changes this setting, so set it in your Hermes configuration)
  delegation.worktree_isolation: false
  plugins.entries.swarm-board.allow_gateway_injection: false
    a [blocked] post does not wake an idle Lead (docs/operations.md: Waking the Lead)
  division: lanes (default), in effect: off
    delegation.max_spawn_depth is 1: a producer needs 2 to start its checkers, a sub-coordinator 3.
    To allow it: hermes -p default config set delegation.max_spawn_depth 3. Then start a new session and a new Swarm.
  lane_size: 8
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
`exists: no` means no store yet. The first Swarm can create it, or a status tool call can do so earlier. Creation uses a temporary file and a hard link in the same directory. CLI reads do not create a missing database. Registration does not create it either.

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

This build writes schema `user_version` `10`.
The first open of a schema `1`, `2`, `3`, `4`, `5`, `6`, `7`, `8` or `9` file, including a read or `doctor` with active Swarms, runs a one-way migration to version `10`.
After migration, an older schema `1`, `2`, `3`, `4`, `5`, `6`, `7`, `8` or `9` build refuses the file with `Unsupported swarm.db schema user_version=10 (max supported 9)` (or `max supported 8`, `7`, `6`, `5`, `4`, `3`, `2` or `1` on an earlier build).
On a file with `user_version` higher than `10`, normal opens fail with `Unsupported swarm.db schema user_version=<n> (max supported 10)` without changing Swarm data.
However, `doctor` and `/health` still read a newer file that has no active Swarms, and a write command can apply `0600` permissions or the journal policy before refusing.

The database contains thirteen tables: `swarms`, `members`, `member_runs`, `messages`, `cursors`, `audit_events`, `thread_events`, `plan_keys`, `decisions`, `decision_images`, `read_receipts`, `post_keys`, and `post_pictures`.
`read_receipts` holds what each Member already got of the posts above its Cursor: the post number and the offset of the next part, never text. A row goes when the Cursor passes the post.
`post_keys` holds the `key` of a post, its author, its number, and the answer that `swarm_post` gave. Retention deletes it with its Swarm.
Board posts in `messages`, Plans in `swarms.plan_json`, and Decisions with their answers in `decisions` are stored in clear text as written.
The images of Decisions are stored unchanged in `decision_images`, up to 20 MiB per Swarm. Retention deletes them with their Swarm.
The pictures of posts are stored unchanged in `post_pictures`, the four newest of each Swarm (see [Pictures of the work](#pictures-of-the-work)).
Most History rows in `audit_events` store structured fields such as IDs, validated Member handles, counts and Plan hashes. Internal rows can also hold generated text or a user-supplied unit. They do not store raw prompts or full transcripts.
One kind of row, `call_notice`, keeps the plugin's own line for a working Member, with the id and the digest of the tool result where it stands and no word of a post, a command or a result. History, the `swarm.json` export and `hermes swarm-board history` leave it out.
One more row, `lead_activity`, says what the Lead of a Swarm does now: works, waits in a form or is idle, since when, and the number and the machine of the Hermes process that runs its turn. There is one for each Swarm, updated in place. It has no word of the chat, of a question or of an answer, and the same views leave it out (see [What the Lead does](#what-the-lead-does)).
Another kind, `unit_count`, keeps the newest [count of a task](#the-count-of-a-task): its numbers, the number of its post and its unit, which a Member writes in up to 24 characters. There is one row for each task, the next count overwrites it, and the same views leave it out. Retention deletes it with its Swarm, and nothing deletes it earlier.
With `show_last_action` on, the open Run of a Member in `member_runs` holds one of seven words for its last tool call, in the column `summary_redacted` (see [Last action](#last-action)). Turning it off stops category recording, not activity times. The next recorded activity or the end of the Run clears the old category. A Run that the Member itself ended holds `awaits_stop` there until Hermes reports the stop (ADR 0009). What a Member does now is in a small file beside the database, see [the folder `last-actions`](#the-folder-last-actions).
Member transcripts stay inside Hermes.
The Desktop pane reads them on demand through `session.transcript` without copying them into `swarm.db`.

## What the plugin does not do

The backend keeps Board data under `$HERMES_HOME/plugin-data/swarm-board`: the database and [live activity files](#the-folder-last-actions). Desktop stores its own preferences, marks and Decision drafts.

- Desktop requests GitHub details while the Members list is visible; an authenticated dashboard client can also call `GET /swarms/<id>/work?github=1` with the tab closed and see private titles available to the service’s `gh` login. Work links are on by default. Only repository names, issue and pull request numbers, and commit IDs go to GitHub. Set `show_work_links: false` to disable them. See [State from GitHub](#state-from-github). A worker can also request [advice](#advice-for-a-worker) from your model provider if you have an `advisor` route.
- It never edits Hermes core files, plugin settings, or `config.yaml`. It reads configuration through `ctx.get_config` and Hermes' read-only loader; when `hermes swarm-board doctor` lists skills, Hermes may refresh its own skill scan cache without changing Board data, settings, or `config.yaml`.
- It starts no background ticker thread. Automatically waking an idle Lead for a blocked Member requires a separate permission: see [Waking the Lead](#waking-the-lead). The one model call that it can make is the advice that a worker asks for. The thread that sends [the event after a write](#the-event-after-a-write) ends when nothing is left to send, and so does the one that writes the [last actions](#the-folder-last-actions). It computes Overview and Stall status deterministically in Python.
- It registers no `DelegationProvider`, so normal `delegate_task` calls keep using their configured `delegation.backend` and `model_map` routes.
- The one Desktop write endpoint handles Decision responses, including requests for context, alternatives and checks. Responses can create Board posts and send a message to the Lead chat, potentially starting a paid turn. The pane cannot send arbitrary Board posts or start, stop or close a Swarm.
- It reads Hermes' session store read-only, through Hermes' storage interface, for three facts: whether the Lead session of a stalled Swarm has ended (see [Lead ended](#lead-ended)), in which git root the first and the newest Run worked (see [Work links](#work-links)), and the titles of the Lead chats, which the Swarm list shows. Each read of the list opens that store at most once. A title goes to the pane and nowhere else: not into a post, `swarm.db`, a log or a tool answer. The plugin never creates, changes or repairs that store.

## Settings

Run `hermes plugins config swarm-board` in an interactive terminal to open the settings editor for the twelve plugin settings, or redirect input or output to print the plain listing and configuration keys.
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
  Max live Members per Swarm: 20
    plugins.entries.swarm-board.settings.max_live_members
  Member models: auto
    plugins.entries.swarm-board.settings.member_models — Which model Swarm Members run on. The coordinator is always this chat, on its own model. auto (default): follows the delegation backend; with model routes on, fits each Member to a configured route, falling back to the default route; otherwise uses the subagent configuration. subagents: the subagent configuration; with model routes on, that is the default route. main: the main model; with model routes on, Members run on the route that carries the main model, at that route's effort. routes: the best model route for each Member's kind of work (needs model routes).
  Record the last action: on
    plugins.entries.swarm-board.settings.show_last_action — On by default. Shows the kind and start time of a running tool or the last one that ended. Off stops recording categories, not activity times. The next recorded activity clears the previous category.
  Show work links: on
    plugins.entries.swarm-board.settings.show_work_links — On by default, the plugin's API names the issues, pull requests and commits each Member worked on, and the tab Members shows them as links. The visible Members list or an authenticated dashboard client can request GitHub details through the service’s gh login, including private titles it can read. Only repository names, issue and pull request numbers, and commit IDs go to GitHub. Off disables links and lookups.
  Tell a working Member that a post calls it: on
    plugins.entries.swarm-board.settings.call_notice — On by default. A working Member may get a reminder in its next request: up to five lines with unread post numbers per Run and one hint after a second command timeout. Each line costs tokens. Other conversations are not changed. Off stops new lines.
  Extra attachment folders: []
    plugins.entries.swarm-board.settings.attachment_folders — Extra folders for Decision files and post pictures. Use a list of absolute paths to existing folders. Empty by default. Hermes read protection still applies.
  Pictures of the work: on
    plugins.entries.swarm-board.settings.work_pictures — On by default. A Member can attach one picture with a caption to a post, and the Overview shows the four newest of the Swarm. They are stored in the plugin's database until newer ones replace them or the Swarm closes, and they go to your pane and nowhere else. A picture can show private data, so the Member is told to crop it first. Off: an attached picture is refused, and none is shown.
  Producers start their own checkers: lanes
    plugins.entries.swarm-board.settings.division — On by default, as lanes. checkers: a producer starts the verifiers and scouts whose brief names it, repairs what they reject, and the coordinator gets one result for the whole group. The plugin writes the text of those calls, so a producer cannot steer the check of its own work. It needs delegation.max_spawn_depth of 2 or more. lanes: the same, and with many subagents at once a sub-coordinator joins, which is one more agent: the coordinator starts only that one and gets one report. Lane size says from how many on. It needs delegation.max_spawn_depth of 3 or more. Where Hermes allows less, a Swarm works with what it allows, and hermes swarm-board doctor says so. off: the coordinator starts everybody. A Swarm keeps the form that it began with. Turned off while one runs, new checkers go to the coordinator, and those that a producer already leads stay with it.
  Lane size (subagents): 8
    plugins.entries.swarm-board.settings.lane_size — 8 by default, at least 2. With lanes, a sub-coordinator joins when a call brings the Swarm to this many subagents at work: enlisted and not started yet, or running. The call must bring two or more producers with their checkers. It is also how many subagents one sub-coordinator should lead, the producers and their checkers together. That is an aim and never a refusal: two pieces of work can be more. It counts from the next call that adds Members.
Run `hermes plugins config swarm-board` in a terminal to change them.
```

The twelve settings control the following behavior:

- `language` accepts `auto` (default), `en`, or `pt-BR`, and treats any other value as `auto`. In `auto`, Portuguese in the Desktop locale or Hermes `display.language` resolves to `pt-BR`, and every other value resolves to `en`. Desktop labels, Member names and some tool guidance follow the resolved language. Authored Board content is not translated. CLI output, `/swarm-board` replies and skills stay in English.
- `stall_minutes` defaults to `10`. A Stall occurs on an active Swarm when unfinished work remains and no Member has a confirmed active Run. It also requires at least `stall_minutes` since the latest Swarm creation, Board post, or Run end. A silent open Run reads as unconfirmed (`run_unconfirmed`), not completed, after 15 minutes, or 1.5 × `stall_minutes` if that is longer: a short window never brings that below 15 minutes, because Hermes gives one foreground command up to 10 minutes. If you raise that limit in Hermes, a Member with one long command can be marked while it works.
- **After a crash or a restart of Hermes**, a Run that was open and has given no sign of life since (no start, tool activity or Board post) reads **Interrupted by a restart** (`run_interrupted`).
  - It is calm for `stall_minutes` after the start: no mark, no alert and no Stall, however long Hermes was off. A Member that is really gone can look merely interrupted for that long, and for that long again after each further start.
  - After that it is a warning (`run_unconfirmed`, state reason `interrupted`) with one line for all those Members. It says what to check, not that a Member is dead: a Lead on the command line has its Members in its own process, and a restart of the gateway stops none of them. Their next tool activity or post ends the state.
  - Hermes continues the Members by itself only with `delegation.auto_resume` on, which is off by default. Without it, the Lead gets the line on its next turn, with the one call that shows which Members it can continue. The Lead’s restart list omits everyone below an interrupted manager, even if an intermediate manager was not interrupted.
  - When a cut Member is continued and finishes, its new Run ends with its own result, however short it was, and the interrupted Run keeps the result `unknown`. This needs Runs that began with this version, and it does not hold with `plugins.isolation: host`; there a short new Run can stay open, and the Lead retires that Member.
  - The start is the time of `gateway.lock` in the Hermes home of the profile, which the gateway writes when it starts. The plugin only reads it and stores nothing. Without that file, with one that it cannot read, with one of a maintenance reservation or with a time in the future, the rules are those of a Run without a restart.
- `max_live_members` defaults to `20`. Planned and stopped Members count until retirement. The Lead and sub-coordinators take no seats. A running Member waiting for a child it started itself also takes no seat while both Runs are open. See [Seats](#seats). Hermes has its own limit for children that run at once, `delegation.max_concurrent_children` (`10` by default). It holds for the tasks of one `delegate_task` call, and also for the number of background calls that are open. With both defaults a Swarm has 20 seats, but Hermes refuses a call with more than 10 tasks, so the Lead sends a larger Wave in two calls. The plugin does not change the limit of Hermes. Raising it is your own choice, for example with `hermes config set delegation.max_concurrent_children 20`: each child then spends tokens at the same time as the others.
- `retention_days` defaults to `30`. This value sets only the dry-run age threshold for `hermes swarm-board prune` on closed Swarms and never triggers automatic deletion.
- `member_models` accepts `auto` (default), `subagents`, `main`, or `routes`, and reads any other value as `auto`. Stored explicit values (`subagents`, `main`, `routes`) always win over `auto`. The Lead session always stays on its own model. `auto` reads `delegation.backend` live on every resolve: when `delegation.backend` is `model_map`, it acts as `routes` (fitting each Member to a configured route by name and description, with `start` and `enlist` returning a `notes` line to the Lead); on any other backend (`default`, unset, `profile_routes`, or others), it acts as `subagents` with no `routes` backend warning. `subagents` sends no `option`, so Members use Hermes' normal subagent model or default route. `main` inherits the Lead's model when `delegation.model`, `delegation.provider`, and `delegation.base_url` are unset on the default backend. With `model_map` enabled, `main` picks the route running the Lead's model (`delegation.backends.model_map.default` first, else config order), using that route's reasoning effort. `routes` uses each Member's `option` chosen by the Lead in `swarm_admin` when `delegation.backend` is `model_map`. When the mode cannot name a configured route, dispatch omits `option` and the Wave starts on the marked default route (`delegation.backends.model_map.default`) when `model_map` is enabled, on the Lead's model when no default route is marked, or on the subagent model otherwise. `/health` reports `member_models_effective` alongside `config.member_models`, dispatch middleware trace reasons read `Member models 'auto (routes)': ...` or `Member models 'auto (subagents)': ...`, and the Desktop pane chip shows `Models: model routes (auto)` or `Models: subagent model (auto)`. Running or resumed Members keep their starting route, and the initial Lead prompt sees routes from session start. Use `swarm_admin(action="routes")` for the current list. Start a new session after changing `delegation.backend`, because Hermes pins the delegation backend per session. Until then, Hermes refuses a route named by the setting and that Member does not start.

- `show_last_action` defaults to `true`, and `false` turns it off. So do `off`, `no` and `0`, also as text, in any case. Everything else is on: no stored value, `null`, any other text, and a configuration that cannot be read. The setting records the kind of the last action of a working Member. See [Last action](#last-action).
- `show_work_links` defaults to `true`, and only the value `false` turns it off. It shows the issues, pull requests and commits of each Member in **Members**, lets the plugin's API name them, and asks GitHub for their state. See [Work links](#work-links). If settings cannot be read, GitHub lookups remain on while new call reminders turn off. Verify `show_work_links: false` in the serving profile to disable links and lookups.
- `call_notice` defaults to `true`. Any other value, or a value that cannot be read, turns it off. See [Notice for a working Member](#notice-for-a-working-member).
- `attachment_folders` defaults to `[]`. To allow an extra folder, set `plugins.entries.swarm-board.settings.attachment_folders` to a list such as `["/srv/reports"]`. Only absolute paths to existing folders count. Invalid entries grant no access. See [Attachment folders](#attachment-folders).
- `work_pictures` defaults to `true`, and `false`, `off`, `no` and `0` turn it off, by the rule of `show_last_action`. It lets a post carry a picture, and shows the newest ones in **Overview**. See [Pictures of the work](#pictures-of-the-work).
- `division` defaults to `lanes`. With `checkers`, a producer starts the verifiers and scouts whose brief names it. With `lanes`, two or more distinct Groups with eligible checkers in one call can also get a sub-coordinator once enough subagents are at work. `off` turns both off, and so do `false`, `no` and `0`. Any other value is `lanes`. Where Hermes allows less depth, the default works as `checkers` or `off`. See [A producer that starts its checkers](#a-producer-that-starts-its-checkers) and [A Lane with a sub-coordinator](#a-lane-with-a-sub-coordinator).
- `lane_size` is an integer of at least `2`. Missing or invalid values default to `8`. It sets the threshold for forming Lanes and the target number of subagents in each. Swarm reads it on each call that adds Members.

Any non-positive or non-integer numeric setting falls back to its built-in default, except that `prune` refuses an unusable `retention_days` value instead of substituting `30`.
`hermes swarm-board doctor` prints `stall_minutes`, `language`, `member_models` (formatted as `auto (routes)`, `auto (subagents)`, or `auto (unknown)` when `auto`, and the configured value for explicit modes), `member_models_available` with its reason, `default route`, any `note`, and a `Swarm skill (/swarm)` line (`installed (<active skill folder>)`, `missing (run: hermes skills install bwotec/hermes-swarm/skills/swarm)`, `unavailable (requires Hermes runtime)`, or `unavailable (lookup failed)`), not `max_live_members`, `retention_days`, `show_last_action`, `show_work_links`, `call_notice`, `attachment_folders` or `work_pictures`. For `division` the plain-text report shows the setting and effective mode for a new Swarm, detected limits, suggested changes and `lane_size`. Each producer’s route is checked at enlistment. If you see `division: unknown` instead, check the profile and `delegation.independent_completions`.

The initial prompt sees routes from session start. Use `swarm_admin(action="routes")` for the current list. Changing the delegation backend requires a new session. Before dispatch, an unassigned task can block an active Lead’s entire batch. Enlist first, then use the returned headers. Reserve `[swarm:outside]` for unrelated work.

A `tool_request` dispatch middleware applies the configured `member_models` mode to marked `delegate_task` spawn calls in an active Swarm by setting or removing `option`, leaving unmarked tasks and `continue` calls unchanged (see `docs/adr/0005-apply-member-models-at-dispatch.md`). On a Hermes build without plugin middleware, the plugin falls back to instructing the Lead and `hermes swarm-board doctor` prints `member_models_enforced: no (this Hermes has no plugin middleware; the mode is an instruction to the Lead only)`.

### Last action

The plugin always records when a Member last used a tool, at most once per Run per 60 seconds. With `show_last_action` on, the same write also stores the kind of that tool, and a small file beside the database says within about a second which kind runs now and which one ended last:

| Kind | Tools |
| --- | --- |
| `read` | `read_file`, `web_extract`, `vision_analyze`, `video_analyze`, `skill_view`, `skills_list` |
| `edit` | `write_file`, `patch`, `skill_manage` |
| `run` | `terminal`, `process_manage`, `execute_code` |
| `search` | `search_files`, `web_search`, `x_search`, `session_search` |
| `delegate` | `delegate_task` |
| `board` | `swarm_read`, `swarm_post`, `swarm_admin` |
| `other` | every other name, tools of MCP servers and connectors included |

- **What is kept.** Only the kind. The name of the tool, its arguments, paths, results and errors are never stored.
- **How exact it is.** The pane follows within about a second: the start of a tool and each result. All Members of a Hermes process share one write a second, and the last one of a burst is always written. The event that wakes the panes has a thread of its own, so a client that takes nothing holds no write. Of tools that run side by side, the one that runs longest is named. The next request of the Member to its model ends a tool whose end never came.
- **Without that file** (deleted, or a build that does not write it) the pane shows the record of the database: the first action after each 60 seconds, with its own time. A busy database is not waited for, and the next action tries again.
- **What it does not change.** A tool that runs for an hour is no new activity. The rules for Stuck and Stall read the database only.
- **Who has one.** A Member whose state is `working`. It is gone when the Run stops, or the Member delivers or is retired. When the Run is silent for more than 15 minutes, or 1.5 × `stall_minutes` if that is longer, the last result is gone too, and only a tool that still runs is named. A resumed Member starts without one.
- **Turning it off.** It is on by default. `hermes config set plugins.entries.swarm-board.settings.show_last_action false` turns it off. Hermes accepts a misspelled key without an error, so check that `hermes plugins config swarm-board < /dev/null` says `Record the last action: off`. The API stops sending the kind at the next request. The next recorded action of each Member erases the stored one, and so does the end of its Run. The next tool of a Member also takes it out of the small file.
- **Turning it on again.** Set it to `true`. The kind appears with the next recorded action of each Member.

`GET /swarms/<id>` then has `overview.actions: true`, and each `working` row of `overview.members` except the Lead has `last_action` with `kind` and `at` (seconds since the epoch). Both are `null` before the first action of the Run, and `kind` alone is `null` when the action was recorded with the setting off. With the setting off, neither field is there. `hermes swarm-board show <id> --json` prints the same answer. No other route carries the kind. ADR 0011 records why it is built this way.

What a Member does now comes beside the Overview, in `live_actions`, by the name of the Member: `running` with `kind` and `since`, and `done` with `kind` and `at`. A Member without either is not in it, and the field is gone when there is none.

#### The folder `last-actions`

`$HERMES_HOME/plugin-data/swarm-board/last-actions` holds one file for each Hermes process that runs Members of this profile, named after its process number, with file mode `0600`.

- **What it holds.** For each open Run: its number, the ID of its Swarm, the second in which something was last heard of it, and the kind and the second of the tool that runs and of the last result. Then the number, the machine name and the uptime of the process, and whether it is the gateway. No Member name, tool name, argument, path or output.
- **When it goes.** When the last Run in it ends. What a killed process leaves is removed after a day, by the next process that writes there. Until then the pane does not say that a tool runs in a process that is gone, or in one that it cannot judge.
- **You may delete it at any time.** It is a hint for the pane. No state, Stuck, Stall, count, export or CLI table reads it, the backup of the database does not need it, and the next tool of a Member writes it again. A full backup of Hermes copies it too, and after a restore it shows no running tool, because its process is gone.
- **What a poll reads.** At most 16 files of up to 64 KB each, no symbolic link followed. They are the newest among the first 256 names that the folder gives. With more names than that, a newer file can be left out, and its Members show the record of the database. Anything else in the folder is left alone.

What the pane shows with the setting on:

- **The line.** `Running since 14:02 · command` while a tool runs, else `Last active 3 min ago · edit`, in the same words in Members, in the Running list of the Overview, in the tooltip of the Team tile and on the Colony card. The words are read, edit, command, search, delegation, Board and other tool. An action recorded with the setting off has its age alone.
- **Before the first recorded action of a Run.** `Last contacted by Verifier @verifier-1 · #13`: the newest post or brief that named the Member directly before the Run started, when it is newer than the Member's own last post. It does not say that this post started the Run. There is no line when no such post is loaded in the pane.
- **Who has none.** A retired Member, and a closed or abandoned Swarm. Replay shows no action: with the setting on or off, its Colony card says who contacted the Member last, when that post is newer than the Member's own last post, and shows the own post otherwise. A Member that turns Stuck loses its last result; its row in Members keeps the age. When its tool still runs, the line says so without calling it work: `Started at 14:02, no result since · command`.
- **The start screen** closes at the first recorded action of a worker, or after its 30 seconds, whichever is first.

With the setting off, only Members shows the age, as `Last active 3 min ago`.

### Work links

`GET /swarms/<id>/work` says which issues, pull requests and commits each Member worked on. It reads the brief of the Member and its own `[done]`, `[checkpoint]` and verdict posts. It writes nothing, and without `github=1` it does not ask GitHub (see [State from GitHub](#state-from-github)). The pane shows the answer in **Members**, see [below](#work-links-in-the-pane).

```json
{
  "id": "sw_1a2b3c4d5e6f",
  "rev": 42,
  "enabled": true,
  "github": "not_asked",
  "members": {
    "impl-1": [
      {"kind": "issue", "number": 12, "repo": "acme/app", "url": "https://github.com/acme/app/issues/12", "state": null, "title": null},
      {"kind": "commit", "sha": "9f1df0b", "repo": "acme/app", "url": "https://github.com/acme/app/commit/9f1df0b", "state": null, "title": null, "confirmed": false}
    ]
  }
}
```

- **What counts in a brief.** The first group of issues and the first group of pull requests (`pull_request`) that start in its first 200 characters.
- **What counts in a post.** The first group of issues that starts in the first 80 characters after the mark, the names and the `#` citations. A group of pull requests counts the same way, but only in `[done]`.
- **What a group is.** `issue 12`, `issues 12, 13 and 14`, `issue 12 and issue 13`, the same with `PR` or `pull request`, `acme/app#12`, or a GitHub address. The number may have a hash sign before it, but `#12` alone always cites a post. A range such as `PRs 513 to 531` gives nothing.
- **Commits.** The first commit in the first 600 characters of the same posts, unless the words before it call it a base, such as `main`, `from` or `on`. When the Member names no issue and no pull request, the word before it must be `commit` or `head`. `confirmed: false` says that nobody checked that GitHub has it: one that was not pushed opens an error page.
- **Who has none.** The Lead is never listed, a scout has no commits, and a Member without any reference is left out.
- **Order.** Issues and pull requests in the order they were named, then commits, oldest first.
- **Which repository.** An address or `acme/app#12` says it. Every other number or sha belongs to the git root that Hermes recorded for the sessions of the first and the newest Run of the Swarm. When the two roots differ, or a session is gone, those references are left out. In that root all remotes must be the same GitHub repository, or one must be marked with `gh repo set-default`. To read this, the plugin starts your local `git` there, with `git remote -v` and `git config`, when a post or a brief gives a bare number of an issue or a pull request, or a bare sha of a commit. When one of the two commands fails, those references are left out. The address of a remote is never returned or logged.
- **Turning it off.** `hermes config set plugins.entries.swarm-board.settings.show_work_links false`. The route then answers `enabled: false` with no Members, and reads no post, no session and no git remote. It also starts no `gh`.
- **Known limit.** A Lead that works in one repository and sends a Member to another with bare numbers gets links to the first one. Write `acme/app#12` in the brief to avoid it.

#### State from GitHub

Desktop requests GitHub details while the Members list is visible; an authenticated dashboard client can also call `GET /swarms/<id>/work?github=1` with the tab closed and see private titles available to the service’s `gh` login. Work links are on by default. Only repository names, issue and pull request numbers, and commit IDs go to GitHub. Set `show_work_links: false` to disable them. An item that GitHub answered about has more fields:

```json
{
  "kind": "pull_request", "number": 40, "repo": "acme/app", "url": "https://github.com/acme/app/pull/40",
  "state": "merged", "title": "Read an empty file", "author": "ana", "at": 1798070400,
  "head": "feat/empty-file", "base": "main", "additions": 97, "deletions": 13
}
```

- **States.** An issue is `open`, `closed` or `not_planned`. A pull request is `open`, `draft`, `merged` or `closed`. A commit is `pushed`, with `confirmed: true` and its full sha. `state: null` means that GitHub said nothing about the item, which then has only the fields above. `at` is when the state began, in seconds since 1970. An issue and a commit have `pull_request`: the number of the one that closes or holds it, in the same repository.
- **What joins.** The pull request that closes an issue of the Member, and the one that holds its commit. A scout gets none of these.
- **What goes.** What GitHub does not know. An issue or a pull request that was closed before the Member joined, unless its brief names it. A commit of a worker that is older than the Member, because it is its base. A commit of a verifier that is in no pull request of its line.
- **What is sent.** Only repository names, issue and pull request numbers, and commit IDs, to `api.github.com`, as a request of your account. No title, post, brief, Member name or path goes out. `gh` is started without its usage report and its update check.
- **Your login.** `gh` finds its login by itself, in the config folder of the user that runs Hermes (`~/.config/gh`), in `GH_CONFIG_DIR` or in the keyring. So every Hermes profile of that user shares one login. Only where Hermes gives a profile a home folder of its own, as in a container, does each profile need its own `gh auth login`. The plugin never sees the token. It gives `gh` no `GH_TOKEN`, no `GITHUB_TOKEN` and no key of a model provider, because those can belong to another profile. A login that exists only as such a variable does not count here: run `gh auth login` once.
- **Where the answer goes.** To the requesting dashboard client. Not into `swarm.db`, a post, a log or a tool answer. The titles are those that the GitHub login of this machine can read, so everybody who may open this dashboard sees them, also those of a private repository. Titles and names are cut at 256 characters and lose control characters. The plugin builds every address itself.
- **Limits.** One request holds 200 items, and only the 600 items of the newest Members are asked about. `gh` is stopped after 10 seconds, with everything it started. A Swarm with 234 items took 2 requests, 6 seconds and 3 of the 5,000 points that GitHub gives an account each hour.

`github` says how it went. After any word but `ok`, the items that were not answered stay as they are without `github=1`:

| Word | Meaning |
| --- | --- |
| `not_asked` | The request had no `github=1`, or the setting is off. |
| `ok` | GitHub answered, or there was nothing to ask. |
| `no_gh` | `gh` was not found or did not start. It is looked for on the `PATH` and in the usual folders of Homebrew, Linux and Snap. |
| `signed_out` | `gh` has no login for github.com, or GitHub refused it. Run `gh auth login`. |
| `unreachable` | GitHub did not answer, for example without a network. |
| `timeout` | It took more than 10 seconds. |
| `rate_limited` | The account has no points left this hour, or GitHub asked for a pause. |
| `no_access` | This login cannot see the repository of the Swarm. |
| `failed` | Any other error, such as an answer that cannot be read. |

#### Work links in the pane

The last line of a Member row in **Members** holds its links: pull requests, issues, then commits, the newest first in each kind. Four show, and `+N` opens the rest in place. A Member without any has no line. The search of the tab also finds the numbers and commit IDs.

- **When Desktop asks.** Only while the tab is on screen, no transcript covers it and the last read of the Swarm succeeded. The pane reads the route when the tab opens, and again when a post, a Member or a Run was added. It asks for the state, with `github=1`, when that named other references, and otherwise every 5 minutes. One such request is on its way at a time, and one without an answer holds back the next for 30 seconds. After that it counts as cancelled: what still comes of it changes nothing. No other read waits for it.
- **What it shows.** The last good answer, plus what was named since. Without one, issues and named pull requests are plain links in a quiet colour, and their card shows the address. A commit that nobody confirmed is left out.
- **When it forgets.** The answer is kept in memory only, with the Swarm it belongs to. When you come back to an active Swarm, its links are there at once and are then read again. They go with the kept Swarm: with another profile or connection, on a refusal, and when the Swarm is no longer active.
- **Setting off, or an older backend.** The pane sends one local request each time the tab opens, shows no line and asks nothing more.

### Notice for a working Member

With `call_notice` on, a new post that calls a working Member by name, by group or with `@all` may add one line to a request to the model:

```text
[swarm-board] Post #12 calls you. Read it with swarm_read before you deliver. This is an automatic line of the plugin, not a message from the operator.
```

- **Which posts.** Unread posts since the Run began. A post gives one line at most, and a Run gets five lines at most. The Member's brief, its own posts and `[system]` posts give none.
- **Where it stands.** For Claude models and the Anthropic format, at the end of the last tool result in the outgoing request, marked as not part of it. Everywhere else, as a message of its own after the tool results. The `moa` provider gets no line.
- **It stays.** Each later request has the line at the same place. The newest Claude models refuse a request in which something before their signed thinking changed, so a line that was sent stays until the Run ends, also after a restart, a kill, a close or a changed setting. The plugin records it in `swarm.db` before it goes out. If it cannot, it sends no line.
- **The hint about the time limit.** When Hermes ends a second command of one Run at its time limit, the Member may receive one fixed hint: run quick checks apart from the long work, save the output to a file, and look whether the earlier command still runs before it starts again. A Run gets it once, in every role, and it is not one of the five lines. Only what Hermes itself reports for `terminal` and `execute_code` counts, never a word in the output of a command. The count is in memory, so it starts again after a reload of the plugin. It also goes on while `call_notice` is off: when you turn the setting on during a Run that already had two of these limits, the hint can come with the next request. No command, path or output is stored, nothing is posted, and the Lead gets no message.
- **What it costs.** About 50 tokens for each line in the requests of that Member. Hermes also copies the request of every conversation while a Member works: 4 to 12 ms each on a busy host, with the same content.
- **Turning it off.** `hermes config set plugins.entries.swarm-board.settings.call_notice false`. No restart is needed. New lines stop at the next request of each Member, and Hermes stops the copies when no working Member has a line.
- **Turning it on.** It starts with the next tool step of each working Member.
- **When nothing appears.** Hermes without plugin middleware, an unreadable store or a busy one: the Member works as before and reads the Board before it delivers. A failed open-Run check can stop new reminders for the rest of the Run.

[ADR 0013](adr/0013-tell-a-working-member-that-a-post-calls-it.md) records the measurements and the reasons.

### Waking the Lead

While only a lane works, the Lead is idle, and a Member that waits for him waits until the lane ends. With your permission, a post that opens with `[blocked]` puts one message in the chat of the Lead, which starts a turn:

```text
[swarm-board] Member @impl-1 is blocked and needs you: post #12. Read it with swarm_read(seqs=[12]). This is an automatic notice of the Swarm Board plugin, not a message from the operator. It approves nothing and answers no question.
```

- **Turning it on.** It is off by default. `hermes config set plugins.entries.swarm-board.allow_gateway_injection true` allows it for the active profile, and it counts from the next `[blocked]` post. It is a permission of Hermes, not a setting of the plugin: it lets this plugin put a message in a chat. The plugin reads it and never writes it.
- **Turning it off.** The same command with `false`. The next `[blocked]` post sends nothing.
- **What it costs.** One turn of the Lead, with the whole history of his chat, for each message.
- **Which post.** Only a `[blocked]` post of a Member, at any depth of a lane. A question, a `[done]`, a `REJECT` or a Mention never does it. The message has no word of the post.
- **When he is idle.** A Lead that works, or that waits for you in a form, gets no message then. When his turn has run to its end, the plugin looks for a `[blocked]` post that was written during it, that the Board has not marked as read and whose Member still waits. For the first one it sends the same message, once: a turn that ends without reading it starts no further one. It does the same after a turn that failed, for example because the provider gave no answer. A turn that you stop, or that a new message of yours interrupts, sends nothing: the post waits for his next turn, whose summary names it. When the state of the Lead is not known, nothing is sent.
- **One message.** Several `[blocked]` posts before his next turn make one message, and the summary of that turn names the others. The same post never does it twice, also after a restart and with two processes on one store. When Hermes stops just between the note in the store and the send, the message is lost; the post still reaches his next turn.
- **Who is left out.** A Member that was retired, started another Run or wrote another post in the meantime, and a closed Swarm.
- **At the same moment.** When the Lead begins a turn just then, or his turn is still ending, Hermes keeps the message in the queue of his chat, and it becomes the next turn. It interrupts nothing.
- **After a crash of Hermes in the middle of his turn.** Hermes holds the queue of that chat until you choose **Retry** or **Discard** for the lost turn. The message waits there too.
- **What can be missed.** After a turn in which the plugin was loaded again, or whose end could not be written because the store was busy for a second, nobody looks. The post still reaches his next turn.
- **Where it does not work.** A Lead in a messenger such as Telegram is never woken, because Hermes knows such a chat by its place, which can hold another conversation after a `/new`. Neither is a chat that Hermes has ended (see [When you close the chat](#when-you-close-the-chat)), or any chat when Hermes up to 1.0.8 runs with `plugins.isolation: host`. The pane shows the blocked Member as always, and the post reaches the Lead's next turn.

`hermes swarm-board doctor` says under `allow_gateway_injection` whether a `[blocked]` post wakes an idle Lead.

#### When you close the chat

A chat does not have to be open on a screen to be woken, but it must still be live in Hermes. When the last window or terminal that had it open is gone, Hermes waits 300 seconds and then ends the chat, also while a lane of it still works. From then on a `[blocked]` post wakes nobody there: the pane shows the blocked Member, and the post reaches the Lead's next turn. You can open an ended chat again and go on in it.

We suggest one day instead of 300 seconds. It is a suggestion, not a need of the plugin, which neither reads nor sets this value:

```bash
hermes config set sessions.orphan_end_grace_s 86400
```

- **What it counts.** The seconds since the last viewer left without ending the chat, for example because the app was closed or the connection was lost. Opening the chat again stops the count. A turn that still runs then ends first.
- **What it does not change.** A chat that you end yourself, with `/new` or by leaving the terminal chat, does not wait for this value: it ends as soon as no turn of it runs or waits.
- **`0`** means that Hermes never ends a chat for this reason.
- **No restart.** A running gateway reads the value each time a last viewer leaves. A count that already runs keeps its old value.
- **After a restart of Hermes** the count starts again for a chat that nobody has open. It is at least as long as what was missing to six idle hours when Hermes started.
- **What a longer time costs.** It counts for every local chat of the profile, not only for those with a Swarm. Such a chat stays in the memory of the gateway for longer, and what Hermes does at the end of a chat comes later: the memory provider gets the finished conversation, and a password manager that was unlocked in the chat is locked again. A Lead that is woken while nobody looks costs his turn as always.

### Advice for a worker

A worker that is stuck can ask another model of yours for one next step, with `swarm_read(action="advice", question="...")`. The answer comes in the same call and only to that worker. See [how to set up routes](routes.md#setup).

- **What it needs.** Hermes 1.1.0 or later. An older version answers `Advice is off: this version of Hermes cannot do it.`, and the rest of the plugin works.
- **Turning it on and off.** It is on while your `model_map` has a route named `advisor`, and it uses the provider, the model and the effort of that route. Rename or remove the route to turn it off. A change counts from the next call, without a restart. There is no other setting.
- **When something leaves the machine.** Only at such a call, and only to the provider and the address that already serve this worker. The provider of the worker's Run, of the route and of the main model must be the same, both the saved main model and the one in use. Right before it sends, Swarm asks Hermes where this request would go, with a harmless text that is stopped before it leaves. It looks again before each retry. Otherwise the worker reads that advice is not available and why, and nothing is sent. So there is no advice:
  - when one of the three is unknown, or names another address. Addresses are compared letter by letter: `/teamA` is not `/teama`;
  - for the rest of a Run that changed its provider or its address, also when it came back;
  - for the rest of a Run in which Hermes or the plugin was restarted, because nobody watched all of it;
  - when Hermes reaches the advisor at another address than the worker, for example through an environment variable, a second login or an entry of your configuration with the same name;
  - for a provider with a name like `custom:<name>`, and for `openrouter` and `custom` when `fallback_providers` names another provider;
  - with a version of Hermes that cannot stop a request.
- **What leaves the machine.** The worker's question, up to 300 characters, and its recent history: its brief, its messages, its tool calls and their results. The first two entries go with up to 30,000 characters each, the newest 20 with up to 8,000, older ones with up to 600, and 240,000 in all. System prompts, private thinking and pictures are left out. Hermes removes the keys and passwords that it recognizes. Other private text in files or outputs is not removed.
- **What it costs.** Tokens on your account: a call is one request with up to 240,000 characters. A Run can ask 3 times and a Swarm 50 times in 24 hours, and failed calls count.
- **How long it takes.** The worker waits 115 seconds at most and then goes on. An answer that comes later is dropped, but Hermes can still finish or repeat that request at the same address. When the advisor fails, no other model is asked in its place.
- **What is kept.** One `advice` entry in the History for each call: time, Member, model, tokens, seconds, and the result: `answered`, `empty`, `slow`, `failed`, `other_model` (another provider or model answered than the one that was asked: the answer is not given out), `not_sent` (Hermes would have sent it to another place), or `end_unknown` (the call has not ended, or a restart cut it). The question, the history, the advice and the text of an error are not stored and not posted. **The log of Hermes itself** is another file: for a failed call it can hold what the provider said, and some providers repeat a part of the request there.
- **Who can ask.** Only workers. The brief of a worker offers it when it applies.
- **Where you see it.** The card of a Member that asked has one line in the tab **Members**, such as `Advice in this Swarm: 3 requests · 1 failed · last: 14:02 · via big`. It counts all Runs of this Member in this Swarm, and never shows a question or an advice. The **Transcript** shows only that the tool was called. The advice itself is kept only in the Member's own session in Hermes. `failed` is every call without a usable answer. `not finished` is a call that still runs or that a restart cut, because the two look the same in the store. The model after `via` is the one whose answer the worker got; without an answer none is named.

[ADR 0015](adr/0015-ask-the-operators-advisor-for-a-worker.md) records the reasons.

## Jobs and Member names

The pane shows each Member by its **Job**, an English word for what the Lead enlisted it for (its `option`), in both languages. Each of the 31 routes in the plugin's table has a Job of its own: `code` is Coder, `frontend` is Frontend, `adversary` is Adversary, `plan` is Planner, `advisor` is Advisor, `observer` is Observer. The table is `_ROUTE_LABELS` in `swarm_board/core/jobs.py`, and no setting changes it. A Member that was enlisted without a Job of the table shows the route that ran: its Job word, or its own name when the table does not have it. Without a route it shows its role.

- **The Job is not the route.** The Job is what the Lead enlisted the Member for, and the route is what it ran on. A Member enlisted as `adversary` and sent on `deep` or `review` is an Adversary, with that route beside it in **Members** and as `route` in `swarm_admin(action="status")`. With `member_models` on `main` each Member keeps its Job too. This also holds for Members that an earlier version enlisted.
- **A name outside the table is a route, not a Job.** A Member enlisted for `fast` and sent on `deep` shows `deep`.
- A `verifier` or `scout` gets its Job like a `worker`: a verifier enlisted for `audit` shows as Auditor and one for `data` as Analyst. Without a Job and without a route it shows Verifier or Scout.
- A worker and a verifier with the same Job share its Colony cell, also when they run on different routes. The row in **Members** and the row on the cell's card also say the role of each verifier or scout.
- A Member enlisted without a `name` is named after its Job with the first free number, such as `frontend-1` or `planner-1`.
- Without **Group by task** the Colony gives each Job one cell, in a fixed order that keeps related Jobs together. From the 19th Job on, the last cell groups the rest.
- Inside a cell a Member that must act (Stuck, a REJECT, a stop without `[done]`) comes before one that waits or works, and it gives the cell its tint.
- The plugin works out the Job when it reads the roster and never stores it. In a Swarm from an earlier version a Member named `coder-19` that was enlisted for `frontend` keeps that name and shows as Frontend.
- No rule reads the Job, and none guesses a role from a name. The role decides whose verdict counts, and the write set decides who may write where.

### A job without a route

The `option` of a Member is its job, and the job needs no route. With one route, or none, the Lead still gives a Member any of the 31 jobs. See [all 31 routes](routes.md#all-31-routes) for descriptions you can copy.

- **What it runs on.** Without a route of that name, the Member runs on the default route of `model_map`, on the Lead's model when no default is marked, or on the subagent model without `model_map`. With `member_models` on `main` it runs on the route of the Lead's model, or else the default. `start` and `enlist` say so in one line of `notes`. The plugin leaves the job out of the `delegate_task` call, so Hermes never refuses it, and changes no configuration.
- **What the Lead sees.** `swarm_admin(action="routes")` offers 27 jobs. `general`, `orchestrate`, `observer` and `advisor` are accepted and not offered. With `member_models` on `main` or `subagents` no job has a route of its own, so all 27 are offered as jobs, also when a route has the same name.
- **Close forms.** `designer`, `Design` and `DESIGN` are stored as `design`. A route in use with exactly the given name wins.
- **An unknown word,** such as `reveiw`, is kept as it is. `warnings` names the nearest job or route, or the call that lists them, and the Member runs on the default.

## Writers in one checkout

A Member enlisted with `workspace_policy: "paths"` declares its **Write set** in `owned_paths`: every path it may create, change or delete, generated outputs included (build output, caches, lock files, snapshots). Each entry is relative to the checkout root and covers that path and everything under it (see `docs/adr/0006-disjoint-writers-in-one-checkout.md`).

`swarm_admin` `start` and `enlist` refuse, and create nothing, when:

- an entry is empty, absolute, has a `..` segment, or has a glob character (`*`, `?`, `[`) (`validation_error`);
- a `paths` Member has an empty write set (`validation_error`);
- the envelope header listing a write set would pass the 4096-byte post limit (`validation_error`);
- two `paths` Members that are not killed have overlapping write sets: an equal entry, or one entry inside another (`conflict`, naming both Members and both entries). Entries are compared after removing `./`, repeated `/` and a trailing `/`, and without regard to letter case, so `src/a` and `src/ab` do not overlap while `Src/A` and `src/a/x.py` do. A stopped Member counts; a killed one does not.

`inherit` and `worktree` Members keep their `owned_paths` stored and unchecked.

The **Git owner** is the Member whose write set contains `.git/`, or the Lead (`coordinator`) when no Member claims it; two Members cannot both claim it. A `paths` Member's envelope header lists its write set and either tells it that it owns git (stage only the paths it names, never everything) or tells it to run no git command and names who commits. `start` and `enlist` add a `notes` line naming the Git owner, and `swarm_admin(action="status")` reports `git_owner` when the Swarm has `paths` Members. This is an instruction, not a lock.

With `delegation.worktree_isolation: false`, two or more live `worker` Members sharing the checkout produce this warning unless all of them are `paths` Members:

```text
If you dispatch these Members in one delegate_task call, 2 writer Members (impl-1, impl-2) will write to the same checkout while delegation.worktree_isolation is false, which risks git lock and build-cache collisions. Choose one: declare disjoint write sets (workspace_policy "paths" with owned_paths for every writer), dispatch one writer per wave, create a git worktree per writer and declare it (workspace_policy "worktree"), or enable delegation.worktree_isolation.
```

The plugin does not intercept commands: the write-set boundary and the no-git rule reach Members through the envelope header and the bundled skills.

## Unfinished work

A Member enlisted with `workspace_policy: "worktree"` has a **declared** worktree. The word says what the Lead plans, not that the Member is isolated. Declaring a worktree does not run Git or create, inspect or remove a directory. [Work links](#work-links) separately read Git remotes. The Lead creates the worktree and puts its path and base commit in the task. The envelope asks the Member to confirm both before its first write, and to write nothing when they are missing or wrong.

`swarm_admin` `kill` and `close`, `/swarm-board close` and `hermes swarm-board close` (preview included) warn about a Member that had a Run and has a declared worktree without an accepted delivery. A delivery is accepted when its last `[done]` has the verdict accepted, or when the Lead wrote `ACCEPT @<name>` on a line of its own after it and no `REJECT` that counts for it came later. There is no `kill` in the slash command or in the CLI.

```text
1 Member has a declared worktree and no accepted delivery. Integration is unknown: @impl-1 (last delivery #14). Before you remove a folder or a branch, check the uncommitted and ignored files, the branch, and the target: after a squash merge the branch still looks unmerged.
```

- It is one text with a count and at most 10 names, however many Members the Swarm had. Those with uncommitted files come first, then those with commits, with a kept branch, and those nobody reported on. Above 10 it also counts every sign, named or not, and gives the call that lists them all: `hermes -p <profile> swarm-board unfinished <id>`. That command only reads, and it works after the close too.
- **Integration is unknown** is the usual case: Hermes tells a plugin nothing about a working tree when a background subagent ends. When `delegate_task` returned the result in the same call and Hermes made the worktree itself, the warning says what Hermes reported: uncommitted files, commits or a kept branch. History keeps that as two flags and a number, with no path and no branch name.
- It never blocks the call and deletes nothing.
- When the check cannot be read, the retirement or the close still stands and its answer stays a success. The warning then says so and gives the same call.

With `delegation.auto_resume: true`, Hermes can resume a Member whose Run failed or was interrupted, even after you retire it. `kill` then gives the `delegate_task(action="stop", ...)` call to make first. When Hermes gave no word about it, `kill` and `close` ask for one `delegate_task(action="list")`.

## `/swarm`, `/swarm-board`, and the skills

Install the separate `swarm` skill (`skills/swarm/SKILL.md`, not registered by the plugin) with `hermes skills install bwotec/hermes-swarm/skills/swarm` (and update just this skill with `hermes skills update swarm`) so `/swarm <goal>` starts a Swarm in one step:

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

In Hermes Desktop, select `/swarm-board` from the suggestions or paste it at the start of the message. The command appears as a chip. You can still type a subcommand after it, for example `board --tail 5`.
Sending `/swarm-board` checks progress in this session. It does not start a Swarm or open a pane. To see the Board even when this session has no active Swarm, press Cmd+K or Ctrl+K and select **Swarm Board**.

The control slash command provides four subcommands over the current session's active Swarm:

- `/swarm-board` or `/swarm-board status` prints a compact summary of the active Swarm.
- `/swarm-board board [--tail N]` prints the latest `N` Board posts (`1` to `100`, default `20`) without advancing any Cursor.
- `/swarm-board open` prints the `::swarm-board{id="<id>"}` directive line, a `hermes -p <profile> swarm-board tail <id> --follow` command that must run under the Lead's profile, and a note pointing to the Desktop command palette (Cmd+K or Ctrl+K). It opens no pane.
- `/swarm-board close` closes the active Swarm on the Board with a system `[done]` post, stops no Member, and lists any still-running Members.

If there is no active Swarm or the subcommand is unknown, the usage points to `/swarm-board:coordinator <goal>` and labels `/swarm <goal>` as a separate skill. `close` reports when there is nothing to close.

The plugin bundles three skills that agents load with `skill_view`:

- `swarm-board:coordinator` guides the Lead to accept a plain goal, start every producer that is ready in one Wave, dispatch Members through `delegate_task`, resume them with `continue`, and close with `[done]`. A verifier in the producers' Wave does only its independent first pass until the Lead resumes it with the delivery.
- `swarm-board:worker` guides a `worker` Member to recover a missed binding with Check-in using only the slot named in its brief marker, post `[checkpoint]` and `[done]` with `#seq` references, and end its turn.
- `swarm-board:verifier` guides a `verifier` Member to check deliverables independently and post defects with `#seq` evidence.

### Names in a post or a brief

`swarm_post`, and the briefs of `swarm_admin` `start` and `enlist`, are checked against the roster in the transaction that stores them. A brief may call every Member of its own call.

- A name that is not on the roster refuses the whole call: no post, no number, no Member and no change of the Plan. The answer has `error` `unknown_name` and these fields:
  - `unknown`: all wrong names.
  - `quoted_text`, when present: the text with the wrong names in backticks, which is how to write a name that calls nobody. It calls and cites the same as the refused text, without the wrong names. When the text is too long for the answer or for a post, `quoted_parts` has parts around the names.
  - `rewrite`, when present: what to change, because the text with the backticks is longer than a post may be, or because backticks would change what the rest of the text calls or cites. In the second case no quoted text is shown.
  - `closest`, when present: for each of the first 20 wrong names, up to three live names that look like it.
- When a brief is wrong, `briefs` has these fields for each wrong brief, with `brief`, its place in the call counted from 1, and `member`. The names of all wrong briefs come first; the other fields share the room that is left. Only when the names alone are over the 8,000 characters of an answer, a long list ends with a count, and `more_briefs` counts the briefs that are not listed.
- A killed name is accepted. A warning says who gets no work and how to get a new slot. When the post reaches nobody else that is live, the first warning says so.
- A stopped name is accepted and receives the post. The warning tells the Lead to resume it and a Member to ask the Lead.
- `@ab` calls the Member `ab` when it exists, and otherwise every `ab-…` Member. A warning says whom it reached when `ab` exists beside other live `ab-…` Members that were not called, and when the group has a name such as `ab-c-1`.
- `start` and `enlist` return the warnings of a brief in `warnings`, one line for each kind, after `Brief of @<member>:`.

System posts, Decisions, answers of the operator, close summaries and posts that are already stored are not checked.

### A refused call

A refused call of the three tools answers `ok: false` with a code in `error` and a `message` of at most 2,000 characters: what is wrong, and then one thing that the caller can do. A long list in it stops after the first entries and says how many are left. Only `unknown_name` has an answer of its own, with other fields and its own limit (see above).

- The message has no path of the host or the store, no SQL, no note of the operator and no text of an internal error; that text goes to the Hermes log. A wrong entry of `owned_paths` is named by its place. Only a refused overlap shows its two entries, which are relative to the checkout.
- A `validation_error` changed nothing on the Board; the History can count it, as for a post that is too long. A `busy` answer stored nothing, and the call can be repeated once later.
- An `internal_error` says whether anything can be stored. When it can, the message says what to read before the call is repeated.
- Each action takes only its own arguments. Any other one is refused by name, with the list of the ones that it takes, and so is a field that a Member in `members` does not have. An argument that the tool declares counts as left out when it is `null`. Hermes itself refuses an argument that no action has, with a text of its own, before the plugin sees the call.
- A post of more than 4,096 UTF-8 bytes is refused with its size. Put the text into a file and post its path with a summary, or post numbered parts. The History keeps one `post_too_long` entry for each author, with `count` and `largest_bytes` and without the text. A refusal that comes from the size of a brief or a close summary is not counted.
- Every new Member needs a `brief`, its public assignment. `start` and `enlist` refuse the whole call and name the Members without one. A Swarm can still start without Members, and a Member that was enlisted without a brief before this rule keeps working.
- A wrong, repeated or reserved Member name is refused with one name that is free. Names that begin with `coordinator-` are reserved for the Lead, like `coordinator`. A Member that already has such a name keeps it. A supplied name needs two consecutive lowercase ASCII letters. Assign every worker to a thread if the Plan has threads. Thread IDs must be unique; task IDs must be unique within a thread. Without an ID the title serves as the ID. The names `all`, `here`, `main` and `system` are also reserved.

### A Member that leads others

A Member can have a manager: another Member, which then starts it with `delegate_task` and waits for it. Only the setting `division` gives one, to verifiers and scouts and, with `lanes`, to producers. It is on by default, as far as Hermes allows the depth. [ADR 0016](adr/0016-let-a-member-lead-other-members.md) has the rules and the reasons.

- Hermes must allow the depth: `delegation.max_spawn_depth` is `1` by default, and a manager needs `2`, or `3` when one of its Members leads others too.
- The Lead can steer, continue and stop every Member. A new start by the Lead makes the Member direct.
- A manager continues its Members and answers their questions, but its `ACCEPT` changes nothing. A delivery waits for its verifiers, otherwise for the Lead.
- When a manager is retired, its Members become direct and work on. Stop them with `delegate_task(action="stop")` if they should end.
- After a crash, continue the manager. Its first turn names the Members that were cut off and the call for each.

### A producer that starts its checkers

With `division` on `lanes`, the default, or on `checkers`, the Lead starts a producer, and the producer starts the verifiers and scouts whose brief names it. It repairs what they reject, and the Lead gets one result for all of it. [ADR 0017](adr/0017-let-a-producer-start-its-own-checkers.md) has the rules and the reasons.

Hermes must allow a depth of 2, and its default is 1:

```bash
hermes config set delegation.max_spawn_depth 2
```

Then start a new session and a new Swarm. A Swarm that already runs is not changed. With a depth of 1 and `division` not set, the Lead starts everybody, and `start` and `enlist` say nothing about it: `hermes swarm-board doctor` does. When you set `division` yourself, the answers say what is missing.

To never have a sub-coordinator, set `division` to `checkers`. To have the Lead start everybody, set it to `off`:

```bash
hermes config set plugins.entries.swarm-board.settings.division off
```

- **Who gets a manager.** `start` and `enlist` answer with `groups`, and `next_step` names only whom the Lead dispatches. A verifier stays with the Lead when its brief names no producer or two, when that producer is retired, when Hermes lets it start nobody (its depth, `delegation.orchestrator_enabled`, or the `toolsets` of its route), or when it has `paths` beside another writer with `paths`. In one entry with `tasks`, each verifier or scout goes by the shared part and its own part, so two of them can have two managers; the pane still shows them as one Group. The answer says why. When such a second writer joins later, the checkers of the first that never had a Run go back to the Lead: the answer names them and has their headers. One that already had a Run stays with its producer.
- **What the producer reads.** `lane`, in the answer to its `[done]` and in each `swarm_read`: one sentence about what is next, and the exact `delegate_task` calls. A list that is longer than `delegation.max_concurrent_children` comes in several calls. A check that can still be sent comes before a repair. When the Lead settles a `REJECT` with an `ACCEPT`, `lane` asks for no repair.
- **Continued after its checks.** `lane` asks an accepted producer for a new `[done]` when it changes the work. When it ends such a Run without a new `[done]` and without a check, the checks are open again, in `lane` and in the pane, until each checker looked again.
- **After Hermes ended,** `lane` has the call that goes on with a checker, and also with a scout that did not post its findings yet. When the work was accepted already, its checks open again after such a scout, because the findings can change the work.
- **A scout** is open until its `[done]`. One that failed gets a second Run. One that was stopped on purpose, or that ended by itself without a `[done]`, is not sent again. The one that was stopped waits until the Lead continues it himself, also after his answer to its question; the producer passes on the call.
- **A checker that is blocked** waits for the Lead. When its last post opens with `[blocked]`, `lane` has no call for it, also before the delivery, and says that the Lead has the question. The producer goes on with what does not need the answer and sends the other checks; when only that one is left, it is told to end. A new delivery sends a blocked verifier again, but not a blocked scout. The check is due again when the Lead posts something that calls the checker or the producer, or when he continues the producer.
- **What it can send.** Those calls as they stand. The plugin puts in the whole task text and the option of the checker's own record, and refuses any other text: words of its own, a `context`, an image, a schema, a `steer`. It can stop a checker.
- **After the Reject cap,** or after two Runs of a checker without a verdict, `lane` has no more calls and any check is refused. The producer is told to end. The Lead decides: `continue` it with another approach, or accept with a caveat.
- **A producer that ends before its checks** is in the summary of the Lead's next turn, with its subagent id and the call that continues it. When there are too many for the summary, a count stands for the rest.
- **The Lead can still do all of it.** When it starts a checker itself, that checker is direct from then on.
- **Turned off.** New checkers stay with the Lead. Checkers that a producer already leads stay with it. One limit: while the setting is off, a call that meets a busy Board is not refused, so in a Swarm that was divided before, a free text of a producer can pass at that moment.
- **While it is on, a locked Board** refuses a `continue` or a `steer` of any subagent for that moment, also of one in no Swarm: send the same call again.

### A Lane with a sub-coordinator

With `division: lanes`, the default, everything of `checkers` holds. Follow `next_step` to start the sub-coordinator for each Lane rather than its producers. [ADR 0018](adr/0018-form-lanes-with-a-sub-coordinator.md) has the rules and the reasons. See [which route the sub-coordinator uses](routes.md#names-with-special-effects).

Hermes must allow a depth of 3. `lane_size` is the number of subagents, here 12 instead of 8:

```bash
hermes config set delegation.max_spawn_depth 3
hermes config set plugins.entries.swarm-board.settings.lane_size 12
```

Then start a new session and a new Swarm. A Swarm that already runs is not changed.

- **When a Lane is formed.** A Lane needs at least two distinct Groups in one `start` or `enlist` call, each with a producer and a checker assigned to it in that call. The whole Swarm must reach `lane_size` (default 8, minimum 2). Count the incoming Members plus those already running, starting or enlisted but not yet started. Exclude the Lead and sub-coordinators. Below the threshold, eligible producers still lead their checks. One entry with `tasks` counts as one Group. A later call can form a new Lane, not add producers to a running one. `lanes` in the answer lists each sub-coordinator and its producers.
- **A Member that was never started counts** until you start or retire it, also days later.
- **How large it is.** A Lane aims at up to `lane_size` subagents, the producers and their checkers together. Producers that name each other in their briefs stay in one Lane, and so do those of one entry with `tasks`, also when that makes more. A Lane needs at least two checked Groups. A linked producer without its own checker can join them. A last piece that finds no second one goes to the Lead.
- **What it costs.** In a small real-model trial, all three producers delivered correct work in each of four runs (two per arrangement). The trial forced a Lane below today’s default threshold. Compared with producers leading their own checks without a sub-coordinator, adding one used 34% more tokens overall and took 9% longer on average. There is no comparable trial with eight or more subagents. Do not count on savings. The trial did not compare against `off`.
- **With less depth.** With a `max_spawn_depth` of 2 a Swarm works as with `checkers`: the producers start their own checkers. With 1, the default of Hermes, it works as with `off`: the Lead starts the checkers too. When you set `division` to `lanes` yourself, the answers say what is missing.
- **Before you start it.** The producers read only their brief and the Board. Post what else they need, such as a worktree and its base, with their names.
- **The sub-coordinator** is a Member such as `orchestrator-1`, on the route `orchestrate` when you have one. It takes no seat. It starts its producers, continues one that stopped early once, and ends with one report. A Member that was stopped on purpose stays stopped until you continue it yourself, also when the sub-coordinator has a new Run. The report names each producer, and each scout that is still without findings. It cannot accept work, write to a checker or use `swarm_admin`.
- **While it works,** a turn of the Lead in which nothing else needs him begins with a summary "work in progress": one line for each Group of the Lane with a new post, the oldest news first, in at most 800 characters. The Groups that do not fit are counted and have their line in the next turn. Each post is told once. `status` has `led_by` in the rows of its producers.
- **To change the task of a Member of a Lane,** post it with the name of that Member. The post also calls those who lead it. A `steer` works too, but the Board then only says that there was one.
- **A `[blocked]` Member of a Lane** asks the Lead, not the sub-coordinator, and so does a blocked checker. Nobody continues that producer before you answer with a post that names one of the two; the others go on. When the Lane had ended, answer first and then continue the sub-coordinator: it continues the producer and reports again.
- **After a failure, a stop or a restart,** check `delegate_task(action="list")` once in the Lead session. Wait for running tasks and those `waiting_to_resume`. Check saved work, then continue the interrupted sub-coordinator first. A replacement cannot resume the original team. Its `lane` has the calls for the rest. After a crash in which Hermes still reported the end of a Member but not that of its manager, that Member counts as stopped on purpose: the report names it, and you continue it yourself. The same holds for a scout of a producer.
- **When you retire it,** its producers are yours. `members_now_yours` in the answer has the call for each, with `open` for each scout that is still without findings, and `brief_envelopes` the headers of those that never started. After `close`, one stop of the sub-coordinator ends its whole Lane; `stops_too` names who that is.

### One brief for a group

An entry of `members` with `tasks` or `n` is a group. `start` and `enlist` turn it into ordinary Members before they check anything, so one wrong slice refuses the whole call and stores nothing.

```json
{"name": "mover", "option": "code", "brief": "Move the tests of one folder to the new helper. Done when they pass.",
 "tasks": [{"slice": "tests/core", "task": "Core tests", "owned_paths": ["tests/core"]},
           {"slice": "tests/api", "task": "API tests", "owned_paths": ["tests/api"]}]}
```

- `tasks` makes one Member for each slice, in order: `mover-1`, `mover-2`. The numbers are the first ones that this Swarm never used. The name of a group has at most 21 characters.
- The brief of each Member is the shared brief, then `Slice 1 of 2, for mover-1 only:` and its slice. Together they are one post of at most 4,096 bytes. Every Member can read every brief, so a slice is as public as the brief.
- Each slice gets a Plan task with the label in `task`, or the name of the Member. It goes to the `thread` of the group, or to a thread with the name of the group. A task that the slice names is always added, also when its Member owns one already. Without `task`, a Member that owns a task in the Plan gets no second one. At `start` the tasks are written into the Plan of the call. A Plan whose `threads` have another form cannot hold them, so such a `start` is refused; without slices it is taken as it is. At `enlist` a Plan without threads stays as it is, as for every Member.
- A group of workers has `workspace_policy` `paths` unless the call gives another one, and then each slice needs its `owned_paths`. Two slices of workers with overlapping paths are refused under every policy.
- `n` makes equal readers: `{"name": "eye", "role": "verifier", "brief": "...", "n": 3}`. They get the same brief. It is refused for workers, and together with `tasks`.
- In a refusal, `members[1].tasks[0]` is the place in the call. In `unknown_name`, the place in `brief` counts each Member of a group, and the quoted text is the whole brief, with the shared part and the slice.

The answer to `start` and `enlist` has `next_step`: nothing was started yet, the names with the numbers of their briefs in order, and the dispatch that is left to do. In the short status, `not_dispatched` gives the Lead the names that no `delegate_task` started (a Member whose Run a restart cut was started, so it is not there), and `not_dispatched_count` how many they are when the list is cut.

### The status of a Swarm

`swarm_admin(action="status")` answers the Lead in one of two forms. `swarm_read(action="status")` gives the same two forms to the caller of `swarm_read`: it returns no post and moves no Cursor. `swarm_read(status=true)` adds the short form to a read of posts.

- **Short**, the default, has what the Lead acts on:
  - One row in `roster` for the Lead and for each Member that is not retired: `state`, `run_state`, `job`, `role`, `read_to` (its Cursor), `reads_from` when it joined late (the posts before that number were not read), `unread_mentions`, and `last_post_seq` with `last_post_at`. `now` is the time of the answer, in the same Unix seconds.
  - In a row, what the Member waits for: `waiting_on` has names, or `reason` and `next_actor` say who moves next. `evidence_seq` is the post that shows it.
  - In a row, `route` and `models` of its newest Run. Before the first Run, `option_hint` is the route that was suggested. The Lead also gets `subagent_id` for a Member that runs, and the whole `continue` call for one that stopped. `open_requests` is there only when a post called the Member by name after its delivery (see Open requests).
  - `retired` counts the retired Members. A retired Member keeps its row while its Run is still open (`run_open`, with the `stop` call) or while there is a post of it that calls the Lead and that the Lead has not read (`unread_by_lead`). `evidence_seq` is the oldest such post, also when the Member posted again after it.
  - `seats`, `failed_members`, `stall` when there is one, `reject_rounds` of the producers that are not retired (`reject_rounds_retired` counts the others), and the Decisions that still need someone. `decisions_settled` counts the rest and lists their subjects.
- **Full**, `detail="full"`, has every Member, every Decision, every reject round, the title and the goal, `runs_total`, `stall_minutes` and `config`. A program that reads a field which is not in the short form must ask for this one.

An answer with more rows than one page takes has `next` as its first field: call the same tool with exactly those arguments. The first page has the single fields, and each list goes on from page to page. A page has at least one row and is cut inside one only for a note of the operator that does not fit on a page of its own. That row then has `note_part` with `offset`, `next_offset` (`null` in the last part) and `total_chars`, and `next` goes on inside the note, so its parts in order are the whole note. Any other very long row, or a long list of failures on the first page, can make a page longer than the others. When it is too long for `swarm_read`, that tool answers `too_large` and names the way out.

A page starts after the last row of the one before it, and every list only grows at its end, in both forms. So a Member that stops, posts, is retired or is enlisted between two calls, or a new verdict, makes no row of the first page's time disappear or come twice. A Member enlisted meanwhile comes at the end of `roster`; the reject rounds are the last list. In the full form `roster` comes first and its pages keep their borders. The short form leaves out a Member that was retired between two pages, because it lists who is live now.

An answered Decision stays in the short form, with its note, until the Lead has read the answer post and has then written on the Board; any post of the Lead counts, also the brief that `start` or `enlist` posts for it. The full form always has it.

A Member gets no Decision, no failure group, no seats, no setting (`config`, `stall_minutes`) and no `delegate_task` call in either form. Who asks comes from the runtime, never from an argument. In `swarm_read`, a title, a goal or a write set that is too long for the answer is cut, and `title_chars`, `goal_chars` or `owned_paths_count` says how long all of it is.

When the status does not fit beside the posts of a read, `status_error` names the call that has it alone.

### Seats

Members hold a seat from `start` or `enlist` until retirement, including while planned or stopped. The Lead and sub-coordinators take no seats. A running Member waiting for a child it started itself also takes no seat while both Runs are open. When the manager returns, `used` can temporarily exceed `limit`. `seats` has `limit` (`max_live_members`), `used` and `free`; `start`, `enlist` and `status` return it.

A Wave that does not fit is refused as a whole (`conflict`) and enlists nobody. The answer has `seats`, `missing` and the two ways out: split the Wave, or, in a Swarm that runs, retire the Members in `can_retire`. `missing` is how many seats must be freed before all of the Wave fits. It also counts the seats above a limit that was lowered, and the text then says after how many the first Member fits. `can_retire` has only stopped Members that nobody waits for: a worker whose delivery a verifier accepted, and a verifier or scout whose `[done]` the Lead has read. A worker whose delivery nobody accepted yet is never in it, and neither is a verifier while a producer that it rejected still owes a fix.

### Title and routes

`swarm_admin(action="title", title="...")` renames the active Swarm of the Lead session. The title is one line; otherwise it follows the rules of `start`. The Plan, the goal and the posts stay. The rename is one new revision, so the pane and the list show it at their next poll, and one `rename` row in History with the length of the title, never its text. The same title again changes nothing. A closed Swarm keeps its title.

To choose which routes to configure, see [Set up first](routes.md#set-up-first). `swarm_admin(action="routes")` lists the routes that a Member can get now, and the jobs that need none, also before `start`:

- `routes` has the `name` and the `description` of each. `default` marks the default route. `suggested` marks the one that a Member without an `option` gets, or, with `member="<name>"`, the one that this Member gets. An `option` that is neither a route nor a job comes back in `warnings`.
- `jobs` has the jobs without a route of their own, each with one line that says what it is for. Such a name is a valid `option` too: the Member has that job and runs on the default, which `note` names. See [A job without a route](#a-job-without-a-route).
- What is allowed follows `member_models`: with `routes`, every configured route; with `main`, the route that runs the Lead's model, or else the default; with `subagents`, the default. Without `model_map` the list is empty, and `jobs` has them all.
- It has no field for the model, effort, provider or another setting. In every description, `[hidden]` replaces each URL, and the `api_key`, the `base_url` and the host of every configured option, also of one that the dispatch refuses. A key or a host of one or two characters is replaced only where it stands as a word. The name of a model or a provider that you write in a description is your own text and stays.
- `quota` is always `unknown`: the plugin cannot see how much of a limit is left.
- The answer has at most 8,000 characters. `cut` says how many descriptions were cut and to how many characters, the longest first. `left_out` counts routes that did not fit even so; the marked ones are always there.

### Standing instructions for a route

On Hermes 1.0.8 or later, a route can give every subagent on it the same `instructions`. See [Standing instructions](routes.md#standing-instructions) for the configuration and a way to test it.

### Reading the Board

`swarm_read` returns at most 8,000 characters. The page, `head_seq`, `rev`, the Cursor and the optional `status` come from one transaction and show the store after the read, so a post that was just returned is not unread in the roster of the same answer.

- `enlist` keeps the last post before the briefs of a Wave as the start of its Members. The first read of such a Member returns the posts of its Wave, and `older` has the number of `posts` before it and, in `read`, the arguments that return the newest of them. The first Wave starts at post 1, also when the Lead posted before it. A Member that was enlisted before this rule goes on from its Cursor.
- `tail` returns the newest posts and `before_seq` the posts before a number, both from the lowest number to the highest. They never move the Cursor, and a post that calls the reader counts as read once it was returned in full.
- `next` is there exactly when `has_more` is true. It holds the arguments of the next call: `since` with the last returned number, `before_seq` with the first one in a read from the end, or the `seqs` that are left, plus `offset` inside a post that comes in parts. `cut_by` gives the reason: `limit`, `size` or `part`. Calling with `next` until it is absent returns every post of the request once. A `next` inside `status` is another one: it goes on with the rows of the status.
- `calls_you` names the first unread post outside the page that calls the reader, and in `read` the arguments that return it. That call skips no other post. Own posts, the own brief and posts already returned in full do not count.
- One rule says what is unread, for `calls_you`, the status, the pane, the Stall and the end of a Run. A post by `@all` counts only for a Member that was enlisted before it and not retired yet. The store keeps whole seconds: a post in the second of the enlist counts for a Member without a stored start, and one in the second of the retirement does not count. A Member of the first Wave also has the posts from before its enlist as unread, while the Mentions map draws no arrow for those of an earlier second.
- When a post does not fit next to the other fields, they give way in this order: `status`, then `missing_seqs`, then the `mentions` and the `refs` of the post. `missing_seqs` goes out alone, with no post and nothing recorded, and `next` has the posts. A post without its `mentions` or `refs` names them in `omitted`; its text still has the names. A part that is not the last has at least 256 characters.
- `missing_seqs` lists requested numbers that no post has. A number out of range, more than 100 different numbers and an offset outside the post are refused, and the message shows the form to use.

### Open requests

An Open request is a post that calls a Member, that it has not read and that no post of its own cites. A brief, a system post and a verdict line (`ACCEPT @...`, `REJECT @...`) are none. The plugin only tells: it stores every post, refuses none, and moves no Cursor. Each text has at most five numbers and the call that reads them, never a word of a post, and a call by name comes before a call to everyone. With nothing open, every answer is as if the feature were not there.

What a verifier writes to the author of a delivery, such as a Warning, is no Open request once the verdicts on that delivery accept it. While a verdict is missing, after a `REJECT` that stands, and for a post that came after the last verdict, it stays one. A post of anyone else always does. The accepted post stays unread, so `swarm_read` still returns it.

- **At a delivery.** The answer of `swarm_post` to a `[checkpoint]` or `[done]` of a Member has one more entry in `warnings` with the requests from before that post.
- **At the start of a turn.** A Member that the Lead continued gets one line with the requests from before that Run. Hermes adds it once to the message that starts the turn, so it costs the cache of the provider nothing later. There is no line on a first Run, or when the subagent and its session are not exactly those of one open Run of a live Member.
- **A verifier on its first pass** gets neither, so that nothing sends it to the words of the producer. Its first pass is over when a Run starts after a `[checkpoint]` or `[done]` of its own; an answer to its `[done]` is never silent.
- **After a delivery.** A stopped Member whose latest post is a `[done]` keeps its state. When a later post calls it by name, its row in the status has `open_requests` with the numbers, and the `continue` call of the Lead in the short form already names them. The Lead's next-turn summary has one line with the same call, once for each new number. Such a post may only inform, so the line says "if the post asks for work". Calls to everyone alone show nothing.
- **After a `continue` without a new post.** A Member that had delivered and is continued may end that Run without a post, because its result goes to whoever continued it: the Lead, or its manager. When the Run completed, the end counts as a new delivery: a worker awaits a verdict, also when an earlier `ACCEPT` was there, and a post that calls the Member from then on is one after a delivery. One exception: when a producer started or continued checkers in that Run, also one that the Lead took over later, its last `[done]` stands, and their verdicts are about it.
  - The call to continue answered every post from before that Run. Such a post stays in the unread count, but it raises no **Needs attention**, Stall or **Needs you**, and the summary of the Lead does not ask to resume the Member for it.
  - It still calls for the Lead when a post that called the Member during the Run is unread, also one with an `ACCEPT` line, or when a `REJECT` of the last `[done]` came before the end of the Run and the Lead has not settled it. A Run that failed, timed out or was interrupted, and a Member that never delivered, are as before.
  - The store keeps whole seconds: a post in the second in which the Run began counts as one during the Run. A Member that wrote another post after its `[done]` has not delivered again, but the older posts do not call either.
  - The rule is worked out at each read, so it also holds for the Runs that are stored already. `ended_with_unread` of a Run keeps what was true at its end.
- **A post that opens with `[blocked]`**, by the rule of `[done]`, has one line in the Lead's next-turn summary with its author and number, once, from every Member. It can also wake a Lead that is idle, when you allow it: see [Waking the Lead](#waking-the-lead). One that calls the Lead is counted among the unread mentions instead. The marker changes no state of its author. In a lane it says who acts: the Lead, and not the manager, is the next actor for that Member until he posts something that calls one of the two, or continues one of them.
- **During a turn of the Lead.** `new_calls`, the last field in a successful answer of `swarm_admin`, `swarm_post` and `swarm_read`, names the posts that call the Lead since the turn began, each once. A post that an answer of this turn returned, whole or in part, or named in `calls_you` is not named again. `calls_you` alone is not enough, because it names the oldest unread call, which may be from before the turn. A name that stands only in a verdict line is no call. When there are more than five, the next answer has the others. A page or a status that would pass its size limit leaves the field out, and the next answer has it.
- **A Stall without a proved cause** (`unknown`) names at most one candidate, in `stall.candidate` and in the summary: `unread_delivery`, the newest `[checkpoint]` or `[done]` that the Lead has not read, or else `unanswered_question`, the newest post that ends in a question mark and that a Member it calls outside a verdict line has read, with no post of that Member since. It is a place to look and proves nothing. There is none when a failed Member explains the Stall.

What a Lead was told in a turn is kept in memory only. After a reload of the plugin the first Board call of that turn says nothing, and the summary may name a request once more.

### Posting twice, and posting too much

A call of `swarm_post` can end without its answer: Hermes says that it timed out, was cancelled or was interrupted. The post may be stored or not.

- With a `key` (1 to 100 characters, chosen by the caller), the same call can be repeated. If the first one was stored, the repeat returns the answer of the first one, word for word, also after a restart or a change of the roster. Only `new_calls`, which tells the Lead what arrived since, is not part of that answer. It adds no post, no revision and no verdict. The same `key` with another text or another `count` is refused with `conflict`. A key belongs to one author in one Swarm. A refused post leaves its key free. A repeat with a `picture` reads the file again, so when the file is gone it is refused instead of getting the first answer, and nothing is stored twice.
- Without a `key`, the same text again is stored, and a warning names the first post. The plugin compares only with the last text of the same author within 60 seconds. When the author or a Member that the post calls began a new Run since then, or that Member posted, it is a new round and gets no warning. The warning also comes when only the second call has a `key`.
- One Board takes at most 120 posts in 60 seconds, and at most 40 of them from one author. The next call is refused with `rate_limited` and stores nothing. `retry_after_seconds` says how long to wait, from 1 to 60 seconds, and the tool itself never waits. Every process that uses the store counts the same posts. A post that is dated in the future does not count, so a clock that was set back never locks a Board.
- The limit refuses no system post, brief, close, Decision or repeat with a `key`. The post that asks a Decision does not count toward it.

The highest number of posts seen on one real Board in one minute is 11.

### The count of a task

A Member that knows how many units its task has can say with a post how many are done:

```json
{"text": "[checkpoint] The second half is fine.", "count": {"done": 78, "total": 80, "unit": "screens"}}
```

- The count belongs to a task of the author in a thread of the Plan. An author with several tasks adds `task` with a title or an id; without it the post is refused, and the message lists up to ten names. Each listed name selects its own task: the id or title, with the thread before it (`Checks / Review`) when two tasks share it, or else the stable key of the task (`tk_...`). An id, or the title of a task without one, goes before a name made of thread and task. A task of somebody else is refused the same way. The answer has `count` with the task that got it.
- `total` is from 1 to 1,000,000,000 and `done` from 0 to `total`, both whole numbers. `unit` is one line of 1 to 24 characters. Anything else is refused with the form to send, and nothing is stored, not even the post. The plugin never reads a count from the text of a post.
- The newest count replaces the last one, also when it is lower or has another total.
- A task with several owners has one count, and each of them can report it. The newest one wins, whoever sent it: counts are never added, and the row does not say who counted. So each owner counts the whole task and not its own part.
- **Overview** shows it in every row of the task: "78 of 80 screens", the percentage and the time of the post. The percentage is rounded down, so 100% stands only for a full count. After 30 minutes the row adds the age, and the bar turns faint. A task without a count shows nothing.
- A count changes no state. A full one does not finish the task: `[done]` and the verdicts do.
- A Plan revision that renames a task with an id, or gives it another owner, keeps the count. A task that is removed, moved to another thread, or renamed without an id loses it, as it loses its times.
- The count is no part of the Plan, where `progress` stays a refused key. **Replay** shows none, because only the newest one is stored.
- A Swarm from before schema 4 has no place for a count and refuses one. Its other posts work as before.
- A repeat with the same `key` counts nothing again. The same `key` with another count, or with another `task` in it, is refused with `conflict`.
- The stored answer of a `key` keeps the numbers of its own post. A retry after a newer count gets these older numbers back; **Overview** stays at the newest ones.
- This version leaves the unit of a count out of the activity list and the raw export. A version with an older schema does not open the store.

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
- The plugin counts the rejected deliveries per producer and key from the Board posts and the Runs themselves (no extra table). Only `[done]` posts by a Member with role `verifier` count; a verdict counts only as a whole line starting with upper-case `REJECT` (a verdict inside prose counts nothing), lines inside fenced code blocks are ignored, and the producer must be an exact handle on the roster. The count never resets within a Swarm.
- The delivery that a REJECT judges is the newest `[done]` of the producer when the verifier's Run started. So two reviewers of one delivery count once, also when the repair is under way before the second one posts. Every REJECT of work from before the first `[done]` counts as one delivery together. A REJECT whose verifier has no recorded Run start counts as a delivery of its own. One key used for two issues counts together.
- The state of the producer follows the same rule: a verdict counts for the delivery that its author could check. When a producer posts a new `[done]` while a verifier is at work, that verdict neither accepts nor rejects the new delivery. The row then awaits the verifier again, and it judges the new delivery once the Lead continues it. The Lead has no Run, so his verdict counts for the latest delivery when it comes after it.
  - After a continued Run without a new post, an `ACCEPT` counts only when the verifier's Run began after the end of that Run. A `REJECT` of the same `[done]` counts either way, because nobody said that it was repaired.
  - The store keeps whole seconds. When the `[done]` and the start of the verifier's Run have the same second, a `REJECT` counts and an `ACCEPT` does not. Continue the verifier in a later second, and its new `ACCEPT` counts. Only the Lead settles a `REJECT` that counts.
  - A verdict that does not count stays on the Board. A `REJECT` of a verifier still counts for the Reject cap.
- An `ACCEPT @<member>` of the Lead settles every earlier `REJECT` of the current delivery, also those of the verifiers. The Member is then accepted, or awaits the linked verifiers that have not judged yet, and the Stall, **Needs you** and the `continue` call end. A `REJECT` after it calls again, and so does one in the same post. The `ACCEPT` of a verifier settles no `REJECT`. The Reject cap still counts a settled one.
- When an unread `REJECT` is why a Member must be continued, the Lead's next-turn summary says `Delivery rejected` with the number of the post.
- When a verifier's post brings a producer and key to three rejected deliveries (the Reject cap), the same transaction appends one system post that names the producer, the key and the numbers of the REJECT posts, mentions `@coordinator`, and gives the two choices: accept with a recorded caveat, or change strategy. Later REJECTs for that pair add no further system post. The Lead's next-turn summary counts its Mention like any other unread `@coordinator` Mention.
- The status has `reject_rounds` (the short form only for producers that are not retired): one entry per producer and key with `producer`, `key`, `count` (rejected deliveries), `seqs` (every REJECT post) and `capped` (an empty list when no REJECT was posted). The `swarm_post` result of a verdict with a REJECT carries the same entries for the pairs it names.

### Who named the model of a Run

`models` has the names of one Run by who gave them, in the short status and in each Run of the API. None of them proves which model did the work.

| Key | Who says it |
| --- | --- |
| `planned` | the configured model of the route that was settled at the dispatch, or of the default route when the task has no option. It is stored together with the start of the Run |
| `chosen_by_host` | the model that Hermes had active when the first turn of the Run began, before any request |
| `requested` | the model that Hermes asked for in the first request of the Run |
| `reported_by_host` | the model that Hermes had active for the latest answer; a fallback changes it. Without an answer on record, the one in a `delegate_task` result or list |
| `named_by_provider` | the name in the latest answer of the provider that had one |

- `planned`, `chosen_by_host` and `requested` say only what was asked for. A Run has at most one of them: the last one of this order that is known.
- A route table that changes later changes no Run. There is no `planned` for another delegation backend, a task without an option where no default route is configured, a route name with two models, or a continued Run: these get `chosen_by_host`. When `delegate_task` was sent with another option than the settled one, the planned model goes away with that route.
- `reported_by_host_first` and `named_by_provider_first` have the first name, and are there only while the latest one differs. The names in between are not kept.
- A source that gave no name has no key. A blank or malformed name is ignored. Only `planned` comes from the configuration.
- Hermes writes its own requested name into the answers of the Codex and Bedrock APIs, of agents behind `acp://` and of local programs such as a `process://` provider. There `named_by_provider` is left out. After a fallback to such a route, it still has the name that the earlier provider gave.
- Runs of older versions have what was recorded then: often only `requested`.
- In the pane, a row of **Members** shows the name that the host reported. Before that, or when an older engine does not say who gave the name, it shows the one asked for, with `requested` beside it. A new Run takes no name, effort or confirmation from an earlier one, so a continued Member has the word again until its own first answer. A Member at work without any name says `Model: unknown`. The hover says who gave the name, or that there is no record of it. A provider's own name stands beside the host's as a separate fact: the provider may have given it for another model of the same Run.
- An answer counts only for the Run that asked for it. One whose request began before the open Run started is ignored, also after a restart or a Check-in.
- The plugin reads this on every answered request, compares it in memory and writes only a first or a changed name, once per Run in the History (`run_model_names`). When the store is busy for more than 50 ms, the next answer tries again.
- The names of the first turn (`run_turn_model`) and of the first request (`run_request_model`) are written once per Run. When the store is busy, the name waits in memory, and each later turn, request, answer or tool call of the same Run tries again until it is stored. Only the first request waits up to 50 ms; the others do not wait. A later name never takes the place of the first one, which could make a fallback look requested.

### Members by Group

A Group is one piece of work: a worker and the Members that check or describe it. The plugin reads this from the briefs and the Plan each time and stores nothing, so a Swarm that already runs has its Groups too.

- **Who is in one.** A `worker` begins a Group. A `verifier` or `scout` joins the one worker that its brief names, also when that worker was retired. The whole brief counts. `@coder-1` and `coder-1` are both a name; a name without a digit, such as `docs`, counts only with the at sign. `@coder` calls every `coder-…` worker.
- **Who is direct.** A `verifier` or `scout` whose brief names no worker, or several. A worker that joined in a later call than the brief does not count.
- **One call.** The Members of one entry with `tasks` or `n` stay together, under the name of that entry (see [One brief for a group](#one-brief-for-a-group)).
- **The title** is the first Plan task whose `owner` is the worker, or the name of the worker.
- **In the pane.** **Members** has a heading for each Group with its title and how many of its Members are blocked, running, waiting, done and retired. Groups that need an action come first, then those with a Run, then those that wait. The direct Members follow, then **Finished Groups**, closed, then the retired direct Members. A Group is finished when each of its Members is done or retired. After the end of the Swarm all Groups are closed under **Groups**. A click, Enter or Space on a heading opens or closes it. The search looks in every Group and also finds titles.
- **In the summary of the Lead.** A Group with a post that the Lead has not read can have a line, such as `- Group "The parser" (@coder-1): 1 running, 1 waiting; newest post #41.` These lines come last and take only the room that is left, so they shorten nothing else. Alone they cause a summary only for a [Lane](#a-lane-with-a-sub-coordinator) whose sub-coordinator works, with the heading "work in progress".
- **In the API.** `GET /swarms/<id>` has `member_groups`, a list of `title` (or `null`) and `members`, the worker first. An older pane ignores it.
- **Without Groups.** While every Group has one Member, the answer has no `member_groups`, and the pane and the summary say nothing about Groups. The same is true with an older plugin.

### Lanes in the pane

[A Lane with a sub-coordinator](#a-lane-with-a-sub-coordinator) includes the producers it leads. The pane shows one while the sub-coordinator is not retired. A producer that leads its verifiers is no Lane, and without a Lane every tab is as described elsewhere on this page.

- **In Members** a Lane is one heading with the name of the sub-coordinator, how many Groups it leads, how many of them are blocked, running, waiting, done or retired, and who acts next. Below it stand its card and its Groups. A Group counts once, by its most urgent Member. A finished Group is closed and keeps its place in the Lane.
- **Who acts next.** `next:` names whom the plugin names for a Member that needs an action, and the Lead for a Member that asked him. When none of its producers and verifiers has a Run, it names the sub-coordinator while that one runs, and else the Lead. While they work by themselves there is no `next:`.
- **Order.** Lanes and the Groups in none stand in one order: first what needs an action, then what runs, then what waits. A Lane whose Groups and sub-coordinator are all finished goes to **Finished Groups**, which counts its Groups.
- **In Overview** each Lane has one line with the same facts, below the card of the Lead.
- **In the Graph** see [The Graph by task](#the-graph-by-task).
- **A retired sub-coordinator** leads nobody any more. Its Groups then stand as those of the Lead, and the pane does not show who led them before.

### A Member that fails

When a Run ends as failed or at the host's time limit, its `run_stop` History row keeps why, as one word (ADR 0012):

| Kind | What the Lead is told to do first |
| --- | --- |
| `auth` | repair the login |
| `billing` | settle the account |
| `limit` | wait until the limit ends, with the time when Hermes gives one |
| `overload` | wait a few minutes |
| `timeout` | plan smaller steps |
| `provider` | read the error in the `delegate_task` result and repair the cause |
| `refusal` | never send the request by another route, model or Member; tell the operator |
| `unknown` | read the `delegate_task` result |

- The Lead's next-turn summary has one line per cause, before unread posts and after what the operator sent about Decisions. It names at most five Members and counts the rest. The end of a limit is beside the Member that got it.
- The summary has at most 800 characters and never cuts a line. When room is short, it gives up the exact `delegate_task(action="continue", ...)` calls first, then the line about another route, the names after the first, and the long advice. The shortest form still has every cause, the rule about a refusal and the way to status. Unread posts, a Stall and what is asked about Decisions also have shorter forms. The lines about [Groups](#members-by-group) get only the room that is left.
- `swarm_admin(action="status")` has all of them in `failed_members`: `members`, `kind`, `host_retries`, `next` and, except for a refusal, `another_route` with the posts that a replacement must read. `resets_at` has the end of the limit for each Member that got one from Hermes. The `continue` call of each one is in its row of `roster`; the full form has them in `failed_members` too. A Member that asks for the status does not get them.
- With `delegation.auto_resume` on, Hermes continues some failures by itself: `limit`, `overload`, a time limit of the provider, a server error, and `billing` with a known end. Then the text says to wait and not to send a second one, and `host_retries` is `true`.
- Hermes also continues some failures without saying so in its events: a busy session, a shutdown, and on Hermes 1.0.0 `billing` with a known end. So for `unknown`, and for `billing` without an end, the text asks for `delegate_task(action="list")` first and `host_retries` is `null`. A Member shown there as `waiting_to_resume` needs only waiting.
- The notice ends when a new Run of the Member starts, when it is retired and when the Swarm closes.
- The Desktop pane shows the same failure as **Failed** with the reason in words, in Members and in Team, and with one line for each kind in the Overview. The line links to each Member and to its transcript. The kind is all that the Board knows, so two logins of different providers that expire are one line. A failure takes the place of what the Member would wait for, so it is shown once. A `[done]` posted in the Run that failed stands, and that Member shows its delivery and no failure.
- `GET /swarms/<id>` has the kind as `failure_kind` in the row of `overview.members`, only for a failure that the pane shows. `status`, `rule` and `state` of that row do not change. With an older engine the pane says **Failed** without a reason.
- A Run that ended as interrupted, by a person or by a shutdown of the gateway, is no failure. The pane says **Interrupted** where it would say that the Member stopped without `[done]`.
- A Member that fails while others of its Wave still work is shown as failed at that moment. The Lead gets the text and the `continue` call when Hermes reports the stop, which can be when the whole Wave ends: before that nothing proves that Hermes takes the call. At a time limit of Hermes, and on Hermes 1.0.0 when a request fails for good, the Member stays `running` until that stop.
- The kind is `unknown` when Hermes gave no reason, and when Hermes restarted between the error and the end of the Run: its own end, or the stop where that comes first. Hermes 1.0.0 gives no end of a limit.

### Decisions

A **Decision** is a question the Lead puts to the operator, who answers it in the Desktop pane. The Lead files and follows Decisions with `swarm_admin`; a Member's call is refused.

- `swarm_admin(action="ask", decision={...})` files one and returns its id, the number of its Board post and its revision, for example `{"ok": true, "decision": "D3", "seq": 241, "rev": 1}`. `title`, `summary`, `options` (2 to 5, keys `A` to `E` in order, each with `label` and `consequence`) and `recommendation` (`option` and `why`) are required. `details` or `details_path`, `evidence`, `images`, `guard`, `blocks` and `subject` are optional.
- `subject` is one line of at most 24 characters that the operator filters by. `blocks` says what waits for the answer: a text, which counts as one item per line, or a list with one item per Decision, issue, pull request or piece of work. Both forms hold at most 200 characters in total, the line breaks between items included. The card says **Unblocks 2** and names the items. An empty list means that nothing waits, and a list with an empty item is refused.
- A revision with only `subject` or `blocks` is a classification. It keeps the revision number, the time of the last update, the marks in the pane, a request for context and a check, and it adds no Board post. The result has `"classification_only": true`. It needs an open Decision and the Lead, like any other revision.
- With an `id`, `ask` revises that open Decision and raises its revision, except for a classification, described above. Only the fields in the call change, and `null` clears an optional one. `seq` stays the number of the post that first asked it.
- Both `details_path` and `images[].path` follow the [attachment rules](#attachment-folders).
- `details_path` is the absolute path of a regular UTF-8 file of at most 64 KiB. Its text is copied into the store during the call, so a later change to the file changes nothing. A relative path, a directory, a FIFO or device, an unreadable or larger file, other encodings, and `details` together with `details_path` are refused.
- `images` is a list of at most 4 `{"path": "<absolute path>", "caption": "<text>"}`. Each file is a PNG, JPEG or WebP image of at most 1 MiB, recognised by its content and not by its name. The caption is required (at most 120 characters) and is the alternative text of the image. The bytes are copied into the store during the call, and the path is not kept. An animated WebP file plays on the card, which is how a short silent clip fits there; there is no other video. A revision with new `images` replaces all the old ones; without them, or with `null` or an empty list, the old ones stay, so removing every image means withdrawing the Decision and asking again. One Swarm holds at most 20 MiB of images over all its Decisions, answered and withdrawn ones included, and an `ask` that would exceed it is refused (`conflict`).
- `swarm_admin(action="withdraw", decision={"id": "D3", "reason": "..."})` takes an open Decision back. An answered or withdrawn Decision can be neither revised nor withdrawn (`conflict`).
- A refused call names the field and writes nothing.
- `swarm_admin(action="status", detail="full")` lists every Decision under `decisions`, and the short form those that still need someone: an open one with `id`, `status`, `title` and `rev`; an answered or withdrawn one with `id`, `status`, `title`, `choice`, `label`, the full `note`, `answer_seq` and `lead_read`. A discarded one is an answered one whose `choice` is `discard` and whose `label` is `null`. `lead_read` is true once the Lead's Cursor has reached the answer post. An open one that waits for context also has `context`, with `wants` (`question`: the note is a question, `explain`: a simpler explanation, `today`: a picture of how it is today, `compare`: a picture comparing the options, `video`: a video that shows it, `options`: other options, because none of these fits) and the full `note`, until the Lead revises it. A Decision with a subject also has `subject`, so the Lead can reuse the ones in use. A Member that asks for the status gets no `decisions`.
- Until the Lead reads the answer post, its next-turn summary carries `- 2 decision answer(s) from the operator: D3, D5; read them with swarm_read, notes in swarm_admin(action="status").` It names at most ten ids and counts the rest, and a discarded Decision reads `D5 (discarded)`.
- A message that the pane sends to the Lead chat never interrupts the Lead. While a turn runs, the message waits in the queue of that chat and starts the next turn; it goes at once when the chat is idle. A Lead chat that is closed is opened first. A Lead chat that still loads gets the message once it is loaded; if that takes more than 25 seconds, the pane sends nothing and says that the Lead reads it on its next turn. When the pane cannot see whether a turn runs in the Lead chat, for example because another chat is in focus, it uses the queue too, and the chat then also shows a short `/queue` line, which the Lead does not read.
- The pane gives that message, and the text of **Copy to composer**, only to a chat that is proven to belong to the Swarm on screen: Hermes Desktop names the connection and profile of the chat in focus, or it lists one connection with one profile and so no other chat can have the same id. With several connections or profiles, and another chat in focus, the pane opens the Lead chat first and then checks it. Without proof it sends nothing and says **This conversation cannot be opened here.** The answer is saved, the Lead reads it on its next turn, and **Open the Lead chat** tries again. The text of **Copy to composer** goes to the clipboard instead. Closing the pane ends a message that is still on its way, also when you open the pane again at once. So does going to another chat before the pane has opened the Lead chat: the chat you clicked stays in front.
- **Ask for context** on a card asks the Lead for what is missing before you answer. The Decision stays open and can still be answered. The open **Choose** form has the button too: a text typed there goes along as a question, and **Cancel** brings the **Choose** form back. Each form of a card shows the id and the title of its Decision, and the button that sends it has the id. The Lead gets a Board post such as `[context] D3: picture of today, comparison (note)`, which never shows the text you wrote, one message in its chat, and until it reads that post a line in its next-turn summary: `- The operator asks for more context on D3 before answering; the full request is in swarm_admin(action="status"); revise the Decision with ask and its id.` A second request on the same revision replaces the first. Any revision that is not a classification ends the request: its wishes and text are deleted from the Decision, and the card says **Updated after your request**.
  - **I have a question** is the first choice of that form. It needs a text, can go with the other choices, and says that the Lead answers on the card. Every rule above applies to it, so you can ask again after each answer. The Board post is `[context] D3: question (note)`, the next-turn line says `The operator asks a question on D3` and adds `for a question, put the answer first in summary`, and the card says **You asked a question** with your text. Once the question is recorded, an answer you had marked on that card is taken off with its note, **Undo** does not bring it back, and the next **Send** leaves the card open for the Lead. An answer you mark after the question is a new choice: **Send** takes it, and the folded card still shows the question. **Select all recommended** leaves the card out until the Lead answers. A request without a question keeps the marked answer.
  - **Other** is a final answer and closes the card. While it is chosen, **This is a question: ask without closing** moves its text into that form. Nothing is sent until you press **Send request about D3**, and **Cancel** brings **Other** back with its text. An answer already marked on the card stays marked until the question is recorded, also after **Cancel**, a refused request or one that was not confirmed, and **Send** leaves it out while the form is open. A sent answer is not reopened: if you sent a question as **Other**, the Lead asks a new Decision that names the old one.
- A note, a question, or any other text you write on a card takes up to 4,000 characters, without the blanks around it. The field grows with the text and then scrolls. From 3,200 on, the card shows how many are used. A longer text stays whole in its field, typed, pasted or dictated: the card says how many characters are too many, and the button of that form waits until the text fits. The answers marked on other cards can still be sent.
  - A dashboard from before this limit takes 500. The pane then keeps to 500 and says so. A longer note that was marked earlier holds **Send** back, and the bar names its card.
- **Refuse** on a card is for a question none of whose options fits. It has two choices, each with an optional text, and each leaves at once and alone: answers marked on other cards stay marked.
  - **I want other options** is a request for context whose wish is `options`, and every rule above applies to it. Its Board post is `[context] D3: other options (note)`, and its next-turn line says `The operator asks for other options on D3` and ends with `for other options, write new ones.` When both kinds wait, one line names both. **Ask for context** does not offer this wish.
  - **Discard the question** is a final answer that takes none of the options. The Decision moves to the **Answered** group as **Discarded**. The Lead gets the Board post `[answer] D3 discarded (note)`, one message in its chat, the next-turn line of the answers and the full text in `status`. **Undo** does not cover it, as with any sent answer. To reopen the subject, the Lead asks a new Decision.
- **Check if they still hold** asks the Lead whether open Decisions still hold today, because the work goes on while a question waits. It puts a checkbox on every open card and hides the other buttons except **More**. **Mark all** (**Mark those shown** under a filter) marks the cards shown, and the bar names the marked ones that a filter hides. **Ask for the check** sends one request for 1 to 50 Decisions. **Cancel** changes nothing. The answers, forms, notes and filters are as before when the selection ends.
  - Each Decision is recorded on its own and stays open and answerable. One that was answered, withdrawn or revised meanwhile is skipped, and the pane says which and why. One that is already being checked has no checkbox. A check and a request for context can both wait on one Decision.
  - The Lead gets one Board post, `[check] D1, D3: do they still hold?`, one message in its chat, and until it reads the post a line in its next-turn summary: `- The operator asks whether D1, D3 still hold: check each with a read-only subagent, then record the result in check with ask or withdraw.` The post and the message name at most ten ids and count the rest. The summary names fewer when all its lines would not fit in 800 characters.
  - The Lead records the result as one sentence of at most 200 characters in `check`: `ask` with only `id` and `check` when the Decision still holds, `ask` with the corrected fields too when it changed, `withdraw` with `check` in place of `reason` when it no longer holds. The answer of the call has `check`: `holds`, `changed` or `withdrawn`. `check` is refused (`conflict`) when no check waits on that Decision, so no result is recorded twice or unasked, and in a call with only `subject` or `blocks`. In `status`, a Decision that waits has `"check": "waiting"`.
  - Still holds keeps the revision, its time, the marked answers and a request for context, and adds the post `[decision] D1 checked: still holds`. The card shows the last result with its date and sentence until the next revision that is not a classification. A revision or withdrawal without `check` ends a check that waits: the card of an open Decision then says **Updated after you asked for a check**.
  - If the dashboard does not confirm the request, the selection stays on with its marks locked, also after a reload, and **Try again** records nothing twice. **Cancel** then drops only the retry. If the request had arrived, the cards say so at the next refresh.
  - To return to beta.1, [restore the pre-upgrade database](#restore-a-pre-upgrade-backup). Beta.1 cannot read these cards.
- The status chip says **Your call** with the sum of the open Decisions of every active Swarm of the profile on screen. Its tooltip names each Swarm that waits, with its own number. A click opens the **Decisions** tab of that Swarm when only one waits, and the list of Swarms when several do: there each row has its own number.
- With two or more open Decisions the pane shows a search (number, title, summary and subject, without case or accents), a **Situation** (all, not chosen, chosen, updated, waiting for the Lead) and an **Order** (number, unblocks most, newest, recently updated, subject), and one button per subject in use when any card has one. They combine, and **Clear filters** takes every filter off and keeps the order.
  - A filter only hides cards. The counts of the tab, the status chip and the Swarm list do not change. **Select recommended shown** marks only the cards shown. **Send** sends every marked answer, and the bar first says how many of them are hidden and names them.
  - While the left mouse button is down on the list, no card changes its place and no new card comes in, so a click acts on the card you pressed. The list catches up with the click, or right after the release when there is no click, as after dragging the scrollbar. Two changes do not wait. A filter or an order that you change shows at once. A Decision that is no longer open leaves at once, and the cards below it move up. If one of them moves the pressed card away, the click does nothing.
  - The second click of a double click does nothing on another card than the first one, also when the first card left and the next one took its place. Click again after a moment to act on that card. Two separate clicks, the keyboard and a double click on one card work as usual. The second click on **Ask for context** and on **This is a question: ask without closing** does nothing either, because the form they open may have another control in that place.
  - A card that leaves because you marked it hands the keyboard focus to the next card, and **Undo** brings it back.
  - A card whose **Choose** form was opened again on a marked answer is both chosen and not chosen until you decide.
  - Order and filters are kept per Swarm in this Desktop's plugin storage. They are not shared with other devices and never sent to the plugin.
- A Stall with an open Decision that waits for the operator and no more specific cause has the reason `awaiting_decision` and the next actor `operator`, and does not say **Needs you**. An unread hand-off, an unanswered question, an unconfirmed Run or a Member that was not dispatched keeps its own reason. A Decision that waits for context or for a check is the Lead's turn: it does not count here, nor in the Decision counts of the pane, until the Lead revises it or records the result.

Discard closes the question without choosing an option. Neither a choice nor a discard replaces a Hermes approval.

## Operator CLI

The `hermes swarm-board` CLI exposes eight subcommands over the active profile:

- `list [--state {active,closed,abandoned,all}] [--json]` lists Swarms (default `--state all`).
- `show <id> [--json]` prints Overview, Plan, Member roster, Stall, and up to `10` recent Board posts in text, or up to `200` in `--json`.
- `tail <id> [--tail N] [--follow] [--interval S]` prints recent Board posts (`--tail` `0` to `100`, default `20`). With `--follow`, it polls every `--interval` positive seconds (default `1.5`) until Ctrl-C without advancing any Cursor.
- `history [<id>] [--limit N] [--json]` prints sanitized History events (`--limit` `1` to `200`, default `50`).
- `doctor [--json]` prints database and configuration health plus `Swarm skill (/swarm)` status (`installed (<active skill folder>)`, `missing` with install command, `unavailable (requires Hermes runtime)`, or `unavailable (lookup failed)`). Once the schema is current, `doctor` never changes Board data, settings, or `config.yaml`; listing skills may let Hermes refresh its own skill scan cache. `--json` returns the HTTP `/health` payload plus `db.path` and `legacy_compression` (`true` when `compression.in_place` is `false`, else `false`).
- `prune [--older-than <N>d] [--apply]` previews closed Swarms older than `<N>d` (`1d` to `36500d`). It deletes only when both `--older-than <N>d` and `--apply` are given.
- `close <id> [--yes] [--summary TEXT]` previews closing an active Swarm by default. With `--yes`, it closes the Swarm as actor `operator` with a system `[done]` post.
- `unfinished <id>` lists every Member whose declared worktree has no accepted delivery, a line each, in a Swarm of any state. It only reads.

When no database exists, `list --json` and unscoped `history --json` return empty JSON collections and exit `0`.
The text forms of `list`, `show`, `tail`, and `history`, plus `show --json` and `history <id> --json`, print `No Swarm Board database yet at <path>.` and exit `0`.
In the same state, `prune` appends `Nothing to prune.` and exits `0`, `doctor` reports `exists: no` and exits `0`, and `close` and `unfinished` exit `1`.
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
      "lead_session_id": "lead-demo",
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
      "lead_session_id": "lead-demo",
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
Swarm Board doctor (plugin 1.0.0-beta.3)
Database: $HERMES_HOME/plugin-data/swarm-board/swarm.db
  exists: yes
  journal_mode: wal
  user_version: 10
  foreign_keys: true
  Swarms: 1 active of 2
Unconfirmed Runs in active Swarms: 0
Config (read-only):
  delegation.independent_completions: false
    recommended: true (each Member's result reaches the Lead as it finishes; Swarm Board never changes this setting, so set it in your Hermes configuration)
  delegation.worktree_isolation: false
  plugins.entries.swarm-board.allow_gateway_injection: false
    a [blocked] post does not wake an idle Lead (docs/operations.md: Waking the Lead)
  division: lanes (default), in effect: off
    delegation.max_spawn_depth is 1: a producer needs 2 to start its checkers, a sub-coordinator 3.
    To allow it: hermes -p default config set delegation.max_spawn_depth 3. Then start a new session and a new Swarm.
  lane_size: 8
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
  "version": "1.0.0-beta.3",
  "db": {
    "path": "$HERMES_HOME/plugin-data/swarm-board/swarm.db",
    "exists": true,
    "journal_mode": "wal",
    "foreign_keys": true,
    "user_version": 10,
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

List every Member whose declared worktree has no accepted delivery, in a Swarm of any state (see [Unfinished work](#unfinished-work)). It changes nothing.

```bash
hermes swarm-board unfinished sw_402185988fe3
```

```text
Swarm sw_402185988fe3: Fix checkout validation
No Member has a declared worktree without an accepted delivery.
```

## When something fails

Start troubleshooting with `hermes swarm-board doctor`.

- When `Unconfirmed Runs in active Swarms` is greater than `0`, `doctor` prints the next step. For an unconfirmed Member (Run open but silent for 15 minutes, or 1.5 × `stall_minutes` if that is longer), or for an interrupted Member on the Lead’s restart list, from the Lead session, call `delegate_task(action="list")` once. Running or `waiting_to_resume`: wait. Hermes said that it can continue: check its work, then continue it. Not listed: unknown, an empty list closes nothing; check its work before you replace it. The Lead’s restart list omits everyone below an interrupted manager, even if an intermediate manager was not interrupted. Check saved work and continue the interrupted manager first, not its whole team. The pane distinguishes **Interrupted by a restart** from a silent Run marked **Stuck** (**Travado** in Portuguese) in **Members**, on its **Overview** tile and in the Colony. `GET /swarms/<id>` has the time of the mark as `silent_after_seconds` in the row of that Member in `overview.members`, and the pane shows that number. With an older engine it shows three times `stall_minutes`, the rule of that engine.
- When `journal_mode` is not `wal`, `doctor` prints `warning: the database is not in WAL mode`.
- When `Swarm skill (/swarm)` reports `missing`, install the regular skill with `hermes skills install bwotec/hermes-swarm/skills/swarm` (or re-enable `swarm` if it is installed and disabled, or use `/swarm-board:coordinator <goal>` on CLI, TUI, and Desktop). When it reports `unavailable (requires Hermes runtime)` or `unavailable (lookup failed)`, run `hermes swarm-board doctor` through the Hermes runtime and check `hermes skills list`.
- When `swarm.db` has a `user_version` higher than `10`, normal opens fail with `Unsupported swarm.db schema user_version=<n> (max supported 10)` without changing Swarm data. `doctor` and `/health` still read a newer file with no active Swarms, and a write command can apply `0600` permissions or the journal policy before refusing.
- When a Lead session is gone, preview the orphaned Swarm with `hermes swarm-board close <id>` and close it on the Board with `--yes`. The Desktop pane shows such a Swarm as **Lead ended** once it is stalled, no Run of a Member that is not retired is open, and Hermes has recorded the session's end.

### What the Lead does

Under the title of an open Swarm, on every tab, one line says whose turn it is:

- **Lead working** since the start of its turn.
- **The Lead waits for your answer** while a form of its chat is open: a question, or a request to approve a command. Only this one is loud. A click opens that chat. The list and the status chip say **Needs you**, and so does the Lead card of the Overview, in plain words without a badge.
- **Lead idle since** the end of its turn. A question that the Lead asks in plain chat is no form, so the pane shows it as idle.

In the list, the two quiet states stand where **Active** stood, while no Member runs.

- While the Lead works or waits, a Stall does not say **Needs you**.
- A form that expires leaves no mark. A form of a Member is not shown, because it belongs to the chat of that Member.
- When Hermes stops in the middle of a turn, the Lead is idle since the next start of Hermes. Until then the line has no time.
- The line is there from the first turn after the update. It is not there for a Swarm that is closed, or whose Lead ended.
- Hermes 1.0.0 does not report the end of a turn that failed early. There the Lead stays **working** until its next turn or the next start of Hermes.

### What needs an action

The pane says it in four places. All of them take the reason from the list of Swarms. Only the open Decisions differ: the Overview tab leaves them to their own tab, and after you send answers the open Swarm is ahead of the list until its next read.

- **The Overview tab** has a dot after its word, seen from every tab. Filled: **you** must act. Only a ring: the **Lead** must act. The pointer over the tab and a screen reader get the reason in words. Open Decisions add no dot, because their tab has its own count.
- **The pane's tab in the new layout of the Desktop** has the same dot on the ant, for the Swarm that is open, and here open Decisions count too. Over the list it speaks for every active Swarm. Classic has only the chip.
- **The status chip** has only its short label, for example **Needs you** or **Needs attention**. Its tooltip and its name for a screen reader say the reason and the Swarm. A click opens **Decisions** for a Decision and the **Overview** for the rest, also when that Swarm is already open. When Decisions wait in more than one Swarm, it opens the list.
- **The list** has **Needs action** beside **All**. It shows each Swarm once, under **Waiting for you** or **For the Lead**, with its reason as a link to the tab. The choice lasts until you reload the Desktop or change the profile.

| Reason | Who |
|---|---|
| the Lead waits for your answer in a form of its chat | you |
| open Decisions | you |
| the Lead waits for a message (**Needs you**) | you |
| a Member failed, until a new Run, a delivery, its retirement or the close | the Lead |
| a Member needs a next step (**Needs attention**), also one that a restart interrupted, after `stall_minutes` | the Lead |
| the work has stopped: a Stall that you did not acknowledge | the Lead |

A Member that its manager continues now is in none of these reasons: the step is not the Lead's. The Overview names the manager instead.

After a read that failed, the dots lose their colour and the words add since when they may be old. The header of a Swarm that you open again can give an earlier time, because it speaks of the content that the pane kept. No tab changes by itself, the pane does not open by itself and Hermes sends no notification of the system.

The dashboard API sends `failed_members` in each `/swarms` summary: how many Members stopped with a failure and without a delivery of that Run, except those that their manager continues. An older plugin does not send it. The pane then shows a failure only inside the Swarm.

### Lead ended

A stalled active Swarm whose Lead session Hermes recorded as ended, with no open Run of a Member that is not retired, is in the **Lead ended** state. Nobody will continue it, so the Desktop pane does not raise **Needs attention** or **Needs you** for it, whatever the Stall reason. The Overview shows a quiet **Lead ended** section in place of the Stall alert, and the Lead's row reads **Lead ended**. The section's **Copy close command** button copies `hermes -p <profile> swarm-board close <id>` for the profile the pane reads. That command only prints a preview. Check the ID, then add `--yes` to close the Swarm on the Board. Nothing closes a Swarm automatically.

The dashboard API reports this as `lead_ended` in each `/swarms` summary and in every `/swarms/<id>` answer, `unchanged` included, and the list token changes when it does. `lead_ended` is `true` only with positive evidence from Hermes, `false` for a Swarm that is closed, not stalled, has an open Run of a Member that is not retired or whose Lead session is open, and `null` when the lookup is not possible. The lookup is read-only and fail-open: a missing session, a missing or busy store, or a Hermes without the storage interface means `null`, and the Swarm keeps its Stall alert. A session that Hermes reopens reads as not ended again, and the alert comes back. With `compression.in_place: false`, a compression ends the Lead session the Board stored, so the Swarm reads as **Lead ended**. The CLI does not show this state, and its `--json` output, which has no session lookup, reports `false`, or `null` for a stalled Swarm.
- After `hermes plugins disable swarm-board`, run `hermes gateway restart` only when Hermes says a restart is needed because a running gateway refused or did not answer the reload, or because platform hooks remain wired up.

### Acknowledged Stall

A Stall you have already looked at can be acknowledged in the Desktop pane. The Overview's Stall alert has an **Acknowledge** button, offered only when the Stall does not say **Needs you**. Opening the Swarm or the pane acknowledges nothing. After the click, the alert becomes a quiet **Acknowledged · still stalled** line with **Undo**, and this Stall no longer counts towards **Needs attention** in the status chip, the Swarm list and the dots of [What needs an action](#what-needs-an-action). A Member that failed or needs attention, **Needs you**, and every other Swarm still raise it. **Undo** brings the alert and the chip back at once. The alert and the acknowledged line both offer **Copy close command**, the same preview command as the [Lead ended](#lead-ended) section.

An acknowledgement covers one Stall episode: the same last activity, newest Member Run, reason and evidence post. The dashboard API reports its key as `stall_episode`, a short opaque string, in each `/swarms` summary and in every `/swarms/<id>` answer, `unchanged` included, and the list token changes when it does. It is `null` when the Swarm is not stalled, and it does not change as idle time passes, when a Cursor moves, or on a write that leaves those four unchanged. A recovery followed by a later Stall, new activity, or a different cause gives a new key, so the alert and the chip come back.

The pane keeps the acknowledged key in the Desktop's plugin storage, like the viewer's read mark, per Swarm and per connection and profile the pane reads that Board from. The copied close command names that same profile. It stays on this Desktop across reloads, is not shared with other devices, and is never sent to the plugin. It does not change the Stall, the CLI, the Lead's summaries or anything stored on the Board, and it does not close the Swarm.

### What a poll of the pane carries

The pane asks `GET /swarms/<id>` again and again. It names what it already has, so the answer brings only what changed.

- `parts=<token>.<token>…` names the parts the pane holds; `parts=` names none. The answer has `parts`, the list of all parts of now in order: only the token of a part that was named, and the token with `key` and content of any other. A content is `value`, or `rows` with `at`, the place of each row in its list.
- The keys are `overview` (counts), `overview.members`, `members`, `member_groups`, `runs`, `plan`, `thread_times`, `task_counts` (only when a task has one), `verdicts` (each with `delivery`, the number of the newest `[done]` it counts for, or 0), and `pictures` when the Swarm had a picture and `work_pictures` is on. Lists come in parts of 16 rows. Retired Members have parts of their own, so ordinary work does not send them again.
- A token is made from the Swarm and the content exactly as it is sent. So a part also comes back when only time or a setting changed it, such as a Run that becomes unconfirmed, or that a restart of Hermes cut. A token is not a secret, and nothing can be read from it.
- With nothing new the answer has `unchanged: true` and the small fields that every answer has: `rev`, `stall`, `stall_episode`, `lead_ended` and `open_decisions`.
- A pane that is ahead of the store, after a backup was restored, gets the full answer. Its newest post or its revision is enough to tell. The pane then drops the posts that the store no longer has.
- With nothing written since the last poll, the backend does not read the store again. It keeps the last read of a list, of an open Swarm without its posts and of its Decisions, at most 8 in all, in memory only. The size, the times and the identity of `swarm.db` and `swarm.db-wal` tell that nothing was written. A read less than 0.1 seconds after a write (2.1 seconds where files have whole seconds only), or beside a writer, is not kept, so the next poll looks again. Opening a Swarm always reads, because its posts are not kept. What depends on the clock, on a setting, on the title or the end of a chat or on a restart of Hermes is computed for each answer.
- After a write the backend compares the rows of each Swarm of the answer, all of them, with those of its last read, and derives only a Swarm whose rows differ. So it does not matter which process wrote, whether the write raised the revision, or whether a backup was restored. SQLite does the comparison; its time grows with the size of the store. Of the four Swarms opened last it keeps the rows too, about 11 MB for a Swarm with 1,900 posts and 3,400 History entries, and then parses only the rows that changed.
- `round=<up to 8 letters or digits>.<number>` names one poll of one pane; anything else counts as no round. The pane sends the same text with the list and with the open Swarm that belong together, and the backend then compares the rows of that Swarm for the first of the two only. A write between them that raises no revision shows at the next poll. The pane sends it only to a backend that knows `parts`; the answer does not change.
- Without `parts` the answer is whole, as before, so an older pane works. `GET /health` says `detail_parts: true`, and without that the pane does not send `parts`. A dashboard that was running before the upgrade ignores `parts` and answers whole until you restart it.

### The event after a write

After a write that a pane can show, the plugin sends the event `plugin.swarm-board.changed` through Hermes. A pane on screen then polls at once: the open Swarm, the list and, with their tab in front, the Decisions.

While you follow the newest post on the **Board**, the pane also asks for `GET /swarms/<id>/messages?limit=10` at the event and shows a new post before the open Swarm answers. That page brings only posts: counts, Members and the read mark come with the open Swarm, a moment later. The pane does not ask for it while you read older posts, pause the feed, filter or search. A post then comes with the open Swarm, and so do more than 10 new posts, the first post of a new Member and the post that closes the Swarm.

The open Swarm goes before the list, so a new post does not wait for the list. The list goes first when the pane cannot trust what it shows: before its first read, after a failed one, when it comes on screen, and for a Swarm that the last list did not have as active.

- **No content.** The event reaches the Desktop clients of every profile, so its payload is empty: no name, ID, text or profile. For a pane of another profile it costs one poll with nothing new.
- **When.** After the lock of `swarm.db` is free, for each write that a pane can show, and at most once a second for the [last actions](#the-folder-last-actions). A read mark, a refused or repeated call and a write that changed nothing send none. So "the Lead read it" comes with the poll.
- **Joined.** The first event goes out at once. What is stored in the next 0.2 seconds becomes one more, so each sender sends at most five a second, and a process can have two: one for the tools and hooks, one for the routes of the pane. An event during a poll makes the pane read the open Swarm beside it, one such read at a time. If the poll is reading that Swarm just then, the event waits for it, 0.3 seconds at most. An answer that comes after a younger one is dropped. What the poll asked before the event is read once more after it.
- **Nobody waits for it.** Hermes can hold such a call for seconds when a client is slow, so a short-lived thread makes it. A failure changes nothing for the tool or hook that wrote.
- **Out of sight.** A pane that is closed, behind another tab or in a hidden window ignores it, and so does one with a Replay on screen.
- **Who sends none.** A process that does not run the gateway of your Desktop: a Lead in `hermes chat`, a cron job, `hermes swarm-board close` in a terminal, and every write with `plugins.isolation: host`. The next poll finds their writes: within 1.5 seconds with an active Swarm on screen, else within 10.

The poll does not depend on the event and its rhythm does not change. An event that got lost costs the wait for the next poll, as before.

### What a pane that nobody sees reads

Closed, behind another tab, on a collapsed side or in a hidden window, the pane polls only `GET /swarms?state=active`, every 10 seconds. It is enough for the status chip, the ant and the change to the Swarm of another chat.

- `state=active` leaves out the ended Swarms, and its token does not change when one of them does. The pane keeps a token for this list and one for the whole list.
- The whole list, `GET /swarms`, is read once in each moment in which a Swarm can have started and ended without the pane knowing it, or after which an ended one must be known: when the pane starts, when a Swarm leaves the active ones, when you see the pane again, when a chat without an active Swarm comes in focus while the pane is open, after a failed poll, and, with the pane on screen, after a gap longer than three periods, as when the computer slept. If that read fails, the next poll asks again. A list that did not change is answered with its token alone.
- The whole list is polled only while the list or an ended Swarm is on screen.
- What you started goes on to its end: a Send and the read after it, a jump, **Load older**, a search, the first read of a transcript.
- When you see the pane again it reads at once: the whole list, the open Swarm from the last post it has, and the Decisions if they moved. Until the answer it shows what it had, and after 2 seconds the line at the bottom says since when.
- With one active Swarm that gets a post each minute, a hidden pane makes 360 requests an hour, plus one for each of the moments above.

### What moves without end

Some parts of the pane move as long as something goes on: the ant of a Member that works, in the Team strip, in the **All** tile, on the chip of its running tasks, in **Members** and in the **Colony**; the dashes of a line that says who waits for whom, toward its arrowhead; and the ring beside a running task.

- One timer of 250 ms moves all ants and lines together, and it runs only while one of them is drawn. A line so short that it is an arrowhead alone stands still.
- A Member that stopped, delivered, waits, is Stuck or silent, was interrupted, failed or retired stands still.
- Everything stands still while you do not see the pane, with the reduced motion setting of your system, and in a Swarm that ended. At a past post of Replay the ants stand still too, and no line of a wait is drawn.
- A task has no state of its own: it has the state of its owner, or one worked out from [all of them](plan-shape.md#several-owners). So the chips of all tasks of a working Member move.

### Attachment folders

For `details_path`, `images[].path` and `picture.path`, give an absolute path. The file must resolve inside one of these folders:

- The project of the calling chat. A Member can have a different project from the Lead. An unknown project, `/`, your home, the Hermes home or any folder containing the Hermes home does not count as a project.
- The temporary folder of the Hermes process.
- A folder listed in `plugins.entries.swarm-board.settings.attachment_folders` (empty by default). Choose a narrow folder whose files you intend to share.

A symbolic link works only if its target qualifies, even when the link is a parent folder. Files with multiple hard links are refused. Hermes must allow both the given path and the resolved path. No setting overrides a block, a missing check or a failed check. If any file is refused, the call stores nothing, even on a revision. Use `details` for non-sensitive text, copy a safe file into the project or ask the operator to permit its folder.

### Pictures of the work

A Member or the Lead can attach one picture to a post: `swarm_post(text=..., picture={"path": "<absolute path>", "caption": "<text>"})`. **Overview** then shows the four newest pictures of the Swarm, oldest first, each with its time, its caption and a link to its post. Click one to enlarge it, or press **Compare** to see the two newest side by side and choose others. Click the heading to fold the section and again to open it: while it is folded no picture is read, and the pane remembers your choice on this computer for every Swarm. The section starts open. Folding it changes only the display; it does not disable attachments.

- The file is a PNG, JPEG or WebP image of at most 1 MiB, recognised by its content, checked by the rules of the images of a Decision. The [attachment rules](#attachment-folders) apply to the picture, including any links. A folder, a pipe, a device, or a link to one is refused. The caption is required, at most 120 characters, because it is also the alternative text.
- The file is copied when the post is stored, so a later change of the file changes nothing. A refused picture stores no post, and the answer says what to do.
- A Swarm keeps four pictures. The fifth removes the oldest, and closing or abandoning the Swarm removes all of them. The post and its caption stay, and the Board says that the image is no longer kept. Backups you made keep what they hold.
- **Private data.** A picture can show customer data, a name or a token. The tool tells the Member to crop it first, but nothing checks what a picture shows. It is stored in `swarm.db` and goes only to your pane, not to a model, a service, a log, History, `swarm_read` or the `swarm.json` export.
- `work_pictures: false` turns it off. An attached picture is then refused, and no picture or caption is shown. Pictures stored before stay in `swarm.db` until their Swarm ends, and are shown again if you turn the setting on. An open pane follows a change with its next poll: it reads the newest posts again and lets go of the older ones it had loaded, which **Load earlier** brings back. While the setting is off, `GET /swarms` says `work_pictures: false`, and its token is another one; that is how the pane knows. A picture that is open in the large view stays until you close it.

In `GET /swarms/<id>` a post with a picture has its caption as `picture`, and `pictures` lists the kept ones as `{seq, caption, at}`. A Swarm that never had a picture has neither key. `GET /swarms/<id>/pictures/<seq>` gives one picture: `seq`, `mime` and its bytes in base64 as `data`. The pane reads it only while the section is on screen. A picture that is not kept is a `404`. `hermes swarm-board show <id> --json` prints the same numbers, captions and times, and never a picture.

### The Graph by task

**Group by task**, beside **Colony** and **Mentions**, puts the Members who work together in one place, in both views. It uses the Groups of the tab **Members**. It is off by default, and the pane remembers your choice on this computer for every Swarm.

- **When you see it.** Only when at least two Groups have more than one Member. Without that, the Graph stands by Job and has no checkbox. When the second such Group appears, the checkbox appears, and if you set the mark before, the Graph changes to the view by task.
- **A Group at work** has its title and state, and the names of its Members. The Member who produces has the bold name. In the Colony the retired and those without room are behind `+N`. A long title is whole in the tooltip, over the cell with the focus and on the card.
- **A finished Group** folds into one cell, or into one name in **Mentions**, with the number of its Members. A Group that ends while you look folds 3 seconds later, or with the next answer when the engine is slow, because a Member can end and go on in the same Run a moment after; its words change at once. A click opens it. In **Mentions** its arrows are added up while it is folded, and it says how many Mentions its own Members exchanged, also in the list of the older ones. The four newest finished Groups each have a cell. The older ones share one, which opens to a list.
- **With a [Lane](#lanes-in-the-pane)** the Lead stands on top. Each Lane has a pale ground, with the sub-coordinator above its Groups; the other Groups follow below. In the Colony the cell of the sub-coordinator says how many Groups it leads and how they stand. A finished Group folds in its place and keeps its size, so nothing in the Lane moves, and it never joins the older ones.
- **The arrows of Mentions** have three inks: strong between Groups, thin and pale inside a Group, grey to and from the Lead.
- **Without the mark** the Graph is the one by Job.

### Retired Members in the Graph

**Hide retired**, above the map, takes the retired Members off it. The number beside it says how many have retired.

- **One choice.** It holds for **Colony** and **Mentions**, by Job and by task, live and in a Replay. The pane keeps it for each Swarm while it is open; new posts, new Members and retirements do not change it.
- **How it starts.** Ticked in an active Swarm where at least one Member besides the Lead has not retired. A Swarm that ended, or that has only its Lead left, starts without the tick, so that the map is not empty.
- **In the Colony** a cell whose Members have all retired is not there, and the other cells close up. `+N` and its list have only Members who are still there. A line below the map says how many are hidden, and **Show retired** brings them back. The numbers of tasks and Members still count everybody.
- **In a Replay** a Member is on the map from the post with which it joined to the one with which it retired. The author of the post on screen is always drawn. When a cell goes, a cell that comes with the same post takes its place, or else the last cell glides there; all others stay. A map that needs fewer rows gets shorter after some posts, not at once. With reduced motion nothing glides. By Job, a Replay with more than 18 Jobs at work at one moment keeps every cell in its place instead, so a cell that goes leaves a free place.

### What a Replay keeps

A Replay in **Graph** goes back to a past post and plays from there. It belongs to one Swarm.

- **Another tab, another Swarm or a hidden pane** pauses it. When you come back it waits at the same post, with the same speed, pacing, view (**Colony** or **Mentions**) and switches. The zoom of the Colony starts at **Fit**. Press **Play** to go on: the next post comes after 0.3 seconds at most, and the ones after it in the chosen speed and pacing.
- **New posts join it**, also while it is paused: the total grows and the post on screen stays. Playback goes on to the newest post. A Replay that stopped at its end starts nothing by itself, and **Play** goes on with the new posts. Without new posts **Play** starts again from the first one.
- **The Colony shows only the cells of that moment.** The cell of a Job or of a Group comes with its first Member, lights up once, and goes away when you go back. It has its final place and size from the start, so no other cell moves. A cell whose Members have all retired stays, and by task no Group folds. With [**Hide retired**](#retired-members-in-the-graph) a cell goes with its last Member instead, and the last cell can take its place.
- **Nobody on the map moves for a new Member.** In **Mentions** it takes the next free place: at the end of the rows, or in a row below the ring. In the **Colony** a new Job gets a free cell when its first Member joins, in the map or in a row below it. By task, a Group that is new since the Replay began comes below all others, and a new Member of an older Group counts in the state of its cell and is on the card of that cell, but has no ant of its own; in **Mentions** it stands on a ground of its own at the end. With **Hide retired** a new Group takes the next place of the map, and its Members have their ants. **Follow** and a new Replay lay the map out for everybody.
- **A Lane keeps its places in a Replay**, in **Colony** and in **Mentions**, with **Hide retired** too. It has them from the start, also for its Members who join at a later post, and at its last post they are those that the live map had when the Replay began. A Member who is enlisted for one of its Groups while the Replay is open moves nothing: it counts in the state of the cell and is on its card, but has no ant of its own, and in **Mentions** it stands on a ground of its own at the end. A new Lane, and what comes after it, stands below all others. Two things move a Lane, only with **Hide retired** and only at their own post: when somebody retires, one Member is enough, the places close up and what stands below can move up; and when a Group in no Lane gets higher for a new Member, a new Lane below it moves down. A Replay that stands at a post moves nothing.
- **Follow** ends it and shows the present.
- **With a screen reader** a press on **Previous post** or **Next post** says the position, the number of the post and its author, such as `4 of 12 · Post #4 by @coder-1`, and **To the start** says only `0 of 12`. Playback says no single post, only the same words when you pause it or at its end. A card that opens in the Colony says its title and its count each time, live too.
- The pane keeps this in memory only, for the eight active Swarms that you left last. A closed pane, a restart of the app, another profile or connection, a closed Swarm that you open again, and a Board that lost posts all start with the present.

### Number of posts

In `GET /swarms/<id>` each row of `members` has `post_count`, the number of posts that this Member wrote on the Board since the Swarm started, not only those in `messages`. Briefs and system entries do not count, and a Member that never posted has `0`. An answer with `unchanged: true` has no `members`, so a reader keeps the numbers it has: every new post changes `rev`. `hermes swarm-board show <id> --json` prints the same rows. The pane puts the retired Members of the tab Members in that order, most posts first, also in a Swarm that ended. Equal numbers keep the order of the roster. An engine that sends no number leaves the whole group in the order of the roster.

### Requests for advice

In `GET /swarms/<id>` the row of a Member that asked for [advice](#advice-for-a-worker) has `advice`: `calls`, `failed`, `unfinished`, `last_at` (when the last call went out, in Unix seconds) and `models`, the models whose answer was given out, newest first. It counts every `advice` entry of this Member in the History of the Swarm. A Member that never asked has no such field. A call and its end do not change `rev`, so an answer with `unchanged: true` can hide them from a reader that does not send `parts`; one that does gets the changed rows. `hermes swarm-board show <id> --json` prints the same rows.

### Decision routes

The dashboard API serves the Decisions of a Swarm under `/api/plugins/swarm-board`. Like every route there, these need Hermes' dashboard login and use the profile Hermes selected for the request. None of them creates a missing `swarm.db`.

| Route | Answer |
|---|---|
| `GET /swarms/<id>/decisions` | `swarm_id`, `rev`, `lead_session_id`, `state`, `note_max_chars` and every Decision in the order it was asked. With `?rev=<n>` equal to the current Swarm revision, only `swarm_id`, `rev` and `unchanged: true`. With `token=<token>` the answer has a `token` too, and while that token still fits, a newer revision also gives only those three fields. It stops fitting when a Decision, its `lead_read`, the Lead session or the state of the Swarm changes. `token=` asks for the first one. |
| `GET /swarms/<id>/decisions/<n>/details` | `n`, `rev` and `markdown`, which is `null` when the Decision has no details. The list never carries this text, only `has_details`. |
| `GET /swarms/<id>/decisions/<n>/images/<k>` | One stored image of that Decision: `n`, `rev`, `k`, `mime` and its bytes in base64 as `data`. |
| `POST /swarms/<id>/decisions/answers` | Records one Send, of answers, of one discard, of one request for context or of one request for a check, and returns `batch`, `answer_seq`, `replayed` and one `{n, result}` per item. |

- A Decision with images has `images` in the list, one `{k, caption}` per image, numbered from 1. A Decision without images has no such key. The pane reads the bytes only when you open **More**. No route takes or returns a file path, and an image that is not stored for that Decision is a `404`.
- A Decision with a subject has `subject` in the list. Others have no such key. `blocks` is one text with one item per line.
- An open Decision that the operator asked context for has `context` in the list: `{rev, seq, asked_at, wants, note, lead_read}`, where `seq` is the Board post of the request. The Decision waits for the Lead while `context.rev` equals its own `rev`. After a revision `wants` is empty and `note` is `null`. Other Decisions have no such key.
- `lead_read` on a Decision is `true` once the Lead's Cursor has reached the post that carries the answer. Reading that post by number above a gap does not count here.
- A Decision that the operator asked to check has `check` in the list: `{rev, seq, asked_at, result, note, checked_at, lead_read}`, where `seq` is the Board post of the request. It waits for the Lead while `result` is `null` and `check.rev` equals its own `rev`. `result` is `holds`, `changed` or `withdrawn`, and `note` is the sentence of the Lead (`null` for `withdrawn`, whose sentence is `withdraw_reason`). A withdrawn Decision has `check` only with the result `withdrawn`. Other Decisions have no such key.
- `open_decisions` counts the open Decisions of a Swarm that wait for the operator, so not one whose current revision waits for the Lead, for its context or its check. It is in each `/swarms` summary and in every `/swarms/<id>` answer, `unchanged` included.
- The body of a Send is `{"batch": "<key>", "items": [{"n": 3, "rev": 1, "choice": "A", "note": "optional"}]}`, with 1 to 50 items. `choice` is an option key or `other`, which needs a `note`. A `note`, here and in the two forms below, has at most `note_max_chars` characters (4,000) without the blanks around it. A build that does not name that field takes 500.
- A discard is a Send with exactly one item, `{"n": 3, "rev": 1, "choice": "discard", "note": "optional"}`. It is an answer in every other way: its `result` is `answered`, and the list shows it under `answer` with the `choice` `discard` and `followed_recommendation` `false`. With another item in the same Send, the answer is `400` and nothing is stored. A build that does not know discards answers `400` too.
- A request for context is a Send with exactly one item, `{"n": 3, "rev": 1, "choice": "context", "wants": ["question", "explain", "today", "compare", "video", "options"], "note": "optional"}`, with at least one of the six `wants` or a `note`. `question` needs a `note`. It answers nothing: `answer_seq` is `null` and the `result` is `requested`, or one of the other results below when nothing was recorded. Sending the same `batch` again records nothing twice, also after a newer request replaced it. A build that does not know requests, or not this wish, answers `400` and stores nothing.
- A request for a check is a Send of 1 to 50 items that all are `{"n": 3, "rev": 1, "choice": "check"}`, with no other key. `answer_seq` is `null`, and each `result` is `requested`, `already_requested` (that revision is already being checked) or one of the other results below. Sending the same `batch` again records nothing twice, also after the Lead recorded the result. A build that does not know checks answers `400` and stores nothing.
- A `result` is `answered`, `already_answered`, `withdrawn`, `changed` (the Lead revised the Decision after the `rev` in the item) or `not_found`. Only `answered` items are stored, and the others do not hold them back. `answer_seq` is the number of the Board post, or `null` when the Send stored nothing.
- To retry after a lost response, send the same `batch` again. If it stored an answer, the retry reports those items as `answered` with `replayed: true` and writes nothing, even after the Swarm closed. Items it skipped report their current state. A Send that stored nothing leaves no trace, so its retry counts as a first attempt.
- Errors: `400` for a malformed body, an unknown key or a choice the Decision does not offer, `404` for an unknown Swarm, `409` for a Swarm that is not active, `503` when the store is unavailable. After a `400`, `404` or `409`, nothing was written. Every other write method and path is `405`.

**The answer route needs a dashboard restart after an upgrade.** Hermes imports `dashboard/plugin_api.py` once, so a dashboard that was already running with a build without this route answers `405` to a Send and stores nothing, while the `GET` routes already work. Restart the Hermes dashboard. From Hermes `1.0.3`, an install or update that reaches the running dashboard loads the new route by itself. If a Send still answers `405`, restart it.

## Upgrade

Before upgrading, check the profile with `hermes config path` and the database path with the **old** `hermes swarm-board doctor`. If this is the right profile, it has never stored a Swarm and doctor reports `exists: no`, there is nothing to back up. Skip the backup for that profile. If you expected a database, stop and check the profile and path before installing anything.

Confirm that no Swarm is active with `hermes swarm-board list --state active` before upgrading.
Create a consistent online backup of `swarm.db` with Python's `sqlite3` module.
Set `HERMES_HOME` to the home of the profile you upgrade first; the command stops when it is unset or when that profile has no `swarm.db`, so it never backs up an empty database.
It opens `swarm.db` read-only and writes a new `swarm.db.bak-<UTC time>` file with mode `0600` on every run, refusing a name that already exists.
It then checks the copy with `PRAGMA integrity_check`, its schema version and its core tables (`swarms`, `members`, `member_runs`, `messages`, `cursors`, `audit_events`), and deletes a copy that fails.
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

This example is for a beta.1 source. Use the actual version reported for your backup.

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

Restart Hermes and the dashboard or its hosting gateway. Reads may work before the Decision answer route is loaded.
Reinstalling never modifies `swarm.db` by itself.
This build writes schema version `10` and runs a one-way migration from schema `1`, `2`, `3`, `4`, `5`, `6`, `7`, `8` or `9` on the first open, including reads.
Restart Hermes after upgrading from a schema `1`, `2`, `3`, `4`, `5`, `6`, `7`, `8` or `9` build, because an older running build refuses the migrated file with `Unsupported swarm.db schema user_version=10 (max supported 9)` (or `max supported 8`, `7`, `6`, `5`, `4`, `3`, `2` or `1` on an earlier build).
On a newer file, normal opens fail with `Unsupported swarm.db schema user_version=<n> (max supported 10)`.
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

### Remove the plugin

Save any settings you want to reuse. Turn off the Desktop switch and disable the plugin as above. Instead of re-enabling it, run `hermes plugins remove swarm-board` to remove its files. If you installed the separate `/swarm` skill, run `hermes skills uninstall swarm` and confirm.

Removal is not a rollback. It leaves `$HERMES_HOME/plugin-data/swarm-board/` and the backups there in place. Treat those files as private.

### Restore a pre-upgrade backup

Rolling back to an older schema `1`, `2`, `3`, `4`, `5`, `6`, `7`, `8` or `9` build requires restoring the pre-upgrade backup made before schema `10` opened `swarm.db`.
Without that backup, the older build refuses the migrated file with `Unsupported swarm.db schema user_version=10 (max supported 9)` (or `max supported 8`, `7`, `6`, `5`, `4`, `3`, `2` or `1` on an earlier build).
The backup holds only what `swarm.db` held when it was made: every Swarm, post and Run written after it is lost when the backup replaces the file.

1. Stop every Hermes process for this profile. Even a read by the newer build can migrate the restored file again.
2. Keep chat, Desktop, the dashboard and the gateway stopped. Run only the installer CLI to put the older plugin back; do not run Swarm commands until step 6. For a Git-pinned install, use `hermes plugins install bwotec/hermes-swarm --force --ref <40-char-sha> --enable` with the earlier release commit.
3. Copy the current `swarm.db` aside. Run the [backup command](#upgrade) again. It creates a new file without overwriting the pre-upgrade backup. Only a schema `10` or newer build can read this new copy.
4. Remove `swarm.db-wal` and `swarm.db-shm` if present so SQLite cannot replay newer WAL frames onto the restored file.
5. Replace `swarm.db` with the **pre-upgrade** backup, not the copy from step 3. Keep the file mode at `0600`.
6. Start Hermes. Run `hermes plugins list --plain --no-bundled | grep swarm-board` to check the earlier version and `hermes swarm-board list` to check the restored Swarm IDs.
