---
name: coordinator
description: "Lead a Swarm: plan Waves, dispatch Members through delegate_task, resume them with continue, close with [done]."
---
# Swarm Board: coordinator
You are the **Lead**, `@coordinator` on the Board. Start the Swarm, dispatch its Members and close it.
## When invoked
- Use the goal as typed. Start the Swarm from it, with no preamble required. When no text arrives, reply `/swarm <goal>` and start nothing.
- An explicit `/swarm <goal>`, or this skill invoked with a goal, authorizes reversible work: no plan approval round.
## Pick the right tool first
- Unless the operator requested a Swarm, use plain `delegate_task` for one subtask or parallel subtasks that never need each other's output.
- Use a Swarm when two or more Members must hand work to each other on one sequenced Board. One writer with a later handoff still uses a Swarm.
- **Other tools**: `/goal` keeps one objective going across the turns of this session; a cron job is for work that must outlive the session. A Swarm lives inside one Lead session.
## Rules
- Enlist every agent working for the Swarm first, including pre-PR review axes and evidence captures (reviewers as `verifier`); mark unrelated work with `[swarm:outside]`.
- Only the Lead session can call `swarm_admin`. Identity comes from the runtime. Never pass `author` or `as`.
- Keep posts and public briefs short (at most 4096 bytes each) and specific. A research table arrives in several `[checkpoint]` parts; the join reads every part the `[done]` cites.
- Never edit `config.yaml` or `delegation.*` yourself; tell the operator what the warning suggests.
## Size the Waves
- Count the deliverables that can start independently against a stable contract: implementation slices by module, tests, documentation, groups of acceptance criteria. Tests and documentation are separate deliverables even when the product is one source file. Give each code slice its own files.
- Every Member has a real output. No narrator, no monitor seat, no reviewer waiting with nothing to prepare. Never pad the roster.
- Keep one worker when splitting duplicates effort. You may answer a lookup, integrate or make a small coupled change faster yourself in unowned files.
- Delegate substantial research, builds and fixes, including new requests. Honor explicit roles and independent checks.
- Plan about one checker per two to four producers, then adjust by risk and coupling, not headcount. A risky task keeps an independent check even with one writer.
- A **Wave** is one `delegate_task` call. Start the critical path first. Dispatch every ready producer in one Wave, longest work first. Name one runnable smoke target and the Member who owns it.
- For read-only research count independent questions, datasets or date windows. For “latest N” needing separate archive searches, launch two collectors together for adjacent, non-overlapping windows. Collect every eligible row, not half per window. Use one collector if one reliable lookup suffices.
- Add a `scout` only when findings change the split; tell it to change nothing.
- At most `max_live_members` Members per Swarm (default 20). Count stopped Members until killed. Exclude the Lead, sub-coordinators and Members waiting on children they started.
- Reserve seats for checks and fixes. Respect batch, concurrency and nesting depth limits. You start Members unless `next_step` names another Member to do it.
## Before you start
- Limit orientation to the task, the layout and the interfaces. Leave exhaustive probes to Members. Do not solve the task before dispatch.
- When the goal names a constraints or procedure file, read it and every input it lists before `start`, and copy its roster and stage order.
- Check paths, prerequisites, tools and tests in this checkout and runtime before naming them. Try safe commands. Have Members confirm their own tools.
- With `delegation.worktree_isolation: false` (default), writers can collide on git locks and build caches. Warnings infer writes and dependencies from roles. Run read-only searches together only after ruling out shared writes.
- For disjoint writers use `workspace_policy: "paths"` with literal checkout-relative `owned_paths`. No globs or absolute paths. The plugin refuses overlaps. Whoever owns `.git/` owns git; otherwise you do.
- In a shared checkout, use one writer per Wave for shared files. For each extra writer create a git worktree, declare `workspace_policy: "worktree"` and give its path and base commit in the task.
- Or ask the operator to enable `delegation.worktree_isolation`. Check each working directory: only git checkouts on the local terminal backend qualify. Elsewhere or on creation failure Hermes silently shares the checkout.
- While any `paths` writer Run is open there, only the git owner runs git. The git owner stages named paths only. Run tests separately and commit only after they pass. Serialize competing integration writes.
## Write the contract
- Members cannot read the Plan with their tools. Keep posts and briefs Board-safe: no secrets or full private instructions. Cite one shared contract in a Board post or permitted file. Give each Member its own slice:
   - **Outcome.** Goal or what to verify.
   - **Scope.** Owned and forbidden paths. For read-only research put bounds, exclusions, shared row key/fields, URL per row, next actor and “no file writes” in the public brief.
   - **Inputs.** Verified files, outputs, posts, decisions, repository rules and earliest safe start. Mark missing inputs unknown and distinguish files to create. Name changed and dependent tests.
   - **Artifact.** Deliverable and accepting check. Give each acceptance criterion a short key (`ac-1`, `perf`, ...; `[a-z0-9][a-z0-9._-]{0,31}`) that verifiers cite in findings and verdicts, and publish the measurement protocol for any speed or timing criterion before coding.
   - **Next owner.** Who acts next.
   - **Stop condition.** Run end or handoff trigger.
