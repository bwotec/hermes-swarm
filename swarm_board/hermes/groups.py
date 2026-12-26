"""A group in `members`: one shared brief that becomes ordinary Members before the Wave is checked."""

from __future__ import annotations

import re
from collections.abc import Collection, Mapping, Sequence
from dataclasses import dataclass, replace
from typing import Any, NamedTuple

from ..core.jobs import free_member_name, next_member_name
from ..core.member_groups import SLICE_LABEL, SLICE_LABEL_PT
from ..core.models import (
    COORDINATOR_NAME,
    ConflictError,
    MemberSpec,
    ValidationError,
    validate_member_name,
    validate_plan,
)
from ..core.plan_threads import members_in_no_thread, place_in_threads, plan_has_threads
from ..core.write_sets import check_disjoint
from .refusals import invalid, refuse_fields

_MAX_GROUP_NAME = 21  # leaves room for "-99" in a name of 24 characters
_ONE_SLICE = ("task", "owned_paths")
# Stands for the brief in the ready `enlist` of the dispatch guard, which never copies the private task.
BRIEF_TO_WRITE = "<placeholder: write its goal, and when it is done>"

GROUP_FIELDS: dict[str, Any] = {
    "tasks": {
        "type": "array",
        "description": (
            "A group: one Member per slice (name-1, name-2), with brief + slice; it owns a Plan task; "
            "workers default to workspace_policy paths"
        ),
        "items": {
            "type": "object",
            "properties": {
                "slice": {
                    "type": "string",
                    "description": "Its own part, public too",
                },
                "task": {"type": "string", "description": "Plan task label"},
                "owned_paths": {"type": "array", "items": {"type": "string"}},
            },
            "required": ["slice"],
        },
    },
    "n": {
        "type": "integer",
        "minimum": 1,
        "description": "A group of equal verifiers or scouts, instead of tasks",
    },
}
_SLICE_FIELDS = tuple(GROUP_FIELDS["tasks"]["items"]["properties"])


@dataclass(frozen=True, slots=True)
class GroupMember(MemberSpec):
    """A Member that a group made. `home` is the thread of its Plan task when the call names none."""

    home: str | None = None


class Entry(NamedTuple):
    """One explicit Member object, where it stands in the call, and what its group gives it."""

    item: Mapping[str, Any]
    where: str
    home: str | None = None
    is_grouped: bool = False


_ONLY_ENLIST = ("thread", "task")
_START_HINT = " To give a Member a task at start, name it as owner in the plan."


def expand_groups(
    members: Sequence[Any],
    accepted: Sequence[str],
    roster: Collection[str] | None,
    *,
    most: int,
    portuguese: bool,
) -> list[Entry]:
    """The Members of a call, each group replaced by its own.

    `roster` has every name that the Swarm ever used, and is None at `start`.
    """
    for place, item in enumerate(members):
        if not isinstance(item, Mapping):
            raise invalid("each member must be an object")
        if roster is None and not _is_group(item):
            here = [field for field in accepted if field not in _ONLY_ENLIST]
            refuse_fields(f"members[{place}] of start", item, here, _ONLY_ENLIST, hint=_START_HINT)
        else:
            refuse_fields(f"members[{place}]", item, accepted)
    used = {
        *(roster or ()),
        *(m["name"] for m in members if not _is_group(m) and isinstance(m.get("name"), str)),
    }
    entries: list[Entry] = []
    for place, item in enumerate(members):
        if not _is_group(item):
            entries.append(Entry(item, f"members[{place}]"))
            continue
        where = f"members[{place}]"
        made = _expand(where, item, used, most=most, portuguese=portuguese)
        used.update(m["name"] for m in made)
        home = None if item.get("tasks") is None else item["name"]
        entries += (Entry(m, where, home, True) for m in made)
    return entries


def _is_group(item: Mapping[str, Any]) -> bool:
    return any(item.get(field) is not None for field in GROUP_FIELDS)


def _expand(
    where: str, item: Mapping[str, Any], used: set[str], *, most: int, portuguese: bool
) -> list[dict[str, Any]]:
    tasks, n = item.get("tasks"), item.get("n")
    if tasks is not None and n is not None:
        raise invalid(f"{where} has tasks and n", "Give tasks for slices, or n for equal readers.")
    name = _group_name(where, item)
    for field in _ONE_SLICE:
        if item.get(field) is not None:
            raise invalid(
                f"{where} is a group, and {field} belongs to one slice", "Move it into the entries of tasks."
            )
    thread = item.get("thread")
    if thread is not None and (not isinstance(thread, str) or not thread.strip()):
        raise invalid(f"{where}.thread must be a non-empty string")
    writes = (item.get("role") or "worker") == "worker"
    shared = {key: value for key, value in item.items() if key not in GROUP_FIELDS}
    if tasks is None:
        return [{**shared, "name": free} for free in _numbered(name, _count(where, n, writes, most), used)]
    slices = _slices(f"{where}.tasks", tasks)
    if writes and item.get("workspace_policy") is None:
        shared["workspace_policy"] = "paths"
    if writes and shared["workspace_policy"] == "paths":
        for place, one in enumerate(slices):
            if not one.get("owned_paths"):
                raise invalid(
                    f"{where}.tasks[{place}] has no owned_paths",
                    "Give each slice the paths that only its Member may create, change or delete, or set "
                    'workspace_policy "worktree" for the group.',
                )
    names = _numbered(name, len(slices), used)
    if writes:
        _refuse_shared_paths(names, slices)
    # Everybody can read every brief, so each says whose slice follows.
    label = SLICE_LABEL_PT if portuguese else SLICE_LABEL
    return [
        {
            **shared,
            "name": free,
            "brief": _brief(shared.get("brief"), label.format(place, len(slices), free), one["slice"]),
            "task": one.get("task"),
            "owned_paths": one.get("owned_paths"),
        }
        for place, (free, one) in enumerate(zip(names, slices, strict=True), 1)
    ]


