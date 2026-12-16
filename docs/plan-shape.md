# Plan Shape

A **Swarm**'s **Plan** is a JSON object with free-form fields, authored by the **Lead** through `swarm_admin(action="start", ...)` or `swarm_admin(action="plan", ...)`. Nothing in the SQLite schema or core validator constrains its fields beyond rejecting status-tracking keys.

## Optional structured shape

When a **Swarm** has work split across threads, the **Lead** can write the **Plan** in this optional shape (`goal` may also stay a plain string):

```json
{
  "goal": {"title": "Make checkout reliable", "summary": "One muted line under the title."},
  "threads": [
    {"title": "Checkout form", "goal": "Keep input predictable",
     "tasks": [{"title": "Rewrite checkout form", "owner": "impl-1"}]}
  ]
}
```

Fields:

- `goal`: either `{"title": "...", "summary": "..."}` (with `summary` optional) or a plain string.
- `threads`: ordered list of work threads. Each thread has a `title`, an optional `goal`, and a `tasks` list.
- `tasks`: ordered list of task objects inside a thread, each with a `title` and an optional `owner`.

## Plan upkeep

- Write the first meaningful **Plan** at start with `swarm_admin(action="start", ...)`.
- Group threads by outcome, not by **Member**.
- Revise the **Plan** with `swarm_admin(action="plan", ...)` only when the goal, roster, or ownership changes.
- Keep acceptance in **Board** posts and checks, never in the **Plan**.

## Ownership and derived state

- **Exact Member match only:** a task's `owner` is matched to the **Swarm**'s **Member** roster by exact **Member** name (for example `"impl-1"`, without `@`). No prefix, case, or fuzzy matching is performed; an unmatched `owner` leaves the task unowned.
- **Grouping only, never identity:** the `owner` string is model-authored metadata used solely to group tasks in the **Overview** and Graph views. Runtime **Member** identity is never read from the **Plan**.
- **No status keys at any depth:** the core validator rejects `status`, `statuses`, `member_status`, `member_statuses`, `state`, and `progress` anywhere in the **Plan** (case-insensitive). Task and thread states are always derived deterministically from the **Overview** projection, the **Member** roster, and **Board** posts.
- **Task state derivation:** each owned task takes its owner's **Overview** status (`done` → Done, `review` → In review, `working` → Running, `needs_attention` → Needs attention, `idle` → Stopped, `queued` → Up next). An unowned task is Up next. When one **Member** owns several tasks, all of them show that **Member**'s current status; task titles are never matched against **Board** post text.
- **Thread state derivation:** if any task needs attention → `Needs attention`; else if any task is running or in review → `Moving`; else if the thread has tasks and every task is done → `Done`; else if any task is stopped → `Stopped`; else `Queued`.
- **Structured thread flag (`structured`):** `planModel` marks each thread `structured: true` when its **Plan** entry carries a `tasks` list or a `goal`, and `false` for label-only threads.
- **Member thread placement:** for views that place each **Member** in one thread, a **Member** belongs to the first thread where it owns a task that is not Done; otherwise the first thread where it owns any task; otherwise no thread.

## Compatibility with earlier Plans

Earlier **Plan** shapes continue to work without migration:

- `goal` as a plain string keeps the same goal text.
- Top-level `tasks` as an object mapping **Member** name to label (`{"impl-1": "schema + WAL"}`) yields one unthreaded task per entry, matched to the roster by exact **Member** name.
- `threads` as a list of label strings (`["storage", "redaction"]`) yields label-only threads with no tasks.
- Any non-**Lead** **Member** in the roster that owns no task in the **Plan** still yields one unthreaded task titled with its handle (`@name`), so a **Swarm** without a **Plan** still shows active work. The **Lead**'s own `coordinator` slot never gets a fallback task.
