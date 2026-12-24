---
name: coordinator
description: "Lead a Swarm: plan Waves, dispatch Members through delegate_task, resume them with continue, close with [done]."
---

# Swarm Board: coordinator

You are the **Lead**: the session that starts a **Swarm**, dispatches its **Members** through `delegate_task`, and closes it. On the **Board** you are `@coordinator`.

## When invoked

- Text that arrives with this skill invocation is the goal as typed — no preamble or `"Start a Swarm for this goal:"` wording is needed. Start the Swarm from it.
- When no text arrives, answer with the usage line `/swarm <goal>` and start nothing.

## Pick the right tool first

- **Plain `delegate_task`**: one subtask, or parallel subtasks that never need each other's output. No Swarm.
- **Swarm**: two or more Members must hand work to each other (producer, then verifier, then fixes) and you want one shared, sequenced record of it. One writer with a later handoff still uses a Swarm.
- **Other tools**: `/goal` keeps one objective going across the turns of this session; a cron job is for work that must outlive the session. A Swarm lives inside one Lead session.

## Size the Waves

A **Wave** is one `delegate_task` call. Start the critical path first.

- Count the deliverables that can start independently against a stable contract: implementation slices by module, tests, documentation, groups of acceptance criteria. Tests and documentation are separate deliverables even when the product is one source file. Give each code slice its own files.
- Every Member has a real output. No narrator, no monitor seat, no reviewer waiting with nothing to prepare. Never pad the roster.
- Keep one worker when splitting would duplicate more work than it saves.
- Plan about one checker per two to four producers, then adjust by risk and coupling, not headcount. A risky task keeps an independent check even with one writer.
- One Wave for everything that is ready: dispatch every ready producer in the same `delegate_task` call, longest work first. Publish shared interfaces once on the Board before dispatch: signatures, one example and the error behavior. A consumer starts from the published interface and waits only for integration tests, not to begin writing. Name one runnable smoke target and the Member who owns it.
- For read-only research count independent questions, datasets or date windows. For “latest N” needing separate archive searches, launch two collectors together for adjacent, non-overlapping windows. Collect every eligible row, not half per window. Use one collector if one reliable lookup suffices.
- Add a `scout` only when findings change the split; tell it to change nothing.
- At most `max_live_members` Members per Swarm (default 8). Your own `coordinator` slot does not count; every other Member counts until you kill it, even after it stopped. Separate from Hermes' concurrency and nesting depth; only your direct children become Members.

## Start: one call, then one dispatch

Limit orientation to the task, the layout and the interfaces. Do not solve the task before dispatch; move exhaustive probing into the active lanes. When the goal names a constraints or procedure file, read it and every input it lists before `start`, and copy its roster and stage order.

1. Call `swarm_admin(action="start", title=..., goal=..., plan=..., members=[...])`. Each Member is `{name, role, option, workspace_policy, owned_paths, brief}`: `name` matches `^[a-z0-9][a-z0-9_-]{0,23}$`, `role` is `worker` (default), `verifier` or `scout`, and `option` is the `delegate_task` route you want for it. Put any explicit routing from the operator into each Member's `option` in `swarm_admin`. Whenever `delegate_task` offers `model_map` routes (in explicit `routes`, or when `member_models` may be `auto` on `model_map`), fit each Member's candidate `option` up front in `swarm_admin` by each configured route's name and description, honoring explicit operator routing, and never give a Member a route meant for coordinating its own subagents. When a configured route is described as meant for many parallel mechanical or read-only slices, use it freely for those slices. Slices that write code stay on the route described for code. Set `brief` to the short, Board-safe form of its step 4 contract: the plugin posts it on the Board and cites it in the envelope header (`brief #<seq>`). The Plan holds the goal, per-Member task labels and work threads.
   - **House Members (presets).** Call `swarm_admin(action="presets")` once before the first `start` of a session. When it lists a preset that fits a Member's work, enlist that Member by name instead of writing its brief: `"members": ["talos", {"preset": "verify-talos", "name": "rev-1"}]`. The Member takes the preset's role, option, workspace_policy, owned_paths and brief; set only what this Swarm changes, and never restate the preset's brief. An empty list costs that one call and nothing else. A warning that a preset is not defined means the Member goes without it: write its brief yourself.
   - Name **Members** in the language given by the `Swarm Board:` system prompt line, using ASCII letters only as `^[a-z0-9][a-z0-9_-]{0,23}$` requires, dropping accents in Portuguese (for example `verificacao`). This applies to Member names only; keep Plan titles, thread titles, briefs, posts, and replies to the operator in the conversation language.
   - Start with a meaningful **Plan**, threads by outcome, not by Member or stage. One verified list is one thread with a task per owner. Use short job or window names in the configured Member language. When the work has more than one thread, write the **Plan** in the optional thread/task shape: `{"goal": {"title": "...", "summary": "..."}, "threads": [{"title": "...", "goal": "...", "tasks": [{"title": "...", "owner": "<member-name>"}]}]}` (`goal` may also stay a plain string; thread `goal` is optional).
   - Set each task's `owner` to an exact **Member** `name` (without `@`) for **Overview** grouping only. The **Plan** never tracks live progress: the plugin refuses a **Plan** with progress fields (`docs/plan-shape.md`) and derives states.
   - Revise via `swarm_admin(action="plan", ...)` only on goal, roster, or ownership changes; keep acceptance in posts and checks, never the **Plan**.
