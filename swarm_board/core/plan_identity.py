"""Identity rule for Plan threads and tasks: optional ``id``, otherwise ``title``.

A thread's identity is its ``id`` when it has one, otherwise its ``title``. A task's identity is
its ``id`` when it has one, otherwise its ``title`` within its thread. Two threads of the same
identity, or two tasks of the same identity in one thread, are refused.
"""

from __future__ import annotations

from collections.abc import Container, Mapping
from typing import Any


def entry_id(entry: Mapping[str, Any]) -> str | None:
    """A thread or task mapping's non-blank string ``id``, or None when absent."""
    raw = entry.get("id")
    if isinstance(raw, str) and raw.strip():
        return raw
    return None


def entry_title(entry: Mapping[str, Any]) -> str | None:
    """A thread or task mapping's non-blank string ``title``, or None when absent."""
    raw = entry.get("title")
    if isinstance(raw, str) and raw.strip():
        return raw
    return None


def thread_identity(thread: Mapping[str, Any]) -> str | None:
    """A thread's identity: its ``id`` when it has one, otherwise its ``title``."""
    return entry_id(thread) or entry_title(thread)


def task_identity(task: Mapping[str, Any]) -> str | None:
    """A task's identity: its ``id`` when it has one, otherwise its ``title`` within its thread."""
    return entry_id(task) or entry_title(task)


def task_owners(task: Any, member_names: Container[str] | None = None) -> tuple[str, ...]:
    """The names in ``owner`` of one Plan task, which is one name or a list, each once and in order.

    With ``member_names``, only those on the roster. Every reader of ``owner`` goes through here.
    """
    raw = task.get("owner") if isinstance(task, Mapping) else None
    if isinstance(raw, str):  # nearly every task, and this runs for all of them inside the write lock
        return (raw,) if raw and (member_names is None or raw in member_names) else ()
    if not isinstance(raw, list):
        return ()
    names = dict.fromkeys(name for name in raw if isinstance(name, str) and name)
    return tuple(names if member_names is None else (name for name in names if name in member_names))


def _id_problem(entry: Mapping[str, Any], label: str) -> str | None:
    if "id" not in entry:
        return None
    raw = entry["id"]
    if not isinstance(raw, str) or not raw.strip():
        return f"{label} id must be a non-empty string"
    return None


def _thread_label(identity: str | None, index: int) -> str:
    return identity if identity is not None else f"#{index + 1}"


def _task_problem(tasks: list[Any], thread_label: str) -> str | None:
    seen_tasks: set[str] = set()
    for task in tasks:
        if not isinstance(task, Mapping):
            continue
        problem = _id_problem(task, "Plan task")
        if problem is not None:
            return problem
        identity = task_identity(task)
        if identity is None:
            continue
        if identity in seen_tasks:
            return (
                f"Plan has duplicate task identity {identity!r} in thread {thread_label!r}: "
                "give each task in that thread a unique id or title"
            )
        seen_tasks.add(identity)
    return None


def plan_identity_problem(plan: Mapping[str, Any]) -> str | None:
    """Return the first identity problem in ``plan``, or None when its identities are valid.

    Thread entries are checked across the Plan; task entries are checked within their thread.
    Non-mapping legacy entries without an identity are left to the existing free-form Plan rules.
    """
    threads = plan.get("threads")
    if not isinstance(threads, list):
        return None
    seen_threads: set[str] = set()
    for index, thread in enumerate(threads):
        tasks: Any = None
        if isinstance(thread, Mapping):
            problem = _id_problem(thread, "Plan thread")
            if problem is not None:
                return problem
            identity = thread_identity(thread)
            tasks = thread.get("tasks")
        elif isinstance(thread, str):
            identity = thread if thread.strip() else None
        else:
            continue
        label = _thread_label(identity, index)
        if identity is not None:
            if identity in seen_threads:
                return (
                    f"Plan has duplicate thread identity {identity!r}: give each thread a unique id or title"
                )
            seen_threads.add(identity)
        if isinstance(tasks, list):
            problem = _task_problem(tasks, label)
            if problem is not None:
                return problem
    return None