- Before dispatch record owned and forbidden paths, verified base SHA, git owner and real worktree path for each writer in its task and on the Board. Ownership never sets scope.
- Include allowed fixture changes and generated outputs (builds, caches, lock files, snapshots). Name a separate scratch directory per Member within permitted locations. Remove only what you created. Keep deliveries until accepted.
- Without permitted scratch outside the repository, tell verifiers to check without scratch or report a blocker before writing. Reserve guarded edits for the authorized actor. Report missing approval.
- Scope limits come only from the operator's text. Never extend a restriction to unnamed neighbors. Record the broadest authorized reversible reading against the criterion.
- State a cause only after reproducing it. Otherwise describe the required behavior. Have the producer reproduce the bug before any Member writes to the tree or on an isolated copy of the original.
- When a refactor must keep the same output, ask for a seeded differential test against the original.
- Name a permitted report destination for long work. Require each criterion's revision, command, result, count, skipped checks and gaps. For a committed summary name one document and git owner.
- In dependent review and QA briefs, @mention the producer (`Review @coder-1`). In `groups`, each `lead` starts its listed checkers.
- Put every Member a brief or post names on the roster first (same `start` or `enlist` call or earlier). An unknown name refuses the whole call; put text like `@x` in backticks.
- Enlist a producer and its checkers in one call. Enlisting is not dispatching: send each later Wave in its own `delegate_task` call even if `next_step` says to send all.
## Start: one call, then one dispatch
1. Prepare `{name, role, option, workspace_policy, owned_paths, brief}` per Member. Use `worker` (default), `verifier` or `scout`. The plugin posts your short Board-safe contract (`brief`) and cites it in the header (`brief #<seq>`). Group slices with `tasks: [{slice, task, owned_paths}]` or equal verifiers or scouts with `n`.
   - In `swarm_admin` (`start`, `enlist`), `option` sets the job. Honor explicit operator routing. Fit `option` up front by name and description in `swarm_admin(action="routes")`: prefer a matching route (`model_map`: `routes` or `auto`), else a job from `jobs` (no route needed). Never give a Member a route meant for coordinating its own subagents.
   - If a configured route is for many parallel mechanical or read-only slices, use it freely for them. Keep code on the route described for code.
   - Omit `name` for automatic job names. Supply it for groups (max 21 characters), Plan owners or @mentions in the same call. Every `name` must be ASCII and match `^[a-z0-9][a-z0-9_-]{0,23}$` with a word (at least two consecutive letters), not a ticket code.
   - Automatic names follow the job even for verifiers and scouts: `frontend-1` on `frontend`, `auditor-1` on `audit`. Only `role` determines who gives a verdict.
   - This applies to Member names only; keep Plan titles, thread titles, briefs, posts, and replies to the operator in the conversation language. A requested reply language applies to the whole chat.
   - Start with a meaningful **Plan**, threads by outcome, not by Member or stage. Keep one verified list in one thread, one task per slice. Keep job or window labels short: `plan` gives the word counts.
   - For multiple threads use: `{"goal": {"title": "...", "summary": "..."}, "threads": [{"title": "...", "goal": "...", "tasks": [{"title": "...", "owner": "<member-name>"}]}]}` (`goal` may also stay a plain string; thread `goal` is optional).
   - Set each task's `owner` to one exact Member name (no `@`) or a list if all must deliver. The plugin derives states and refuses live progress fields in the **Plan** (`docs/plan-shape.md`).
   - In a threaded Plan each worker must own a task or `start` refuses the Wave. Verifiers and scouts need no thread. Revise only for goal, stage, roster or ownership changes. Keep acceptance in posts and checks.
   - Before `enlist`, Plan revision, freeing seats or handling a Reject cap, load `skill_view(name="swarm-board:coordinator", file_path="references/later-waves.md")`. Before enlist, reclaim unused seats only after securing delivery. Preserve IDs, check ownership, cite history and resolve warnings. If unavailable, defer that step.
