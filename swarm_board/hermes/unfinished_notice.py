"""What the Lead reads before unfinished work can be lost: at a retirement, at the close and after a restart.

The texts come from the Board alone. The plugin runs no git, starts no process and reads no folder.
"""

from __future__ import annotations

import logging
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from typing import Literal

from ..core import SwarmBoard
from ..core.projection import read_snapshot
from ..core.run_worktree import RunWorktree
from ..core.unfinished import MemberLeftover, member_leftovers
from .failure_notice import host_may_resume

logger = logging.getLogger(__name__)

LIST_CALL = 'delegate_task(action="list")'
# After a restart, or for a Run that is open but silent. The list has only what runs or waits to resume.
UNCONFIRMED_STEP = (
    f"call {LIST_CALL} once. Running or waiting_to_resume: wait. Hermes said that it can continue: check its "
    "work, then continue it. Not listed: unknown, an empty list closes nothing; check its work before you "
    "replace it"
)
UNCONFIRMED_STEP_PT = (
    f"chame {LIST_CALL} uma vez. Em execução (running) ou waiting_to_resume: espere. O Hermes disse que dá "
    "para continuar: confira o trabalho e depois continue o Member. Fora da lista: estado desconhecido, uma "
    "lista vazia não encerra nada; confira o trabalho antes de substituir o Member"
)
_MAX_NAMED = 10
_CHECK = (
    "Before you remove a folder or a branch, check the uncommitted and ignored files, the branch, and the "
    "target: after a squash merge the branch still looks unmerged."
)


def stop_call(subagent_id: str | None) -> str:
    return f'delegate_task(action="stop", subagent_id="{subagent_id or "<its id>"}")'


def _resume_of(item: MemberLeftover) -> Literal["owed", "ask", "no"]:
    return "no" if item.end_status is None else host_may_resume(item.end_status, item.failure)


def _kill_resume_warning(item: MemberLeftover) -> str:
    if _resume_of(item) == "owed" and item.subagent_id:
        return (
            f"Hermes may still resume @{item.name} by itself, and a retired Member cannot use the Board. "
            f"Stop that resume first: {stop_call(item.subagent_id)}."
        )
    return (
        f"Hermes may still resume @{item.name} by itself. From the Lead session call {LIST_CALL} once: if it "
        f"shows this Member as waiting_to_resume, stop that resume first: {stop_call(item.subagent_id)}."
    )


def _close_resume_warning(items: Sequence[MemberLeftover], limit: int | None) -> str:
    hidden = 0 if limit is None else len(items) - limit
    names = ", ".join(f"@{item.name}" for item in items[:limit])
    return (
        f"Hermes may still resume by itself: {names}{f' (+{hidden} more)' if hidden > 0 else ''}. From the "
        f"Lead session call {LIST_CALL} once, and stop each one that it shows as waiting_to_resume: "
        f"{stop_call(None)}."
    )


def _signs(seen: RunWorktree) -> str:
    commits = f"{seen.commits} commit{'' if seen.commits == 1 else 's'}" if seen.commits else ""
    signs = ("uncommitted files" if seen.dirty else "", commits, "a kept branch" if seen.branch_kept else "")
    return ", ".join(sign for sign in signs if sign)


def _risk(item: MemberLeftover) -> int:
    """Where a tree stands in the list: what is lost with the folder first, what nobody reported last."""
    seen = item.reported
    if seen is None:
        return 3
    return 0 if seen.dirty else 1 if seen.commits else 2


def _sum_of_signs(items: Sequence[MemberLeftover]) -> str:
    seen = [item.reported for item in items if item.reported is not None]
    counts = (
        (sum(one.dirty for one in seen), "uncommitted files"),
        (sum(one.commits > 0 for one in seen), "commits"),
        (sum(one.branch_kept for one in seen), "a kept branch"),
        (len(items) - len(seen), "unknown integration"),
    )
    return ", ".join(f"{count} with {sign}" for count, sign in counts if count)


def _delivery(item: MemberLeftover) -> str:
    seq = item.delivery_seq
    return f"@{item.name} ({f'last delivery #{seq}' if seq is not None else 'no delivery post'})"


