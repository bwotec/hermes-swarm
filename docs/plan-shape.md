# Plan Shape

A **Swarm**'s **Plan** is a JSON object with free-form fields, authored by the **Lead** through `swarm_admin(action="start", ...)` or `swarm_admin(action="plan", ...)`. Nothing in the SQLite schema or core validator constrains its fields beyond rejecting status-tracking keys, duplicate thread or task identities, and a wrong `stage`.

## Optional structured shape

When a **Swarm** has work split across threads, the **Lead** can write the **Plan** in this optional shape (`goal` may also stay a plain string):

```json
{
  "goal": {"title": "Make checkout reliable", "summary": "One muted line under the title."},
  "stage": {"name": "Review", "position": 3, "total": 3},
  "threads": [
    {"id": "checkout-form", "title": "Checkout form", "goal": "Keep input predictable",
     "tasks": [{"id": "rewrite-form", "title": "Rewrite checkout form", "owner": "impl-1"}]}
  ]
}
```

Fields:

- `goal`: either `{"title": "...", "summary": "..."}` (with `summary` optional) or a plain string.
- `stage`: optional, one for the whole Plan. See [Stage](#stage).
- `threads`: ordered list of work threads. Each thread has a `title`, an optional `id`, an optional `goal`, and a `tasks` list.
- `tasks`: ordered list of task objects inside a thread, each with a `title`, an optional `id`, and an optional `owner`: one **Member** name, or a list of names when several **Members** make one delivery together. See [Several owners](#several-owners).

### Length of the labels

The pane is narrow, so short labels are easier to scan: goal title 4 to 8 words, summary up to 12, thread title 1 to 4, task title 2 to 6. A goal that is a plain string counts as its title.

This is a guide, not a rule. When `start`, `enlist` or `plan` brings labels over these lengths, the answer has one line in `notes` for all of them, and every label is stored whole. Only new and changed labels count: a label that the previous **Plan** already had gets no advice again, and an `id`, an `owner` or a thread `goal` never does. A word is a piece between spaces with at least one letter or digit, in every language.

### Stage

When the whole team goes through a sequence, such as preparation, work and review, the **Lead** can say where it stands: `"stage": {"name": "Review", "position": 3, "total": 3}`. The **Overview** shows `Review, stage 3 of 3` right under the goal.

- `name` is a non-blank string. `position` and `total` are whole numbers, and `position` is from 1 to `total`. `start` and `plan` refuse anything else and say what to send.
- Only the **Lead** moves it, with a **Plan** revision. A new Wave, a `[done]` or a finished thread never does.
- Leave `stage` out when groups move at different speeds. A **Plan** without it shows nothing, and a revision that leaves it out removes the line.
- A revision that changes only the stage keeps the identity keys, the times and the owners of all threads and tasks.
- A **Plan** stored before this field may hold a `stage` of another shape. It opens as before and shows nothing.

### Thread and task identity

- A thread's identity is its `id` when it has one, otherwise its `title`.
- A task's identity is its `id` when it has one, otherwise its `title`, within its thread.
- Two entries share an identity when their identities are equal, whichever source each one uses. The same task identity in two different threads is allowed.
- A Plan in which two threads share an identity, or two tasks in one thread share an identity, is refused with a message naming the duplicate.
- `id` is an optional non-empty string on a thread or task; Plans without any `id` keep working as before, with titles as identities.

### Times across a Plan revision

- On a Plan revision, a thread matches the previous Plan's thread by `id` when the previous one had that `id`, otherwise by title. Tasks match the same way within the matched thread.
- A matched thread or task keeps its identity key and its recorded times. A thread that first gains an `id` while keeping its title keeps its times when renamed later; a task that moves to another thread is a new task and starts fresh.
- Only the transitions caused by Board writes are recorded: leaving Queued (start), reaching Done (end), and leaving Done again (reopen). Swarms created before this release show no times.
- A label-only thread without tasks has no derived state: it records no transitions and shows no times, and its key stays for a later structured revision.

## Plan upkeep

- Write the first meaningful **Plan** at start with `swarm_admin(action="start", ...)`.
- Group threads by outcome, not by **Member**.
- Revise the **Plan** with `swarm_admin(action="plan", ...)` only when the goal, roster, or ownership changes.
- When the **Plan** has threads, `start` and `enlist` refuse the whole Wave before writing anything if any new `worker` would own no task in any thread. The error lists the threads (id and title) and tasks without an owner. Verifiers and scouts need no thread. At `start`, set `owner` on at least one task per worker in the **Plan** itself.
- At `swarm_admin(action="enlist", ...)`, give each worker that does not already own a task a `thread` (the `id` or `title` of an existing thread, or a new title) and optionally a `task` (`id` or `title` of an existing task in that thread, or a new title; default: the **Member**'s name). The plugin assigns a matched task to the **Member**, refusing one already owned by another **Member** (a task whose list names this **Member** stays as it is), or appends `{"title": <task>, "owner": <name>}` to a matched or new thread in the same call, and records the change as a **Plan** revision. A **Plan** without threads is never converted, and the result warns about every enlisted **Member** left in no thread.
- A group (`tasks` in an entry of `members`) places its **Members** itself, at `enlist` and also at `start`: in the `thread` of the group, or in a thread with the name of the group.
- Keep acceptance in **Board** posts and checks, never in the **Plan**.

## Ownership and derived state

- **Exact Member match only:** a task's `owner` is matched to the **Swarm**'s **Member** roster by exact **Member** name (for example `"impl-1"`, without `@`). No prefix, case, or fuzzy matching is performed; an unmatched `owner` leaves the task unowned, and so does a list in which no name matches.
- **Grouping only, never identity:** the `owner` string is model-authored metadata used solely to group tasks in the **Overview** and Graph views. Runtime **Member** identity is never read from the **Plan**.
- `start`, `enlist` and `plan` warn about tasks without an owner as `thread/task`, using each entry's `id` or, if absent, `title`. Tasks for later Waves may stay unassigned. A task that has an owner and also names somebody who is not on the roster gets a warning of its own, with those names.
- **No status keys at any depth:** the core validator rejects `status`, `statuses`, `member_status`, `member_statuses`, `state`, and `progress` anywhere in the **Plan** (case-insensitive). Task and thread states are always derived deterministically from the **Overview** projection, the **Member** roster, and **Board** posts.
- **Task state derivation:** each task with one owner takes its owner's **Overview** status (`done` → Done, `review` → In review, `working` → Running, `needs_attention` → Needs attention, `idle` → Stopped, `queued` → Up next). An unowned task shows **No owner**, unless it names [several owners](#several-owners). When one **Member** owns several tasks, all of them show that **Member**'s current status; task titles are never matched against **Board** post text.
- **Thread state derivation:** if any task needs attention → `Needs attention`; else if any task is running or in review → `Moving`; else if the thread has tasks and every task is done → `Done`; else if any task is stopped → `Stopped`; else `Queued`.
- **Structured thread flag (`structured`):** `planModel` marks each thread `structured: true` when its **Plan** entry carries a `tasks` list or a `goal`, and `false` for label-only threads.
- **Member thread placement:** for views that place each **Member** in one thread, a **Member** belongs to the first thread where it owns a task that is not Done; otherwise the first thread where it owns any task; otherwise no thread.

### Several owners

`"owner": ["writer-1", "coder-1"]` gives one task to both. The task is one row and counts once in every total, and it is done only when each of them has delivered.

- A name that is repeated in the list counts once. A list with one name works exactly like that name alone.
- The state comes from all names, by the first line that fits:

  | Owners | Task |
  |---|---|
  | one needs attention | Needs attention |
  | one is running | Running |
  | one is in review | In review |
  | all are done | Done |
  | one stopped, or was retired before delivering | Stopped |
  | otherwise | Up next |

- The **Overview** shows up to three names, or the first two and a count that lists the rest on hover, on keyboard focus and for a screen reader. From the first delivery on it marks who delivered and says who is missing.
- An owner that was retired without a `[done]` that stands (it posted none, a later Run made it old, or it got a REJECT that the **Lead** did not settle) never delivers. A later Run that completes without a post and without such a REJECT leaves the `[done]` standing. The row says so at once, and the task stays open until the **Lead** replaces or removes the name with one **Plan** revision. The task keeps its identity key and its times. A task with a single owner shows Done after a retirement, as before.
- A name that is not on the roster holds the task open too, and the row says so. When no name of the list is on the roster yet, the row still names them, or the first two and a count, under **Up next** and never as **No owner**. The warning about tasks without an owner still lists that task.
- The time of the task ends when the last owner delivers. It opens again when one of them has to repair, and ends once more when the **Lead** settles the REJECT with an ACCEPT.
- Each owner is placed in one thread by the rule above. In the Colony the task is in the cell of each owner's job, once in each.
- Checking the work makes nobody an owner: a `verifier` is an owner only when the **Plan** names it.

## Compatibility with earlier Plans

Earlier **Plan** shapes continue to work without migration:

- `goal` as a plain string keeps the same goal text.
- Top-level `tasks` as an object mapping **Member** name to label (`{"impl-1": "schema + WAL"}`) yields one unthreaded task per entry, matched to the roster by exact **Member** name.
- `threads` as a list of label strings (`["storage", "redaction"]`) yields label-only threads with no tasks.
- Any non-**Lead** **Member** in the roster that owns no task in the **Plan** still yields one unthreaded task titled with its handle (`@name`), so a **Swarm** without a **Plan** still shows active work. The **Lead**'s own `coordinator` slot never gets a fallback task.
