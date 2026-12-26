"""What the Lead reads about a producer that delivered and ended before its checkers judged the delivery.

The plugin cannot make a producer start its checks, and the Lead gets only the result of the producer. So the
summary of the next turn names each one, who did not check, and the call that goes on.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass

from ..core import SwarmBoard
from ..core.projection import SwarmSnapshot
from .division_view import names_of
from .lane_calls import lane_step

_MESSAGE = "Read the Board: your checks are not done."


@dataclass(frozen=True, slots=True)
class Unchecked:
    producer: str
    subagent_id: str
    delivery: int
    checkers: tuple[str, ...]

    @property
    def missing(self) -> str:
        return f"{names_of(self.checkers)} did not check #{self.delivery}"

    @property
    def called(self) -> str:
        return f'@{self.producer}, "{self.subagent_id}"'


def find_unchecked(board: SwarmBoard, snapshot: SwarmSnapshot) -> tuple[Unchecked, ...]:
    """The stopped producers whose checks are due. Without any manager it asks the store nothing."""
    managers = {m.manager for m in snapshot.members if m.manager is not None}
    failed = {item.name for item in snapshot.failed_members}  # that line has its own call
    found: list[Unchecked] = []
    for m in snapshot.members:
        ended = m.role == "worker" and m.run_state == "stopped" and m.name in managers
        if not ended or m.subagent_id is None or m.name in failed or m.name in snapshot.held:
            continue
        step = lane_step(board, snapshot.swarm.id, m.name)
        if step is not None and step.delivery is not None and step.due:
            found.append(Unchecked(m.name, m.subagent_id, step.delivery, step.due))
    return tuple(found)


def unchecked_texts(unchecked: Sequence[Unchecked]) -> list[str]:
    """What the summary can say, longest first: each producer with the id for its call, while there is room.

    The last is short enough for any summary, so nobody ends too early without a word about it.
    """
    if not unchecked:
        return [""]
    first, *others = unchecked
    more = f" (+{len(others)} more)" if others else ""
    short = f"- {first.called}, ended before its checks{more}."
    if not others:
        call = f'delegate_task(action="continue", subagent_id="{first.subagent_id}", message="{_MESSAGE}")'
        return [
            f"- @{first.producer} ended, and {first.missing}: continue @{first.producer} with {call}.",
            short,
        ]
    head = (
        f'- Ended before their checks. Continue each with delegate_task(action="continue", '
        f'message="{_MESSAGE}") and its subagent_id:'
    )
    texts = ["\n".join([head, *(f"  {item.called}: {item.missing}" for item in unchecked)])]
    for count in range(len(unchecked), 0, -1):
        left = len(unchecked) - count
        rest = [f"and {left} more producer{'s' if left > 1 else ''}"] if left else []
        texts.append(f"{head}\n  {'; '.join([*(item.called for item in unchecked[:count]), *rest])}")
    return [*texts, short]


__all__ = ["Unchecked", "find_unchecked", "unchecked_texts"]
