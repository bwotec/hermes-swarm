"""All rows of a Swarm that a snapshot is made of, read with one statement for each table (pure stdlib).

SQLite builds one JSON text of the rows of a table. Read one by one, each row would cost more than its own
work: Python's `sqlite3` gives the interpreter lock away at every row that it fetches, and in a process with
busy threads it then waits to get it back.
"""

from __future__ import annotations

import hashlib
import json
import sqlite3
from collections.abc import Callable, Collection, Mapping
from itertools import pairwise
from typing import Any

from .board import (
    LEAD_TURN_ACTION,
    MEMBER_DISPATCH_ACTION,
    _parse_audit,
    _parse_cursor,
    _parse_member,
    _parse_message,
    _parse_run,
)
from .lead_activity import WOKEN, WOKEN_TO
from .models import LEAD_ACTIVITY_ACTION, ThreadEventRecord

Row = dict[str, Any]

# Every table that a snapshot reads, with the column that names a row in one Swarm when one column does.
_TABLES: dict[str, str | None] = {
    "members": "name",
    "member_runs": "id",
    "cursors": "member",
    "messages": "seq",
    "audit_events": "id",
    "read_receipts": None,
    "decisions": "n",
    "thread_events": "id",
    "plan_keys": None,
    "post_pictures": "seq",
}
_PARSERS: dict[str, Callable[[Any], Any]] = {
    "members": _parse_member,
    "member_runs": _parse_run,
    "cursors": _parse_cursor,
    "messages": _parse_message,
    "audit_events": _parse_audit,
    "thread_events": lambda row: ThreadEventRecord(**row),
}
# The bytes of a picture take no part in a snapshot, only whether they are still kept. Neither does the note
# that a message went to the Lead: a Swarm is not derived again for it. `|| ''` makes plain text of the JSON.
_NOT_THE_VALUE = {
    ("post_pictures", "bytes"): "bytes IS NOT NULL",
    ("audit_events", "detail_redacted_json"): (
        f"CASE WHEN action = '{LEAD_ACTIVITY_ACTION}' "
        f"THEN json_remove(detail_redacted_json, '$.{WOKEN}', '$.{WOKEN_TO}') || '' "
        "ELSE detail_redacted_json END"
    ),
}

# What a snapshot takes when nobody asks for the History, the times of the Plan or the pictures.
_SHORT_TABLES = ("members", "member_runs", "cursors", "messages", "audit_events", "read_receipts")
_SHORT_ACTIONS = (MEMBER_DISPATCH_ACTION, LEAD_TURN_ACTION, LEAD_ACTIVITY_ACTION, "run_start", "run_stop")

# How a text is known again: its columns, its size and its digest.
Mark = tuple[tuple[str, ...], int, bytes]
# Of one Swarm, for each table that has rows of it: the names of the columns, and all rows as JSON.
SwarmTexts = Mapping[str, tuple[tuple[str, ...], bytes]]


def read_texts(
    conn: sqlite3.Connection, swarm_ids: Collection[str], *, is_short: bool = False
) -> dict[str, SwarmTexts]:
    """The rows of each Swarm of `swarm_ids`, all of them unless `is_short`.

    The columns are those of the store, so a new one is never missed.
    """
    found: dict[str, dict[str, tuple[tuple[str, ...], bytes]]] = {swarm_id: {} for swarm_id in swarm_ids}
    names = conn.execute(
        "SELECT json_group_array(json_array(t.value, c.name)) "
        "FROM json_each(?) AS t, pragma_table_info(t.value) AS c",
        (json.dumps(_SHORT_TABLES if is_short else list(_TABLES)),),
    ).fetchone()[0]
    columns_of: dict[str, tuple[str, ...]] = {}
    for table, column in json.loads(names):
        columns_of[table] = (*columns_of.get(table, ()), column)
    for table, columns in columns_of.items():
        values = ", ".join(_NOT_THE_VALUE.get((table, column), column) for column in columns)
        actions = "action IN (SELECT value FROM json_each(:actions)) AND "
        rows = conn.execute(
            f"SELECT swarm_id, CAST(json_group_array(json_array({values})) AS BLOB) FROM {table} "
            f"WHERE {actions if is_short and table == 'audit_events' else ''}"
            "swarm_id IN (SELECT value FROM json_each(:ids)) GROUP BY swarm_id",
            {"ids": json.dumps(list(swarm_ids)), "actions": json.dumps(_SHORT_ACTIONS)},
        )
        for swarm_id, text in rows:
            found[swarm_id][table] = (columns, text)
    return dict(found)


