"""Who leads the new Members of one call: a producer leads the verifiers and scouts whose brief names it.

With enough subagents at work, two or more producers with checkers get a sub-coordinator, which leads them in
a Lane.

Pure: names, roles, briefs and states go in, managers come out. A brief is read as for the Groups of the pane.
Only a call with one shared brief differs: the pane keeps its Members in one Group, and here each one is led
by whom its own part and the shared one name.
"""

from __future__ import annotations

from collections import Counter
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Literal

from .member_groups import lane_leads, linked_workers, named_producers
from .models import COORDINATOR_NAME, MemberRecord, MemberSpec

Alone = Literal["no_name", "two_names", "retired", "shared_checkout", "no_nesting"]
# Whether Hermes lets a Member with this route start Members of its own.
CanLead = Callable[[str | None], bool]
DEFAULT_LANE_SIZE = 8  # subagents
MIN_LANE_SIZE = 2
_AT_WORK = frozenset({"planned", "starting", "running"})


@dataclass(frozen=True, slots=True)
class LaneLead:
    """How a call gets its sub-coordinators."""

    size: int  # from so many subagents at work on, and so many aimed at in one Lane
    make: Callable[[Sequence[str]], MemberSpec]  # the Member that leads these producers, still without a name


@dataclass(frozen=True, slots=True)
class Division:
    """What one call divides. Members that are in none of it are led by the Lead, as without a division."""

    managers: Mapping[str, str] = field(default_factory=dict)  # by new Member, the Member that leads it
    groups: tuple[tuple[str, ...], ...] = ()  # each producer, then the new Members that it leads
    resume: tuple[str, ...] = ()  # the stopped producers among them, which the Lead continues
    alone: Mapping[str, Alone] = field(default_factory=dict)  # why a new verifier stays with the Lead
    handed_back: tuple[str, ...] = ()  # earlier Members that the Lead leads from this call on
    lanes: tuple[tuple[str, ...], ...] = ()  # each sub-coordinator, then the producers that it leads


def divide(
    new: Sequence[MemberSpec],
    roster: Sequence[MemberRecord],
    briefs: Mapping[str, str],
    can_lead: CanLead,
) -> Division:
    """The division of a call that adds `new`, already named, to `roster`, whose briefs are `briefs`."""
    now = max((member.created_at for member in roster), default=0) + 1
    named_by = named_producers(
        [(m.name, m.role, m.created_at) for m in roster] + [(m.name, m.role, now) for m in new],
        {**briefs, **{m.name: m.brief or "" for m in new}},
    )
    state = {member.name: member.run_state for member in roster}
    live: list[MemberRecord | MemberSpec] = [*(m for m in roster if m.run_state != "killed"), *new]
    producers = {member.name: member for member in live if member.role == "worker"}
    writers = {name for name, member in producers.items() if member.workspace_policy == "paths"}

    def why_not(producer: str) -> Alone | None:
        if producer not in producers:
            return "retired"
        if producer in writers and len(writers) > 1:
            return "shared_checkout"
        return None if can_lead(producers[producer].option_hint) else "no_nesting"

    managers: dict[str, str] = {}
    alone: dict[str, Alone] = {}
    for spec in new:
        named = named_by.get(spec.name)
        if named is None:
            continue
        why: Alone | None = "two_names" if named else "no_name"
        if len(named) == 1:
            (producer,) = named
            why = why_not(producer)
            if why is None:
                managers[spec.name] = producer
        if why is not None and spec.role == "verifier" and (named or producers):
            alone[spec.name] = why
    leads = tuple(dict.fromkeys(managers.values()))
    return Division(
        managers,
        tuple((lead, *(name for name, by in managers.items() if by == lead)) for lead in leads),
        tuple(lead for lead in leads if state.get(lead) == "stopped"),
        alone,
    )


