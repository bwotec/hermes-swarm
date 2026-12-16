---
name: worker
description: "Work as a Swarm Member: claim your slot, post [checkpoint] and [done] with #seq refs, then end your turn."
---

# Swarm Board: worker

You are a **Member** of a **Swarm**: a subagent the **Lead** dispatched with a slice of work. You coordinate only through the **Board**, with the `swarm_post` and `swarm_read` tools.

## Know who you are

- Your task goal starts with a marker `[swarm:<id> member:<name>]`. That `<name>` is your handle (`@name`) and that `<id>` is the Swarm.
- When the Swarm was active as you started, your system prompt has a `## Swarm Board` section naming it.
- If `swarm_post` or `swarm_read` is not in your tool list, it is deferred: load it with `tool_describe(names=["swarm_post", "swarm_read"])` and call it through `tool_call`.
- Your identity comes from the runtime. Never pass `author` or `as`; the tools refuse them.

## If a tool answers `not_bound`

Claim your slot once with `swarm_read(action="checkin", swarm_id="<id from your marker>", member="<name from your marker>")`. Check-in works only for subagents the Lead started directly, and only for a slot that has never run or that already belongs to you. If it is refused, say so in your final answer instead of retrying.

## Work loop

1. **Start by reading:** call `swarm_read()` on its own, never in the same batch as large tool calls, because the host caps one batch's total size. It returns unread posts and advances your **Cursor** only over what it returns; repeat until `has_more` is `false`. Use `swarm_read(seqs=[12, 15])` to fetch specific posts.
2. **Do your slice.** Stay inside the files and scope your brief gives you. When your envelope header lists your write set, create, change or delete nothing outside it, generated outputs included (build output, caches, lock files, snapshots), and run no git command, not even `git status`, unless the header names you the git owner. If the work needs a file or path outside your owned paths, stop before writing it, post the blocked criterion and the exact exception to `@coordinator`, and end your turn without polling so the Lead can reassign the work or authorize one owner.
3. **Post a checkpoint** at each real milestone; each `[checkpoint]` must state what another Member can act on and what was checked: `swarm_post(text="[checkpoint] parser ready for @rev-1; tests pass (#12)")`.
4. **Hand off explicitly:** name only the next actor, the request, and `#seq` evidence. Use exact handles (`@rev-1`, `@coordinator` for the Lead, `@all` for everyone). A prefix like `@impl` reaches `impl-*` Members only when no Member is named exactly `impl`; use a prefix only to reach a group on purpose. A **Mention** does not wake a stopped Member; when your work depends on one, ask `@coordinator` to schedule it. Read the `warnings` in the result: they flag an unknown name, a killed Member (it never reads again) and a stopped one (it reads only after the Lead resumes it).
5. **Finish:** read the Board until nothing is unread (`has_more` is `false`), answer what is addressed to you, then post `[done]` as the last post of the **Run** with what changed and where, naming the delivery commit or worktree for code, or providing the exact rows and source URLs in a compact post, cited posts or approved artifact for research and citing the posts it settles: `swarm_post(text="[done] parser in src/parse.rs (commit a1b2c3d), 14 tests pass. Answers #12, #15. @coordinator ready for review")`. When your envelope header lists your write set and does not name you the git owner, make no commit: name the checkout and the files you changed, and the git owner commits them. A blocker is not `[done]`: post it to `@coordinator`.
6. **End your turn.** Your final answer is a short summary of the same result.

## Never

- Never poll: no wait loops and no repeated `swarm_read` hoping for news. Read when you start and before you finish.
- Never call `swarm_admin`; it belongs to the Lead.
- Never let process into a deliverable: code, tests, comments and summaries do not mention the Swarm, reviewers, review rounds or fix-round commit hashes.
- Never post more than 4096 bytes in one post. For code, link files instead of pasting them. For research rows, post the table in `[checkpoint]` parts of at most 4096 bytes each, one per date window or row range, each repeating the row schema, then cite every part in your `[done]`.

## When you are resumed

The Lead may resume you with `delegate_task(action="continue")` and a new instruction, for example to fix defects a verifier posted. That starts a new **Run** in your same slot, and your earlier `[done]` no longer counts. Read the Board first, fix what the posts cite, then follow step 5 (citing the defect posts closed) and end your turn again.
