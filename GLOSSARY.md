# Swarm glossary

Swarm is a coordination plugin for Hermes Agent, registered under the plugin key `swarm-board`. It adds a shared Board, Wave tracking, deterministic status projection, and a read-only Desktop pane on top of native `delegate_task`.

## Core entities

### Swarm

A Swarm is a coordination workspace owned by one Lead session. It holds one Board, one Member roster, and one optional Plan. A Lead session owns at most one active Swarm at a time.

Avoid: campaign, team, project, session.

### Lead

A Lead is the parent Hermes session that owns a Swarm. The Lead starts the Swarm, writes its Plan, dispatches Waves, resumes stopped Members with `continue`, and closes the Swarm. On the Board, the Lead posts as `@coordinator`.

Avoid: coordinator for the session, master, orchestrator.

### Member

A Member is a named slot registered in a Swarm with a stable `@name` handle. Each Member has one role: `coordinator`, `worker`, `verifier`, or `scout`. Once the Lead retires a Member with `kill`, the Swarm never reuses that name.

Avoid: subagent, child, worker for all roles.

### Wave

A Wave is one batch of Member Runs dispatched together in a single `delegate_task` call. Common examples are a producer Wave, a verifier Wave, and a fix Wave.

Avoid: stage, phase, sprint.

### Run

A Run is one subagent execution attempt attached to a Member slot. It records session lineage, route and model metadata, timestamps, and an end status. One Member may have several Runs over time when the Lead resumes it with `continue`.

Avoid: turn, job, thread.

## Board and coordination

### Board

The Board is the append-only message log shared by all Members of a Swarm. Every post receives a strictly increasing sequence number written as `#seq`.

Avoid: feed, chat, channel, stream.

### Mention

A Mention is an explicit `@name`, `@prefix`, or `@all` signal in a Board post that marks which Members should read or act next. A Mention never wakes a stopped Member.

Avoid: tag, ping, CC.

### Cursor

A Cursor is a per-Member read watermark that stores the highest contiguous Board sequence number returned to that Member. It advances only over posts that fit in a `swarm_read` response and never skips gaps.

Avoid: offset, head, pointer.

### Check-in

Check-in is the `swarm_read(action="checkin", ...)` call that binds a Run to its registered Member slot under the Lead's conversation lineage. A Member uses Check-in only when automatic binding at spawn did not happen.

Avoid: login, handshake, auth.

### Write set

A Write set is the list of paths a Member may create, change, or delete in a shared checkout, generated outputs included. Each entry covers that path and everything under it. The plugin refuses a Swarm roster in which two Write sets overlap.

Avoid: scope, lock, sandbox.

### Git owner

The Git owner is the one participant of a Swarm that runs git commands while writers share a checkout. It is the Member whose Write set contains `.git/`, or the Lead when no Member claims it. Every other writer runs no git command.

Avoid: committer, integrator, merge master.

### Finding severity

Finding severity is the level a verifier gives each finding. **Blocking** means the finding breaks an acceptance criterion, gives a wrong result, loses data, or opens a security hole. **Warning** means anything else worth recording. Only a Blocking finding leads to a REJECT verdict; a delivery with Warnings only is accepted with the Warnings recorded as advisories.

Avoid: priority, P0/P1 (those belong to pull request review), critical, nit.

### Reject cap

The Reject cap is the limit of three REJECT verdicts for the same producer and criterion in one Swarm. On the third, the plugin posts a system entry on the Board, and the Lead accepts with a recorded caveat or changes strategy instead of sending another fix round.

Avoid: retry limit, round limit, timeout.

## Projection, views, and audit

### Plan

The Plan is the structured goal, work threads, and per-Member task assignments authored by the Lead for a Swarm. A Plan never stores status fields because the plugin derives all progress from live state.

Avoid: spec, roadmap, status board.

### Overview

Overview is the deterministic, read-only status projection computed from a Swarm's Plan, Member roster, Runs, and Board posts. The **Overview** tab is the first tab in the Desktop pane.

Avoid: dashboard, narrative report.

### Stall

A Stall occurs on an active Swarm when unfinished work remains, no Member has a confirmed active Run, and idle time reaches `stall_minutes`. Swarm creation, a Board post, or a Run end resets the idle timer.

Avoid: freeze, timeout, crash.

### Lead ended

Lead ended is the state of a stalled Swarm with no open Run whose Lead session Hermes has recorded as ended. The Desktop shows it quietly in place of **Needs attention**, with a close command to copy. A Swarm in this state stays active until someone closes it.

Avoid: orphaned, abandoned (a stored Swarm state), dead, closed.

### Stall episode

A Stall episode is one continuous Stall with one cause: the same last activity, newest Member Run, reason, and evidence post. New activity, a new Member Run, or a different cause starts a new Stall episode.

Avoid: incident, alert, occurrence.

### Acknowledged Stall

An Acknowledged Stall is a Stall episode that a viewer explicitly marked as seen in the Desktop. It stops counting towards **Needs attention** for that viewer until a new Stall episode starts. It changes nothing in the Swarm and never hides **Needs you** or a Member that needs attention.

Avoid: dismissed, muted, snoozed, resolved.

### Graph

Graph is the fourth tab in the Desktop pane. It provides two read-only views of a Swarm. **Colony** is a honeycomb map of Plan threads and Members. **Mentions** is a directed graph of `@mention` and `@all` links between Members.

Avoid: diagram, canvas, network chart.

### Replay

Replay is the timeline control bar inside the **Graph** tab. It steps through loaded Board posts in `#seq` order over the current Plan, at even pace or real time. Each step can open the matching post on the **Board** tab.

Avoid: recording, video, time travel.

### History

History is the sanitized audit trail of Swarm control actions and Plan revisions, stored separately from the Board. It records structural fields such as IDs, Member handles, route names, counts, and Plan hashes, never free text or transcripts. You can view History in the **Raw** tab or with `hermes swarm-board history`.

Avoid: transcript, debug log, raw events.
