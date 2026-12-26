"""How many units of a Plan task are done, as an owner of the task reports it with a post.

The count never enters the Plan. It is one audit row for each stable task key, and the next count of the task
overwrites it: a renamed task keeps its count, a removed one loses it, and no older number can come back.
"""

from __future__ import annotations

import json
import sqlite3
from collections.abc import Callable, Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass
from typing import Any

from .models import TASK_COUNT_ACTION, MessageRecord, ValidationError, first_of
from .plan_state import DerivedTask, PlanKeyRow, derive_plan
from .redact import serialize_audit_detail


@dataclass(frozen=True, slots=True)
class TaskCount:
    """`done` of `total` units, for the task named `task` or for the only one of the author."""

    done: int
    total: int
    unit: str
    task: str | None = None


@dataclass(frozen=True, slots=True)
class KeyedTask:
    """A task of the current Plan that has an identity, with its stable key."""

    key: str
    thread: str
    identity: str
    task: DerivedTask

    @property
    def path(self) -> str:
        return f"{self.thread} / {self.identity}"


MAX_TOTAL = 1_000_000_000
MAX_UNIT_CHARS = 24
_MAX_LISTED = 10
_FORM = (
    'Send count as {"done": 78, "total": 80, "unit": "screens"} with the numbers of your task, '
    "and leave it out while the total is not known."
)


def parse_count(raw: Any) -> TaskCount:
    """The `count` that came with a post. Only its form is checked here, not whose task it names."""
    if not isinstance(raw, Mapping):
        raise ValidationError("count must be an object", step=_FORM)
    if unknown := [str(name) for name in raw if name not in ("done", "total", "unit", "task")]:
        raise ValidationError(f"count does not take: {first_of(unknown, 5)}", step=_FORM)
    done, total, unit, task = (raw.get(name) for name in ("done", "total", "unit", "task"))
    if type(done) is not int or type(total) is not int:
        raise ValidationError("count.done and count.total must be whole numbers", step=_FORM)
    if not 1 <= total <= MAX_TOTAL or not 0 <= done <= total:
        raise ValidationError(
            f"count.total must be from 1 to {MAX_TOTAL}, and count.done from 0 to count.total", step=_FORM
        )
    unit = unit.strip() if isinstance(unit, str) else ""
    if not unit or len(unit) > MAX_UNIT_CHARS or not unit.isprintable():
        raise ValidationError(f"count.unit must be one line of 1 to {MAX_UNIT_CHARS} characters", step=_FORM)
    if task is not None and not isinstance(task, str):
        raise ValidationError("count.task must be the title or the id of a task", step=_FORM)
    return TaskCount(done, total, unit, task)


def keyed_tasks(
    plan: Mapping[str, Any], keys: Sequence[PlanKeyRow], roster: Iterable[str] = ()
) -> Iterator[KeyedTask]:
    """The tasks that can have a count: those with a key, whoever owns them. Their `owners` are known only
    among `roster`, which a reader leaves out: a count that was stored is shown under any owner."""
    threads = {row.position: row.thread_key for row in keys if row.task_key == ""}
    # By identity, because a thread without tasks keeps the keys of its old ones at their old positions.
    tasks = {(row.thread_key, row.task_identity): row.task_key for row in keys if row.task_key != ""}
    for thread in derive_plan(plan, dict.fromkeys(roster, "")):
        if not thread.included or thread.identity is None:
            continue
        for task in thread.tasks:
            key = tasks.get((threads.get(thread.position, ""), task.identity or ""))
            if key is not None and task.identity is not None:
                yield KeyedTask(key, thread.identity, task.identity, task)


def _owners(task: DerivedTask) -> tuple[str, ...]:
    """The Members that may report for `task`."""
    return task.owners


def _named(owned: Sequence[KeyedTask], name: str) -> list[KeyedTask]:
    """The tasks that `name` stands for: by key, else by identity, else by thread and task, else by title."""
    ways: tuple[Callable[[KeyedTask], str | None], ...] = (
        lambda task: task.key,
        lambda task: task.identity,
        lambda task: task.path,
        lambda task: task.task.title,
    )
    for way in ways:
        if found := [task for task in owned if (way(task) or "").strip() == name.strip() != ""]:
            return found
    return []


