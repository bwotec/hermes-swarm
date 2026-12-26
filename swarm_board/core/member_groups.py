"""Which Members belong to one piece of work: a producer and the Members that check or describe it.

Nothing is stored for this. The roster, the public briefs and the Plan say it, so a Swarm that already runs
has its Groups too. A wrong Group is worse than none: a brief that can be read in two ways places nobody.
"""

from __future__ import annotations

import re
from collections.abc import Collection, Iterable, Mapping, Sequence
from dataclasses import dataclass
from functools import lru_cache
from typing import Any, NamedTuple

from .models import COORDINATOR_NAME, MemberRecord, MemberRole
from .plan_identity import task_owners

# The line that the engine writes above the own part of each Member that one call made with one shared brief:
# its place, their number, its name. It is all that a store keeps of such a call.
SLICE_LABEL = "Slice {} of {}, for {} only:"
SLICE_LABEL_PT = "Parte {} de {}, só para {}:"
_SLICE_RE = re.compile(
    r"\n\n(?:Slice|Parte) [0-9]{1,3} (?:of|de) [0-9]{1,3}, (?:for|só para) (?P<name>[\w-]{1,24})(?: only)?:\n"
)
# A whole word with its at sign; an address such as `me@docs` stays one word.
_WORD_RE = re.compile(r"@?[\w-]+(?:@[\w-]+)*")
_HAS_DIGIT_RE = re.compile(r"[0-9]")
_NUMBER_AT_END_RE = re.compile(r"-[0-9]+\Z")


@dataclass(frozen=True, slots=True)
class MemberGroup:
    """One piece of work. `title` is None when only the name of its first Member can stand for it."""

    title: str | None
    members: tuple[str, ...]  # the producers first


class _Row(NamedTuple):
    """What the place of a Member depends on. None of it ever changes."""

    name: str
    role: MemberRole
    created_at: int
    brief: str


@lru_cache(maxsize=1024)
def _names_in(brief: str) -> frozenset[str]:
    """The words of `brief` that can name a Member, kept: a new Member costs only its own brief."""
    words = set(_WORD_RE.findall(brief))
    return frozenset(word.lower() for word in words if word[0] == "@" or _HAS_DIGIT_RE.search(word))


def _named_workers(brief: str, workers: Collection[str], others: Collection[str]) -> set[str]:
    """The workers that `brief` calls with an at sign or, with a digit in the name, writes without one: `docs`
    can be a word, `docs-1` is a Member. `others` are the Members that are no workers."""
    named: set[str] = set()
    for word in _names_in(brief):
        name = word.removeprefix("@")
        if name in workers:
            named.add(name)
        elif word[0] == "@" and name not in others:  # `@coder` calls every coder-<n>, unless one is `coder`
            named.update(worker for worker in workers if worker.startswith(f"{name}-"))
    return named


def _shared_brief(name: str, brief: str) -> str | None:
    """What stands above the own part of `name`; None when no call gave it a part of a shared brief."""
    for match in _SLICE_RE.finditer(brief):
        if match["name"] == name:
            return brief[: match.start()]
    return None


def _calls(rows: Sequence[_Row]) -> list[list[_Row]]:
    """The roster, with the Members of one role that one call made from one shared brief together."""
    calls: dict[tuple[object, ...], list[_Row]] = {}
    for row in rows:
        base = _NUMBER_AT_END_RE.sub("", row.name)
        key: tuple[object, ...] = (row.name,)
        if (shared := _shared_brief(row.name, row.brief)) is not None:
            key = (row.created_at, base, row.role, "slices", shared)
        elif row.brief and row.role != "worker" and base != row.name:
            key = (row.created_at, base, row.role, "equal", row.brief)
        calls.setdefault(key, []).append(row)
    return list(calls.values())


def _producers(rows: Sequence[_Row]) -> dict[str, set[str]]:
    """By verifier and scout, the workers of that time that its own brief names, with the part it shares."""
    workers = {row.name for row in rows if row.role == "worker"}
    checkers = [row for row in rows if row.role != "worker"]
    roster = {
        at: {row.name for row in rows if row.created_at <= at} for at in {row.created_at for row in checkers}
    }
    return {
        row.name: _named_workers(
            row.brief, roster[row.created_at] & workers, roster[row.created_at] - workers | {COORDINATOR_NAME}
        )
        for row in checkers
    }


def named_producers(
    members: Iterable[tuple[str, MemberRole, int]], briefs: Mapping[str, str]
) -> dict[str, frozenset[str]]:
    """The workers that the brief of each verifier and scout names. `members`: `(name, role, created_at)`."""
    rows = [_Row(*member, briefs.get(member[0], "")) for member in members if member[0] != COORDINATOR_NAME]
    return {name: frozenset(named) for name, named in _producers(rows).items()}


