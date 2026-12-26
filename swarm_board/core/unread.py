"""What is unread for a Member: the one rule behind status, the Stall, the end of a Run and the pane."""

from __future__ import annotations

import json
import sqlite3
from collections.abc import Collection, Iterable, Iterator, Mapping
from dataclasses import dataclass
from functools import lru_cache
from typing import Any, Literal, cast

from .models import COORDINATOR_NAME, MAX_SEQ, MessageKind

# A row of the store, or the same columns read otherwise.
Row = sqlite3.Row | Mapping[str, Any]
# A row of `messages`, a Member that it calls, and how.
Call = tuple[Row, str, Literal["name", "all"]]


@dataclass(frozen=True, slots=True)
class UnreadPost:
    """A post that calls a Member and was not returned to it in full."""

    seq: int
    author: str
    kind: MessageKind
    broadcast: bool  # it reached the Member only through @all
    offset: int  # the first character that was not returned
    created_at: int


@dataclass(frozen=True, slots=True)
class Slot:
    """What decides which posts call a Member."""

    brief_seq: int | None
    joined_at: int  # 0 for the Lead and the first Wave, which have the whole Board
    retired_at: int | None

    def reached_at(self, at: int) -> bool:
        """Whether a broadcast of that second reached the Member.

        The store keeps whole seconds. A broadcast of the second of the enlist counts and one of the second
        of the retirement does not, as on the Mentions map. The Cursor of a late Member starts at its Wave,
        so the clock alone decides only for a Member that was enlisted before `enlist` kept the start.
        """
        return self.joined_at <= at and (self.retired_at is None or at < self.retired_at)


def member_slots(members: Collection[tuple[str, int | None, int, int | None]]) -> dict[str, Slot]:
    """The slots of a whole roster, from the name, brief_seq, created_at and killed_at of each Member."""
    first_wave = min((made for name, _, made, _ in members if name != COORDINATOR_NAME), default=MAX_SEQ)
    return {
        name: Slot(brief_seq, made if made > first_wave else 0, retired)
        for name, brief_seq, made, retired in members
    }


def load_slots(conn: sqlite3.Connection, swarm_id: str, member: str | None = None) -> dict[str, Slot]:
    rows = conn.execute(
        "SELECT name, brief_seq, created_at, killed_at FROM members WHERE swarm_id = ?", (swarm_id,)
    )
    slots = member_slots([tuple(row) for row in rows])
    return slots if member is None else {name: slot for name, slot in slots.items() if name == member}


@lru_cache(maxsize=1024)
def parse_names(raw: str) -> tuple[str, ...]:
    if raw == "[]":
        return ()
    parsed = json.loads(raw)
    return tuple(dict.fromkeys(str(name) for name in parsed)) if isinstance(parsed, list) else ()


def called_members(post: Row, slots: Mapping[str, Slot]) -> Iterator[tuple[str, Literal["name", "all"]]]:
    """The Members of `slots` that a row of `messages` calls, and how. Never the author or an own brief."""
    names, author = parse_names(post["mentions_json"]), post["author"]
    own_brief = post["seq"] if post["kind"] == "brief" else -1
    for name in names:
        if name != author and name in slots and slots[name].brief_seq != own_brief:
            yield name, "name"
    if post["mention_all"]:
        for name, slot in slots.items():
            if name == author or name in names or slot.brief_seq == own_brief:
                continue
            if slot.reached_at(post["created_at"]):
                yield name, "all"


def load_calls(
    conn: sqlite3.Connection, swarm_id: str, slots: Mapping[str, Slot], after: int, until: int = MAX_SEQ
) -> Iterator[Call]:
    """Every post above `after`, up to `until`, with each Member of `slots` that it calls, oldest first."""
    needle = json.dumps(next(iter(slots))) if len(slots) == 1 else "["
    rows = conn.execute(
        "SELECT seq, author, kind, mentions_json, mention_all, created_at FROM messages "
        "WHERE swarm_id = ? AND seq > ? AND seq <= ? AND (mention_all = 1 OR "
        "(mentions_json != '[]' AND instr(mentions_json, ?))) ORDER BY seq",
        (swarm_id, after, until, needle),
    )
    yield from calls_in(rows, slots)


def calls_in(posts: Iterable[Row], slots: Mapping[str, Slot]) -> Iterator[Call]:
    """The same for rows of `messages` that were read already."""
    for post in posts:
        for name, way in called_members(post, slots):
            yield post, name, way


def load_returned(
    conn: sqlite3.Connection, swarm_id: str, member: str | None = None
) -> dict[tuple[str, int], int | None]:
    """The first character that was not returned, by Member and post; None when the whole post was."""
    rows = conn.execute(
        "SELECT member, seq, next_offset FROM read_receipts "
        "WHERE swarm_id = :sid AND (:member IS NULL OR member = :member)",
        {"sid": swarm_id, "member": member},
    )
    return returned_in(rows)


def returned_in(receipts: Iterable[Row]) -> dict[tuple[str, int], int | None]:
    """The same for rows of `read_receipts` that were read already."""
    return {(row["member"], row["seq"]): row["next_offset"] for row in receipts}


def unread_of(
    calls: Iterable[Call], cursors: Mapping[str, int], returned: Mapping[tuple[str, int], int | None]
) -> dict[str, tuple[UnreadPost, ...]]:
    """The calls that each Member of `cursors` has not read, in the order of `calls`."""
    unread: dict[str, list[UnreadPost]] = {name: [] for name in cursors}
    for row, name, way in calls:
        seq = int(row["seq"])
        offset = returned.get((name, seq), 0)
        if seq > cursors[name] and offset is not None:
            kind, at = cast(MessageKind, row["kind"]), int(row["created_at"])
            unread[name].append(UnreadPost(seq, str(row["author"]), kind, way == "all", offset, at))
    return {name: tuple(posts) for name, posts in unread.items()}


def load_unread(
    conn: sqlite3.Connection, swarm_id: str, member: str | None = None
) -> dict[str, tuple[UnreadPost, ...]]:
    """The unread posts of every Member, or only of `member`, oldest first."""
    slots = load_slots(conn, swarm_id, member)
    cursors = dict.fromkeys(slots, 0)
    cursors.update(
        (row["member"], row["last_read_seq"])
        for row in conn.execute(
            "SELECT member, last_read_seq FROM cursors "
            "WHERE swarm_id = :sid AND (:member IS NULL OR member = :member)",
            {"sid": swarm_id, "member": member},
        )
    )
    calls = load_calls(conn, swarm_id, slots, min(cursors.values(), default=0))
    return unread_of(calls, cursors, load_returned(conn, swarm_id, member))
