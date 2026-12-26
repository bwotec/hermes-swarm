"""How many posts a Board takes in one minute, counted from its stored posts by every process alike."""

from __future__ import annotations

import sqlite3
from collections.abc import Sequence

from .models import SwarmBoardError

# The highest burst seen in 2,400 real posts was 11 in a minute, all by one Lead; a Member reached 8.
BOARD_POSTS = 120
AUTHOR_POSTS = 40  # of the BOARD_POSTS, so that one loop does not shut out the other Members
WINDOW_SECONDS = 60


class PostLimitError(SwarmBoardError):
    """Too many posts in the last minute. This one was not stored."""

    def __init__(self, whose: str, limit: int, wait: int) -> None:
        self.wait = wait
        super().__init__(
            f"Nothing was stored: {whose} at most {limit} posts in {WINDOW_SECONDS} seconds",
            step="If you repeat a call in a loop, stop it. Go on with your work, and put what is left to say "
            f"into one post after {wait} second{'' if wait == 1 else 's'}.",
        )


def refuse_flood(conn: sqlite3.Connection, swarm_id: str, author: str, now: int) -> None:
    """Raise PostLimitError when the Board or this author has no room for one more post at `now`.

    A post dated after `now` does not count, so a clock that went back can only let more through. The post
    that asks a Decision does not count either: it is not written with the tool that this limits.
    """
    rows = conn.execute(
        "SELECT author, created_at FROM messages WHERE swarm_id = ?1 AND kind = 'post' "
        "AND seq NOT IN (SELECT ask_seq FROM decisions WHERE swarm_id = ?1) ORDER BY seq DESC LIMIT ?2",
        (swarm_id, BOARD_POSTS),
    ).fetchall()
    recent = [(str(by), int(at)) for by, at in rows if now - WINDOW_SECONDS < at <= now]
    if wait := _wait([at for by, at in recent if by == author], AUTHOR_POSTS, now):
        raise PostLimitError("one author can write", AUTHOR_POSTS, wait)
    if wait := _wait([at for _, at in recent], BOARD_POSTS, now):
        raise PostLimitError("a Board takes", BOARD_POSTS, wait)


def _wait(times: Sequence[int], limit: int, now: int) -> int:
    """Seconds until fewer than `limit` of these posts are in the window; 0 when that is so now."""
    if len(times) < limit:
        return 0
    return sorted(times)[len(times) - limit] + WINDOW_SECONDS - now