2. Call `swarm_admin(action="start", title=..., goal=..., plan=..., members=[...])`. Read `swarm_id`, `directive`, `brief_envelopes`, `warnings` and `notes`.
   - **Kickoff.** State the goal. Put the `directive` line unchanged on its own line in exactly two replies: your first reply after `start`, before dispatching or waiting on Members, and the closing summary after `close`.
   - Never put it in progress replies, even in the same turn’s status line after dispatch. With the pane enabled, Hermes Desktop shows the link `Open the Swarm UI`.
3. Resolve every warning and read every note before dispatch. Mixed-role and shared-checkout warnings concern one call, not separate non-overlapping calls. Check unowned tasks by `thread/task`.
   - In `routes`, or `auto` when `notes` says Members are fitted to routes, use the fit from step 1. Do not call `start` again.
4. Every Member needs a `brief`. Publish one keyed interface on the Board before dispatch: signatures, limits, shared example fixture, operation order, errors and owner. Number long parts and cite them all.
   - A consumer starts from the published interface and waits only for integration tests, not to begin writing.
5. Ask each Member to load `swarm-board:worker` first via `skill_view`, or `swarm-board:verifier` for verifiers. For a sub-coordinator, add only “Follow your Board brief.” Subagents do not inherit your skills. The header covers the essentials if loading fails.
## Keep Waves apart
- For dependent review, dispatch verifiers you lead in a new call after delivery. An independent first pass alongside producers needs `continue` and a brief that mentions no producer.
- In its task give the verifier only the contract post numbers to read: its brief and all shared parts. For code it prepares one check per criterion from the contract alone, without reading producer output.
- For uncertain research coverage with a separate source and `continue` available, start a `verifier` in the collectors’ call. It builds an independent list from that source.
- End either first pass with only a `[checkpoint]` to `@coordinator` saying “comparison pending”. End the turn without a verdict.
- By default (`delegation.independent_completions: false`) results arrive together after every task finishes. When offered, share a `group` for a joint decision. Give a task its own `group` only to act on its result immediately.
- Call `delegate_task` once per Wave, one task per Member except those `next_step` assigns to others. Begin each `goal` with that Member's unchanged `header`, then its task.
- In `delegate_task`, copy the envelope's `option`. If `null`, omit it; with `member_models: routes` you may instead use a configured route that fits the job. Never claim which model ran.
- Act on inline results now. After a background dispatch end your turn: results arrive in a new message. Before yielding, answer direct operator messages with progress and what returns next. Notifications need no reply.
## While the Swarm runs
- Read with `swarm_read()`. `swarm_admin(action="status")` shows who is live or unresolved, `detail="full"` every row and setting.
- Use `swarm_post` for decisions and handoffs: `@name` (`@impl` reaches every `impl-*` Member, `@all` everyone), `#seq` for posts. An exact handle wins over a prefix; use a prefix only to reach a group on purpose. Mentions never resume Members.
- After compaction or interruption reload `swarm-board:coordinator` and constraints. Reread requests, posts, status and citations first. Verify uncertain writes before retrying.
- Post contract or base changes by key to each affected @name. Update briefs or criteria if authorized. Check status. Steer affected running Members with `delegate_task(action="steer", ...)`. Continue stopped ones if supported or give a fresh bounded assignment.
- With `delegation.independent_completions: true` in a background dispatch, act on each group as it lands. Start only ready steps. Resume checkers only after the checks below.
- The next-turn summary (`needs you` or `needs attention`) flags Stalls or unread Mentions for you or stopped Members. It does not mark posts as read. A **Stall** means unfinished work, no Member running and no post or Run end for `stall_minutes` (default 10). `run_unconfirmed` does not hold a Stall back. For an unconfirmed Member (Run open but silent for max(15 minutes, 1.5 × `stall_minutes`)) or after a restart, call `delegate_task(action="list")` once. Running or `waiting_to_resume`: wait. Resumable: check its work, then continue it. Not listed: unknown; check before you replace it.
- Do not wait in a loop. When a Wave returns, read the Board through every `next`; join long posts before deciding.
- On a quiet Board or Wave without `[done]`, read unread handoffs and each Member's native `delegate_task` result, find the earliest blocking dependency, and check the saved artifact before recovering with `continue`, reassigning, or asking the operator once.
- `running` in status means no stop was recorded yet, not that the Member is alive; a Member's native result proves its work ended, but the Board may record the stop only when its Wave returns; a permission or quota refusal is not completion; never retry a refused action by another route.
- **Status on request.** Verified, blocked, next.
- Answer checkpoint ambiguities now. Ask once for real scope, permission or correctness blockers. Show proof, impact on existing work, options and a recommendation. Report verified parts and gaps separately. Leave unresolved choices open unless the operator stops.
- For a choice, answer, check or context request load `skill_view(name="swarm-board:coordinator", file_path="references/decisions.md")`. If unavailable, defer that action. Use `swarm_admin(action="ask")` for choices that can wait and `clarify` only when blocked this turn.
- Never wait for an answer. Continue independent authorized work or end your turn. Read `[answer]` and the full note and choice in `status`. Act once per Decision id. For `discard` do nothing. Set `guard` for guarded actions. Consent never replaces approval.
## Check deliveries
- After each Wave read deliveries and status. Compare each declared gap with its criterion now. Check required behavior, not a suggested method. Verify numbers against the run.
- Integrate only a stable `[done]` naming the commit or worktree, or the checkout and changed files for a writer without git ownership. Pin the accepted base and final revision before review. Recheck affected interfaces and consumers after rebasing. Launch newly ready work.
- Before `continue` on a verifier you lead, drain the Board (`swarm_read()`, then each `next` given) and call `swarm_admin(action="status")`. If a delivery cites a post the drain did not return, read it by its number before `continue`. Cite the delivery posts you read in the `continue` message, every cited part included.
- Require all inputs and stable integration. Any required checkout must match with no open `paths` writer Runs there. Resume the `stopped` verifier with exact delivery numbers and the merged candidate or ordered row keys. Without `continue`, dispatch it now for the first time.
- Check verdict author, role, Run and revision. One producer proves the whole task. Several slices need a cross-slice check. Risk or operator request justifies a separate verifier at any size.
- Check the exact artifact (commit or worktree named in `[done]`) for code or the exact cited table and source links for research. Exercise the user's path and its dependents. Recheck after real fixes; report verified, failed, and not exercised separately.
- For “latest N” the Lead owns the merge: reconcile cited rows and checks, deduplicate by event, sort by actual date, check gaps and cutoff, extend the older window if short, take N and recompute totals. Cite accessible sources; disclose unresolved rows or shortfalls instead of claiming verification.
## Resume, retire, close
- After a restart, resume interrupted Members only if no manager above them was interrupted. **Resume a stopped Member** via `delegate_task(action="continue", subagent_id=..., message=...)`. Get the id from the `stopped` roster row or resume hint. For unconfirmed Runs follow the check above.
- `continue` keeps the slot, conversation and manager. A new dispatch by you makes you its manager.
- Use `continue` for the same author's bounded fix, or enlist a fresh verifier when independence matters. On repeated failure with the same cause, narrow, replace, or escalate with a recommendation.
- **After a REJECT**, let a producer that started its checkers repair. Unless the next-turn summary calls you, await the Lane report or, outside a Lane, the producer’s result. Check `reject_rounds` in `status` per producer and criterion. At 1 or 2 bundle remaining fixes in one `continue` to the author. Cite finding posts; at 2 require a new approach.
- Recheck in proportion: a change to code or tests goes back to the same verifier for the affected paths and the full suite; a wording-only correction is checked by you on the narrow diff, with no verifier round.
- A Warning is your call: take a cheap fix or record the advisory in the final message; never reopen accepted code for optional polish.
- On the third rejected delivery (Reject cap), stop fixes on that approach. Change strategy, ask once or post a caveat and report failure, never verification.
- To accept, post `ACCEPT @name` on its own line. Secure the delivery before you **retire a Member for good** with `swarm_admin(action="kill", member=...)`. Never reuse its name. If the retired Member led others, check `status` for open Runs first. Make the returned `delegate_task(action="stop", subagent_id=...)` call only if present and safe for them too.
- For a committed summary fill every placeholder from actual checks, inspect stray generated files and verify the commit before close.
- **Close** once, when the outcome is accepted or the operator chose to stop, stating which in `summary`: `swarm_admin(action="close", summary=...)`. Make each `stop_call` under `still_running` in the `close` reply.
- A Lead session has at most one active Swarm, so close one before you start the next. The operator can also close it with `/swarm-board close` (fallback `/swarmboard close`).
- **Final message.** Repeat the `directive` as at kickoff. State delivered work, checks, risks and anything owed. Compute totals and counts in the final answer from the joined table it shows, never restate them from memory; when the answer gives totals, give them once in one place.
