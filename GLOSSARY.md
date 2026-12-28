# Swarm glossary

Swarm is a coordination plugin for Hermes Agent, registered under the plugin key `swarm-board`. It adds a shared Board, Wave tracking, deterministic status projection, and a Desktop pane that reads all of it and writes only what the operator says about Decisions (Answers, Requests for context and Checks), on top of native `delegate_task`.

## Core entities

### Swarm

A Swarm is a coordination workspace owned by one Lead session. It holds one Board, one Member roster, and one optional Plan. A Lead session owns at most one active Swarm at a time.

Avoid: campaign, team, project, session.

### Lead

A Lead is the parent Hermes session that owns a Swarm. The Lead starts the Swarm, writes its Plan, dispatches Waves, resumes stopped Members with `continue`, and closes the Swarm. On the Board, the Lead posts as `@coordinator`.

Avoid: coordinator for the session, master, orchestrator.

### Manager

A Manager is a Member that leads other Members: it starts them, waits for them in its call and continues them. A Member without a Manager is direct, and the Lead leads it. When a Manager is retired, its Members become direct. With the setting `division` on `lanes`, its default, or on `checkers`, a producer is the Manager of the verifiers and scouts whose brief names it.

Avoid: parent (the host's word for whoever started a subagent), coordinator (the Lead on the Board).

### Lane

A Lane is two or more pieces of work under one sub-coordinator: the producers that it leads, and the checkers that each of them leads. The plugin forms it from one call of `start` or `enlist`, with the setting `division` on `lanes`, when `lane_size` or more subagents are at work. It aims at up to `lane_size` subagents, the producers and their checkers together. A producer and its checkers alone are a Group. The field `lane` in an answer is what a Manager does next, also when there is no sub-coordinator.

Avoid: Group (one piece of work), thread (a part of the Plan), Wave.

### Sub-coordinator

A sub-coordinator is the Member that leads the producers of a Lane. The plugin enlists it and writes its brief. It starts its producers, continues one that stopped early, and reports once to the Lead. It gives no verdict and takes no Seat. The store has it as a `scout`; it is known by leading a `worker`.

Avoid: coordinator (the Lead on the Board), orchestrator (its Job), manager for only this one (a producer with checkers is a Manager too).

### Outside marker

`[swarm:outside]` in an otherwise unmarked `delegate_task` goal tells the plugin that the Lead is dispatching unrelated work. It applies only to that task. The child gets no Board entry or Member slot.

### Member

A Member is a named slot registered in a Swarm with a stable `@name` handle. Each Member has one role: `coordinator`, `worker`, `verifier`, or `scout`. Once the Lead retires a Member with `kill`, the Swarm never reuses that name.

Avoid: subagent, child, worker for all roles.

### Job

A Job is the English word that says what a Member does, such as Coder or Planner. It is what the Lead enlisted the Member for, and it stays when the Member runs on another route. Each of the 31 routes in the plugin's table has a Job of its own, and the Lead can give a Job also when no such route is configured. The role makes no difference: a `verifier` or `scout` gets its Job like a `worker`, so a verifier enlisted for `audit` is an Auditor. A Member that was enlisted without a Job of the table shows the route that ran, under its own name when the table does not have it, and its role when there is none. Members with different roles can share a Job, so the Members row and the Colony card also say the role of a verifier or scout. The Job is worked out each time the roster is read and never stored, and no rule depends on it: roles decide who gives a verdict.

Avoid: role, route, title.

### Wave

A Wave is one batch of Member Runs dispatched together in a single `delegate_task` call. Common examples are a producer Wave, a verifier Wave, and a fix Wave.

Avoid: stage, phase, sprint.

### Group

A Group is one piece of work and the Members on it: a `worker`, and each `verifier` or `scout` whose brief names that worker and no other. The Members that one entry of `start` or `enlist` with `tasks` or `n` made are one Group too. Its title is the Plan task of its worker, or a name when there is none. The engine works it out from the briefs and the Plan, and nobody sets it. A Member in no Group is direct.

Avoid: lane, team, squad, Wave (what is dispatched together).

### Seat

A Seat is one place in a Swarm that a Member holds from the moment it is enlisted until it is retired, also after it stopped. `max_live_members` is the number of Seats, 20 by default. The Lead holds none, and neither does a sub-coordinator, nor a Manager while it waits for a Run that it started itself.

Avoid: slot (the name and row that a Member keeps for ever), capacity.

### Run

A Run is one subagent execution attempt attached to a Member slot. It records session lineage, route and model metadata, timestamps, and an end status. One Member may have several Runs over time when the Lead or its Manager resumes it with `continue`. A Run ends when the session of the Member ends, also while others of its Wave still work.

The `continue` answers the posts that called the Member before that Run. So when a Member had delivered and the continued Run completes without a new post, its result counts as a new delivery that waits for a verdict, unless a REJECT stands or a post that called it during the Run is still unread. An ACCEPT of a verifier covers that result only when its own Run began after it; a REJECT of the same `[done]` counts either way.

Avoid: turn, job, thread.

## Board and coordination

### Board

The Board is the append-only message log shared by all Members of a Swarm. Every post receives a strictly increasing sequence number written as `#seq`.

Avoid: feed, chat, channel, stream.

### Mention

A Mention is an explicit `@name`, `@prefix`, or `@all` signal in a Board post that marks which Members should read or act next. A name inside code, a URL, an email address or a package name such as `@name/core` is not a Mention. A post or a brief with a Mention of a name that is not on the roster is refused, and nothing of it is stored. A Mention never wakes a stopped Member.

Avoid: tag, ping, CC.

### Citation

A Citation is a `#seq` in a Board post, or an entry of its `refs`, that points to an earlier post of the same Board. A number inside code, or after a word such as `issue`, `ticket` or `PR`, is not a Citation.

Avoid: link, quote, reply.

### Cursor

A Cursor is a per-Member read watermark that stores the highest contiguous Board sequence number returned to that Member. For a Member that joins after the first Wave it starts at the last post before its own Wave, and the posts up to there count as older, never as read. It advances only over posts whose whole text was returned and never skips gaps. A post that comes in parts holds the Cursor until its last part.

Avoid: offset, head, pointer.

### Unread

A post is unread for a Member when it calls that Member, lies above its Cursor and was not returned to it in full. The Member's own posts and its own brief never count. A post to everyone calls only the Members that were enlisted before it and not yet retired.

Avoid: new, pending, missed.

### Read receipt

A Read receipt says how much of one post above its Cursor a Member already got. Once the whole text was returned, the post is no longer unread for that Member, although the Cursor stays before the gap. Only a post that calls the Member has one, and the post right after the Cursor while it is read in parts. It goes when the Cursor passes the post. It holds no text.

Avoid: acknowledgement, seen mark (the Visit mark of the pane is the operator's).

### Visit mark

The Visit mark is the newest Board post that the operator has seen in the pane, stored for each Swarm. It moves only while the Board is on screen, without a filter, at the newest post, and only the reader can bring the Board there. Posts above it get the New divider. It is not a Cursor: the pane never changes what a Member has read.

Avoid: read mark of a Member, unread cursor.

### Reading position

The Reading position is the Board post at which the operator reads, and how far that post is from the top of the list. It stays the same after a tab switch, a failed read or a move of the pane, and it is forgotten when the pane closes, another Swarm opens or the operator goes to the newest post.

Avoid: scroll position, anchor.

### Post key

A post key is an id that the author chooses for one of its posts. When the same author sends the same text with the same key again in that Swarm, the Board stores nothing and gives back the first answer. A key is for a call whose answer was lost, and a new post gets a new key.

_Avoid:_ request id, token, message id, dedupe key

### Open request

An Open request is a post that calls a Member, that this Member has not read and that no post of its own cites. A brief, a system post and a verdict line are none, and neither is a post of a verifier on a delivery that the verdicts then accepted. It never blocks a post and never changes the state of a delivery.

Avoid: pending mention, debt, unread message (a post can be unread and ask for nothing).

### Check-in

Check-in is the `swarm_read(action="checkin", ...)` call that binds a Run to its registered Member slot under the Lead's conversation lineage. Only a direct child of the Lead, or a child of the Manager of that Member, can recover a missed binding. Its marker must name that slot in this Swarm, the latest dispatch for the slot must identify the task, or the task must already own the slot. A planned slot alone grants no claim.

Avoid: login, handshake, auth.

### Write set

A Write set is the list of paths a Member may create, change, or delete in a shared checkout, generated outputs included. Each entry covers that path and everything under it. The plugin refuses a Swarm roster in which two Write sets overlap.

Avoid: scope, lock, sandbox.

### Git owner

The Git owner is the one participant of a Swarm that runs git commands while writers share a checkout. It is the Member whose Write set contains `.git/`, or the Lead when no Member claims it. Every other writer runs no git command.

Avoid: committer, integrator, merge master.

### Decision

A Decision is a question the Lead puts to the operator of a Swarm, stored with its options, the Lead's recommendation and a revision number, and written as `D3`. It is open until the operator answers it or it is withdrawn, by the Lead or by the Swarm closing. The Lead may revise an open Decision, which raises its revision unless it only classifies the Decision. Only the Lead asks one.

Avoid: approval, poll, question (a Member's post may be a question; it is not a Decision).

### Subject

A Subject is the short label, one line of at most 24 characters, that the Lead may give a Decision so the operator can filter by it. Two spellings that differ only in case are one Subject. It is not part of the question: a revision that changes only the Subject, or what the Decision unblocks, is a classification, which keeps the revision number, any request for context and any check.

Avoid: tag, category, area, topic.

### Answer

An Answer is the operator's stored choice for one Decision: one of its options, `other`, or `discard`, with an optional note that `other` requires. A `discard` closes the question and takes none of its options. It applies only to the revision the operator saw, and it is final. It records consent and does not replace Hermes' own approval prompts.

Avoid: vote, approval, authorization, reply.

### Request for context

A Request for context is what the operator asks of the Lead about one open Decision before answering it: the answer to something the operator wants to know, a simpler explanation, a picture of how it is today, a picture comparing the options, a video, other options because none of these fits, or a text. It answers nothing. It belongs to the revision the operator saw, a second one replaces it, and the next revision ends it.

Avoid: comment, question, answer.

### Check

A Check is what the operator asks of the Lead about one or several open Decisions: whether each still holds today. It answers nothing, and the Decision stays open. The Lead ends it with one of three results and a sentence: still holds, changed (a revision) or no longer holds (a withdrawal). A result is about one revision and goes with it.

Avoid: review, confirmation (a verifier reviews a Member's work; a Check is about a question).

### Verdict

A Verdict is a line `ACCEPT @<member>` or `REJECT @<member> <criterion-key>`, in a `[done]` post of a verifier or in a post of the Lead. It counts for the delivery that its author could check: for a verifier the newest one when its Run started, for the Lead the newest one when he posts. A verdict on an older delivery changes nothing for the new one. An ACCEPT of the Lead settles every earlier REJECT of the current delivery; an ACCEPT of a verifier settles none.

Avoid: approval, review result.

### Finding severity

Finding severity is the level a verifier gives each finding. **Blocking** means the finding breaks an acceptance criterion, gives a wrong result, loses data, or opens a security hole. **Warning** means anything else worth recording. Only a Blocking finding leads to a REJECT verdict; a delivery with Warnings only is accepted with the Warnings recorded as advisories.

Avoid: priority, P0/P1 (those belong to pull request review), critical, nit.

### Reject cap

The Reject cap is the limit of three rejected deliveries for the same producer and criterion in one Swarm. It counts deliveries, not REJECT posts: two reviewers of one delivery count once, and a REJECT that the Lead settled still counts. The delivery that a REJECT judges is the newest `[done]` of the producer when the verifier's Run started. On the third, the plugin posts a system entry on the Board, and the Lead accepts with a recorded caveat or changes strategy instead of sending another fix round.

Avoid: retry limit, round limit, timeout.

## Projection, views, and audit

### Plan

The Plan is the structured goal, work threads, and per-Member task assignments authored by the Lead for a Swarm. A Plan never stores status fields because the plugin derives all progress from live state.

Avoid: spec, roadmap, status board.

### Stage

The place of the whole team in a sequence, such as "Review, stage 3 of 3". The Lead writes it in the Plan and moves it with a Plan revision; the plugin never derives or moves it. A Plan has at most one Stage, and most have none.

Avoid: phase, status, Wave (a Wave is a dispatch, and starting one moves no Stage).

### Thread id

The identity of a Plan thread across Plan replacements: the optional `id` the Lead writes on the thread, or the thread's title when it has none. Two Plans that carry the same Thread id describe the same thread. A task's identity follows the same rule within its thread. Two threads of one Plan never share a Thread id.

Avoid: thread number, thread index.

### Task owner

A Member that the Plan names in the `owner` of a task. A task has one owner, several, or none. With several it is one task that is done only when each owner has delivered. A Verifier that checks the work is not an owner of it.

Avoid: assignee, responsible, task member.

### Thread start

The moment a thread's derived state first leaves Queued, as recorded by the plugin. It is not when the Plan was written or when the thread was added.

Avoid: thread creation.

### Thread end

The moment a thread's derived state last reaches Done, as recorded by the plugin. A thread that has not reached Done has no Thread end.

Avoid: thread close, thread completion (a verdict is not a Thread end).

### Reopened thread

A thread whose derived state left Done after a Thread end. It keeps its first Thread start; its Thread end moves to the next time it reaches Done.

Avoid: restarted thread.

### Task count

How many units of one Plan task are done out of a known total, such as 78 of 80 screens, as an owner of the task last reported it with a post. It is stored outside of the Plan, the newest one replaces the last, and no state follows from it: a full count does not finish the task.

Avoid: progress (a refused Plan key), estimate, time left.

### Overview

Overview is the deterministic, read-only status projection computed from a Swarm's Plan, Member roster, Runs, and Board posts. The **Overview** tab is the first tab in the Desktop pane.

Avoid: dashboard, narrative report.

### Stall

A Stall occurs on an active Swarm when unfinished work remains, no Member has a confirmed active Run, and idle time reaches `stall_minutes`. Swarm creation, a Board post, or a Run end resets the idle timer.

Avoid: freeze, timeout, crash.

### Last action

A Last action is the kind of the tool that a Member at work runs, with the time of its start, or of the last one that ended, with its time: `read`, `edit`, `run`, `search`, `delegate`, `board` or `other`. It is recorded only while the setting `show_last_action` is on, which is the default. The pane follows within about a second, and the database keeps one a minute. It never says which file, command or result.

Avoid: current action, activity (the time alone), step, status.

### Notice line

A Notice line is the one line that the plugin adds to the next request of a working Member when a new post calls it. It gives the number of the post, never its words or its author, and says that it comes from the plugin. In a Run whose commands hit the time limit of Hermes twice, the line carries one fixed hint, alone or with such a post. The setting `call_notice` turns it off.

Avoid: steer, alert, injected prompt, notification.

### Advice

Advice is one next step that a worker asks for and that the model of the operator's route `advisor` suggests, after it read a shortened copy of the worker's history. It is a suggestion to that worker alone, never an order, and it is not on the Board.

Avoid: review, Verdict, Decision, observer.

### Failure kind

A Failure kind is the one word that says why a Member's latest Run failed: `auth`, `billing`, `limit`, `overload`, `timeout`, `provider`, `refusal` or `unknown`. It comes only from what Hermes classified for that exact Run, never from the text of an error. A Run that recovered or was stopped on purpose has none. The pane shows it as **Failed** with the reason, until a new Run, a retirement or the close; a delivery posted in that Run stands instead. **Interrupted** is another end of a Run and no failure.

Avoid: error message, root cause, status code.

### Running

Running means a confirmed active Run: a Member whose stored Run state is `running` and whose rule is neither `run_unconfirmed` nor `run_interrupted`. The Stall rule and the Swarm list's `running_count` both use this one definition.

Avoid: active, live, busy.

### Stuck

Stuck means that a Member's Run is open but silent: no Board post and no tool activity for 15 minutes, or 1.5 × `stall_minutes` if that is longer. That is the state reason `silent_run` under the rule `run_unconfirmed`. The pane shows it as a Member that must act, with its own word and mark. A Stuck Member does not count as Running. A failed tool call never makes a Member Stuck (ADR 0003). The silence of a Manager counts from the newest sign of life of the Members that it waits for, not of one that the Lead continued.

Avoid: error, crashed, stalled (a Stall is about the whole Swarm).

### Interrupted by a restart

A Member is interrupted by a restart when Hermes started after the last sign of life of its open Run, which is the rule `run_interrupted`. It is calm for `stall_minutes` after that start; then it is a warning under `run_unconfirmed`. Any sign of life or a new Run ends it. It does not count as Running, and it says nothing about whether the Member is dead.

Avoid: crashed, dead, lost.

### Needs you

Needs you is the loud cue that the Lead cannot go on without the operator. It has two causes. The first is a form that is open in the chat of the Lead: a question, or a request to approve a command. It ends with the form. The second is a stalled active Swarm when no Run is open, the Lead is the next actor, the cause is known, and no **Lead told** record is active within `stall_minutes`. While the Lead works or waits in a form, the Stall does not raise it. An open Run of a retired Member does not count, because after a crash nothing may ever end it. The cue of a Stall clears once the Lead starts a turn that is shown the Stall summary and returns after another `stall_minutes` with no new activity. The Lead card of the Overview says it after the role: `Coordinator · Needs you`. Without it that card says only the role: the line under the title of the Swarm says whether the Lead works or is idle.

Avoid: action required, blocked, waiting on operator.

### Your call

Your call is the cue that a Swarm has at least one open Decision that does not wait for the Lead, for its context or its check, so the operator is the one who can move it on. It is separate from **Needs you**, where the operator answers or writes in the chat of the Lead.

Avoid: needs you, blocked, pending approval.

### Needs action

Needs action is every active Swarm where somebody must act next: the operator, by **Your call** or **Needs you**, or else the Lead, by **Needs attention**. A Member that failed counts until its failure is resolved. The pane shows it as a dot on the Overview tab, filled for the operator and a ring for the Lead, and as a filter of the Swarm list. **Your call** adds no dot there, because the Decisions tab has its count.

Avoid: alert, notification, inbox, unread.

### Lead told

Lead told is the record that the Lead started a turn that saw the Stall summary while **Needs you** was on. It is one `lead_turn` audit row per `stall_minutes` window and never claims the operator wrote: the Desktop shows a quiet "Lead told at HH:MM" line while the record is active.

Avoid: acknowledged, replied, answered.

### Lead ended

Lead ended is the state of a stalled Swarm with no open Run, that of a retired Member aside, whose Lead session Hermes has recorded as ended. The Desktop shows it quietly in place of **Needs attention**, with a close command to copy, and the Lead card of the Overview says `Coordinator · Ended`. A Swarm in this state stays active until someone closes it.

Avoid: orphaned, abandoned (a stored Swarm state), dead, closed.

### Stall episode

A Stall episode is one continuous Stall with one cause: the same last activity, newest Member Run, reason, and evidence post. New activity, a new Member Run, or a different cause starts a new Stall episode.

Avoid: incident, alert, occurrence.

### Acknowledged Stall

An Acknowledged Stall is a Stall episode that a viewer explicitly marked as seen in the Desktop. It stops counting towards **Needs attention** for that viewer until a new Stall episode starts. It changes nothing in the Swarm and never hides **Needs you** or a Member that needs attention.

Avoid: dismissed, muted, snoozed, resolved.

### Graph

Graph is the fifth tab in the Desktop pane. It provides two read-only views of a Swarm. **Colony** is a map of Members in cells. **Mentions** is a directed graph of `@mention` and `@all` links between Members. The Colony has one cell per Job around the Lead. With **Group by task** on, which is off by default and needs two Groups of several Members, both views put the Members of a Group together under its title. **Hide retired** is one choice for both views, live and in a Replay: it takes the retired Members off the map, and starts on in an active Swarm that has a Member besides the Lead who is not retired.

Avoid: diagram, canvas, network chart.

### Replay

Replay is the timeline control bar inside the **Graph** tab. It steps through loaded Board posts in `#seq` order over the current Plan, at even pace or real time. Each step can open the matching post on the **Board** tab. At each step the Colony has only the cells of Jobs or Groups that had a Member by then, and with **Hide retired** only those with a Member who had not retired. Posts that arrive during a Replay join it. A Replay waits, paused at its post, while another tab is open, and **Follow** ends it.

Avoid: recording, video, time travel.

### History

History is the sanitized audit trail of Swarm control actions and Plan revisions, stored separately from the Board. It records structural fields such as IDs, Member handles, route names, counts, and Plan hashes, never free text or transcripts. You can view History in the **Raw** tab or with `hermes swarm-board history`.

Avoid: transcript, debug log, raw events.
