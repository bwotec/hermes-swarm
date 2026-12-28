# Changelog

All notable changes to Swarm (`swarm-board`) are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.0.0-beta.3] - 2026-12-28

### Security

**If you attach files from another folder**, add its absolute path to `plugins.entries.swarm-board.settings.attachment_folders` (an empty list by default). Only existing folders count. By default, Swarm reads Decision text files, Decision images and post pictures only from the calling chat’s project folder and the Hermes process’s temporary folder. The filesystem root, your home and folders containing the Hermes home do not qualify as project folders.

Swarm refuses protected files even in allowed folders, symlinks that resolve outside the allowed folders and files with more than one hard link. If the Hermes file guard is unavailable or fails, Swarm reads no attachment.

**Check earlier attachments.** Earlier versions could copy any readable file an agent named into the profile’s unencrypted store, subject to attachment type and size limits. Updating does not remove those copies. If a secret was copied, revoke or rotate it and check your backups.

Closing a Swarm clears post pictures but keeps Decisions, including their text and images. To remove those records, close the Swarm and wait until it has been closed for more than a day. In that profile, preview `hermes swarm-board prune --older-than 1d`. Add `--apply` only if you want to delete **every Swarm closed for more than a day** and its history, not just one Decision. Pruning is not secure erasure and does not change backups.

### Documentation

