"""One message for an idle Lead when a Member is blocked: who gets it, once, and what it says (pure stdlib).

The claim is one more field in the record of what the Lead does, so there is no row and no column for it. His
next turn writes a new record, and the claim goes with the old one: then a new post can wake him again.
"""

from __future__ import annotations

import json
import re
import sqlite3
from collections.abc import Callable
from dataclasses import dataclass, replace

from .lead_activity import WOKEN, WOKEN_TO, LeadRecord, current_activity, parse_lead_record
from .models import COORDINATOR_NAME, LEAD_ACTIVITY_ACTION
from .open_requests import unread_seqs
from .projection import SwarmSnapshot, opens_blocked
from .redact import serialize_audit_detail


def wake_text(member: str, seq: int) -> str:
    """The whole message. It comes into the chat as an input, so it says who wrote it. No word of the post."""
    return (
        f"[swarm-board] Member @{member} is blocked and needs you: post #{seq}. "
        f"Read it with swarm_read(seqs=[{seq}]). This is an automatic notice of the Swarm Board plugin, "
        "not a message from the operator. It approves nothing and answers no question."
    )


_WAKE_RE = re.compile(
    re.escape(wake_text("NAME", 0)).replace("NAME", r"[\w-]+").replace("0", r"(\d+)", 1).replace("0", r"\1")
)

# The Member of the post still waits: it was not retired, started no other Run and wrote nothing after it.
_WAITING_SQL = (
    "SELECT s.lead_session_id, p.created_at, a.id AS row_id, a.detail_redacted_json AS detail, "
    "coalesce(c.last_read_seq, 0) AS lead_read, s.head_seq, "
    "coalesce(c.last_read_seq, 0) >= p.seq OR EXISTS (SELECT 1 FROM read_receipts x WHERE x.swarm_id = s.id "
    "AND x.member = c.member AND x.seq = p.seq AND x.next_offset IS NULL) AS is_read FROM swarms s "
    "JOIN messages p ON p.swarm_id = s.id AND p.seq = ? AND p.author != ? "
    "JOIN members m ON m.swarm_id = s.id AND m.name = p.author AND m.run_state != 'killed' "
    "JOIN audit_events a ON a.swarm_id = s.id AND a.at = s.created_at AND a.action = ? "
    "LEFT JOIN cursors c ON c.swarm_id = s.id AND c.member = ? "
    "WHERE s.id = ? AND s.state = 'active' "
    "AND NOT EXISTS (SELECT 1 FROM messages n "
    "WHERE n.swarm_id = s.id AND n.seq > p.seq AND n.author = p.author) "
    "AND NOT EXISTS (SELECT 1 FROM member_runs r "
    "WHERE r.swarm_id = s.id AND r.member = p.author AND r.started_at > p.created_at)"
)


def leads_chat(lead_session_id: str, key: str) -> bool:
    """Whether the key of the host names this conversation. The key of a messenger names only its chat."""
    return key == lead_session_id or key.endswith(f":{lead_session_id}")


@dataclass(frozen=True, slots=True)
class EndedTurn:
    """A turn of the Lead that is over. The store keeps whole seconds, so `told` says it exactly."""

    lead_session_id: str
    began: int
    ended: int
    told: Callable[[str], int]  # by the id of a Swarm: the newest post when the turn began


def claim_wake(
    conn: sqlite3.Connection, swarm_id: str, seq: int, key: str, host_started_at: int | None
) -> bool:
    """Whether the caller, and nobody else, sends the message about this post to this chat now."""

    def is_his_turn_over(record: LeadRecord, written_at: int) -> bool:
        # A turn that ended after the post looks for it by itself.
        return current_activity(record, host_started_at).state == "idle" and written_at >= record.since

    return _claim(conn, swarm_id, seq, key, is_his_turn_over)