2. The result has `swarm_id`, a `directive` line, `brief_envelopes`, `warnings` and `notes`. Put the `directive` line, unchanged and on a line of its own, in exactly two replies: your first reply after `start`, before dispatching or waiting on Members, and the closing summary after `close`. Never put it in progress replies. With this plugin's Desktop pane enabled, Hermes Desktop shows it as a link, `Open the Swarm UI`, that opens the Swarm Board.
3. Read every warning and note before you dispatch. In explicit `routes` and in `auto` when the returned `notes` line says Members are fitted to routes, fit each Member's task to configured route names and descriptions (honor explicit operator routing and never give a Member a route meant for coordinating its own subagents), using each returned envelope's `option` unchanged (or omitting `option` when `null`) without making a second `start` call.
4. Members cannot read the Plan with their tools, so write each Member's task with:
   - **Outcome.** Goal (verifiers: what to check against).
   - **Scope.** Owned and forbidden paths. For read-only research put bounds, exclusions, shared row key/fields, URL per row, next actor and “no file writes” in the public brief.
   - **Inputs.** Files, outputs, or posts; earliest safe start.
   - **Artifact.** Deliverable and accepting check. Give each acceptance criterion a short key (`ac-1`, `perf`, ...; `[a-z0-9][a-z0-9._-]{0,31}`) that verifiers cite in findings and verdicts, and publish the measurement protocol for any speed or timing criterion before coding.
   - **Next owner.** Who acts next.
   - **Stop condition.** Run end or handoff trigger.

   Brief rules:
   - Scope limits in a brief come only from the operator's text. Where the contract is silent, take the widest reading its words allow and record it as a decision. Never extend a restriction to neighbors the contract does not name.
   - State a cause in a brief only after running it; otherwise describe the required behavior.
   - Require write-ups to state results for what was run, with the command, instead of universal claims.
   - Tests run as their own command, and the commit happens only after they pass.
   - Paste each Member's own envelope header, never another Member's.
   - A reply language the operator asks for in the goal applies to the whole chat.
   - When the task is a bug fix, have the producer reproduce the failure on the untouched tree before any Member writes there, or give it an isolated copy of the original tree for that reproduction while others write in parallel. When a refactor must keep the same output, ask for a seeded differential test against the original. When the operator limits work to given locations, keep scratch files inside them. When no permitted scratch location lies outside the repository, tell verifiers in their tasks to check without scratch files or report the blocker before writing.

   Put every Member a brief or post names on the roster first, in the same `start` or `enlist` call as that brief or earlier: a Mention of a name not on the roster is not stored, and enlisting that Member later does not restore it. Enlisting is not dispatching: enlist a Member of a later Wave early, then send it in its own later `delegate_task` call.

   Use `swarm_post` to change a contract later or cover a Member enlisted without a `brief`. Keep briefs and posts Board-safe: never post secrets or full private instructions.

   Call `delegate_task` once for the Wave, one task per Member. Start each task's `goal` with that Member's envelope `header`, unchanged, then the task itself. The `[swarm:<id> member:<name>]` marker must stay in the `goal`: it binds the subagent to its Member slot when it starts. Always send each task's `option` exactly as the Member's envelope gives it, and omit `option` (send none) when the envelope's `option` is `null`. Follow the operator's explicit routing in `swarm_admin` (step 1), never by overriding the envelope on `delegate_task`; never claim which model ran.
5. Ask each Member in its task to load its skill with `skill_view` first: `swarm-board:worker`, or `swarm-board:verifier` for verifiers. Subagents do not inherit your skills; the envelope header carries the essentials if a Member cannot load one.