- [All 31 routes](docs/routes.md), with descriptions to copy and a guide to choosing the first few.
- The [guide to advice](docs/operations.md#advice-for-a-worker) clarifies that advice requires Hermes 1.1.0 or later.

## [1.0.0-beta.2] - 2026-12-26

**Finish active work and [check each profile and back up any existing `swarm.db`](docs/operations.md#upgrade) before updating.** Even a read can upgrade beta.1’s schema 3 to 10. Restart Hermes and the dashboard or the gateway hosting it. Beta.1 cannot open the upgraded database. To downgrade, [restore the old backup](docs/operations.md#restore-a-pre-upgrade-backup); changes since that copy are lost.

### Upgrading: who starts the work

A Swarm already in progress keeps the arrangement it started with. For new Swarms, `division` defaults to `lanes`. Swarm does not raise `delegation.max_spawn_depth` for you.

| Hermes depth | What happens without changing plugin settings |
| --- | --- |
| 1 (Hermes default) | Nothing changes about dispatch. The Lead starts everyone, as with `off`. |
| 2 | The Lead starts producers. Each eligible producer starts its own verifiers and scouts, repairs rejected work and returns one result, as with `checkers`. |
| 3 or more | Producers still run their checks. For larger teams, the Lead can start a sub-coordinator instead of starting each producer in a Lane. The Lead gets one report per Lane. |

Producer-led checks and Lanes need dispatch middleware, nested delegation and routes that can delegate. Run `hermes swarm-board doctor` to see the setting, the effective mode for new Swarms, any detected limits and suggested changes, and `lane_size`. With untouched settings, expect `division: lanes (default), in effect: off` and `lane_size: 8`. A producer’s route is checked when you enlist it.

To keep producer-led checks without sub-coordinators, set `division` to `checkers`. For the Lead to start everyone, run `hermes config set plugins.entries.swarm-board.settings.division off`. Finish active Lanes first: switching off sends new checks to the Lead but does not reassign existing ones. After changing delegation depth, start a new session and a new Swarm.

A Lane needs at least two distinct Groups in one `start` or `enlist` call, each with a producer and a checker assigned to it in that call. The whole Swarm must reach `lane_size` (default 8, minimum 2). Count the incoming Members plus those already running, starting or enlisted but not yet started. Exclude the Lead and sub-coordinators. Below the threshold, eligible producers still lead their checks. The size is a target, not a cap: linked work stays together. A sub-coordinator adds a session but uses no seat. The extra agent can increase cost and time. [How Lanes work](docs/operations.md#a-lane-with-a-sub-coordinator).

### Changed

- **Documentation.** The README now suggests [routes for Members](README.md#suggested-routes), with [an example of standing instructions](docs/operations.md#standing-instructions-for-a-route).
- **Work links are on by default.** The visible Members list or an authenticated dashboard client can request GitHub details through the service’s `gh` login, including private titles that account can read. Swarm checks local Git remotes and sends only repository names, issue and pull request numbers, and commit IDs to GitHub. Set `show_work_links: false` to disable links and lookups.
- **The Decisions tab writes to the Board.** Desktop keeps drafts locally. Sending records your response and tries to notify the Lead in chat. That can start a paid turn. The profile database stores posts, Plans, Decisions, replies and copies of attached files in clear text. Keep secrets out.
- **Check your routes.** If `model_map` includes `advisor`, a worker can request a separate, billable answer using its question and recent conversation, including tool calls and results. The advisor must use the worker’s provider and address. Remove or rename the route to disable [advice](docs/operations.md#advice-for-a-worker).
- A Swarm has 20 seats by default instead of 8. Set `max_live_members: 8` to keep the previous limit. Planned and stopped Members count until retirement; the Lead, sub-coordinators and a running manager waiting on its own child do not. Hermes still limits concurrent children separately.
- Swarm records tool activity times. By default it also records the tool category and keeps small files in `last-actions` for the current display. `show_last_action: false` stops recording categories, not times.
- With `call_notice` on by default, model requests can include up to five reminders per Run with unread post numbers and a hint after a second command timeout. They use tokens. Turning it off stops new lines, not ones already in context.

### For automations

- Give every new Member a public `brief` in `start` or `enlist`. Individual names can be assigned automatically outside a threaded start. Supplied names need two consecutive lowercase ASCII letters; `coordinator` and names beginning with `coordinator-` are reserved. For a threaded Plan, name each individual worker as a task owner at start or supply its thread at enlist. Give repeated titles distinct IDs within each list.
- Enlisting starts no work. Use the returned headers when dispatching. One unassigned task can block a Lead’s batch during an active Swarm. Reserve `[swarm:outside]` for unrelated work. Check-in needs a matching assignment, recorded dispatch or existing ownership, not just a free slot.
- The plugin now registers thirteen hooks, including dispatch, tool start, request outcome, session end and human input hooks. `tool_request` handles routing, `llm_request` runs during work and `pre_auxiliary_call` during advice.
- Remove extra fields. An unknown Mention in a post or brief now rejects the call before storage. Put literal handles in backticks. Refusals suggest a next step.
- Status defaults to a short roster with seats and outstanding work. Request `detail="full"` and follow `next` for all rows. Check `not_dispatched` before sending more work.
- Use a fresh `key` per post. On retry keep the text and `count` unchanged and the picture file available. Unkeyed duplicates can be stored twice. Ordinary posts are limited to 120 per Board and 40 per author in 60 seconds. On `rate_limited`, wait `retry_after_seconds`.
- Late arrivals start reading at their Wave. Follow `next` through partial posts and `calls_you.read` for a call outside the page. `tail` and `before_seq` page backwards without moving the Cursor. Reading a Mention in full by number or from the end marks it read without skipping earlier posts. A Member’s own brief is not an unread call.
- Open requests can produce warnings at a checkpoint or delivery, not refusals. The Lead can see later requests. Verdicts apply to the delivery the verifier could check. Three distinct rejected deliveries for one producer and criterion trigger one notice, not three reviews of the same delivery.

### Added

- You can select and copy text in the pane, except for the labels of action buttons and the maps in **Graph**.
- Answer several Decisions together, compare pictures, ask for context, other options or a fresh check, or discard a question. Filters do not unmark hidden answers. Discard is final. Answers do not replace Hermes approvals.
- With `work_pictures` on by default, a Member or the Lead can attach a picture to a post. Overview keeps the four newest pictures. **Compare** starts with the newest pair. In **Overview**, click **Images of the work** to fold or reopen the section. It starts open. The pane fetches no images for the folded section. It remembers your choice across Swarms on this computer. Swarm drops older image bytes and clears the remaining ones when the Swarm ends. Set `work_pictures: false` to refuse new pictures and hide existing ones.
- The Lead can rename an active Swarm, list routes, assign jobs without matching routes and share a brief across tasks or repeated checks. Plans can show a stage, several owners per task and progress counts. The latest count replaces the previous one; it does not finish the task.
- Follow `next_step` to dispatch a Lane’s sub-coordinator and `lane.next_calls` for checks. The plugin supplies the checker’s instructions. A sub-coordinator reports progress but cannot accept work. A blocked Member still asks the Lead.
- A Member’s `[blocked]` post can wake an idle Lead in a live local chat. This needs `plugins.entries.swarm-board.allow_gateway_injection: true` (off by default). Each message can cost a full Lead turn. Ordinary Mentions do not wake anyone.
- Check `hermes swarm-board unfinished <id>` before deleting declared worktrees, even after closing. Retirement and close warn about missing accepted deliveries; neither inspects files nor stops subagents.
- Desktop follows the focused chat, labels work from another chat and distinguishes your turn from the Lead’s. Overview shows Lead activity, timed tasks with more room for long titles, blocked questions and failures by cause. Members shows Groups, jobs, workspaces, advice counts and requested versus reported models. Ungrouped Members who need action appear before active ones; retired individuals are ordered by post count. Members and Overview show who leads each Lane and who needs to act. The task Graph shows the sub-coordinator above its Groups.
- Board and transcript rows appear newest first. Board remembers your place, points to the first new post, shows recipients and combines sender, recipient and mute filters. Open a current transcript from Members or Mentions. Raw shows the read time and offers **Copy diagnostics** separately from the private export.
- Graph starts by job. **Group by task** starts off. **Hide retired** starts on for active Swarms with a non-retired Member besides the Lead. The live Colony highlights the newest handoff and shows moving wait lines. Job cards without tasks count live Members. Replay pauses when you switch tabs and takes in new posts. Cells appear as Members join. Reduced motion stops continuous animation.

### Fixed

- After a restart, Swarm can distinguish interrupted Runs from silent ones. This does not restart work. Check the task list and saved work before resuming. A late stop for an older Run no longer ends a resumed Run. A Member’s own session end can show its outcome before the rest of its Wave ends.
- A visible pane can refresh on a gateway event and show a new post before counts catch up. Polling still works without events. Hidden panes read less. After a transient read failure the pane marks its last good view stale. Actions use the Swarm’s connection.
- Tab reaches the selected panel. Screen readers get loading, timer, partial Board and Replay step information. The pane sets the language for pronunciation.

### Known limits

- In a small real-model trial, all three producers delivered correct work in each of four runs (two per arrangement). The trial forced a Lane below today’s default threshold. Compared with producers leading their own checks without a sub-coordinator, adding one used 34% more tokens overall and took 9% longer on average. There is no comparable trial with eight or more subagents. Do not count on savings. The trial did not compare against `off`.
- Only one Swarm can be active per Lead session. Closing it does not stop subagents. Check saved work and the task list after a restart. Continue an interrupted manager before its team.
- A saved Decision is not proof the Lead read it. Check the card before resending the message. If **Send** returns 405, restart the dashboard or its hosting gateway.
- Advice may include private text even after masking. A timeout does not mean the provider stopped processing it. Use full GitHub URLs to avoid ambiguous work links across repositories.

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