def _group_name(where: str, item: Mapping[str, Any]) -> str:
    name = item.get("name")
    role, option = item.get("role"), item.get("option")
    problem = ""
    if not isinstance(name, str) or not name.strip():
        name, problem = "", f"{where} is a group without a name"
    else:
        try:
            validate_member_name(name, allow_coordinator=False)
        except ValidationError as exc:
            problem = exc.problem
    if not problem and not re.search(r"[a-z]{2,}", name):
        problem = "A group name needs two consecutive ASCII letters"
    if not problem and len(name) > _MAX_GROUP_NAME:
        problem = f"A group name has at most {_MAX_GROUP_NAME} characters"
    if not problem:
        return name
    free = free_member_name(
        name[:_MAX_GROUP_NAME],
        frozenset(),
        role=role if isinstance(role, str) else "worker",
        option=option if isinstance(option, str) else None,
    )
    use = re.sub(r"-\d+$", "", free)
    raise invalid(problem, f"Use {use}: its Members become {use}-1, {use}-2.")


def _count(where: str, n: Any, writes: bool, most: int) -> int:
    if writes:
        raise invalid(
            f"{where} asks for equal writers",
            "Give each worker its slice in tasks, or make them verifier or scout.",
        )
    if not isinstance(n, int) or isinstance(n, bool) or n < 1:
        raise invalid(f"{where}.n must be a whole number from 1")
    if n > most:  # said here, before that many Members are made
        raise invalid(f"{where}.n is more than the {most} live Members that a Swarm takes")
    return n


def _slices(where: str, tasks: Any) -> list[Mapping[str, Any]]:
    if not isinstance(tasks, list) or not tasks:
        raise invalid(f"{where} must be a list with a slice for each Member")
    for place, one in enumerate(tasks):
        if not isinstance(one, Mapping):
            raise invalid(f"{where}[{place}] must be an object")
        refuse_fields(f"{where}[{place}]", one, _SLICE_FIELDS)
        if not isinstance(one.get("slice"), str) or not one["slice"].strip():
            raise invalid(f"{where}[{place}].slice is empty", "Say in it what this one Member does.")
        task = one.get("task")
        if isinstance(task, str) and not task.strip():
            raise invalid(
                f"{where}[{place}].task is empty",
                "Give the Plan task a label, or leave task out: it then gets the name of the Member.",
            )
    return tasks


def _numbered(name: str, count: int, used: Collection[str]) -> list[str]:
    taken = set(used)
    names = []
    for _ in range(count):
        names.append(next_member_name(name, taken))
        taken.add(names[-1])
    return names


def _refuse_shared_paths(names: Sequence[str], slices: Sequence[Mapping[str, Any]]) -> None:
    """Under every policy: two writers of one group never get the same path."""
    paths = [one.get("owned_paths") or [] for one in slices]
    if not all(isinstance(own, list) and all(isinstance(path, str) for path in own) for own in paths):
        return  # refused with the other types of a Member
    try:
        check_disjoint(list(zip(names, paths, strict=True)))
    except ConflictError as exc:
        exc.step = "Give each slice paths of its own."
        raise


def is_missing_brief(brief: str | None) -> bool:
    """Whether a Member has no assignment yet: a blank text, or the placeholder of a ready `enlist`."""
    return (brief or "").strip() in ("", BRIEF_TO_WRITE)


def _brief(shared: Any, label: str, own: str) -> Any:
    if not isinstance(shared, str) or is_missing_brief(shared):
        return shared  # as it is, so that the check of every brief refuses it
    return f"{shared.strip()}\n\n{label}\n{own.strip()}"


def with_plan_tasks(plan: Mapping[str, Any], members: Sequence[MemberSpec]) -> tuple[MemberSpec, ...]:
    """Give each slice its Plan task: in the thread of its group, unless the Plan has one for it already."""
    without = set(members_in_no_thread(plan, [m.name for m in members]))
    return tuple(
        replace(m, thread=m.home)
        if isinstance(m, GroupMember)
        and m.thread is None
        and m.home is not None
        and (m.task is not None or m.name in without)
        else m
        for m in members
    )


def place_at_start(
    plan: Mapping[str, Any] | None, members: Sequence[MemberSpec]
) -> tuple[Mapping[str, Any] | None, tuple[MemberSpec, ...]]:
    """Write the tasks of the groups into the Plan of a `start`, which places no other Member."""
    made = [(m.name, m.thread, m.task or m.name) for m in members if isinstance(m, GroupMember) and m.thread]
    if not made:
        return plan, tuple(members)
    clean = validate_plan(plan or {})
    if not plan_has_threads(clean) and not clean.get("threads"):
        clean = {**clean, "threads": [{"title": made[0][1], "tasks": []}]}
    if not plan_has_threads(clean):
        raise invalid(
            "The threads of this plan are free-form, and the slices of a group need Plan tasks",
            'Write each thread as {"title": "Build", "tasks": []}, or leave threads out of the plan: the '
            "group then adds its own.",
        )
    names = [COORDINATOR_NAME, *(m.name for m in members)]
    placed = place_in_threads(clean, made, member_names=names)
    rest = tuple(replace(m, thread=None, task=None) if isinstance(m, GroupMember) else m for m in members)
    return placed or clean, rest
