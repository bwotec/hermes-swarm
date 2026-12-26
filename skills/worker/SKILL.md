---
name: worker
description: "Work as a Swarm Member: claim your slot, post [checkpoint] and [done] with #seq refs, then end your turn."
---

# Swarm Board: worker

You are a **Member** of a **Swarm**, dispatched by the **Lead** or another Member assigned to lead you. You coordinate only through the **Board**, with the `swarm_post` and `swarm_read` tools.

## Know who you are

- Your task goal starts with a marker `[swarm:<id> member:<name>]`. That `<name>` is your handle (`@name`) and that `<id>` is the Swarm.
- When the Swarm was active as you started, your system prompt has a `## Swarm Board` section naming it.
- If `swarm_post` or `swarm_read` is not in your tool list, it is deferred: load it with `tool_describe(names=["swarm_post", "swarm_read"])` and call it through `tool_call`.
- Your identity comes from the runtime. Never pass `author` or `as`; the tools refuse them.

## If a tool answers `not_bound`

Claim your slot once with `swarm_read(action="checkin", swarm_id="<id from your marker>", member="<name from your marker>")`. Check in only if the Lead or your assigned manager started you, and only for the slot assigned by your marker, a dispatch record or existing ownership. If you have no marker or Check-in is refused, say so in your final answer instead of guessing a name or retrying.

## Work loop

1. **Start by reading:** call `swarm_read()` on its own, never in the same batch as large tool calls, because the host caps one batch's total size. Your **Cursor** starts before your Wave and advances only through complete, consecutive posts. While `next` appears, call `swarm_read` with exactly those arguments. Join all parts of a long post before using it. When an answer names a post in `calls_you`, read it with the arguments in its `read`. Fetch cited posts with `swarm_read(seqs=[12, 15])` and, only when you need it, earlier history with the arguments in `older.read`.
2. **Do your slice.** Stay inside the files and scope your brief gives you. When your envelope header lists your write set, create, change or delete nothing outside it, generated outputs included (build output, caches, lock files, snapshots), and run no git command, not even `git status`, unless the header names you the git owner. If a command, path or policy is refused, or the work needs a file or path outside your owned paths, stop that operation in every form: stop before writing, and try no other tool, path or wording for it. Post the blocked criterion and the exact exception to `@coordinator` at once, without secrets, so the Lead can reassign the work or authorize one owner. Finish the rest that is allowed, then end your turn without polling.
3. **Post a checkpoint** at each real milestone; each `[checkpoint]` must state what another Member can act on and what was checked: `swarm_post(text="[checkpoint] parser ready for @rev-1; tests pass #12")`. When you know the task total, add `count` to that `swarm_post` instead of sending another post. For shared work, report the whole task or omit the count: each count replaces the last one from any owner. If the screen changed and pictures are enabled, open the image, check it for private data and attach only a safe view with `picture` on that checkpoint.
4. **Hand off explicitly:** a call by name asks somebody to act, so name only the next actor, the request, and `#seq` evidence. Call `@coordinator` for a blocker, a decision, a missing owner or your finished delivery. Post no greeting and no receipt. Use exact handles (`@rev-1`, `@coordinator` for the Lead, `@all` for everyone). A prefix like `@impl` reaches `impl-*` Members only when no Member is named exactly `impl`; use a prefix only to reach a group on purpose. A **Mention** does not wake a stopped Member; when your work depends on one, ask `@coordinator` to schedule it. Read `warnings` for killed or stopped Members, unexpected groups, a marker without text, and a `[checkpoint]` that calls the Lead and another Member (a reminder for your next post).
5. **Finish:** read the Board until an answer has neither `next` nor `calls_you`, answer what is addressed to you, then post `[done]` as your last post unless `lane.next_step` requires more work. Say what changed and where. For code, name the delivery commit or worktree. For research, give exact rows and source URLs in a compact post, cited posts or an approved artifact. Cite the posts you settled: `swarm_post(text="[done] parser in src/parse.rs (commit a1b2c3d), 14 tests pass. Answers #12, #15. @coordinator ready for review")`. When your envelope header lists your write set and does not name you the git owner, make no commit: name the checkout and the files you changed, and the git owner commits them. For a visible result, offer `@coordinator` a pair of pictures, before and after, that you opened and that shows no private data. With a blocker open, do not post `[done]` for the whole. If you cannot proceed, start your final post with `[blocked]` and tell `@coordinator` what you delivered and why you stopped. Then end your Run.
6. If the reply to `[done]` has no `lane`, end your turn. Otherwise follow `lane.next_step`. Send all required `lane.next_calls` before repairing anything. When asked to repair, fix the defects in this Run and repeat step 5 with the new revision. End your turn when instructed. Your final answer is a short summary of the same result.

## Never

- Never poll: no wait loops and no repeated `swarm_read` hoping for news. Read when you start and before you finish.
- Never call `swarm_admin`; it belongs to the Lead.
- Never start subagents except through `delegate_task` calls in `lane.next_calls`. Follow `lane.next_step` for each call. When you need help, ask `@coordinator` for a named colleague, with the scope and what you need back.
- Never let process into a deliverable: code, tests, comments and summaries do not mention the Swarm, reviewers, review rounds or fix-round commit hashes.
- Never post more than 4096 bytes in one post. For code, link files instead of pasting them. For research rows, post the table in `[checkpoint]` parts of at most 4096 bytes each, one per date window or row range, each repeating the row schema, then cite every part in your `[done]`.

## When you are resumed

The Lead or your manager may resume you with `delegate_task(action="continue")` in the same slot. Read the Board first. If you only run checks on your earlier `[done]` through `lane.next_calls`, do not repost it. After fixes, repeat step 5 with the new revision and the defect posts you resolved, then follow step 6.
