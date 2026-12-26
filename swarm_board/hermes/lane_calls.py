"""What a producer that leads its checkers does next: one sentence, and the exact `delegate_task` calls.

A call carries only the marker of each checker and the number of the delivery. The plugin puts the whole task
text in the place of that short form, so no word of it is the producer's.
"""

from __future__ import annotations

import sqlite3
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any

from ..core import MemberRecord, SwarmBoard
from ..core.lane_state import Check, LaneState, leads_a_lane, load_lane, load_pieces
from ..core.member_models import normalize_route_name
from .division_view import names_of

_SEND = (
    "Send each entry of next_calls to delegate_task now, one after the other and exactly as it stands; the "
    "plugin writes the task text. Each returns when its Members have ended. Then call swarm_read. Do not end "
    "your Run before. If a call fails twice, end your Run and say so in your final answer."
)
_OPEN_AGAIN = (
    "You worked again after #{} without a new [done], so its checks are open again. If the work changed, "
    "post a new [done] with its revision, and use the calls in its answer. Otherwise: "
)
_GIVE_UP = "End your Run now and say so in your final answer. The Lead decides how it goes on."


@dataclass(frozen=True, slots=True)
class LaneStep:
    next_step: str
    next_calls: tuple[dict[str, Any], ...] = ()
    texts: Mapping[str, str] = field(default_factory=dict)  # by marker or subagent id, the whole task text
    delivery: int | None = None
    due: tuple[str, ...] = ()  # the checkers that did not judge that delivery and can be sent now

    def view(self) -> dict[str, Any]:
        calls = {"next_calls": list(self.next_calls)} if self.next_calls else {}
        return {"next_step": self.next_step, **calls}

    def short_forms(self) -> dict[str, str]:
        """By marker or subagent id, the text that the manager sends."""
        starts = [task["goal"] for call in self.next_calls for task in call.get("tasks", ())]
        again = {call["subagent_id"]: call["message"] for call in self.next_calls if "message" in call}
        return {goal.split(" #")[0]: goal for goal in starts} | again

    def starts(self) -> dict[str, dict[str, Any]]:
        """By goal, as the manager sends it or already whole, what the plugin writes into that task."""
        tasks = [task for call in self.next_calls for task in call.get("tasks", ())]
        whole = [{**task, "goal": self.texts[task["goal"].split(" #")[0]]} for task in tasks]
        return {task["goal"]: mine for sent in (tasks, whole) for task, mine in zip(sent, whole, strict=True)}


def marker_of(swarm_id: str, name: str) -> str:
    return f"[swarm:{swarm_id} member:{name}]"


def start_call(swarm_id: str, members: Sequence[MemberRecord], delivery: int | None = None) -> dict[str, Any]:
    """The `delegate_task` call that starts `members`, in the short form that a manager sends."""
    about = f" #{delivery}" if delivery is not None else ""
    return {
        "tasks": [
            {
                "goal": f"{marker_of(swarm_id, m.name)}{about}",
                **({"option": option} if (option := normalize_route_name(m.option_hint)) else {}),
            }
            for m in members
        ]
    }


def task_text(swarm_id: str, member: MemberRecord, leader: str, delivery: int | None) -> str:
    """The whole goal of a verifier or scout that its producer starts."""
    head = (
        f"{marker_of(swarm_id, member.name)} You are @{member.name} ({member.role}). "
        f"Your assignment is brief #{member.brief_seq} on the Board."
    )
    if member.role == "verifier":
        return (
            f"{head} Check the delivery of @{leader} in post #{delivery}, which names the revision. "
            "Load the skill swarm-board:verifier first. Judge the work against your brief, not against what "
            f"@{leader} says about it, and call @{leader} for each finding. End with one [done] that has "
            f"ACCEPT @{leader}, or REJECT @{leader} and the key of the criterion, on a line of its own. "
            "What you cannot check, tell @coordinator."
        )
    where = f" Its delivery is post #{delivery}." if delivery is not None else ""
    return (
        f"{head} You work for @{leader}.{where} Load the skill swarm-board:worker first. Change nothing. "
        "End with one [done] that has what you found."
    )


