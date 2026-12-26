"""The answer to a refused tool call: its code, what is wrong, and one next step the caller can take.

Only `unknown_name` has an answer of its own, with its own limit, in `unknown_names.py`.
"""

from __future__ import annotations

import logging
from collections.abc import Collection, Iterator, Mapping, Sequence
from contextlib import contextmanager
from typing import Any

from ..core import SwarmBoard
from ..core.models import (
    AuthorizationError,
    BusyTimeoutError,
    ConflictError,
    NotFoundError,
    SwarmBoardError,
    ValidationError,
    with_step,
)

logger = logging.getLogger(__name__)

MAX_REFUSAL_CHARS = 2_000
_PROBLEM_CHARS = 600  # what a long step always leaves for the problem

IDENTITY_STEP = (
    "Try no other name or id. End your turn and report this in your final answer; the Lead assigns the slots."
)
DECISION_STEP = 'Look it up with swarm_admin(action="status", detail="full").'
ROSTER_STEP = 'swarm_admin(action="status") lists the live names.'
RUNTIME_STEP = "No argument can supply it: report it to the operator."

_ERROR_CODES: tuple[tuple[type[SwarmBoardError], str], ...] = (
    (ValidationError, "validation_error"),
    (ConflictError, "conflict"),
    (NotFoundError, "not_found"),
    (AuthorizationError, "authorization_error"),
)
_LOOK_FIRST = 'Nothing was changed. Look at action="status" before you try again.'
_STEPS = {
    "validation_error": "Nothing was changed: correct it and call again.",
    "conflict": _LOOK_FIRST,
    "not_found": _LOOK_FIRST,
    "authorization_error": IDENTITY_STEP,
    "forbidden": IDENTITY_STEP,
    "busy": "Go on with other work and repeat the call once later. Do not repeat it in a loop.",
    "board_error": "Report it to the operator. Do not delete or replace the store.",
    "internal_error": "Repeat the call once. If it fails again, report it and go on with other work.",
}


class Refusal(Exception):
    """A structured, expected tool failure returned to the model as ``ok: false``."""

    def __init__(self, code: str, problem: str, step: str = "", **extra: Any) -> None:
        super().__init__(problem)
        self.code, self.problem, self.step, self.extra = code, problem, step, extra


def invalid(problem: str, step: str = "") -> Refusal:
    return Refusal("validation_error", problem, step)


def refuse_fields(
    what: str,
    given: Mapping[str, Any],
    accepted: Sequence[str],
    declared: Collection[str] = (),
    *,
    hint: str = "",
) -> None:
    """Refuse a field that would be ignored. A declared one that is null counts as left out."""
    wrong = [
        str(key) for key in given if key not in accepted and (given[key] is not None or key not in declared)
    ]
    if not wrong:
        return
    names = ", ".join(name if len(name) <= 40 else f"{name[:40]}…" for name in wrong[:5])
    more = f" and {len(wrong) - 5} more" if len(wrong) > 5 else ""
    raise invalid(
        f"{what} does not take: {names}{more}.",
        f"Nothing was changed. Leave it out, or use one of: {', '.join(accepted)}.{hint}",
    )


def refusal_answer(exc: Exception) -> dict[str, Any]:
    """The answer to a refused or failed call. The text of an error that is not ours goes to the log only."""
    if isinstance(exc, Refusal):
        return _answer(exc.code, exc.problem, exc.step, exc.extra)
    if isinstance(exc, BusyTimeoutError):  # its text has the path of the store
        return _answer("busy", "The store of the Board is busy. Nothing was stored.")
    if isinstance(exc, SwarmBoardError):
        code = next((name for kind, name in _ERROR_CODES if isinstance(exc, kind)), "board_error")
        return _answer(code, exc.problem, exc.step)
    logger.warning("swarm-board tool call failed", exc_info=exc)
    return _answer("internal_error", "This call failed inside the plugin. Nothing was stored.")


def _cut(text: str, room: int) -> str:
    return text if len(text) <= room else f"{text[: room - 1]}…"


def _answer(code: str, problem: str, step: str = "", extra: dict[str, Any] | None = None) -> dict[str, Any]:
    step = step or _STEPS.get(code, "")
    if len(message := with_step(problem, step)) > MAX_REFUSAL_CHARS:
        # The step stays whole beside a cut problem, unless it takes the room that a problem always has.
        problem = _cut(problem, max(_PROBLEM_CHARS, MAX_REFUSAL_CHARS - len(step) - 2))
        message = with_step(problem, _cut(step, MAX_REFUSAL_CHARS - len(problem) - 2))
    return {"ok": False, "error": code, "message": message, **(extra or {})}


@contextmanager
def else_step(step: str, *kinds: type[SwarmBoardError]) -> Iterator[None]:
    """Give the refusals of these kinds that name no next step of their own this one."""
    try:
        yield
    except kinds as exc:
        exc.step = exc.step or step
        raise


@contextmanager
def write_known(board: SwarmBoard, look: str) -> Iterator[None]:
    """Never say "nothing was stored" for a call whose write is, or may be, in the store."""
    try:
        yield
    except Exception as exc:
        if board.db.wrote == "nothing":
            raise
        logger.warning("swarm-board tool call failed after its write", exc_info=exc)
        problem = "This call failed after its write, which is stored or may be."
        raise Refusal("internal_error", problem, look) from exc
