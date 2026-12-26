"""What a sub-coordinator does next: the calls that start and continue its producers, then its report.

It leads producers and judges nothing. Each line about a producer comes from the Board, so a report can be
written after a compaction too, and it says no more than the Board does.
"""

from __future__ import annotations

import re
from collections.abc import Sequence
from typing import Any

from ..core.failures import FailureKind
from ..core.lane_state import Check, LaneState, Piece
from .division_view import names_of
from .lane_calls import LaneStep, start_call, stopped_scouts

_SEND = (
    "Send each entry of next_calls to delegate_task now, one after the other. The plugin writes the task "
    "text. After the marker in a goal you may add what @coordinator gave you for that Member, and nothing "
    "else. Each call returns when its Members have ended. Then call swarm_read. If a call fails twice, leave "
    "it out and say so in your report."
)
_REPORT = (
    "No call is left. Post one [done] that calls @coordinator, with one line for each Member: its last "
    "revision or place, and what is open. The Board says: {}."
)
_LEFT_OUT = (
    "Your report #{} says nothing of {}. Post a new [done] that calls @coordinator, with one line for each "
    "Member: its last revision or place, and what is open. The Board says: {}."
)
_END = "Your report is on the Board. End your Run with the same lines as final answer."
# A failure that another try does not repair. The rest is continued once.
_FOR_THE_LEAD: frozenset[FailureKind] = frozenset({"auth", "billing", "limit", "refusal"})
_ANSWERED = "Read the Board: the Lead answered your [blocked] post. Go on with your brief."
_MAYBE_ANSWERED = (
    "Read the Board for the answer of the Lead to your [blocked] post, and go on with your brief. When there "
    "is none and you cannot go on without it, post [blocked] again and end your Run."
)
_MOST_CONTINUED = 5  # in one answer; each is a call of its own, and the next read has the others


# How a scout without findings stands beside an accepted delivery, when there is more to say than that.
_OPEN = {
    "blocked": "is blocked (#{}) and waits for the Lead",
    "stopped": "was stopped on purpose",
    "ended": "ended without a [done]",
    "at_work": "is at work",
}


def lead_step(lane: LaneState, pieces: Sequence[Piece], report: str, call_size: int) -> LaneStep:
    """`report` is the text of its own last `[done]`."""
    new = [piece.member for piece in pieces if piece.member.subagent_id is None]
    calls = [start_call(lane.swarm_id, new[:call_size])] if new else []
    begun = [(piece, *_state(piece)) for piece in pieces if piece.member.subagent_id is not None]
    calls += [_continue(piece, message) for piece, _, message in begun if message][:_MOST_CONTINUED]
    if calls:
        return LaneStep(_SEND, tuple(calls))
    states = "; ".join(f"@{piece.member.name} {state}" for piece, state, _ in begun)
    stopped = "".join(stopped_scouts(piece.group) for piece in pieces if piece.group is not None)
    if lane.delivery is None or any(_is_newer(piece, lane) for piece in pieces):
        return LaneStep(_REPORT.format(states) + stopped)
    shown = [m for piece in pieces for m in (piece.member, *(c.member for c in open_scouts(piece.group)))]
    if left_out := [member.name for member in shown if not _names(report, member.name)]:
        return LaneStep(_LEFT_OUT.format(lane.delivery, names_of(left_out), states) + stopped)
    return LaneStep(_END)


def _is_newer(piece: Piece, lane: LaneState) -> bool:
    """Whether the piece changed after the report, by a post or by the end of a Run without one."""
    return piece.changed > (lane.delivery or 0) or piece.ended_at > lane.delivered_at


def _names(text: str, member: str) -> bool:
    return re.search(rf"(?<![\w-]){re.escape(member)}(?![\w-])", text, re.IGNORECASE) is not None


def _continue(piece: Piece, message: str) -> dict[str, Any]:
    return {"action": "continue", "subagent_id": piece.member.subagent_id, "message": message}


def _state(piece: Piece) -> tuple[str, str | None]:
    """Where the Board says that a producer stands, and the message that continues it when one is due."""
    state, message = _of_producer(piece)
    if scouts := open_scouts(piece.group):
        state += f", open: {' and '.join(map(open_line, scouts))}"
    return state, message


def open_scouts(group: LaneState | None) -> list[Check]:
    """Whom the line of a producer that delivered names beside it, and so must the report."""
    if group is None or group.delivery is None:
        return []
    return [check for check in group.scouts() if check.state != "found"]


def open_line(scout: Check) -> str:
    return f"@{scout.member.name} {_OPEN.get(scout.state, 'has no findings').format(scout.seq)}"


def _of_producer(piece: Piece) -> tuple[str, str | None]:
    if (waits := _not_its_turn(piece)) is not None:
        return waits, None
    if piece.question is not None and not piece.tries:
        return "answered", _ANSWERED if piece.question.answer else _MAYBE_ANSWERED
    state, message = _of_delivery(piece)
    if message is not None and piece.failure is not None and piece.failure.kind in _FOR_THE_LEAD:
        return f"failed ({piece.failure.kind})", None
    may_go_on = piece.tries < (1 if piece.delivery is not None or piece.question is not None else 2)
    return state, message if may_go_on else None


def _not_its_turn(piece: Piece) -> str | None:
    """Why the sub-coordinator leaves a producer alone, whatever its delivery says."""
    if piece.member.run_state == "running":
        return "at work, and not in a call of yours"
    if piece.blocked is not None:
        return f"blocked (#{piece.blocked}), and it waits for the Lead"
    return "stopped on purpose" if piece.was_stopped else None


def _of_delivery(piece: Piece) -> tuple[str, str | None]:
    if piece.delivery is None:
        go_on = "Read the Board and go on with your brief: you ended without a [done]."
        return "not finished: no [done]", go_on
    group, number = piece.group, f"#{piece.delivery}"
    if group is None:
        return f"delivered ({number}), and nobody checks it", None
    state, message = _of_verdicts(group, number)
    if group.capped:
        message = None
        if group.verifiers("rejected") or not group.verifiers("settled"):  # the Lead did not accept it
            state = f"not finished: {number} is at the Reject cap"
    elif message is None and (due := group.scouts("due")):
        who = names_of([check.member.name for check in due])
        message = f"Read the Board: {who} did not post its findings yet."
    return state, message


def _of_verdicts(group: LaneState, number: str) -> tuple[str, str | None]:
    if group.verifiers("due"):
        return f"not finished: the checks of {number} are open", "Read the Board: your checks are not done."
    if group.verifiers("rejected"):
        repair = "Read the Board: your delivery was rejected. Repair it and post a new [done]."
        return f"not finished: {number} was rejected", repair
    if not group.verifiers():
        return f"delivered ({number}), and nobody checks it", None
    is_judged = not group.verifiers("silent", "at_work")
    return f"accepted ({number})" if is_judged else f"not finished: no verdict on {number}", None


__all__ = ["lead_step", "open_line", "open_scouts"]
