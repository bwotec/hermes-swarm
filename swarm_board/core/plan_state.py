"""Server Plan thread/task derivation, stable internal keys, and transition events (pure stdlib)."""

from __future__ import annotations

import json
import secrets
from collections.abc import Callable, Collection, Iterable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any

from .plan_identity import entry_id, entry_title, task_owners, thread_identity

TASK_STATUSES: frozenset[str] = frozenset({"done", "review", "working", "needs_attention", "idle", "queued"})
THREAD_STATE_KEYS: tuple[str, ...] = ("needs_attention", "moving", "done", "stopped", "queued")
EVENT_KINDS: tuple[str, ...] = ("start", "end", "reopen")
QUEUED = "queued"
DONE = "done"
IDLE = "idle"
# What an owner that was retired before it delivered adds to a task: see `owner_state`.
LEFT = "left"
_SEVERAL_FIRST = ("needs_attention", "working", "review")
STARTED = "started"  # any state between the two: a move among them leaves no event


def thread_state(task_statuses: Sequence[str]) -> str:
    """Derive a thread's state key from its tasks' states (the pane's `threadStateOf` rule)."""
    present = set(task_statuses)
    if "needs_attention" in present:
        return "needs_attention"
    if "working" in present or "review" in present:
        return "moving"
    if present == {"done"}:
        return "done"
    if "idle" in present:
        return "stopped"
    return "queued"


def owner_state(status: str, state: str, verdict_kind: str | None) -> str:
    """What a Member adds to its tasks: its Overview status, or `left` when it was retired undelivered.

    An Overview row has a verdict, also an open one, only while the Member's `[done]` stands.
    """
    if state == "retired" and verdict_kind in (None, "rejected"):
        return LEFT
    return status


def several_owners_status(states: Sequence[str]) -> str:
    """The state of a task from the states of all its owners (the pane's `severalOwnersStatus` rule)."""
    present = set(states)
    for status in _SEVERAL_FIRST:
        if status in present:
            return status
    if present == {DONE}:
        return DONE
    return IDLE if IDLE in present or LEFT in present else QUEUED


def recorded_state(status: str) -> str:
    """What the events tell apart of an owner. The states of its tasks and of their threads follow from it.

    `left` is a step of its own: it leaves the task of one owner Done and holds a shared one open.
    """
    return status if status in (QUEUED, DONE, LEFT) else STARTED


@dataclass(frozen=True, slots=True)
class DerivedTask:
    """One task entry in a structured Plan thread, with its derived state."""

    position: int
    included: bool
    task_id: str | None
    title: str | None
    identity: str | None
    owners: tuple[str, ...]
    status: str


@dataclass(frozen=True, slots=True)
class DerivedThread:
    """One thread entry in a Plan's `threads` list, with its tasks and derived state."""

    position: int
    included: bool
    thread_id: str | None
    title: str | None
    identity: str | None
    tasks: tuple[DerivedTask, ...]
    state: str

    @property
    def has_derived_state(self) -> bool:
        """Label-only threads without any included task have no state to record transitions for."""
        return any(task.included for task in self.tasks)


@dataclass(frozen=True, slots=True)
class PlanKeyRow:
    """One row of the stable internal key store for a Swarm's current Plan."""

    thread_key: str
    task_key: str
    position: int
    thread_identity: str
    task_identity: str
    task_has_id: bool = False