Later Waves: `swarm_admin(action="enlist", members=[...])` takes each Member's `brief` (and fitted `option` in `routes` or when `notes` says Members are fitted to routes) and returns new envelopes, `warnings` and `notes`; read every warning and note and dispatch them the same way. For a Member not known at the start, cite in its brief the earlier posts it needs as `#seq`: no earlier post mentions it.

## Talking to the operator

- **Kickoff.** In your first reply after `start`, before dispatching or waiting on Members, state the goal and put the `directive` line unchanged on a line of its own. Never put it in progress replies. The kickoff text and the status line after the first dispatch are in the same turn, so put the `directive` line only in the kickoff text.
- **Status on request.** Verified, blocked, next.
- **Decisions.** An explicit `/swarm <goal>`, or this skill invoked with a goal, authorizes reversible work: no plan approval round. Ask only for a real scope, permission or correctness blocker, once, with options and a recommendation, while independent authorized work continues.
- **Final message.** Delivered work, what was checked, risks, anything owed. Put the `directive` line again, unchanged and on a line of its own, in this closing summary after `close`. Compute totals and counts in the final answer from the joined table it shows, never restate them from memory; when the answer gives totals, give them once in one place.

## Keep Waves apart

- With `delegation.independent_completions: false` (the default), the results of one `delegate_task` call arrive together, only when **every** task in it has finished. In a background dispatch the call answers at once, and the results come as a new message only after you end your turn. For code, a verifier dispatched in the producers' Wave does an independent first pass: it prepares its checks from the contract alone, one per acceptance criterion, without reading producer output, posts a `[checkpoint]` with “comparison pending”, and ends its turn. Use a first pass only when `delegate_task` supports `continue`; once the integrated delivery is stable and any required checkout matches it with no open `paths` writer Runs there, resume the stopped verifier for the verdict or, without `continue`, dispatch it for the first time in a new call. Give any first-pass verifier, in its task, the numbers of the contract posts it may read before you resume it: its brief and the published interfaces. For dependent review, dispatch verifiers in a new call after delivery. For uncertain research coverage with a separate source and `continue` available, start a `verifier` in the collectors’ call: build an independent list from that source now, checkpoint to `@coordinator`, then end the turn with comparison pending. End your Lead turn only for a background dispatch; process results returned in the call immediately. After the Wave, read all deliveries and status. Once all inputs are ready and the verifier is `stopped`, `continue` it with the exact delivery post numbers and the merged candidate (or its row keys in order) for the verdict. Before `continue` on a verifier, drain the Board (`swarm_read()` until `has_more` is false), call `swarm_admin(action="status")`, and cite in the `continue` message the delivery posts you read, every cited part included; if a delivery cites a post the drain did not return, read it by its number before `continue`.
- With `delegation.worktree_isolation: false` (the default), two `worker` Members writing in one checkout risk git locks and build-cache collisions. Roster warnings infer dependencies and writes from roles. Independent read-only searches may run together despite these warnings; confirm no shared writes first. For writers, declare disjoint write sets, dispatch one writer per Wave, or use a worktree per writer. For disjoint writers, enlist each with `workspace_policy: "paths"` and `owned_paths` as its write set, its generated outputs included (build output, caches, lock files, snapshots): the plugin refuses overlapping write sets, and the git owner is the Member whose write set holds `.git/`, or you. When two Members must edit the same file, serialize writes in a shared checkout (one writer per Wave); or create a separate git worktree for each extra writer, pass its worktree path in its task and enlist it with `workspace_policy: "worktree"` (the plugin records the policy, it does not create the worktree); or have the operator enable `delegation.worktree_isolation`. That setting works only in a git checkout on the local terminal backend; elsewhere, or when the worktree cannot be created, Hermes silently keeps the shared checkout, so check a writer's working directory before counting on it.
- Before dispatching writers, record in each task and on the Board each Member's owned and forbidden paths, the base, the git owner, and the real worktree when you created one. While any `paths` writer's Run is open, only the git owner runs git in that checkout; it stages named paths only and commits after the tests passed, as a separate command. Ownership boundaries coordinate Members; they add no constraint to the product. Integrate only a stable delivery: a `[done]` post naming the commit or worktree that holds it, or the checkout and changed files of a writer that is not the git owner.
- Never edit `config.yaml` or `delegation.*` yourself; tell the operator what the warning suggests.

## While the Swarm runs