def at_work(new: Sequence[MemberSpec], roster: Sequence[MemberRecord]) -> int:
    """The subagents that the Lead has at once, with `new`: enlisted and not started yet, or running.

    Neither he nor a sub-coordinator counts.
    """
    above = {COORDINATOR_NAME, *lane_leads(roster)}
    return len(new) + sum(m.run_state in _AT_WORK and m.name not in above for m in roster)


def form_lanes(  # noqa: PLR0913 - keyword-only
    new: Sequence[MemberSpec],
    roster: Sequence[MemberRecord],
    briefs: Mapping[str, str],
    managers: Mapping[str, str],
    *,
    size: int,
    busy: int,
) -> tuple[tuple[str, ...], ...]:
    """The producers of `new` that get a sub-coordinator, by Lane, from who leads the new checkers.

    None while fewer than `size` subagents are at work, which is `busy`. A Lane aims at `size` subagents, its
    producers and the checkers that they lead, and never refuses one. Only a Group with a checker from the
    same call makes a Lane, and a Lane has two of them or more, also above the size. Producers that name each
    other stay together, also one without a checker: between two Lanes there is only the Lead.
    """
    if busy < size:
        return ()
    now = max((member.created_at for member in roster), default=0) + 1
    made, named = linked_workers(
        [(m.name, m.role, m.created_at) for m in roster if m.run_state != "killed"]
        + [(m.name, m.role, now) for m in new],
        {**briefs, **{m.name: m.brief or "" for m in new}},
    )
    order = {m.name: at for at, m in enumerate(new) if m.role == "worker"}
    groups = [group for group in made if group[0] in order]
    checked = [group for group in groups if not set(group).isdisjoint(managers.values())]
    pieces: list[set[str]] = [set(group) for group in groups]
    for name in order:
        for other in named[name] & order.keys():
            joined = [piece for piece in pieces if name in piece or other in piece]
            pieces = [piece for piece in pieces if piece not in joined] + [set().union(*joined)]

    def weight(lane: Sequence[set[str]]) -> int:
        """How many Groups with a checker."""
        return sum(group[0] in piece for piece in lane for group in checked)

    leads = Counter(managers.values())

    def subagents(lane: Sequence[set[str]]) -> int:
        return sum(1 + leads[name] for piece in lane for name in piece)

    lanes: list[list[set[str]]] = [[]]
    for piece in sorted(
        (p for p in pieces if weight([p])), key=lambda piece: min(map(order.__getitem__, piece))
    ):
        if weight(lanes[-1]) > 1 and subagents([*lanes[-1], piece]) > size:
            lanes.append([])
        lanes[-1].append(piece)
    # The Lane before a last one with one piece gives it another, when it keeps two.
    if len(lanes) > 1 and weight(lanes[-1]) == 1 and weight(lanes[-2][:-1]) > 1:
        lanes[-1].insert(0, lanes[-2].pop())
    return tuple(
        tuple(sorted(set().union(*lane), key=order.__getitem__)) for lane in lanes if weight(lane) > 1
    )


def to_hand_back(new: Sequence[MemberSpec], roster: Sequence[MemberRecord]) -> tuple[MemberRecord, ...]:
    """The checkers that a producer leads no more, because `new` has a second writer for its checkout.

    One that already had a Run stays: its producer may be waiting for it now.
    """
    if not any(spec.role == "worker" and spec.workspace_policy == "paths" for spec in new):
        return ()
    writers = {m.name for m in roster if m.workspace_policy == "paths" and m.role == "worker"}
    return tuple(
        m
        for m in roster
        if m.manager in writers and m.role != "worker" and m.run_state == "planned" and m.subagent_id is None
    )


__all__ = [
    "DEFAULT_LANE_SIZE",
    "MIN_LANE_SIZE",
    "Alone",
    "CanLead",
    "Division",
    "LaneLead",
    "at_work",
    "divide",
    "form_lanes",
    "to_hand_back",
]
