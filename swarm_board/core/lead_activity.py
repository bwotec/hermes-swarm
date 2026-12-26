"""What the Lead does: works in its turn, waits for the operator in a form, or is idle (pure stdlib).

One row of each Swarm says it, updated in place. It stands at the second in which the Swarm was made, so the
index finds it without a walk over the History. It has no word of the chat, of a question or of an answer.
"""

from __future__ import annotations

import json
import os
import platform
import sqlite3
import time
from dataclasses import asdict, dataclass, field, fields
from typing import Literal

from .board import _AuditEntry, _insert_audit
from .db import SwarmDB
from .models import COORDINATOR_NAME, LEAD_ACTIVITY_ACTION
from .redact import serialize_audit_detail

LeadState = Literal["working", "waiting", "idle"]

# Two fields beside the record, the note of a message to the Lead. Only `lead_wake` sets them, and no screen
# shows them. The first is the post that the message named; it goes with the next record. Up to the second one
# message covers everything; every new record keeps it, so that no post is ever the reason for two messages.
WOKEN = "woken"
WOKEN_TO = "woken_to"

# On Windows the question whether a process lives would be a signal to it.
_CAN_ASK = os.name == "posix"


@dataclass(frozen=True, slots=True)
class LeadActivity:
    """What the Lead does now, and since when. `since` is None when nobody can know it."""

    state: LeadState
    since: int | None


@dataclass(frozen=True, slots=True)
class LeadRecord:
    """The same as it was written, with the process that runs the turn. An idle Lead has none."""

    state: LeadState
    since: int
    pid: int | None = None
    is_gateway: bool = False
    machine: str = ""
    uptime: int = field(default=0, compare=False)  # of the machine, when this was written


def busy_record(state: LeadState, since: int, *, pid: int, gateway_pid: int | None) -> LeadRecord:
    """A record of a turn that runs in the process `pid`."""
    return LeadRecord(state, since, pid, pid == gateway_pid, platform.node(), int(time.monotonic()))


def _is_alive(record: LeadRecord) -> bool | None:
    """Whether the process of the record still runs; None when that cannot be told from here."""
    if record.pid is None or not _CAN_ASK or record.machine != platform.node():
        return None
    if int(time.monotonic()) < record.uptime:
        return False
    try:
        os.kill(record.pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except (OSError, OverflowError):
        return None
    return True


def _is_restarted(record: LeadRecord, host_started_at: int | None) -> bool:
    return host_started_at is not None and host_started_at > record.since


def turn_goes_on(record: LeadRecord, host_started_at: int | None) -> bool | None:
    """Whether the process of the record still runs that turn; None when that cannot be told from here."""
    if record.is_gateway and _is_restarted(record, host_started_at):
        return False  # a new gateway ended the turns of the one before, whatever process has its number now
    return _is_alive(record)


def current_activity(record: LeadRecord, host_started_at: int | None) -> LeadActivity:
    """The record as it is true now: a crash writes nothing, so a turn whose process is gone is over."""
    if record.state != "idle":
        goes_on, restarted = turn_goes_on(record, host_started_at), _is_restarted(record, host_started_at)
        if goes_on is False or (restarted and goes_on is None):
            return LeadActivity("idle", host_started_at if restarted else None)
    return LeadActivity(record.state, record.since)


def parse_lead_record(detail: str) -> LeadRecord:
    kept = json.loads(detail)
    return LeadRecord(**{f.name: kept[f.name] for f in fields(LeadRecord) if f.name in kept})


def store_lead_record(
    db: SwarmDB, lead_session_id: str, record: LeadRecord, *, in_turn: bool = False
) -> bool:
    """Write the record of the active Swarm of this Lead when it says something new. True when it has one.

    With `in_turn` a record that is idle stays: the event belongs to a turn, and it can come after its end.
    """

    def _find(conn: sqlite3.Connection) -> sqlite3.Row | None:
        found: sqlite3.Row | None = conn.execute(
            "SELECT s.id, s.created_at, a.id AS row_id, a.detail_redacted_json AS detail FROM swarms s "
            "LEFT JOIN audit_events a ON a.swarm_id = s.id AND a.at = s.created_at AND a.action = ? "
            "WHERE s.lead_session_id = ? AND s.state = 'active'",
            (LEAD_ACTIVITY_ACTION, lead_session_id),
        ).fetchone()
        return found

    def _is_new(row: sqlite3.Row) -> bool:
        before = parse_lead_record(row["detail"]) if row["detail"] is not None else None
        if before is not None and record.state == "idle" and before.since > record.since:
            return False  # an end that was written late, after a newer turn began
        return before != record and not (in_turn and before is not None and before.state == "idle")

    def _write(conn: sqlite3.Connection) -> None:
        row = _find(conn)
        if row is None or not _is_new(row):
            return
        detail = {name: value for name, value in asdict(record).items() if value or name == "since"}
        if row["row_id"] is None:
            entry = _AuditEntry(row["id"], row["created_at"], COORDINATOR_NAME, LEAD_ACTIVITY_ACTION, detail)
            _insert_audit(conn, entry)
        else:
            if (woken_to := json.loads(row["detail"]).get(WOKEN_TO)) is not None:
                detail[WOKEN_TO] = woken_to
            conn.execute(
                "UPDATE audit_events SET detail_redacted_json = ? WHERE id = ?",
                (serialize_audit_detail(detail), row["row_id"]),
            )

    # A read takes no lock from anybody, and most turns belong to a chat without a Swarm.
    row = db.read(_find)
    if row is None:
        return False
    if _is_new(row):
        db.write_transaction(_write)
    return True


__all__ = [
    "WOKEN",
    "WOKEN_TO",
    "LeadActivity",
    "LeadRecord",
    "LeadState",
    "busy_record",
    "current_activity",
    "parse_lead_record",
    "store_lead_record",
    "turn_goes_on",
]
