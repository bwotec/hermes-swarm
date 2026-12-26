"""Place enlisted Members in Plan threads (pure functions over the optional thread/task shape)."""

from __future__ import annotations

from collections.abc import Collection, Iterator, Mapping, Sequence
from typing import Any

from .models import ValidationError
from .plan_identity import entry_id, entry_title, task_identity, task_owners, thread_identity


def plan_has_threads(plan: Mapping[str, Any]) -> bool:
    """True when the Plan uses the thread/task shape: a non-empty list of thread objects."""
    threads = plan.get("threads")
    return (
        isinstance(threads, list)
        and bool(threads)
        and all(isinstance(t, Mapping) and isinstance(t.get("tasks", []), list) for t in threads)
    )


def thread_labels(plan: Mapping[str, Any]) -> list[str]:
    labels = []
    for index, thread in enumerate(plan["threads"], 1):
        identity = thread_identity(thread) or f"#{index}"
        title = entry_title(thread)
        labels.append(f"{identity} ({title})" if title and title != identity else identity)
    return labels


def _labelled_tasks(plan: Mapping[str, Any]) -> Iterator[tuple[str, Mapping[str, Any]]]:
    """Each task object of a threaded Plan with its label ``thread/task``, by identity or position."""
    if not plan_has_threads(plan):
        return
    for index, thread in enumerate(plan["threads"], 1):
        label = thread_identity(thread) or f"#{index}"
        for position, task in enumerate(thread.get("tasks", []), 1):
            if isinstance(task, Mapping):
                yield f"{label}/{task_identity(task) or f'#{position}'}", task


def ownerless_tasks(plan: Mapping[str, Any], member_names: Collection[str]) -> list[str]:
    """List unassigned tasks by identity, including those whose owners are all not on the roster."""
    return [label for label, task in _labelled_tasks(plan) if not task_owners(task, member_names)]


def half_known_tasks(plan: Mapping[str, Any], member_names: Collection[str]) -> list[str]:
    """List tasks that have an owner and also name some that are not on the roster, with those names."""
    found = []
    for label, task in _labelled_tasks(plan):
        unknown = [name for name in task_owners(task) if name not in member_names]
        if unknown and task_owners(task, member_names):
            found.append(f"{label} ({', '.join(unknown)})")
    return found


def _match_thread(threads: Sequence[Mapping[str, Any]], reference: str) -> int | None:
    """Index of the thread whose identity is ``reference``, else an id-bearing title match."""
    for index, thread in enumerate(threads):
        if thread_identity(thread) == reference:
            return index
    for index, thread in enumerate(threads):
        if entry_id(thread) is not None and entry_title(thread) == reference:
            return index
    return None


def _match_task(tasks: Sequence[Any], reference: str) -> int | None:
    """Index of the task whose identity is ``reference``, else an id-bearing title match."""
    for index, task in enumerate(tasks):
        if isinstance(task, Mapping) and task_identity(task) == reference:
            return index
    for index, task in enumerate(tasks):
        if isinstance(task, Mapping) and entry_id(task) is not None and entry_title(task) == reference:
            return index
    return None


def place_in_threads(
    plan: Mapping[str, Any],
    placements: Sequence[tuple[str, str, str]],
    *,
    member_names: Collection[str],
) -> dict[str, Any] | None:
    """Place each ``(member, thread, task)`` by identity, assigning a matched task or adding one.

    A thread is resolved by ``thread_identity`` (its ``id`` when it has one, else its title) and
    accepts either the id or the title of an entry that has an id; a task is resolved the same
    way within that thread. A matched task gets the Member as owner, keeping its id, title and
    other fields; a task owned by a different Member in ``member_names`` (the roster including
    this enlist batch) is refused, while a task whose owners are all unmatched is treated as
    unowned. A new string adds a thread or task; a Plan without threads is never converted.
    """
    if not placements or not plan_has_threads(plan):
        return None
    threads: list[dict[str, Any]] = [dict(thread) for thread in plan["threads"]]
    changed = False
    for member, thread_ref, task_ref in placements:
        thread_index = _match_thread(threads, thread_ref)
        if thread_index is None:
            target: dict[str, Any] = {"title": thread_ref, "tasks": []}
            threads.append(target)
            changed = True
        else:
            target = threads[thread_index]
        raw_tasks = target.get("tasks")
        tasks: list[Any] = list(raw_tasks) if isinstance(raw_tasks, list) else []
        task_index = _match_task(tasks, task_ref)
        if task_index is None:
            tasks = [*tasks, {"title": task_ref, "owner": member}]
            target["tasks"] = tasks
            changed = True
            continue
        existing = tasks[task_index]
        assert isinstance(existing, Mapping)
        if member in task_owners(existing):
            continue
        if owners := task_owners(existing, member_names):
            thread_label = thread_identity(target) or entry_title(target) or thread_ref
            task_label = task_identity(existing) or entry_title(existing) or task_ref
            raise ValidationError(
                f"Plan task {task_label!r} in thread {thread_label!r} is already owned by "
                f"{', '.join(repr(owner) for owner in owners)}",
                step="Name another task, or first give this one another owner with "
                'swarm_admin(action="plan").',
            )
        tasks = [*tasks[:task_index], {**existing, "owner": member}, *tasks[task_index + 1 :]]
        target["tasks"] = tasks
        changed = True
    if not changed:
        return None
    return {**plan, "threads": threads}


def members_in_no_thread(plan: Mapping[str, Any], names: Sequence[str]) -> list[str]:
    """Names, in order, that own no task inside any Plan thread."""
    owners: set[str] = set()
    threads = plan.get("threads")
    for thread in threads if isinstance(threads, list) else ():
        tasks = thread.get("tasks") if isinstance(thread, Mapping) else None
        for task in tasks if isinstance(tasks, list) else ():
            owners.update(task_owners(task))
    return [name for name in names if name not in owners]