def again_text(member: MemberRecord, leader: str, delivery: int, *, repaired: bool) -> str:
    """The message that continues a checker: after a repair, or when its Run ended without a verdict."""
    what = f"@{leader} delivered again: post" if repaired else f"Go on with your check of @{leader}: post"
    return (
        f"{what} #{delivery}, which names the revision. Read the Board, then check it against your brief "
        f"#{member.brief_seq} and your earlier findings. End with one [done] that has ACCEPT @{leader}, or "
        f"REJECT @{leader} and the key of the criterion, on a line of its own."
    )


def go_on_text(member: MemberRecord, leader: str) -> str:
    """The message that continues a scout: after an answer of the Lead, a failure, or the end of Hermes."""
    return (
        "You ended without your findings. Read the Board, also for an answer of @coordinator, then go on "
        f"with your brief #{member.brief_seq} for @{leader}. Change nothing. End with one [done] that has "
        "what you found."
    )


def lane_step(board: SwarmBoard, swarm_id: str, manager: str, call_size: int = 10) -> LaneStep | None:
    """What `manager` does now, or None when it leads nobody. `call_size`: how many tasks one call takes."""
    from .lane_lead import lead_step  # noqa: PLC0415 - it imports this module

    def step(conn: sqlite3.Connection) -> LaneStep | None:
        lane = load_lane(conn, swarm_id, manager)
        if lane is None:
            return None
        producers = [m for m in lane.led if m.role == "worker"]
        if producers and leads_a_lane(conn, swarm_id, manager):
            report = conn.execute(
                "SELECT text FROM messages WHERE swarm_id = ? AND seq = ?", (swarm_id, lane.delivery)
            ).fetchone()
            pieces = load_pieces(conn, swarm_id, producers)
            return lead_step(lane, pieces, str(report[0]) if report is not None else "", call_size)
        return group_step(lane, call_size)

    return board.db.read(step)


def group_step(lane: LaneState, call_size: int) -> LaneStep:
    """What can still be checked comes before a repair, which opens a new delivery and ends these checks."""
    due, scouts = lane.verifiers("due"), lane.scouts("due")
    if lane.delivery is None:
        return _before_the_delivery(lane, scouts, call_size)
    if lane.capped:  # a new delivery opens no check either
        keys = ", ".join(f"`{key}`" for key in lane.capped)
        return LaneStep(
            f"Reject cap on {keys}: start no further check and repair nothing more on this approach. End "
            "your Run now, and say in your final answer what is open. The Lead decides how it goes on."
        )
    if due or scouts:
        return _calls(lane, due, scouts, call_size)
    return LaneStep(_after_the_checks(lane) + stopped_scouts(lane))


def _named(checks: Sequence[Check]) -> str:
    return names_of([check.member.name for check in checks])


def call_of_the_lead(member: MemberRecord) -> str:
    return (
        f'delegate_task(action="continue", subagent_id="{member.subagent_id}", message="<next instruction>")'
    )


def stopped_scouts(lane: LaneState) -> str:
    """Whom nobody below the Lead continues, with his call, for the one who ends and reports to him."""
    calls = [
        f"@{check.member.name} was stopped on purpose, and only the Lead continues it: "
        f"{call_of_the_lead(check.member)}."
        for check in lane.scouts("stopped")
    ]
    return " ".join(["", *calls, "Give him that when you end."]) if calls else ""


def _waits_for_the_lead(blocked: Sequence[Check]) -> str:
    are, wait = ("is", "waits") if len(blocked) == 1 else ("are", "wait")
    return f"{_named(blocked)} {are} blocked and {wait} for the Lead."


def _what_is_missing(lane: LaneState) -> str | None:
    """Why the producer can do nothing more about its checks."""
    if blocked := lane.blocked():
        return _waits_for_the_lead(blocked)
    if silent := lane.verifiers("silent"):
        return f"{_named(silent)} gave no verdict on #{lane.delivery} in 2 Runs."
    if running := lane.verifiers("at_work"):
        are = "is" if len(running) == 1 else "are"
        return f"{_named(running)} {are} at work, and not in a call of yours."
    if silent := lane.scouts("silent"):
        return f"{_named(silent)} posted no findings in 2 Runs."
    return None