class _Table:
    """The rows of one Swarm in one table. A row that `older` has too is taken from there, parsed or not."""

    __slots__ = ("_key", "_parse", "_parsed", "mark", "rows")

    def __init__(self, name: str, columns: tuple[str, ...], text: bytes, older: _Table | None = None) -> None:
        self._key, self._parse = _TABLES[name], _PARSERS.get(name)
        self.mark: Mark
        self.mark, has_grown = _mark(columns, text, older.mark if older is not None else None)
        self.rows: dict[Any, Row] = {}
        self._parsed: dict[Any, Any] = {}
        if older is not None and has_grown:
            self.rows |= older.rows
            self._parsed |= older._parsed
            text = b"[" + text[older.mark[1] :] if len(text) > older.mark[1] else b"[]"
        found = [dict(zip(columns, values, strict=True)) for values in json.loads(text.decode())]
        for place, row in enumerate(found, len(self.rows)):
            at = place if self._key is None else row[self._key]
            is_known = older is not None and older.rows.get(at) == row
            self.rows[at] = older.rows[at] if older is not None and is_known else row
            if older is not None and is_known and at in older._parsed:
                self._parsed[at] = older._parsed[at]
        if any(one > other for one, other in pairwise(self.rows)):
            self.rows = dict(sorted(self.rows.items()))

    def records(self, keys: Collection[Any]) -> list[Any]:
        assert self._parse is not None
        for key in keys:
            if key not in self._parsed:
                self._parsed[key] = self._parse(self.rows[key])
        return [self._parsed[key] for key in keys]


class SwarmRows:
    """The rows of one Swarm at one moment. Requests share them: they are only read, never changed."""

    def __init__(self, texts: SwarmTexts, older: SwarmRows | None = None) -> None:
        self._tables: dict[str, _Table] = {}
        for name, (columns, text) in texts.items():
            before = older._tables.get(name) if older is not None else None
            if before is None or not _has_mark(before.mark, columns, text):
                before = _Table(name, columns, text, before)
            self._tables[name] = before
        self.marks: Mapping[str, Mark] = {name: table.mark for name, table in self._tables.items()}

    def of(self, table: str) -> Collection[Row]:
        """Its rows as the store has them, in the order of their number or name."""
        found = self._tables.get(table)
        return found.rows.values() if found is not None else ()

    def records(self, table: str, where: Callable[[Row], bool] | None = None) -> list[Any]:
        """The same as records, parsed once for as long as a row does not change."""
        found = self._tables.get(table)
        if found is None:
            return []
        return found.records([key for key, row in found.rows.items() if where is None or where(row)])


def have_marks(marks: Mapping[str, Mark], texts: SwarmTexts) -> bool:
    """Whether these are the rows that gave `marks`, all of them and no other."""
    return texts.keys() == marks.keys() and all(_has_mark(marks[name], *text) for name, text in texts.items())


def _mark(columns: tuple[str, ...], text: bytes, older: Mark | None = None) -> tuple[Mark, bool]:
    """The mark of `text`, and whether it has all rows of `older` first and only then its new ones."""
    size = older[1] if older is not None and older[0] == columns and older[1] <= len(text) else 1
    # Without its last byte the text of a table that only grew is the start of the new one.
    digest = hashlib.blake2b(text[: size - 1], digest_size=16)
    has_grown = older is not None and older[1:] == (size, digest.digest())
    digest.update(text[size - 1 : -1])
    return (columns, len(text), digest.digest()), has_grown


def _has_mark(mark: Mark, columns: tuple[str, ...], text: bytes) -> bool:
    return mark[1] == len(text) and _mark(columns, text)[0] == mark