def linked_workers(
    members: Iterable[tuple[str, MemberRole, int]], briefs: Mapping[str, str]
) -> tuple[list[tuple[str, ...]], dict[str, frozenset[str]]]:
    """The workers that one entry of a call made, together, and the other workers that each brief names."""
    rows = [_Row(*member, briefs.get(member[0], "")) for member in members if member[0] != COORDINATOR_NAME]
    workers = {row.name for row in rows if row.role == "worker"}
    others = {row.name for row in rows} - workers | {COORDINATOR_NAME}
    return (
        [tuple(row.name for row in call) for call in _calls(rows) if call[0].role == "worker"],
        {
            row.name: frozenset(_named_workers(row.brief, workers, others) - {row.name})
            for row in rows
            if row.role == "worker"
        },
    )


@lru_cache(maxsize=8)
def _placed(rows: tuple[_Row, ...]) -> tuple[tuple[str | None, tuple[str, ...]], ...]:
    """The name of the call for a Group that one call made, else None, and the Members of each Group.

    Every read of a Swarm asks for this and only a new Member changes it, so the last answers are kept.
    """
    calls = _calls(rows)
    groups: list[tuple[str | None, list[str]]] = []
    group_of: dict[str, list[str]] = {}  # by each producer

    def begin(call: Sequence[_Row]) -> list[str]:
        names = [row.name for row in call]
        groups.append((_NUMBER_AT_END_RE.sub("", names[0]) if len(call) > 1 else None, names))
        return names

    for call in calls:
        if call[0].role == "worker":
            names = begin(call)
            group_of.update(dict.fromkeys(names, names))
    named_by = _producers(rows)
    for call in calls:
        if call[0].role == "worker":
            continue
        named = set().union(*(named_by[row.name] for row in call))  # one call stays in one Group
        if len(named) == 1:
            group_of[named.pop()].extend(row.name for row in call)
        elif len(call) > 1:
            begin(call)
    return tuple((name, tuple(names)) for name, names in groups)


def task_titles(plan: Mapping[str, Any]) -> dict[str, str]:
    """The first Plan task of each owner. A title that only repeats the name of the owner says nothing."""
    tasks, threads = plan.get("tasks"), plan.get("threads")
    found: list[tuple[Collection[str], Any]] = []
    if isinstance(tasks, Mapping):
        found += (
            ((own,), raw.get("title") if isinstance(raw, Mapping) else raw) for own, raw in tasks.items()
        )
    lists = [tasks]
    if isinstance(threads, list):
        lists += (thread.get("tasks") for thread in threads if isinstance(thread, Mapping))
    for entries in lists:
        if isinstance(entries, list):
            found += ((task_owners(raw), raw.get("title")) for raw in entries if isinstance(raw, Mapping))
    titles: dict[str, str] = {}
    for owners, title in found:
        shown = " ".join(title.split()) if isinstance(title, str) else ""
        for owner in owners:
            if shown.removeprefix("@") not in ("", owner):
                titles.setdefault(owner, shown)
    return titles


def lane_leads(members: Iterable[MemberRecord]) -> frozenset[str]:
    """The sub-coordinators: each scout that leads a worker. The store has no other word for them."""
    roster = tuple(members)
    leads = {m.manager for m in roster if m.role == "worker" and m.manager is not None}
    return frozenset(m.name for m in roster if m.role == "scout" and m.name in leads)


def member_groups(
    members: Sequence[MemberRecord], briefs: Mapping[str, str], plan: Mapping[str, Any]
) -> tuple[MemberGroup, ...]:
    """The Groups of a roster, those of the workers first, each in roster order. Who is in none is direct.

    A worker begins a Group. A verifier or scout joins the one worker that its brief names, retired or not,
    when that worker was on the roster by then. The Members of one call with a shared brief stay together.
    The brief of a sub-coordinator names the producers of several Groups, so it is in none.
    """
    above = lane_leads(members)
    rows = tuple(
        _Row(m.name, m.role, m.created_at, briefs.get(m.name, ""))
        for m in members
        if m.name != COORDINATOR_NAME and m.name not in above
    )
    titles = task_titles(plan)
    return tuple(MemberGroup(name or titles.get(names[0]), names) for name, names in _placed(rows))


__all__ = [
    "SLICE_LABEL",
    "SLICE_LABEL_PT",
    "MemberGroup",
    "lane_leads",
    "linked_workers",
    "member_groups",
    "named_producers",
    "task_titles",
]