def _after_the_checks(lane: LaneState) -> str:
    """No check can be sent now."""
    if rejected := lane.verifiers("rejected"):
        return (
            f"{_named(rejected)} rejected #{lane.delivery}. Read the findings with swarm_read, repair "
            "them, and post a new [done] with the new revision. Its answer has the next call."
        )
    if (missing := _what_is_missing(lane)) is not None:
        return f"{missing} {_GIVE_UP}"
    who = "The Lead" if lane.verifiers("settled") else "Every checker"
    accepted = f"{who} accepted #{lane.delivery}. " if lane.verifiers() else ""
    if accepted and lane.works_again:
        return (
            f"{accepted}If you change the work in this Run, post a new [done] with its revision: its answer "
            "has the next call. Otherwise end your Run with a short result."
        )
    return f"{accepted}End your Run with a short result."


def _before_the_delivery(lane: LaneState, scouts: Sequence[Check], call_size: int) -> LaneStep:
    new = [check for check in scouts if check.member.subagent_id is None]
    again = [check for check in scouts if check.member.subagent_id is not None]
    calls, texts = _starts(lane, new, call_size)
    calls += _go_on(lane, again, texts)
    what = [f"starts {_named(new)}"] if new else []
    if again:
        what.append(f"goes on with {_named(again)}, which ended without findings")
    first = f"next_calls {' and '.join(what)}: send it when you need the findings. " if what else ""
    if blocked := lane.blocked():
        first += (
            f"{_waits_for_the_lead(blocked)} Go on with what does not need his answer. When nothing is left "
            "without it, end your Run and say so in your final answer. "
        )
    verifiers = lane.verifiers()
    later = f" The answer to it has the call that starts {_named(verifiers)}." if verifiers else ""
    return LaneStep(
        f"{first}Do your work and post [done] with its revision.{later}{stopped_scouts(lane)}",
        tuple(calls),
        texts,
    )


def _calls(lane: LaneState, due: Sequence[Check], scouts: Sequence[Check], call_size: int) -> LaneStep:
    """The starts first, side by side in one call, then one `continue` for each checker that had a Run."""
    assert lane.delivery is not None
    calls, texts = _starts(lane, [c for c in (*due, *scouts) if c.member.subagent_id is None], call_size)
    calls += _go_on(lane, [c for c in scouts if c.member.subagent_id is not None], texts)
    for check in due:
        if (subagent_id := check.member.subagent_id) is not None:
            texts[subagent_id] = again_text(
                check.member, lane.manager, lane.delivery, repaired=not check.runs
            )
            calls.append({"action": "continue", "subagent_id": subagent_id, "message": f"#{lane.delivery}"})
    renewed = _OPEN_AGAIN.format(lane.delivery) if due and lane.is_renewed and lane.works_again else ""
    return LaneStep(
        renewed + _SEND, tuple(calls), texts, lane.delivery, tuple(check.member.name for check in due)
    )


def _go_on(lane: LaneState, scouts: Sequence[Check], texts: dict[str, str]) -> list[dict[str, Any]]:
    """The calls for the scouts that have to go on. Their whole texts go into `texts`."""
    calls: list[dict[str, Any]] = []
    for check in scouts:
        subagent_id = str(check.member.subagent_id)
        texts[subagent_id] = go_on_text(check.member, lane.manager)
        calls.append({"action": "continue", "subagent_id": subagent_id, "message": "Go on."})
    return calls


def _starts(
    lane: LaneState, checks: Sequence[Check], call_size: int
) -> tuple[list[dict[str, Any]], dict[str, str]]:
    members = [check.member for check in checks]
    texts = {
        marker_of(lane.swarm_id, m.name): task_text(lane.swarm_id, m, lane.manager, lane.delivery)
        for m in members
    }
    parts = [members[at : at + call_size] for at in range(0, len(members), call_size)]
    return [start_call(lane.swarm_id, part, lane.delivery) for part in parts], texts


__all__ = [
    "LaneStep",
    "again_text",
    "call_of_the_lead",
    "group_step",
    "lane_step",
    "marker_of",
    "start_call",
    "stopped_scouts",
    "task_text",
]
