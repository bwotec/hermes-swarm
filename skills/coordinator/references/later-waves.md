# Later Waves

## Revise the Plan

- Revise via `swarm_admin(action="plan", plan=...)` only for goal, stage, roster or ownership changes; keep acceptance in posts and checks, never the **Plan**. Send the whole Plan. Set `stage` in the Plan at `start` or `plan` when the team moves together. Keep it in later revisions to retain the stage; omit it to clear it. When you revise the Plan, keep each thread's `id` or title so its times continue; to rename a thread, give it an `id` first.
- Aim for a goal title of 4 to 8 words, a summary up to 12, thread titles of 1 to 4 and tasks of 2 to 6. A note about long labels is advice for the next ones: rename nothing for it.
- When the work outgrows the title of the Swarm, call `swarm_admin(action="title", title=...)`. The Plan and the goal stay.
- Check `start`, `enlist` and `plan` warnings for tasks without an owner by `thread/task`. Resolve them before dispatch. If an owner of a shared task was retired before delivering or after a rejected delivery, the task stays open until you replace that name in the `owner` list with `swarm_admin(action="plan", plan=...)`.

## Enlist

Later Waves: before `swarm_admin(action="enlist", members=[...])`, follow the checklist below. Give each Member a `brief` and fit its `option` as at `start`. In `routes` or when `notes` says Members are fitted to routes, prefer a matching route over a job without one. After `enlist`, read every warning and note in `warnings` and `notes`, resolve warnings, then dispatch from the new envelopes as in the first Wave.
- Give each Member its Plan `thread` (existing `id` or title, or a new title) and optionally its `task` (existing `id` or title in that thread, or a new title; default: the Member's name). In a threaded Plan, `enlist` adds new threads and tasks. If a matched task lists this Member, `enlist` keeps all owners. Otherwise it refuses the match if another Member on the roster owns the task, or assigns it to this Member if none does.
- In a threaded Plan, `enlist` refuses a worker without a `thread` unless it already owns a task; verifiers and scouts need no thread.
- Use `swarm_admin(action="routes")` to compare `routes` with `jobs` that need no route. With `member`, look for a suggested route. Free quota is unknown. After `start` or `enlist`, `notes` lists the jobs without a route of their own and says what they run on. The job stays the same.
- For a Member not known at the start, cite in its brief the earlier posts it needs as `#seq`: no earlier post mentions it.
- In a group, each slice goes into a numbered Member’s public brief with the shared text. Each gets a Plan task. Give workers disjoint `owned_paths` or separate worktrees.
- Apply the first Wave’s contract, write checks and dispatch rules. Check `not_dispatched` in short status for Members still awaiting dispatch.

## Free seats

- Check status and outstanding handoffs. Retire only Members whose delivery is secure and whose slot you no longer need for fixes or checks. Keep worktrees that anyone still uses.

## At the Reject cap

- Check `reject_rounds` in status and the Board notice to `@coordinator`. Count by producer and criterion.
- For example, if three distinct deliveries by the same producer fail the same parser criterion, switch designs, assign a different Member or narrow the scope with permission. Another patch on that approach is not an option.
- If you accept with a caveat, post it on the Board and report that criterion as failed in the final message, never as verified. Otherwise change strategy or ask the operator once.