def _plan_text(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    if isinstance(value, Mapping):
        for key in ("title", "label", "name", "id"):
            item = value.get(key)
            if isinstance(item, str):
                return item
    try:
        return json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    except (TypeError, ValueError):
        return ""


def _named_plan_text(record: Mapping[str, Any]) -> str | None:
    for key in ("title", "label", "name", "id"):
        value = record.get(key)
        if isinstance(value, str):
            return value
    return None


def _task_status(owners: Sequence[str], names: Sequence[str], roster_status: Mapping[str, str]) -> str:
    """`owners` are the names on the roster, `names` all that the Plan gives the task to."""
    if not owners:
        return QUEUED
    if len(names) > 1:
        return several_owners_status([roster_status.get(name, QUEUED) for name in names])
    status = roster_status[owners[0]]
    if status == LEFT:
        return DONE
    return status if status in TASK_STATUSES else QUEUED


def _has_text(raw: Mapping[str, Any]) -> bool:
    named = _named_plan_text(raw)
    if named is not None:
        return bool(named)
    raw_title = raw.get("title")
    if raw_title is not None:
        return bool(_plan_text(raw_title))
    return "title" not in raw and len(raw) > 0 and bool(_plan_text(raw))


def _derive_task(raw: Any, position: int, roster_status: Mapping[str, str]) -> DerivedTask:
    if isinstance(raw, Mapping):
        names = task_owners(raw)
        owners = names if all(map(roster_status.__contains__, names)) else task_owners(raw, roster_status)
        task_id, title = entry_id(raw), entry_title(raw)
        return DerivedTask(
            position=position,
            # Without a text of its own a task shows its owners.
            included=bool(owners) or _has_text(raw),
            task_id=task_id,
            title=title,
            identity=task_id or title,
            owners=owners,
            status=_task_status(owners, names, roster_status),
        )
    title = _plan_text(raw)
    return DerivedTask(
        position=position,
        included=bool(title),
        task_id=None,
        title=title if title.strip() else None,
        identity=None,
        owners=(),
        status=QUEUED,
    )


def _derive_thread(raw: Any, position: int, roster_status: Mapping[str, str]) -> DerivedThread:
    if isinstance(raw, Mapping):
        thread_id = entry_id(raw)
        title = entry_title(raw)
        identity = thread_identity(raw)
        thread_goal = _plan_text(raw.get("goal"))
        raw_tasks = raw.get("tasks")
        has_task_list = isinstance(raw_tasks, list)
        named = _named_plan_text(raw)
        raw_title = raw.get("title")
        if named is not None:
            display_title = named
        elif raw_title is not None:
            display_title = _plan_text(raw_title)
        elif has_task_list or thread_goal:
            display_title = ""
        else:
            display_title = _plan_text(raw)
        included = bool(display_title or thread_goal or has_task_list)
        tasks: list[DerivedTask] = []
        if isinstance(raw_tasks, list):
            for task_position, raw_task in enumerate(raw_tasks):
                if raw_task is None or raw_task == "":
                    continue
                tasks.append(_derive_task(raw_task, task_position, roster_status))
    elif isinstance(raw, str):
        thread_id = None
        title = raw if raw.strip() else None
        identity = title
        included = bool(raw)
        tasks = []
    elif raw is None or raw == "":
        return DerivedThread(position, False, None, None, None, (), QUEUED)
    else:
        text = _plan_text(raw)
        thread_id = None
        title = text if text.strip() else None
        identity = None
        included = bool(text)
        tasks = []

    statuses = [task.status for task in tasks if task.included]
    return DerivedThread(
        position=position,
        included=included,
        thread_id=thread_id,
        title=title,
        identity=identity,
        tasks=tuple(tasks),
        state=thread_state(statuses),
    )


def derive_plan(
    plan: Mapping[str, Any], roster_status: Mapping[str, str] | None = None
) -> tuple[DerivedThread, ...]:
    """Derive every Plan thread entry and its included tasks, in Plan order."""
    threads = plan.get("threads") if isinstance(plan, Mapping) else None
    if not isinstance(threads, list):
        return ()
    statuses = roster_status or {}
    return tuple(_derive_thread(raw, position, statuses) for position, raw in enumerate(threads))


def plan_key_states(
    plan: Mapping[str, Any],
    rows: Sequence[PlanKeyRow],
    roster_status: Mapping[str, str],
    *,
    threads: Collection[str] | None = None,
) -> dict[tuple[str, str], str]:
    """Map each current keyed thread/task `(thread_key, task_key)` to its derived state, in Plan order.

    With `threads` only the threads of these keys are derived.
    """
    if threads is None:
        derived = derive_plan(plan, roster_status)
    else:
        derived = tuple(
            _derive_thread(raw, position, roster_status)
            for position, raw, key, _ in _keyed_threads(plan, rows)
            if key in threads
        )
    thread_rows = {row.position: row for row in rows if row.task_key == ""}
    task_rows = {(row.thread_key, row.position): row for row in rows if row.task_key != ""}
    states: dict[tuple[str, str], str] = {}
    for thread in derived:
        if not thread.included:
            continue
        trow = thread_rows.get(thread.position)
        if trow is None or not thread.has_derived_state:
            continue
        states[(trow.thread_key, "")] = thread.state
        for task in thread.tasks:
            if not task.included:
                continue
            krow = task_rows.get((trow.thread_key, task.position))
            if krow is None:
                continue
            states[(trow.thread_key, krow.task_key)] = task.status
    return states


def _keyed_threads(
    plan: Mapping[str, Any], rows: Iterable[PlanKeyRow]
) -> list[tuple[int, Any, str, frozenset[PlanKeyRow]]]:
    """Each thread entry that has a key: its position, the entry, the key and the rows of its tasks."""
    entries = plan.get("threads")
    keys: dict[int, str] = {}
    tasks: dict[str, set[PlanKeyRow]] = {}
    for row in rows:
        if row.task_key == "":
            keys[row.position] = row.thread_key
        else:
            tasks.setdefault(row.thread_key, set()).add(row)
    return [
        (position, raw, key, frozenset(tasks.get(key, ())))
        for position, raw in enumerate(entries if isinstance(entries, list) else ())
        if (key := keys.get(position)) is not None
    ]


def entry_owners(entry: Any) -> set[str]:
    """Every name that a thread entry gives as an owner of one of its tasks, on the roster or not."""
    tasks = entry.get("tasks") if isinstance(entry, Mapping) else None
    return {name for task in (tasks if isinstance(tasks, list) else ()) for name in task_owners(task)}


@dataclass(frozen=True, slots=True)
class KeyedPlan:
    """A Plan with the rows of its key store, as one write found or left them."""

    plan: Mapping[str, Any]
    rows: tuple[PlanKeyRow, ...]


def touched_threads(before: KeyedPlan, after: KeyedPlan, moved: Collection[str]) -> dict[str, set[str]]:
    """The keys of the threads whose recorded states a write can change, each with the owners of its tasks.

    `moved` are the Members whose own state the write changed. The state of a task depends on its owners
    alone and the state of a thread on its tasks, so a thread is touched when a moved Member owns one of its
    tasks, or when the write changed its entry in the Plan or a key. Whatever else a state comes to depend on
    belongs here and in `entry_owners`.
    """
    old = {key: (raw, tasks) for _, raw, key, tasks in _keyed_threads(before.plan, before.rows)}
    touched: dict[str, set[str]] = {}
    for _, raw, key, tasks in _keyed_threads(after.plan, after.rows):
        owners = entry_owners(raw)
        if old.get(key) != (raw, tasks) or not owners.isdisjoint(moved):
            touched[key] = owners | (entry_owners(old[key][0]) if key in old else set())
    return touched


@dataclass(slots=True)
class _OldTask:
    task_id: str | None
    title: str | None
    key: str
    position: int
    matched: bool = False


@dataclass(slots=True)
class _OldThread:
    thread_id: str | None
    title: str | None
    key: str
    tasks: list[_OldTask]
    matched: bool = False


def _matches_title(old_id: str | None, old_title: str | None, new_title: str | None) -> bool:
    return old_id is None and old_title is not None and old_title == new_title


def _match_threads(
    old_threads: Sequence[_OldThread], new_threads: Sequence[DerivedThread]
) -> dict[int, _OldThread]:
    """Reserve exact identities across all siblings first, then match id gains by title."""
    matches: dict[int, _OldThread] = {}
    for new in new_threads:
        candidate: _OldThread | None = None
        if new.thread_id is not None:
            candidate = next(
                (old for old in old_threads if not old.matched and old.thread_id == new.thread_id),
                None,
            )
        else:
            candidate = next(
                (
                    old
                    for old in old_threads
                    if not old.matched and _matches_title(old.thread_id, old.title, new.title)
                ),
                None,
            )
        if candidate is not None:
            candidate.matched = True
            matches[new.position] = candidate
    for new in new_threads:
        if new.position in matches or new.thread_id is None:
            continue
        candidate = next(
            (
                old
                for old in old_threads
                if not old.matched and _matches_title(old.thread_id, old.title, new.title)
            ),
            None,
        )
        if candidate is not None:
            candidate.matched = True
            matches[new.position] = candidate
    return matches


def _match_tasks(old_tasks: Sequence[_OldTask], new_tasks: Sequence[DerivedTask]) -> dict[int, _OldTask]:
    """Reserve exact task identities first, then match remaining id gains by title."""
    matches: dict[int, _OldTask] = {}
    for new in new_tasks:
        candidate: _OldTask | None = None
        if new.task_id is not None:
            candidate = next(
                (old for old in old_tasks if not old.matched and old.task_id == new.task_id),
                None,
            )
        else:
            candidate = next(
                (
                    old
                    for old in old_tasks
                    if not old.matched and _matches_title(old.task_id, old.title, new.title)
                ),
                None,
            )
        if candidate is not None:
            candidate.matched = True
            matches[new.position] = candidate
    for new in new_tasks:
        if new.position in matches or new.task_id is None:
            continue
        candidate = next(
            (
                old
                for old in old_tasks
                if not old.matched and _matches_title(old.task_id, old.title, new.title)
            ),
            None,
        )
        if candidate is not None:
            candidate.matched = True
            matches[new.position] = candidate
    return matches


def _default_thread_key() -> str:
    return f"th_{secrets.token_hex(8)}"


def _default_task_key() -> str:
    return f"tk_{secrets.token_hex(8)}"


def _has_tasks(thread: DerivedThread) -> bool:
    """Also with an id and no title: whether such a task is shown depends on the roster, its key must not."""
    return thread.has_derived_state or any(task.identity is not None for task in thread.tasks)


def match_plan_rows(  # noqa: PLR0912 - matching rules for threads and their tasks stay in one place
    old_plan: Mapping[str, Any],
    old_rows: Sequence[PlanKeyRow],
    new_plan: Mapping[str, Any],
    *,
    make_thread_key: Callable[[], str] = _default_thread_key,
    make_task_key: Callable[[], str] = _default_task_key,
) -> list[PlanKeyRow]:
    """Match new Plan threads/tasks to previous keys and assign fresh keys where unmatched.

    Exact identities are reserved across siblings before title-only predecessors can match
    id-gaining entries. A matched thread that becomes label-only keeps its dormant task keys so
    restoring the structured entry continues its times.
    """
    old_thread_rows = {row.position: row for row in old_rows if row.task_key == ""}
    old_task_rows: dict[str, dict[int, PlanKeyRow]] = {}
    for row in old_rows:
        if row.task_key != "":
            old_task_rows.setdefault(row.thread_key, {})[row.position] = row

    old_records: list[_OldThread] = []
    for thread in derive_plan(old_plan):
        if not thread.included:
            continue
        trow = old_thread_rows.get(thread.position)
        if trow is None:
            continue
        tasks: list[_OldTask] = []
        if _has_tasks(thread):
            for task in thread.tasks:
                krow = old_task_rows.get(trow.thread_key, {}).get(task.position)
                if krow is None or krow.task_identity != task.identity:
                    continue
                tasks.append(
                    _OldTask(
                        task_id=task.task_id,
                        title=task.title,
                        key=krow.task_key,
                        position=task.position,
                    )
                )
        else:
            for krow in sorted(old_task_rows.get(trow.thread_key, {}).values(), key=lambda row: row.position):
                ident = krow.task_identity
                if not ident:
                    continue
                tasks.append(
                    _OldTask(
                        task_id=ident if krow.task_has_id else None,
                        title=ident if not krow.task_has_id else None,
                        key=krow.task_key,
                        position=krow.position,
                    )
                )
        old_records.append(
            _OldThread(thread_id=thread.thread_id, title=thread.title, key=trow.thread_key, tasks=tasks)
        )

    new_threads = [thread for thread in derive_plan(new_plan) if thread.included]
    thread_matches = _match_threads(old_records, new_threads)
    result: list[PlanKeyRow] = []
    for thread in new_threads:
        old_thread = thread_matches.get(thread.position)
        thread_key = old_thread.key if old_thread is not None else make_thread_key()
        result.append(PlanKeyRow(thread_key, "", thread.position, thread.identity or "", "", False))
        if not _has_tasks(thread):
            if old_thread is not None:
                for dormant_task in old_thread.tasks:
                    ident = dormant_task.task_id or dormant_task.title or ""
                    if not ident:
                        continue
                    result.append(
                        PlanKeyRow(
                            thread_key,
                            dormant_task.key,
                            dormant_task.position,
                            thread.identity or "",
                            ident,
                            dormant_task.task_id is not None,
                        )
                    )
            continue
        new_tasks = [task for task in thread.tasks if task.identity is not None]
        task_matches = _match_tasks(old_thread.tasks, new_tasks) if old_thread is not None else {}
        for task in new_tasks:
            matched_task = task_matches.get(task.position)
            task_key = matched_task.key if matched_task is not None else make_task_key()
            result.append(
                PlanKeyRow(
                    thread_key,
                    task_key,
                    task.position,
                    thread.identity or "",
                    task.identity or "",
                    task.task_id is not None,
                )
            )
    return result


def plan_transition_events(
    prev_state: str | None,
    post_state: str,
    *,
    has_start: bool,
    last_kind: str | None,
) -> tuple[str, ...]:
    """Return the transition kinds (`start`, `end`, `reopen`) caused by one write for one key.

    `prev_state` is None for an entry that did not exist before the write. Only first leaving
    Queued, reaching Done and leaving Done are recorded; an entry that was already active without
    a recorded start is a pre-upgrade entry and never gets a reconstructed start.
    """
    if prev_state is None:
        if has_start:
            # Existing key that spent a revision without a derived state (label-only) keeps its
            # history: restore from the last recorded transition instead of treating it as new.
            prev_state = DONE if last_kind == "end" else STARTED
        elif post_state == QUEUED:
            return ()
        elif post_state == DONE:
            return ("start", "end")
        else:
            return ("start",)
    if prev_state == post_state:
        return ()
    kinds: list[str] = []
    if prev_state == QUEUED and post_state != QUEUED:
        if not has_start:
            kinds.append("start")
        if post_state == DONE and last_kind != "end":
            kinds.append("end")
    elif prev_state == DONE and post_state != DONE:
        if has_start and last_kind != "reopen":
            kinds.append("reopen")
    elif post_state == DONE and prev_state != DONE and has_start and last_kind != "end":
        kinds.append("end")
    return tuple(kinds)