def _count(items: Sequence[MemberLeftover]) -> str:
    count = "1 Member has" if len(items) == 1 else f"{len(items)} Members have"
    return f"{count} a declared worktree and no accepted delivery"


def _rest_command(profile: str, swarm_id: str) -> str:
    return f"`hermes -p {profile} swarm-board unfinished {swarm_id}`"


def _work_warning(items: Sequence[MemberLeftover], rest_command: str) -> str:
    """One text for all of them. Above ten it names those with most to lose and sums up every one."""
    shown = items[:_MAX_NAMED]
    head = f"{_count(items)}."
    if len(items) > _MAX_NAMED:
        head = (
            f"{_count(items)}; the first {_MAX_NAMED} are named. "
            f"Of all {len(items)}: {_sum_of_signs(items)}. To read them all, run {rest_command}."
        )
    seen = "; ".join(f"{_delivery(i)}: {_signs(i.reported)}" for i in shown if i.reported is not None)
    unknown = ", ".join(_delivery(item) for item in shown if item.reported is None)
    parts = [
        head,
        f"Hermes reported at the end of the last Run: {seen}." if seen else "",
        f"Integration is unknown: {unknown}." if unknown else "",
        _CHECK,
    ]
    return " ".join(part for part in parts if part)


@dataclass(frozen=True, slots=True)
class _Unfinished:
    """The Members with something to lose: a resume that the host may owe, and a tree nobody accepted."""

    resuming: list[MemberLeftover]
    work: list[MemberLeftover]


def _read(board: SwarmBoard, swarm_id: str, member: str | None, auto_resume: bool) -> _Unfinished:
    snapshot = read_snapshot(board.db, swarm_id, tail=None, include_audit=True)
    items = () if snapshot is None else member_leftovers(snapshot, None if member is None else {member})
    return _Unfinished(
        resuming=[item for item in items if auto_resume and _resume_of(item) != "no"],
        work=sorted((item for item in items if item.unaccepted_worktree), key=_risk),
    )


@dataclass(frozen=True, slots=True)
class LeftoverNotice:
    """`warnings` has the resume first, because it can still change files; empty when nothing can be lost."""

    warnings: list[str]
    owed_stop_call: str | None = None  # of a retired Member whose resume the host announced


def leftover_notice(
    board: SwarmBoard,
    swarm_id: str,
    *,
    profile: str,
    auto_resume: Callable[[], bool],
    retired: str | None = None,
) -> LeftoverNotice:
    """What to say when `retired` is retired, or when the whole Swarm closes.

    The retirement or the close is stored by then, so a fault here is said and never raised.
    """
    rest_command = _rest_command(profile, swarm_id)
    try:
        found = _read(board, swarm_id, retired, auto_resume())
        if not found.resuming:
            resume = []
        elif retired is None:
            resume = [_close_resume_warning(found.resuming, _MAX_NAMED)]
        else:
            resume = [_kill_resume_warning(item) for item in found.resuming]
        work = [_work_warning(found.work, rest_command)] if found.work else []
        owed = [i for i in found.resuming if i.subagent_id and _resume_of(i) == "owed"]
        return LeftoverNotice([*resume, *work], stop_call(owed[0].subagent_id) if owed else None)
    except Exception:
        logger.warning("swarm-board: the check for unfinished work failed", exc_info=True)
        return LeftoverNotice(
            [f"The check for unfinished work could not be read. To read it, run {rest_command}. {_CHECK}"]
        )


def unfinished_lines(board: SwarmBoard, swarm_id: str, *, auto_resume: bool) -> list[str]:
    """Every one of them, a line each, for the command that the short warning names."""
    found = _read(board, swarm_id, None, auto_resume)
    lines = [_close_resume_warning(found.resuming, None)] if found.resuming else []
    if not found.work:
        return [*lines, "No Member has a declared worktree without an accepted delivery."]
    lines.append(f"{_count(found.work)}.")
    for item in found.work:
        said = "integration is unknown" if item.reported is None else _signs(item.reported)
        lines.append(f"  {_delivery(item)}: {said}")
    return [*lines, _CHECK]
