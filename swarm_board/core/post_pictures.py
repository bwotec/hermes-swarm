"""The pictures of posts. A Swarm keeps the newest ones; the row of an older one stays, without its bytes."""

from __future__ import annotations

import sqlite3
from dataclasses import dataclass

from .decisions import ImageFile
from .models import MessageRecord, NotFoundError

KEPT_PICTURES = 4  # of one Swarm


@dataclass(frozen=True, slots=True)
class PostPicture:
    """The picture of post `seq`, without its bytes. `at` is the time of the post."""

    seq: int
    caption: str
    at: int
    kept: bool


def store_picture(conn: sqlite3.Connection, post: MessageRecord, picture: ImageFile) -> None:
    """Store the picture of a post in the transaction of the post, and remove what is over the limit."""
    conn.execute(
        "INSERT INTO post_pictures (swarm_id, seq, caption, mime, bytes) VALUES (?, ?, ?, ?, ?)",
        (post.swarm_id, post.seq, picture.caption, picture.mime, picture.data),
    )
    remove_pictures(conn, post.swarm_id, keep=KEPT_PICTURES)


def remove_pictures(conn: sqlite3.Connection, swarm_id: str, *, keep: int = 0) -> None:
    """Remove the pictures of a Swarm except the `keep` newest. Each post still has its caption."""
    conn.execute(
        "UPDATE post_pictures SET bytes = NULL WHERE swarm_id = ?1 AND bytes IS NOT NULL AND seq NOT IN ("
        "SELECT seq FROM post_pictures WHERE swarm_id = ?1 AND bytes IS NOT NULL ORDER BY seq DESC LIMIT ?2)",
        (swarm_id, keep),
    )


def load_pictures(conn: sqlite3.Connection, swarm_id: str) -> tuple[PostPicture, ...]:
    """Every picture that the posts of a Swarm had, oldest first."""
    rows = conn.execute(
        "SELECT p.seq, p.caption, m.created_at, p.bytes IS NOT NULL FROM post_pictures AS p "
        "JOIN messages AS m ON m.swarm_id = p.swarm_id AND m.seq = p.seq WHERE p.swarm_id = ? ORDER BY p.seq",
        (swarm_id,),
    )
    return tuple(PostPicture(seq, caption, at, bool(kept)) for seq, caption, at, kept in rows)


def load_picture(conn: sqlite3.Connection, swarm_id: str, seq: int) -> ImageFile:
    """The picture of one post, and never one of another."""
    row = conn.execute(
        "SELECT mime, caption, bytes FROM post_pictures WHERE swarm_id = ? AND seq = ?", (swarm_id, seq)
    ).fetchone()
    if row is None:
        raise NotFoundError(f"#{seq} has no picture")
    if row["bytes"] is None:
        raise NotFoundError(f"The picture of #{seq} is no longer kept")
    return ImageFile(mime=row["mime"], caption=row["caption"], data=row["bytes"])