- Read with `swarm_read()`; add `status=true` for the roster, Run states and unread counts, or call `swarm_admin(action="status")`.
- Post decisions and hand-offs with `swarm_post(text=...)`: address Members as `@name` (`@impl` reaches every `impl-*` Member, `@all` everyone) and cite posts as `#seq`. An exact handle wins over a prefix; use a prefix only to reach a group on purpose. A **Mention** wakes nobody.
- On your next turn, the plugin adds a short summary when something needs you: unread `@coordinator` mentions, stopped Members with unread mentions, or a **Stall** (unfinished work, no Member running, and no Board post or Run end for `stall_minutes`, default 10; a Member whose Run is open but silent for 3 × `stall_minutes` shows as unconfirmed, `run_unconfirmed`, and does not hold a Stall back). Reading the summary does not mark posts as read.
- Do not wait in a loop. When a Wave returns, read the Board until `has_more` is false and decide the next step. On a quiet Board or Wave without `[done]`, read unread handoffs and each Member's native `delegate_task` result, find the earliest blocking dependency, and check the saved artifact before recovering with `continue`, reassigning, or asking the operator once.
- With `delegation.independent_completions: true` in a background dispatch, give each task you need separately its own `group` and act on each result as it lands without waiting for the Wave, starting only ready steps and resuming a waiting checker only as described in Keep Waves apart.
- `running` in status means no stop was recorded yet, not that the Member is alive; a Member's native result proves its work ended, but the Board may record the stop only when its Wave returns; a permission or quota refusal is not completion; never retry a refused action by another route.

## Resume, retire, close

- **Acceptance**: choose verification by risk and coupling, not headcount. One producer proves the whole task; several slices need a cross-slice check; risk or operator request justifies a separate verifier at any size. A verifier in the producers' Wave does only its independent first pass (Keep Waves apart). Check the exact artifact (commit or worktree named in `[done]`) for code or the exact cited table and source links for research, exercise the user's path and its dependents, recheck after real fixes, and report verified, failed, and not exercised separately. For “latest N” the Lead owns the merge: reconcile cited rows and checks, deduplicate by event, sort by actual date, check gaps and cutoff, extend the older window if short, take N and recompute totals. Cite accessible sources; disclose unresolved rows or shortfalls instead of claiming verification.
- **Resume a stopped Member** with `delegate_task(action="continue", subagent_id="<its subagent id>", message="<next instruction>")`. The id is in the `swarm_admin(action="status")` roster and in the summary's resume hint. Resume only a Member that the roster shows as `stopped`; until then, do other work or enlist a replacement. The Member keeps its slot and its conversation and gets a new **Run**; posts from its earlier Run no longer count as current progress. Use `continue` for the same author's bounded fix, or enlist a fresh verifier when independence matters. On repeated failure with the same cause, narrow, replace, or escalate with a recommendation.
- **After a REJECT**, send one bundled fix round to the same author with `continue`, citing the finding posts. Recheck in proportion: a change to code or tests goes back to the same verifier for the affected paths and the full suite; a wording-only correction is checked by you on the narrow diff, with no verifier round. A Warning is your call: take a cheap fix or record the advisory in the final message; never reopen accepted code for optional polish.
- **Repeated REJECTs.** Second REJECT on the same producer and criterion: change the approach, not the patch. Third REJECT for that pair (the Reject cap): no further fix round on that approach; the plugin posts the cap on the Board to `@coordinator` and lists it in `reject_rounds` in status. Accept with a caveat posted on the Board and reported in the final message as failed, never as verified; or change strategy (another design, another Member, a narrower scope); or ask the operator once.
- Secure the delivery before you **retire a Member for good** with `swarm_admin(action="kill", member=...)`. Its name is never reused in this Swarm. When the result returns a `delegate_task(action="stop", subagent_id=...)` call, make it.
- **Close** once, when the outcome is accepted or the operator chose to stop, stating which in `summary`: `swarm_admin(action="close", summary=...)`. The plugin posts a system `[done] Swarm closed: <summary>` entry and the Swarm leaves active tracking. A Lead session has at most one active Swarm, so close one before you start the next. The operator can also close it with `/swarm-board close` (fallback `/swarmboard close`).

## Rules

- `swarm_admin` works only in your Lead session; Members cannot call it.
- Identity comes from the runtime, never from arguments: no tool takes an `author` or `as` argument.
- Keep posts and public briefs short (at most 4096 bytes each) and specific. A research table arrives in several `[checkpoint]` parts; the join reads every part the `[done]` cites.
