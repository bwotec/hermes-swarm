"""What a call that divides says: the Lead reads whom it dispatches, and a producer reads whom it starts."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any

from ..core import MemberRecord
from ..core.division import Alone, Division

_ALONE: Mapping[Alone, str] = {
    "no_name": "no producer is named in the brief. To change that, retire it and enlist it again with @ and "
    "the producer's name in its brief",
    "two_names": "more than one producer is named in the brief",
    "retired": "its producer is retired",
    "shared_checkout": "another writer works in the same checkout",
    "no_nesting": "Hermes lets that producer start no Member",
}
_MAX_NAMED = 3
_NOBODY_YET = "Nothing was started yet."
_POST_FIRST = (
    "The producers of a Lane read only their brief and the Board: before you start it, post what else they "
    "need, such as the worktree and its base, with @name."
)
_LED_NOTE = (
    " You work in the Lane of @{}, which started you and gets your result. Load the skill swarm-board:worker "
    "first. Your whole task is your brief and what @coordinator posts to you. When only the Lead can decide, "
    "post [blocked] with the question and end your Run."
)
SUB_COORDINATOR = "sub-coordinator"  # what a scout that leads a Lane is called; the store has no word for it


def names_of(names: Sequence[str]) -> str:
    """`@a`, `@a and @b`, `@a, @b and @c`."""
    return " and ".join(", ".join(f"@{name}" for name in names).rsplit(", ", 1))


def division_view(
    division: Division, by_name: Mapping[str, MemberRecord], dispatch: Mapping[str, str]
) -> dict[str, Any]:
    """`lanes`, `groups`, and `next_step`: whom the Lead dispatches (`dispatch`), then who has the others."""
    if not (division.groups or division.alone or division.handed_back):
        return dict(dispatch)
    first = dispatch.get("next_step", _NOBODY_YET)
    parts = [first.replace(_NOBODY_YET, f"{_NOBODY_YET} {_POST_FIRST}", 1) if division.lanes else first]
    if division.groups:
        who = (*division.lanes, *division.groups)
        led = "; ".join(f"@{lead} starts {names_of(members)}" for lead, *members in who)
        parts.append(f"Send no task for these: {led}. {_results(division)}")
    parts += (
        f'@{name} has ended: continue it now with delegate_task(action="continue", '
        f'subagent_id="{by_name[name].subagent_id}", message="Read the Board: you have a new checker.").'
        for name in division.resume
    )
    for why in dict.fromkeys(division.alone.values()):
        those = [name for name, reason in division.alone.items() if reason == why]
        stay = "stays" if len(those) == 1 else "stay"
        parts.append(f"{names_of(those)} {stay} with you, because {_ALONE[why]}.")
    if back := division.handed_back:
        one = len(back) == 1
        parts.append(
            f"{names_of(back)} {'goes' if one else 'go'} back to you, because another writer now works in "
            f"the same checkout as the producer. Send {'it' if one else 'them'} with delegate_task when that "
            f"producer has delivered, with {'its header' if one else 'their headers'} from brief_envelopes."
        )
    shown = {
        field: [{"lead": lead, "members": members} for lead, *members in found]
        for field, found in (("lanes", division.lanes), ("groups", division.groups))
        if found
    }
    return {**shown, "next_step": " ".join(parts)}


def _results(division: Division) -> str:
    if not division.lanes:
        return "You get one result for each group, when all is checked."
    in_lanes = {name for lane in division.lanes for name in lane}
    beside = any(lead not in in_lanes for lead, *_ in division.groups)
    each = "each Lane and for each group outside of one" if beside else "each Lane"
    return f"You get one result for {each}, when all of it is checked."


def lane_note(leads: Sequence[str], leader: str | None = None) -> str:
    """The line of the header of a producer that starts `leads`. Its length has a limit. With a `leader` also
    what a producer of a Lane must know, because nobody writes it a task."""
    return f"{_leads_note(leads)}{_LED_NOTE.format(leader) if leader is not None else ''}"


def _leads_note(leads: Sequence[str]) -> str:
    if not leads:
        return ""
    whom = names_of(leads)
    if len(leads) > _MAX_NAMED:
        whom = f"{len(leads)} Members ({', '.join(f'@{name}' for name in leads[:_MAX_NAMED])}, ...)"
    return (
        f" You start {whom}: the answer to your [done] has the exact delegate_task call in lane. Send it "
        "as it stands, repair what they reject, and end your Run when lane says so."
    )


LONGEST_LANE_NOTE = lane_note(["x" * 24] * 100)
LONGEST_NOTE_IN_A_LANE = lane_note(["x" * 24] * 100, "x" * 24)

__all__ = [
    "LONGEST_LANE_NOTE",
    "LONGEST_NOTE_IN_A_LANE",
    "SUB_COORDINATOR",
    "division_view",
    "lane_note",
    "names_of",
]
