"""Wake an idle Lead when a Member posts `[blocked]`, if the operator allowed it (ADR 0002).

The message goes out in the call of the Member that posted, after its post is stored and with no lock held.
Hermes runs that call in a copy of the context of the Lead's chat, at every depth, so the key of the chat is
known there. A post that comes while the Lead works waits for the end of his turn.
"""

from __future__ import annotations

import contextvars
import functools
import json
import logging
import threading
from collections.abc import Callable, Mapping
from typing import Any

from ..core import SwarmBoard
from ..core.lead_wake import EndedTurn, claim_wake, claim_wake_after_turn, release_wake, wake_text
from ..core.projection import opens_blocked
from .config import _read_config, lead_wake_on, read_lead_wake
from .hooks import _existing_optional_board
from .tools import Handler

logger = logging.getLogger(__name__)

_Claimed = tuple[str, str, int]  # the Swarm, the Member and the number of its post

_WAIT_MS = 1000  # for another writer, once for each `[blocked]` post or end of a turn


def waking_lead(ctx: Any, post: Handler) -> Handler:
    """The handler of ``swarm_post``. Its answer stays as it is, whatever happens here."""

    @functools.wraps(post)
    def handler(args: Any, **runtime: Any) -> str:
        answer = post(args, **runtime)
        try:
            _wake(ctx, args, answer)
        except Exception:
            logger.debug("swarm-board could not wake the Lead", exc_info=True)
        return answer

    return handler


def wakes_lead(ctx: Any) -> bool:
    """For doctor: whether the operator allows it and this Hermes can do it."""
    config = _read_config(ctx)
    if not lead_wake_on(config) or not callable(getattr(ctx, "inject_message", None)):
        return False
    # In a process of its own the plugin learns the chat only from Hermes after 1.0.8.
    return config["plugins"].get("isolation") != "host" or hasattr(ctx, "sessions")


def _wake(ctx: Any, args: Any, answer: str) -> None:
    text = args.get("text") if isinstance(args, Mapping) else None
    if not isinstance(text, str) or not opens_blocked(text) or not read_lead_wake(ctx):
        return
    stored = json.loads(answer)
    if not stored["ok"]:
        return
    swarm_id, seq = stored["swarm_id"], stored["seq"]

    def claim(board: SwarmBoard, key: str) -> _Claimed | None:
        started = board.db.host_started_at()
        mine = board.db.write_transaction(lambda c: claim_wake(c, swarm_id, seq, key, started), tell=False)
        return (swarm_id, stored["author"], seq) if mine else None

    _send(ctx, claim)


def wake_after_turn(ctx: Any, turn: EndedTurn) -> None:
    """For a post that came while the Lead worked, and that his turn ended without.

    The hook that ends the turn runs before Hermes counts the chat as idle. Hermes then keeps the message in
    the queue of the chat and starts a turn with it. It goes out in a thread, so that nobody waits for it.
    """
    if not read_lead_wake(ctx):
        return

    def claim(board: SwarmBoard, key: str) -> _Claimed | None:
        return board.db.write_transaction(lambda c: claim_wake_after_turn(c, turn, key), tell=False)

    def body() -> None:
        try:
            _send(ctx, claim)
        except Exception:
            logger.debug("swarm-board could not wake the Lead after a turn", exc_info=True)

    # The context names the chat, and the profile.
    context = contextvars.copy_context()
    threading.Thread(target=context.run, args=(body,), name="swarm-board-wake", daemon=True).start()


def _send(ctx: Any, claim: Callable[[SwarmBoard, str], _Claimed | None]) -> None:
    send = getattr(ctx, "inject_message", None)
    key = _chat_key(ctx) if callable(send) else ""
    board = _existing_optional_board(ctx, _WAIT_MS) if key else None
    if send is None or board is None or (claimed := claim(board, key)) is None:
        return
    swarm_id, member, seq = claimed
    # Claimed before it is sent: when this process dies here, the message is lost and never sent twice.
    if send(wake_text(member, seq), session_key=key) is False:
        board.db.write_transaction(lambda conn: release_wake(conn, swarm_id, seq), tell=False)


def _chat_key(ctx: Any) -> str:
    """The key by which Hermes knows the chat of this call, or an empty text."""
    sessions = getattr(ctx, "sessions", None)
    if sessions is not None:
        key = sessions.identity()["key"]
    else:  # Hermes up to 1.0.8
        from gateway.session_context import get_session_env  # noqa: PLC0415 - Hermes runtime only, lazy

        key = get_session_env("HERMES_SESSION_KEY", "")
    return key if isinstance(key, str) else ""
