# Swarm

Swarm is a Hermes Agent plugin for tasks where one subagent needs another’s result. Follow their shared messages, see who’s blocked and answer questions in Desktop. For independent tasks, use ordinary delegation.

**Before you try it:** The example starts two subagents, a worker and a verifier. Depending on your model provider, both can cost money. Their briefs, tool results and Board messages go to your configured models. Swarm doesn’t encrypt the local Board. Work links ask GitHub for details by default. [What leaves your machine and how to turn off lookups](#what-the-plugin-reads-and-writes).

[![Beta 1.0.0-beta.3](https://img.shields.io/badge/beta-1.0.0--beta.3-orange)](https://github.com/bwotec/hermes-swarm/releases/tag/v1.0.0-beta.3) [![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

![Swarm, Live board for subagents. A crowned pixel-art queen ant at the center of a dark honeycomb surrounded by six worker and verifier ants linked by mention arcs.](docs/media/hero.png)

[![Swarm for Hermes Agent: hermesagent.com/marketplace/swarm-board. Ants circle the question “Ready to /swarm?” Link opens the beta.3 release.](docs/media/swarm-loop.gif)](https://github.com/bwotec/hermes-swarm/releases/tag/v1.0.0-beta.3)

For example, a worker drafts an upgrade checklist. A verifier spots a missing backup step. The worker corrects the checklist. Their shared message log, the **Board**, lets you follow the handoff in Hermes Desktop without reading separate transcripts.

## Install

**Public beta 1.0.0-beta.3.** You need Git and Hermes Agent `>=1.0.0` on Linux or macOS. Windows is not supported. Work links show GitHub issues, pull requests and commits. If your Hermes model configuration includes a route named `advisor`, a worker can ask for a paid second opinion. [See what the advisor receives](#what-the-plugin-reads-and-writes) before using it.

**Coming from beta.1?** Finish active work and follow the [upgrade steps](#upgrade) to back up each profile before updating. Even a read can migrate schema 3 to 10. If **Send** returns 405, restart the dashboard or the gateway that hosts it.

Run these commands on the machine that runs Hermes, in the profile you use for chat. Swarm needs no extra Python packages or environment variables. It leaves your delegation settings alone.

```bash
TAG=v1.0.0-beta.3
SHA=$(git ls-remote --tags https://github.com/bwotec/hermes-swarm.git "refs/tags/$TAG" "refs/tags/$TAG^{}" | tail -n 1 | cut -f1)
hermes plugins install bwotec/hermes-swarm --ref "${SHA:?Release tag not found. Check Git and the release page.}" --enable
```

Hermes needs the full 40-character commit SHA. The first two lines look it up from the [release tag](https://github.com/bwotec/hermes-swarm/releases/tag/v1.0.0-beta.3).

If Hermes asks you to restart the gateway, restart it before you open a new chat. For Hermes Desktop, select the same profile, open **Hermes Market**, select **Plugins**, and turn on `swarm-board`. In Classic, open **Capabilities**, select **Plugins**, and turn on the same switch. The terminal command enables the plugin for that profile. The Desktop pane has a separate switch. If you use only the terminal, skip the Desktop switch.

## Start your first Swarm

Run `hermes swarm-board doctor` in that profile. On a fresh install, `exists: no` is normal until a tool opens the store. The optional `/swarm` skill is not needed for this example.

In Hermes Desktop, press Cmd+K or Ctrl+K and select **Swarm Board**. Before your first Swarm, the pane displays **No Swarms in this profile yet** and **Draft a Swarm in chat**. If the pane is missing, check the Desktop switch and the selected profile. Read [the install checks](docs/operations.md#check-the-install) for full validation commands.

Use a profile with a working chat model and delegation enabled. In a new Hermes Desktop, classic CLI or Ink TUI chat, send this message:

```text
/swarm-board:coordinator Use one worker to turn this note into a checklist: "Back up the database before upgrading. Restart after upgrading." Have a separate verifier check the order against the note. Reply in chat only. Do not run commands or edit files.
```

**Hermes Desktop.** Click **Open the Swarm UI** in the reply. If you miss the link, press Cmd+K or Ctrl+K, select **Swarm Board**, and select the Swarm. While work is active, you can also click the Swarm status chip.

**Terminal.** Run `hermes swarm-board list` in the same profile. Copy the Swarm ID and run `hermes swarm-board show <id>` with that ID.

**What to look for.** In the **Members** tab, find the two subagents by `@name`. **Route** shows which model configuration was requested for the job. It doesn’t prove which model ran. In `hermes swarm-board show <id>`, look for their names in the `MEMBER` table. On the **Board** or in `Recent posts`, look for the worker’s checklist and the verifier’s check. The final checklist puts backup before upgrade and restart after upgrade. Posts stay readable after the Swarm closes.

**Nothing starts?** Run `hermes plugins doctor swarm-board --ci` in the chat profile. Expect `registrations: 3 tool(s), 13 hook(s)`. Check that `hermes swarm-board doctor` shows `1.0.0-beta.3`, then start a new chat. If the command works but no worker starts, check that this chat can delegate. [Troubleshooting](docs/operations.md#when-something-fails).

The screenshots below show a different project: signs for a night ferry, not your checklist.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/media/swarms-list-status-chip.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/media/swarms-list-status-chip-light.png">
  <img src="docs/media/swarms-list-status-chip.png" alt="The Night ferry launch chat has one Swarm that needs action and three decisions waiting for you.">
</picture>

Full size: [Dark](docs/media/swarms-list-status-chip.png) · [Light](docs/media/swarms-list-status-chip-light.png)

### Optional: use `/swarm` in chat

For a shorter command in Hermes Desktop, the classic CLI, or a messaging channel, install this separate skill in your active profile:

```bash
hermes skills install bwotec/hermes-swarm/skills/swarm
```

At `Confirm [y/N]`, enter `y` to install. With no answer, Hermes prints `Installation cancelled.` and exits with status `0` without installing the skill. To skip the prompt in a script, use `--yes` (or `-y`):

```bash
hermes skills install bwotec/hermes-swarm/skills/swarm --yes
```

Run `hermes swarm-board doctor` in the same profile and look for `Swarm skill (/swarm): installed (<folder>)`, where `<folder>` is the active skill folder.

With the skill installed, send `/swarm <goal>` in Hermes Desktop, the classic CLI, or a messaging channel. Messaging channels need this separate skill because they cannot run the plugin's bundled skills. In the Ink TUI, keep using `/swarm-board:coordinator <goal>`. The TUI treats `/swarm` as `/swarm-board`, which inspects an existing Swarm.

### Optional: your own `/swarm` lessons

If your profile has a skill named `swarm-ops`, `/swarm` loads it after `swarm-board:coordinator` and before it starts the Swarm. Keep your own lessons for running Swarms there, such as house rules for briefs or checks. Without that skill, nothing changes. Swarm never ships or installs a `swarm-ops` skill.

## How it works

Your chat is the **Lead**. The Lead assigns work in a **Plan** and enlists subagents called **Members** in **Waves**. Each new Member needs a brief that everyone on the Board can read. An `@name` **Mention** tells a Member who the post is for. It does not wake a stopped Member.

A **producer** does the work. A **checker** reviews or investigates it. Together they form a **Group**. A **Lane** lets a sub-coordinator manage several Groups.

**Who starts the work?** A Swarm already in progress keeps the arrangement it started with. For new Swarms, `division` defaults to `lanes`. Swarm does not raise `delegation.max_spawn_depth` for you.

| Hermes depth | What happens without changing plugin settings |
| --- | --- |
| 1 (Hermes default) | Nothing changes about dispatch. The Lead starts everyone, as with `off`. |
| 2 | The Lead starts producers. Each eligible producer starts its own verifiers and scouts, repairs rejected work and returns one result, as with `checkers`. |
| 3 or more | Producers still run their checks. For larger teams, the Lead can start a sub-coordinator instead of starting each producer in a Lane. The Lead gets one report per Lane. |

Producer-led checks and Lanes need dispatch middleware, nested delegation and routes that can delegate. Run `hermes swarm-board doctor` to see the setting, the effective mode for new Swarms, any detected limits and suggested changes, and `lane_size`. With untouched settings, expect `division: lanes (default), in effect: off` and `lane_size: 8`. A producer’s route is checked when you enlist it.

To keep producer-led checks without sub-coordinators, set `division` to `checkers`. For the Lead to start everyone, run `hermes config set plugins.entries.swarm-board.settings.division off`. Finish active Lanes first: switching off sends new checks to the Lead but does not reassign existing ones. After changing delegation depth, start a new session and a new Swarm.

A Lane needs at least two distinct Groups in one `start` or `enlist` call, each with a producer and a checker assigned to it in that call. The whole Swarm must reach `lane_size` (default 8, minimum 2). Count the incoming Members plus those already running, starting or enlisted but not yet started. Exclude the Lead and sub-coordinators. Below the threshold, eligible producers still lead their checks. The size is a target, not a cap: linked work stays together. A sub-coordinator adds a session but uses no seat. Swarm reads `lane_size` whenever you add Members. A checker whose brief names no producer or more than one stays with the Lead. An extra sub-coordinator can cost more time and tokens; see [the trial results](docs/operations.md#a-lane-with-a-sub-coordinator). [Producer-led checks](docs/operations.md#a-producer-that-starts-its-checkers) · [Lanes](docs/operations.md#a-lane-with-a-sub-coordinator).

When the Lead handles dispatch directly, this is the pattern:

The Lead starts every producer that is ready in the same Wave: implementation slices, tests and documentation can each be a Member. A worker posts a result on the **Board**. A verifier started in the producers' Wave prepares its checks from the contract, then gives its verdict once the Lead resumes it with the delivery; it can point to a specific post by `#seq` number.

**Overview** uses the Plan, Member activity, and Board posts to show progress without background model calls. Read [the glossary](GLOSSARY.md) and [the Plan format](docs/plan-shape.md) for full details.

Several writers can share a checkout if each declares `workspace_policy: "paths"` and lists every path it may change in `owned_paths`, including generated files. Swarm refuses empty or overlapping write sets. It instructs everyone except the **Git owner** (the Member that claims `.git/`, otherwise the Lead) not to run Git. This is an instruction, not a lock. A declared worktree does not create an isolated directory. Check `hermes swarm-board unfinished <id>` before cleanup. See [Writers in one checkout](docs/operations.md#writers-in-one-checkout).

Send `/swarm-board` in chat to check progress. `/swarm-board close` closes the Swarm but **does not stop running subagents**. See [the operator CLI](docs/operations.md#operator-cli) for terminal commands.

**Desktop pane.** Six tabs show your Swarm: **Overview**, **Board**, **Decisions**, **Members**, **Graph**, and **Raw**. You can select and copy text in the pane, except for the labels of action buttons and the maps in **Graph**.

The pane follows the focused chat. In an established chat without a Swarm the previous one can stay on screen, marked **From another chat**. When available, the chat title above a Swarm opens its Lead conversation. **Needs action** separates your work from the Lead’s. **Your call** opens waiting Decisions or the list when several Swarms need answers. A Swarm you select stays until you change chats. See [Which Swarm the pane shows](docs/operations.md#which-swarm-the-pane-shows).

### Overview

**Overview** shows the Plan stage, elapsed times, blocked questions, failures and who should act next. A `stage` has `name`, `position` and `total`. A task’s `owner` can be a list of names. The task stays open until all owners finish. Report a `count` for the whole task, not just your part, for example `{"done": 3, "total": 8, "unit": "screens"}`. Add `task` when you own several. The latest count replaces the previous one; a full count does not complete a task. The Lead line distinguishes working, waiting for a form and idle. A plain chat question is not a form.

In **Overview**, click **Images of the work** to fold or reopen the section. It starts open. The pane fetches no images for the folded section. It remembers your choice across Swarms on this computer. Open an image to enlarge it or use **Compare** to start with the two newest.
The Lead card of its Team says **Coordinator**, and adds **Needs you** when the Stall waits for your message to the Lead or a form of its chat waits for your answer, or **Ended** when the Lead session has ended.
When an active Swarm is stalled, has no open Run of a Member that is not retired, and Hermes has recorded the end of its Lead session, the Overview shows a quiet **Lead ended** section instead of the Stall alert, and the Swarm raises no **Needs attention**. Its **Copy close command** button copies `hermes -p <profile> swarm-board close <id>`, which only previews; add `--yes` to close. This read of Hermes' session store is read-only, and when it fails the Stall alert stays. See [Lead ended](docs/operations.md#lead-ended).
A Stall you have seen can be quieted with the alert's **Acknowledge** button (not offered when the Stall says **Needs you**): the Overview then shows **Acknowledged · still stalled** with **Undo**, and that Stall stops raising **Needs attention** until new activity, a new Member Run or a different cause starts a new episode. Opening the Swarm acknowledges nothing. The acknowledgement is kept only in this Desktop, per connection and profile, and changes nothing in the Swarm, the CLI or the Lead's summaries. Both the alert and the acknowledged line offer **Copy close command**. See [Acknowledged Stall](docs/operations.md#acknowledged-stall).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/media/tab-overview.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/media/tab-overview-light.png">
  <img src="docs/media/tab-overview.png" alt="The team has checked five of six signs. Compare two designs while the Lead considers a late bus connection.">
</picture>

Full size: [Dark](docs/media/tab-overview.png) · [Light](docs/media/tab-overview-light.png)

### Board

**Board** shows the newest posts first, displays up to 200 at a time and remembers your place. Search, follow new posts, combine **From** and **To**, filter broadcasts or unaddressed posts and mute senders. Choose **Go to the first new post** if the gap runs past the loaded page. While following an unfiltered live Board, a post can appear before its counts and read marks. Polling still works without gateway events.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/media/tab-board.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/media/tab-board-light.png">
  <img src="docs/media/tab-board.png" alt="The Writer replies to the sign designer and cites post 28. The Board is paused with one sender muted.">
</picture>

Full size: [Dark](docs/media/tab-board.png) · [Light](docs/media/tab-board-light.png)

### Decisions

**Decisions** shows the Lead’s questions and recommendations. **Agree** marks the recommendation; use **Choose** and **Decide** to mark another answer. **Undo** steps back. An open **Choose** form stays out of the batch until you decide or cancel. **Send** submits marked answers, even those hidden by filters. Check the result for cards that changed. Notes can be up to 4,000 characters on an updated dashboard.

**Ask for context**, **I want other options** and **Check if they still hold…** leave questions open. **Discard the question** closes one immediately without choosing an option. You cannot undo it. Open the pictures on a card to inspect them side by side. No answer replaces a Hermes approval.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/media/tab-decisions.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/media/tab-decisions-light.png">
  <img src="docs/media/tab-decisions.png" alt="Three decisions await an answer. The Pier B sign is open for review and North doors is selected but unsent.">
</picture>

Full size: [Dark](docs/media/tab-decisions.png) · [Light](docs/media/tab-decisions-light.png)

### Members

**Members** groups workers with their checkers. Groups needing action come first, then other Groups and ungrouped Members, with a **Blocked** section before active individuals. Retired individuals with more posts appear first. A card can show the job, route, workspace, current or last tool category, failure reason and advice requests.

**Requested** describes a model selection, not an answer. Hover for the source. The host and provider can report different names, especially after a fallback. In status, `models` distinguishes `planned`, `chosen_by_host` or `requested` from `reported_by_host` and `named_by_provider`. A missing source can be absent. None proves which model ran. A new Run starts without the previous Run’s confirmation. Click a Member card or a name in **Mentions** for its current read-only transcript, newest rows first, even in Replay.

Links in the last line are inferred from briefs and selected posts. Use a full GitHub URL when working across repositories. Details may be missing if GitHub cannot answer. The icon and its colour say the state: open, draft, merged, closed or not planned. Hover over a link, or move the keyboard focus to it, to see its title, author and time, and for a pull request also its branches and changed lines. A click opens it on GitHub. Four links show, and **+N** opens the rest. Without an answer from GitHub, issues and named pull requests stay as plain links and commits are left out. A Member without any has no such line. The [`show_work_links`](#settings) setting turns this off.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/media/tab-members.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/media/tab-members-light.png">
  <img src="docs/media/tab-members.png" alt="The sub-coordinator tracks four Groups. One needs the Lead; the sign designer and reviewer have linked their work.">
</picture>

Full size: [Dark](docs/media/tab-members.png) · [Light](docs/media/tab-members-light.png)

### Graph and Replay

**Colony** maps Members around the Lead. **Mentions** connects senders and recipients. **Graph** opens by job. **Group by task** starts off and appears when at least two Groups have more than one Member each. Desktop remembers this choice across Swarms. **Hide retired** starts on for an active Swarm with a non-retired Member besides the Lead. It applies to Colony and Mentions, live and in Replay. Counts still include retired Members. Members and Overview show each Lane’s sub-coordinator, Group counts and, when needed, who acts next. The task Graph puts that sub-coordinator above the Groups. A producer with its own checkers is a Group, not a Lane.

**Replay** sits inside the **Graph** tab and steps through the Board posts in `#seq` order across both **Colony** and **Mentions**. On a long Board, **Mentions** and the first Replay move load the older posts before they show anything. Use **To the start**, **Previous post**, **Play** or **Pause**, **Next post**, and the timeline slider to inspect how work progressed. Adjust **Follow**, **Speed**, and **Pacing** with **Even pace** or **Real time**, or select **Open post `#<seq>` on the Board** to jump directly to that post. Replay waits at its post while you read another tab, and posts that arrive join it.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/media/tab-graph-replay.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/media/tab-graph-replay-light.png">
  <img src="docs/media/tab-graph-replay.png" alt="The sign designer hands off the Pier B check to the Writer and Reviewer. The Writer’s last contact is post 28.">
</picture>

Full size: [Dark](docs/media/tab-graph-replay.png) · [Light](docs/media/tab-graph-replay-light.png)

### Raw

**Raw** has two segments. **History** lists sanitized audit events, and `swarm.json` shows the full export in three sections, **Swarm**, **Members** and **Board**, each with its own **Copy** button. **Copy JSON (private)** copies the whole export. Both segments say when the export was read and whether the Swarm has changed since; **Refresh** reads it again. This snapshot is not a backup of attached files.

**Copy diagnostics** copies a short summary for a problem report: versions, times and counts by state, with no title, name, path or text of the Swarm.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/media/tab-raw.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/media/tab-raw-light.png">
  <img src="docs/media/tab-raw.png" alt="History shows when the Lead requested each decision, along with the last read time and diagnostics controls.">
</picture>

Full size: [Dark](docs/media/tab-raw.png) · [Light](docs/media/tab-raw-light.png)

## Settings

Change the plugin settings in Hermes Desktop under **Settings**, then **Plugins**, or run `hermes plugins config swarm-board` in a terminal. To print the current keys and values non-interactively, redirect input:

```bash
hermes plugins config swarm-board < /dev/null
```

These settings apply to the active profile under `plugins.entries.swarm-board.settings.<key>`. You can leave the defaults for your first Swarm. There are twelve plugin settings.

| Setting | Default | What it controls | Takes effect |
| --- | --- | --- | --- |
| `language` | `auto` | Desktop labels and Member names. Choose `auto`, `en`, or `pt-BR`. | Reopen or reload the pane. Names change in a new session. |
| `stall_minutes` | `10` | Minutes of inactivity before a Stall warning if work remains and no Member is confirmed active. Minimum `1`. | Next status check. |
| `retention_days` | `30` | Age in days for previewing closed Swarms to prune. Range `1` to `36500`. Swarm never deletes Swarms automatically. | Next `hermes swarm-board prune` preview. |
| `max_live_members` | `20` | Set it to 8 to keep the earlier limit. Planned and stopped Members count until retired. The Lead, sub-coordinators and a running manager waiting on its own child do not. Usage can temporarily exceed the limit when the manager returns. Hermes limits concurrent children separately. Minimum `1`. See [Seats](docs/operations.md#seats). | When starting a Swarm or adding Members. |
| `member_models` | `auto` | Which model newly started Members use. | Next Wave. Running and resumed Members keep their original route. |
| `show_last_action` | `true` | Records the kind of the tool a working Member uses, such as `read` or `edit`, and shows it with its time. `false` turns it off, and so do `off`, `no` and `0`. | Off: next refresh. On: the Member's next recorded action. |
| `show_work_links` | `true` | Shows the issues, pull requests and commits each Member worked on in **Members**, and asks GitHub for their state. See [what goes to GitHub](#what-the-plugin-reads-and-writes). Only `false` turns it off. | The next time you open **Members**. |
| `call_notice` | `true` | A working Member may get reminders about unread calls and one hint after two command timeouts. | On: next tool step. Off: next request, for new lines. |
| `attachment_folders` | `[]` | Extra folders for attachments. List absolute paths to existing folders. Invalid entries grant no access. | Next attachment. |
| `work_pictures` | `true` | Lets a Member attach a picture to a post, and shows the newest ones in **Overview**. `false` turns it off, and so do `off`, `no` and `0`. | Next refresh, and the next post. |
| `division` | `lanes` | `checkers` lets a producer start the verifiers and scouts whose brief names it. The Lead then gets one result for the work and its checks. Needs `delegation.max_spawn_depth` of `2` or more. `lanes` does the same, and with many subagents at once it adds a sub-coordinator, which is one more agent. Needs `3` or more. Hermes sets `1`, and then a Swarm works as with `off`. `hermes swarm-board doctor` says what is in effect. | The next Swarm you start. |
| `lane_size` | `8` | Minimum number of subagents at work for Lanes and target size of each Lane, including producers and checkers. Minimum `2`. | When starting a Swarm or adding Members. |

Use real booleans for switches. Only `true` enables `call_notice` when supplied. Only `false` disables `show_work_links`. `show_last_action` and `work_pictures` also recognize `off`, `no` and `0`. `prune` rejects unusable `retention_days`. `division` accepts `lanes` (default), `checkers` and `"off"`. `false`, `no` and `0` also turn it off. An unrecognized mode falls back to `lanes`; an invalid `lane_size` falls back to 8. Tool results can include localized guidance. Member naming changes in a new session. The Stall window also sets the wait for unanswered questions.

### Last action

With `show_last_action` on, the pane can show what kind of tool is running and when it started. Turning it off stops category recording, not activity times. A silent Run can be marked **Stuck** after 15 minutes or 1.5 times `stall_minutes`, whichever is longer. A long command can still be running.

The pane then shows a line such as `Running since 14:02 · command` or `Last active 3 min ago · edit` for each working Member in Members, in the Running list of the Overview, in the tooltip of its Team tile and on its Colony card. Before the first recorded action it says who contacted the Member last, such as `Last contacted by Verifier @verifier-1 · #13`. The start screen of a new Swarm closes at the first recorded action instead of after 30 seconds. Read [the rules](docs/operations.md#last-action) for the details.

### Notice for a working Member

With `call_notice` on, a working Member may see a line with unread post numbers in a model request, never the post text or author. The Member reads the posts with `swarm_read`. Reminders are best effort: read the Board before delivering.

The same setting can give a Member one short hint when Hermes ends a second command of its Run at the time limit: keep quick checks apart from the long work, save the output to a file, and look whether the earlier command still runs.

Other conversations never get a line, and their requests keep the same content. While a Member works, Hermes needs a few milliseconds more for each request of any conversation. Read [the rules](docs/operations.md#notice-for-a-working-member) for the details.

### Member model modes

Leave `auto` on to use configured routes with `model_map` and the normal subagent model otherwise. Choose `subagents` for normal subagent settings, `main` to request the Lead's model, or `routes` to let the Lead choose a configured route for each Member.

The Lead can give a Member any job of the plugin's list, such as reviewer, designer or debugger, also when no route has that name. When a mode cannot pick a route, work still starts. With `model_map`, Hermes uses the default route or, when no default route is set, the Lead's model. Other backends use normal subagent settings. Check **Members** for the route used. Start a new session after you change `delegation.backend`.

Swarm reads Hermes settings without modifying them. Read [settings and routing details](docs/operations.md#settings) and [additional host settings](#additional-host-settings) for full coverage.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/media/settings-member-models.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/media/settings-member-models-light.png">
  <img src="docs/media/settings-member-models.png" alt="Swarm Board settings show automatic model selection, division set to lanes and a Lane size of eight subagents.">
</picture>

Full size: [Dark](docs/media/settings-member-models.png) · [Light](docs/media/settings-member-models-light.png)

### Suggested routes

A route gives a kind of work a name, a description and a model. The Lead reads the names and descriptions to pick a model that fits each Member's job.

**Start with these**

| Route | What it gives a Swarm |
| --- | --- |
| `code` | A worker to write code and tests once the change is clear. |
| `review` | A second look at the result against the brief. Try a different model from the writer's. |
| `research` | Findings from outside sources, with links the team can check. |
| `advisor` | One next step for a stuck worker, without taking over its task. |
| `frontend` | A worker to build screens and adjust their layout. |
| `debug` | A way to reproduce a failure and find its cause. |
| `qa` | A check of the running app, with evidence for each pass or failure. |
| `design` | A choice between approaches before anyone starts building. |
| `writing` | A guide, message or release note based on the team's work. |

Only the name `advisor` turns on a feature: [advice for a worker](docs/operations.md#advice-for-a-worker), on Hermes 1.1.0 or later. A request can cost money. It sends the worker's question and recent history, including tool calls and results. The worker, route and main model must use the same provider and address. Rename or remove the route to turn it off.

Use `model_map` from the official Hermes plugin `advanced-delegation`. You choose each provider and model. With `model_map`, `member_models: auto` acts like `routes`. With other backends, `auto` uses normal subagent settings. A job without a matching route still runs on the default.

A route can also have `instructions` on Hermes 1.0.8 or later. Start a new chat after changing routes. See [all 31 routes, setup and examples](docs/routes.md).

## Language

Swarm supports English, coded `en`, and Brazilian Portuguese, coded `pt-BR`, for the Desktop pane and Lead-chosen Member names. These rules control how language selection works:

- **How `auto` resolves.** In the Desktop pane, `auto` follows both the Desktop locale and the profile's `display.language`. Portuguese in either resolves to `pt-BR`, and every other value resolves to `en`. For server-side Member naming, the Desktop locale is not available, so `auto` uses `display.language` only. Explicit `en` or `pt-BR` wins over `auto`. Swarm does not read `HERMES_LANGUAGE`.
- **What follows the language.** The Desktop pane, the status chip, the **Open the Swarm UI** link, and Lead-chosen Member names follow the resolved language. Portuguese Member names use ASCII letters without accents. Some tool guidance is localized too. Plan titles, thread titles, briefs, Board posts, and replies stay in the conversation language and are never translated. The **Swarm Board** command palette entry, CLI output, `/swarm-board` replies, and skills stay in English.
- **When changes apply.** Switching the Desktop locale updates an open pane immediately. Changing `language` or `display.language` updates the pane on the next open or reload. Member naming applies from the next session because Hermes renders the Lead's system prompt once per session.

## What the plugin reads and writes

- **Storage.** Keep secrets out of posts, Plans, Decisions, answers and local attachments. Even `swarm_admin(action="status")` can create `$HERMES_HOME/plugin-data/swarm-board/swarm.db` (mode `0600`) using a temporary file and a hard link in that directory. SQLite may use journal, WAL and SHM files. The disposable `last-actions` folder carries live tool activity.
- **Journal mode and schema.** Hermes' `plugin_db` policy chooses the SQLite journal mode. It selects `WAL` where Hermes allows it or where the file is already in `WAL`, and `DELETE` otherwise. This build uses SQLite schema version `10`, stored as `user_version = 10`, across thirteen tables: `swarms`, `members`, `member_runs`, `messages`, `cursors`, `audit_events`, `thread_events`, `plan_keys`, `decisions`, `decision_images`, `read_receipts`, `post_keys`, and `post_pictures`. Opening an older schema `1`, `2`, `3`, `4`, `5`, `6`, `7`, `8` or `9` database runs a one-way migration to schema `10`, including on reads or `doctor` when active Swarms exist.
- **Doctor.** `hermes swarm-board doctor` never creates a missing database. With the current schema, it changes no Board data. If an older database has active Swarms, even `doctor` upgrades it to schema `10`, so [back up before upgrading](docs/operations.md#upgrade). Hermes may refresh its skill cache during the check.
- **Desktop.** Read marks, Stall acknowledgements, Decision drafts, filters and pending sends stay in Desktop storage. The Graph grouping preference is shared across Swarms on this computer. The pane uses the owning connection for reads, on-demand transcripts and the Decision response endpoint. Sending saves a response to the Board and tries to message the Lead. A busy chat queues the message. This may start a paid turn. Saved does not mean read. Check the card before using **Send the message again**. There is no separate plugin switch for Decision writes.
- **GitHub.** Desktop requests GitHub details while the Members list is visible; an authenticated dashboard client can also call `GET /swarms/<id>/work?github=1` with the tab closed and see private titles available to the service’s `gh` login. Swarm reads session working roots and local Git remotes to resolve a bare number of an issue or a pull request, or a bare sha of a commit. Only repository names, issue and pull request numbers, and commit IDs go to GitHub. The results go to the requester, not into `swarm.db`. Set `show_work_links: false` to disable links and lookups.
- **Chat and delegation.** Swarm adds a naming instruction to every main chat, a protocol to participating subagents and a Board link to the first reply after start. Briefs, tool results, Board messages and your answers can reach the configured models. Swarm can block unassigned dispatches and set, replace or remove a Member’s route according to `member_models`. It does not replace the delegation backend or edit `config.yaml`. Chat turns can cost money.
- **Reminders.** By default `call_notice` can add up to five lines per Run about unread calls, with post numbers rather than text or authors. It can also give one hint after two commands hit the host time limit. These lines use tokens and are best effort. `call_notice: false` stops new lines without a restart; previous lines stay in context. Read the Board before delivery.
- **Advice.** Only a worker can use `swarm_read(action="advice", question="...")`. A `model_map` route named `advisor` enables it on Hermes 1.1.0 or later. Rename or remove that route to turn it off on the next call. Swarm checks that the worker, route and main model agree on the provider and that the request goes to the worker’s address. It refuses uncertain or changed destinations. The advisor gets a question of up to 300 characters and up to 240,000 characters of shortened history: brief, messages, tool calls and results, possibly including file contents and command output. The worker’s system prompt, private thinking and pictures are excluded. Hermes masks recognized credentials, not all private text. Calls use tokens on your account. Up to three calls per Run and 50 per Swarm in 24 hours, including failed attempts. The worker waits up to 115 seconds; a request may finish later. Only the worker receives the answer directly. Board History records metadata, not the exchange. The session can retain the answer and a provider error in Hermes logs can echo input.
- **Attachment folders.** Decision text files (`details_path`), Decision images and post pictures must resolve inside the calling chat’s project, the Hermes process’s temporary folder or a folder listed in `attachment_folders`. An unknown project, `/`, your home or a folder containing the Hermes home does not count as a project. Hermes must allow both the supplied path and the target. Multiple hard links are refused. If a file fails a check, the whole call is refused. See [the attachment rules](docs/operations.md#attachment-folders).
- **Work pictures.** With `work_pictures` on by default, a post can carry a PNG, JPEG or WebP of at most 1 MiB and a caption of up to 120 characters. Crop private data first. Swarm keeps the four newest images for the pane, not for models or the JSON export. Replacement or closure drops image bytes, not posts and captions. Turning this setting off hides stored pictures and refuses new ones; it does not erase them or disable Decision attachments.
- **History.** Swarm reads settings, skill availability, session titles and end state, working roots and gateway start information. It records model sources, failure categories, counts and Plan hashes. Internal rows can also hold reminder text and tool-result IDs and digests, the Lead’s process and machine, and the latest count and its unit. Displayed History is not a dump of the database. Transcripts stay in Hermes.

### When the gateway is offline

The Desktop pane polls `GET` routes every `1.5` seconds while visible with an active Swarm, or every `10` seconds otherwise. Closed, behind another tab or in a hidden window, it polls only the active Swarms, for the status chip. It reads the whole list once when it starts, when a Swarm leaves the active ones, when a chat without an active Swarm comes in focus and after a failed poll. When you see it again it reads the whole list and catches up at once. It opens no WebSocket of its own.

When something is stored, a pane on screen does not wait for its next poll: the plugin sends one event without any content through Hermes, and the pane polls at once. The poll keeps its rhythm and is enough alone, for example when a Lead works on the command line. See [the event after a write](docs/operations.md#the-event-after-a-write).

When the gateway goes offline, the pane and CLI behave as follows:

- Before any Swarms load, an unreachable gateway leaves the header at **Connecting…** and shows **Could not reach the Swarm Board backend. Retrying.**
- After Swarms load, the pane keeps the last loaded list on screen. When a poll fails `4` seconds or more after the last good one, the header changes from **Live** to **Reconnecting · last update `<time>`**. With a Swarm open in a narrow pane it says only **Reconnecting**: the line at the bottom has the time.
- An open Swarm stays on screen as it was last read, whichever read fails. A line at the bottom of the pane says since when and why, such as **Not updating since `<time>`. Could not reach the Swarm Board backend. Retrying.** Timers stop at that time. The next good read removes the line.
- Marked answers, notes, and open forms in **Decisions** stay. **Send** still works, but until the server confirms it the answers read **Not confirmed** and **Try again** repeats the same Send, which records nothing twice.
- The open Swarm still leaves the screen when the list answers without it and it cannot be read, because another backend may be answering.
- An open **Transcript** panel keeps loaded rows, shows **Could not reach the gateway. Retrying.**, and retries every `3` seconds.
- HTTP `401`, `403`, and `404` responses clear the list or the open Swarm immediately instead of holding stale data.
- When the gateway returns, polling resets and the header returns to **Live**.
- The `hermes swarm-board` CLI accesses `swarm.db` directly in-process, so all eight subcommands keep working while the gateway is offline: `list`, `show`, `tail`, `history`, `doctor`, `prune`, `close`, and `unfinished`.

## Beta limits

See [Install](#install) for supported platforms and [Upgrade](#upgrade) for the required backup. [Disable](#disable) stops the plugin; [Rollback](#rollback) restores an earlier version.

- **Limits:**
  - Only the **Decisions** tab writes to the Board from Desktop. Send other instructions from chat, or use **Draft a Swarm in chat** and **Copy to composer**.
  - Single Board per Swarm, with no multi-channel rooms yet.
  - The pane polls for updates. The event that makes it poll at once comes only from a Swarm that runs in the Hermes your Desktop is connected to. No GIF or video export from **Graph** or **Replay**.
  - Deterministic **Overview** and **Stall** projection only, with no model-assisted narrator or semantic monitor.
  - One active Swarm per Lead session. Closing a Swarm or retiring a Member updates the Board and stops no running subagent.
  - With `compression.in_place: false`, a compression changes the Lead session ID and the Lead loses its Swarm. The default `compression.in_place: true` setting is unaffected. Recover an orphaned Swarm with `hermes swarm-board close <id> --yes`.
  - In the Ink TUI, started with `hermes chat --tui`, start Swarms with `/swarm-board:coordinator <goal>` because Hermes rewrites `/swarm <goal>` to `/swarm-board`. Plugin skills run in the CLI, the Ink TUI, and Hermes Desktop only, not on messaging platforms.
  - Changes to `member_models` apply on the next Wave, and running or resumed Members keep their starting route. In `main` mode with `model_map` enabled, Members use the matched route's reasoning effort. Changing `delegation.backend` takes effect in a new session. On Hermes builds without plugin middleware, `member_models` acts as an instruction to the Lead only.

### Upgrade

Before upgrading, confirm no Swarm is active:

```bash
hermes swarm-board list --state active
```

Before this one-way migration, [check each profile and back up its database if it has one](docs/operations.md#upgrade).

For a Git install pinned with `--ref`, `hermes plugins update swarm-board` refuses to overwrite the pinned install. Reinstall with `--force --ref` pointing to the target release commit SHA:

```bash
TAG=v1.0.0-beta.3
SHA=$(git ls-remote --tags https://github.com/bwotec/hermes-swarm.git "refs/tags/$TAG" "refs/tags/$TAG^{}" | tail -n 1 | cut -f1)
hermes plugins install bwotec/hermes-swarm --force --ref "${SHA:?Release tag not found. Check Git and the release page.}" --enable
```

Replace `v1.0.0-beta.3` in `TAG` with the target release tag, or pass the 40-character commit SHA directly.

If you installed the separate `/swarm` skill, update it with:

```bash
hermes skills update swarm
```

Restart Hermes and the dashboard or its hosting gateway so no older process opens the migrated database.

### For automations upgrading from beta.1

- Supply a `brief` in `start` or `enlist`. A named group with a shared brief can have `tasks` for different slices or `n` for equal scouts or verifiers. For writing slices, give each its own `owned_paths` or declare worktrees. Outside a threaded start, omit individual names for automatic naming. Otherwise include two consecutive lowercase ASCII letters and avoid `coordinator` and `coordinator-` names. For a threaded Plan, provide the name of each individual worker and assign it as a task `owner` at start, or supply `thread` at enlist. Use distinct IDs for repeated thread titles and for repeated task titles in a thread.
- Use `swarm_admin(action="routes")` to see current choices, including jobs without dedicated routes. An `option` can describe the job without choosing the model. `swarm_admin(action="title")` renames an active Swarm.
- Enlisting does not dispatch. Follow `next_step`, use the returned header at the start of each goal and check `not_dispatched`. One missing assignment can block the batch. Use `[swarm:outside]` only for unrelated work. A direct child needs an assignment, a dispatch record or prior ownership to check in. When a producer gets `lane`, send the exact `next_calls` and follow `next_step`; do not add instructions to a check. Only the Lead can settle a rejection. For a Lane, dispatch the sub-coordinator named in the response. Post worktree paths, base commits, task changes and answers on the Board. After an interruption, check the task list, then continue the sub-coordinator first rather than starting a replacement.
- Remove extra arguments. Put literal handles in backticks: an unknown Mention rejects a post or a whole Wave. Supply a fresh `key` (1–100 characters) for each post. After a timeout repeat the same text and `count` with that key; keep any attached file available. Unkeyed duplicates may both be stored. Wait `retry_after_seconds` on `rate_limited` (120 ordinary posts per Board, 40 per author in 60 seconds).
- Status is short by default. Request `detail="full"` and pass `next` unchanged to the same tool until it disappears. For Board pages also read `calls_you.read`. Late arrivals start with their Wave; `older.read` reaches earlier work. Complete reads by number or from the end clear calls without skipping intervening posts. Check open requests before handing work back. A delivery warning is not a refusal.

### Disable

Disable the Python half in the active profile:

```bash
hermes plugins disable swarm-board
```

Run `hermes gateway restart` if Hermes reports that a running gateway needs a restart. In Hermes Desktop, open **Hermes Market**, select **Plugins**, and turn off the `swarm-board` switch. In Classic, open **Capabilities**, select **Plugins**, and turn off the same switch.

Disabling removes the `hermes swarm-board` command and leaves `$HERMES_HOME/plugins/swarm-board` and `$HERMES_HOME/plugin-data/swarm-board/swarm.db` untouched on disk. Re-enable the plugin at any time to restore access to the same Swarms:

```bash
hermes plugins enable swarm-board
```

**Remove the plugin.** After disabling, save your settings and run `hermes plugins remove swarm-board`. This leaves your database and backups. To remove the optional skill too, run `hermes skills uninstall swarm` and confirm. [Removal details](docs/operations.md#remove-the-plugin).

### Rollback

To return to an earlier build, follow [the rollback guide](docs/operations.md#restore-a-pre-upgrade-backup) in order. The migration to schema version `10` is one-way. Builds on schema `1`, `2`, `3`, `4`, `5`, `6`, `7`, `8` or `9` require a pre-upgrade backup. Restoring it discards every Swarm, post and Run recorded since the backup.

## Additional host settings

Beyond the Hermes routing and language keys covered in [the operations guide](docs/operations.md#settings), Swarm inspects these settings read-only and never modifies them:

| Key | Default | Scope | Role and when it applies |
| --- | --- | --- | --- |
| `delegation.backends.model_map.options` | `[]` | Profile | Route list read live at dispatch and `/health`. The Lead prompt sees routes present at session start. |
| `delegation.max_spawn_depth` | `1` | Profile | Depth 2 allows producer-led checks. Depth 3 also allows Lanes. Start a new session and Swarm after changing this. |
| `delegation.orchestrator_enabled` | `true` | Profile | When disabled, the Lead starts everyone. Route toolsets can also restrict delegation. |
| `delegation.independent_completions` | `false` | Profile | Drives Wave completion warnings on the next `swarm_admin` call, `doctor`, and `/health`. Recommended `true`: each Member's result then reaches the Lead as it finishes, so a checker or a dependent Member need not wait for the slowest Member of its Wave. `doctor` recommends it while the value is `false`; set it yourself in the Hermes configuration. |
| `delegation.worktree_isolation` | `false` | Profile | Drives parallel-writer warnings on the next `swarm_admin` call, `doctor`, and `/health`. Writers that all declare disjoint write sets get no warning. |
| `model`, `model.default`, or `model.model` | Unset | Profile | Used by `member_models: main` live at dispatch and `/health`. The runtime Lead model is also cached in memory on `pre_llm_call`. |
| `plugins.entries.swarm-board.allow_gateway_injection` | `false` | Profile | With `true`, a `[blocked]` post of a Member can wake an idle Lead in a live local chat, which can cost a turn. Read on each `[blocked]` post, `doctor`, and `/health`. See [the operations guide](docs/operations.md#waking-the-lead). |
| `compression.in_place` | `true` | Profile | Checked on the next `doctor` call. `doctor` warns only when set to `false`. |
| `timezone` | Unset, uses system zone | Profile | Formats terminal timestamps on the next CLI or `/swarm-board board` call. |
| Desktop host locale, `hostLocale` | `en` | App | Drives `language: auto` immediately in an open Desktop pane. |
| `plugins.entries.swarm-board.config.retention_days` | Unset | Profile | Legacy fallback read by `hermes swarm-board prune` when `plugins.entries.swarm-board.settings.retention_days` is absent. |

### Recovery and optional wakes

After a gateway restart, a Run without newer activity may show **Interrupted by a restart**. The first `stall_minutes` (10 by default) are quiet. Swarm does not resume the work itself. In the Lead session, check `delegate_task(action="list")` once. Wait for running tasks and those `waiting_to_resume`. Verify saved work before continuing a manager or replacing anyone. An empty list does not establish that a task ended. Hermes’ `delegation.auto_resume` is off by default.

A Member can start a post with `[blocked]` to reach the Lead on its next turn. To allow a notice to start a turn in an idle, live local chat, set `plugins.entries.swarm-board.allow_gateway_injection: true` in Hermes. This permission is off by default and checked on the next such post. The notice names the Member and post number, not the post text. Several posts can share one notice. Each wake can cost a full turn with the Lead’s chat history. It does not interrupt a turn or wake a messenger conversation. Check `hermes swarm-board doctor` for availability.

#### Keep a local chat available for 24 hours (optional)

By default, when the last window of a local chat closes, Hermes waits 5 minutes and then ends the chat, so a blocked Member can no longer wake it. For unattended work, we suggest 24 hours. Swarm does not require this setting.

```bash
hermes config set sessions.orphan_end_grace_s 86400
```

This keeps all local chats in the profile in memory longer and delays end-of-chat actions. It applies when the last viewer next leaves, without a restart. It does not keep an explicitly ended chat alive. See [When you close the chat](docs/operations.md#when-you-close-the-chat).

## Roadmap and links

Planned work after v1 beta covers these areas:

- Multi-channel Board visibility with `@#channel` rooms for larger Swarms.
- Exportable Replay captures from **Graph**.
- Opt-in model-assisted Overview summaries and semantic Stall checks.
- More Desktop actions beyond Decision responses, requests for context and checks.

Read the project documentation or report issues through these links:

- [Changelog](CHANGELOG.md) for release notes and migration notices.
- [Operations guide](docs/operations.md) for full CLI output, troubleshooting, backup, and restore steps.
- [Plan JSON shape](docs/plan-shape.md) for structured threads, tasks, and derived state rules.
- [Routes for Members](docs/routes.md) for setup, descriptions and standing instructions.
- [Glossary](GLOSSARY.md) for product terms used across tools and the Desktop pane.
- [Architecture decision records](docs/adr/) for design rationale.
- [GitHub issues](https://github.com/bwotec/hermes-swarm/issues) for bug reports and feature requests.
- [Contributing guide](CONTRIBUTING.md) for contributor workflow.
- [Security policy](SECURITY.md) for private vulnerability reporting.
- [MIT License](LICENSE).