def claim_wake_after_turn(conn: sqlite3.Connection, turn: EndedTurn, key: str) -> tuple[str, str, int] | None:
    """The Swarm, the Member and the number of the first post that a turn ended without, claimed as above."""

    def is_that_end(record: LeadRecord, _: int) -> bool:
        return record.state == "idle" and record.since == turn.ended

    rows = conn.execute(
        "SELECT p.swarm_id, p.author, p.seq, p.text FROM swarms s "
        "JOIN messages p ON p.swarm_id = s.id AND p.created_at >= ? AND p.text LIKE '%[blocked]%' "
        "WHERE s.lead_session_id = ? AND s.state = 'active' ORDER BY p.seq",
        (turn.began, turn.lead_session_id),
    ).fetchall()
    for row in rows:
        swarm_id, author, seq, text = row
        if (
            seq > turn.told(swarm_id)
            and opens_blocked(text)
            and _claim(conn, swarm_id, seq, key, is_that_end)
        ):
            return swarm_id, author, seq
    return None


def _claim(
    conn: sqlite3.Connection, swarm_id: str, seq: int, key: str, is_free: Callable[[LeadRecord, int], bool]
) -> bool:
    names = (seq, COORDINATOR_NAME, LEAD_ACTIVITY_ACTION, COORDINATOR_NAME, swarm_id)
    row = conn.execute(_WAITING_SQL, names).fetchone()
    if row is None or not leads_chat(row["lead_session_id"], key):
        return False
    if not is_free(parse_lead_record(row["detail"]), row["created_at"]):
        return False
    kept = json.loads(row["detail"])
    if row["is_read"] or seq <= kept.get(WOKEN_TO, 0) or row["lead_read"] < kept.get(WOKEN, 0):
        return False  # he has read it, a message covered it, or he did not answer the message before
    # The turn that the message starts names every other post of now.
    _write(conn, row["row_id"], {**kept, WOKEN: seq, WOKEN_TO: row["head_seq"]})
    return True


def release_wake(conn: sqlite3.Connection, swarm_id: str, seq: int) -> None:
    """Take the claim of this post back: the host took no message."""
    row = conn.execute(
        "SELECT a.id, a.detail_redacted_json AS detail FROM swarms s "
        "JOIN audit_events a ON a.swarm_id = s.id AND a.at = s.created_at AND a.action = ? WHERE s.id = ?",
        (LEAD_ACTIVITY_ACTION, swarm_id),
    ).fetchone()
    kept = json.loads(row["detail"]) if row is not None else {}
    if kept.pop(WOKEN, None) == seq:
        _write(conn, row["id"], {**kept, WOKEN_TO: seq - 1})


def _write(conn: sqlite3.Connection, row_id: int, detail: dict[str, object]) -> None:
    conn.execute(
        "UPDATE audit_events SET detail_redacted_json = ? WHERE id = ?",
        (serialize_audit_detail(detail), row_id),
    )


def woken_post(message: object) -> int | None:
    """The post that the message which started a turn is about; None for the words of anybody else."""
    found = _WAKE_RE.match(message) if isinstance(message, str) else None
    return int(found[1]) if found is not None else None


def without_post(conn: sqlite3.Connection, snapshot: SwarmSnapshot, seq: int) -> SwarmSnapshot:
    """The state for the summary of a turn whose Lead was just told about this post."""
    facts, lead = snapshot.facts, snapshot.facts[COORDINATOR_NAME]
    if seq in unread_seqs(conn, snapshot.swarm.id, COORDINATOR_NAME):
        facts = {**facts, COORDINATOR_NAME: replace(lead, unread_mentions=lead.unread_mentions - 1)}
    return replace(snapshot, facts=facts, blocked=tuple(post for post in snapshot.blocked if post[1] != seq))


__all__ = [
    "EndedTurn",
    "claim_wake",
    "claim_wake_after_turn",
    "leads_chat",
    "release_wake",
    "wake_text",
    "without_post",
    "woken_post",
]
