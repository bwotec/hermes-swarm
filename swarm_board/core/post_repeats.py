"""A post that comes again: with its key it gets the first answer, without one it is stored with a warning."""

from __future__ import annotations

import json
import sqlite3
from dataclasses import astuple
from typing import Any

from .models import ConflictError, MessageDraft, MessageRecord, ValidationError

MAX_POST_KEY_CHARS = 100
COPY_SECONDS = 60  # an equal text after this time is a new post, not a retry
_SENT_COUNT = "sent_count"  # kept beside the answer, never part of it


def validate_post_key(key: str) -> str:
    if not key.strip() or len(key) > MAX_POST_KEY_CHARS:
        raise ValidationError(
            f"key must have 1 to {MAX_POST_KEY_CHARS} characters", step="Leave it out to post without one."
        )
    return key


def first_answer(
    conn: sqlite3.Connection, swarm_id: str, draft: MessageDraft, key: str
) -> dict[str, Any] | None:
    """The answer that the author got for the post with this key, or None when the key is new."""
    row = conn.execute(
        "SELECT k.seq, k.answer_json, m.text FROM post_keys AS k "
        "JOIN messages AS m ON m.swarm_id = k.swarm_id AND m.seq = k.seq "
        "WHERE k.swarm_id = ? AND k.author = ? AND k.key = ?",
        (swarm_id, draft.author, key),
    ).fetchone()
    if row is None:
        return None
    if row["text"] != draft.text:
        raise ConflictError(
            f"This key belongs to your post #{row['seq']}, which has another text. Nothing was stored.",
            step="Give each new post a new key.",
        )
    answer: dict[str, Any] = json.loads(row["answer_json"])
    if answer.pop(_SENT_COUNT, None) != _sent_count(draft):
        raise ConflictError(
            f"This key belongs to your post #{row['seq']}, which has another count. Nothing was stored.",
            step="Give each new post a new key.",
        )
    return answer


def _sent_count(draft: MessageDraft) -> list[Any] | None:
    """The count as it was sent. The answer has only the name of the task that was found."""
    return None if draft.count is None else list(astuple(draft.count))


def keep_answer(
    conn: sqlite3.Connection, post: MessageRecord, draft: MessageDraft, key: str, answer: dict[str, Any]
) -> None:
    if draft.count is not None:
        answer = {**answer, _SENT_COUNT: _sent_count(draft)}
    conn.execute(
        "INSERT INTO post_keys (swarm_id, author, key, seq, answer_json) VALUES (?, ?, ?, ?, ?)",
        (
            post.swarm_id,
            post.author,
            key,
            post.seq,
            json.dumps(answer, ensure_ascii=False, separators=(",", ":")),
        ),
    )


def copy_warning(conn: sqlite3.Connection, post: MessageRecord) -> str | None:
    """The warning when `post`, already stored, only repeats the last text of its author; else None.

    It is no copy but a new round when, since the first one, the author or a Member that the post calls
    began a Run, or when such a Member wrote.
    """
    copies: list[tuple[int, int]] = []
    for seq, text, at in conn.execute(
        "SELECT seq, text, created_at FROM messages WHERE swarm_id = ? AND author = ? AND kind = 'post' "
        "AND seq < ? ORDER BY seq DESC",
        (post.swarm_id, post.author, post.seq),
    ):
        if text != post.text or abs(post.created_at - at) >= COPY_SECONDS:
            break
        copies.append((seq, at))
    if not copies:
        return None
    called = json.dumps([name for name in post.mentions if name != post.author])
    reply = conn.execute(
        "SELECT COALESCE(MAX(seq), 0) FROM messages WHERE swarm_id = ? AND kind = 'post' "
        "AND author IN (SELECT value FROM json_each(?))",
        (post.swarm_id, called),
    ).fetchone()[0]
    run_at = conn.execute(
        "SELECT COALESCE(MAX(started_at), 0) FROM member_runs WHERE swarm_id = ? "
        "AND (member = ? OR member IN (SELECT value FROM json_each(?)))",
        (post.swarm_id, post.author, called),
    ).fetchone()[0]
    of_this_round = [seq for seq, at in copies if seq > reply and at >= run_at]
    if not of_this_round:
        return None
    return (
        f"This is the same text as your post #{min(of_this_round)}. Both are stored. "
        "If you only missed the answer, do not send it again."
    )