def _name_of(owned: Sequence[KeyedTask], task: KeyedTask) -> str:
    """A name that selects `task` and no other one: its identity, else with its thread, else its key."""
    return next((name for name in (task.identity, task.path) if _named(owned, name) == [task]), task.key)


def _offer(owned: Sequence[KeyedTask], task: KeyedTask) -> str:
    """The name of `task` in a refusal as a JSON string, with what tells an agent which task it is."""
    name, about = _name_of(owned, task), ""
    if name == task.key:
        about = f' (task "{task.identity}" in thread "{task.thread}")'
    elif task.task.task_id and task.task.title:
        about = f" ({task.task.title})"
    return json.dumps(name, ensure_ascii=False) + about


def _choose(owned: Sequence[KeyedTask], name: str | None) -> KeyedTask:
    if not owned:
        raise ValidationError(
            "You own no task in a thread of the Plan, so a count has no place. Nothing was stored",
            step="Post without count. The Lead can give you a task in the Plan.",
        )
    found = list(owned) if name is None else _named(owned, name)
    if len(found) == 1:
        return found[0]
    listed = [_offer(owned, task) for task in (found or owned)[:_MAX_LISTED]]
    more = f" and {len(found or owned) - _MAX_LISTED} more" if len(found or owned) > _MAX_LISTED else ""
    problem = f"You own {len(owned)} tasks" if name is None else "count.task names no task of yours"
    if name is not None and found:
        problem = f"{len(found)} of your tasks have this name"
    raise ValidationError(
        f"{problem}. Nothing was stored. Yours: {', '.join(listed)}{more}",
        step="Repeat the post with one of these names in count.task.",
    )


def store_count(
    conn: sqlite3.Connection, post: MessageRecord, tasks: Iterable[KeyedTask], count: TaskCount
) -> dict[str, Any]:
    """Keep the count of `post` in its transaction. The result says what was stored and for which task."""
    owned = [task for task in tasks if post.author in _owners(task.task)]
    task = _choose(owned, count.task)
    numbers = {"done": count.done, "total": count.total, "unit": count.unit}
    detail = serialize_audit_detail({"task_key": task.key, "seq": post.seq, **numbers})
    changed = conn.execute(
        "UPDATE audit_events SET at = ?, actor = ?, detail_redacted_json = ? "
        "WHERE swarm_id = ? AND action = ? AND json_extract(detail_redacted_json, '$.task_key') = ?",
        (post.created_at, post.author, detail, post.swarm_id, TASK_COUNT_ACTION, task.key),
    ).rowcount
    if not changed:
        conn.execute(
            "INSERT INTO audit_events (swarm_id, at, actor, action, detail_redacted_json) "
            "VALUES (?, ?, ?, ?, ?)",
            (post.swarm_id, post.created_at, post.author, TASK_COUNT_ACTION, detail),
        )
    return {**numbers, "task": _name_of(owned, task)}


def read_counts(rows: Iterable[Mapping[str, Any]]) -> dict[str, dict[str, Any]]:
    """The stored counts by the key of their task."""
    counts = {}
    for row in rows:
        detail = json.loads(row["detail_redacted_json"])
        counts[detail["task_key"]] = {name: detail[name] for name in ("done", "total", "unit")} | {
            "at": row["at"]
        }
    return counts


def counts_in_plan(
    plan: Mapping[str, Any], keys: Sequence[PlanKeyRow], by_key: Mapping[str, Mapping[str, Any]]
) -> dict[str, dict[str, dict[str, Any]]]:
    """Copies of the counts of the tasks in the Plan of now, by the identity of the thread and of the task."""
    found: dict[str, dict[str, dict[str, Any]]] = {}
    if by_key:
        for task in keyed_tasks(plan, keys):
            if task.key in by_key:
                found.setdefault(task.thread, {})[task.identity] = dict(by_key[task.key])
    return found
