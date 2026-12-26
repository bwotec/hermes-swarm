"""Schema 7 adds the read receipts to a schema 6 store and changes no row that was there."""

from __future__ import annotations

import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path

from swarm_board.core.board import SwarmBoard
from swarm_board.core.db import SwarmDB
from swarm_board.core.models import ReadQuery, SwarmBoardError

_V6_DUMP = Path(__file__).resolve().parents[1] / "fixtures" / "swarm_v6.sql"
_SID = "sw_000000000001"


def _query(path: Path, sql: str) -> list[tuple[object, ...]]:
    with closing(sqlite3.connect(path)) as conn:
        return conn.execute(sql).fetchall()


def _tables(path: Path) -> list[str]:
    found = _query(path, "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    return [str(name) for (name,) in found if not str(name).startswith("sqlite_")]


def _rows(path: Path, tables: list[str]) -> dict[str, list[tuple[object, ...]]]:
    return {table: _query(path, f"SELECT rowid, * FROM {table} ORDER BY rowid") for table in tables}


def _with_manager(rows: dict[str, list[tuple[object, ...]]]) -> dict[str, list[tuple[object, ...]]]:
    """The rows of an older store after schema 10: each Member has an empty manager as its last column."""
    return {**rows, "members": [(*row, None) for row in rows["members"]]}


def _changed(old: dict[object, str], new: dict[object, str]) -> set[object]:
    return {name for name in old if new.get(name) != old[name]}


def _schema(path: Path) -> dict[object, str]:
    found = _query(path, "SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL")
    return {name: " ".join(str(sql).split()) for name, sql in found}


class TestSchema7(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory(prefix="swarm-board-636-", dir="/var/tmp")
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "swarm.db"
        with closing(sqlite3.connect(self.path)) as conn:
            conn.executescript(_V6_DUMP.read_text(encoding="utf-8"))
        self.old_tables = _tables(self.path)
        self.before = _rows(self.path, self.old_tables)

    def version(self) -> int | None:
        return SwarmDB(self.path).inspect_health().user_version

    def test_a_v6_store_becomes_v10_with_every_row_unchanged(self) -> None:
        self.assertEqual(len(self.old_tables), 10)
        self.assertEqual([t for t, rows in self.before.items() if not rows], [], "the seed fills every table")
        self.assertEqual(self.version(), 6)
        old_schema = _schema(self.path)

        SwarmDB(self.path).ensure_initialized(read_only=True)

        self.assertEqual(self.version(), 10)
        self.assertEqual(_rows(self.path, self.old_tables), _with_manager(self.before))
        self.assertEqual(_query(self.path, "PRAGMA integrity_check"), [("ok",)])
        self.assertEqual(_query(self.path, "PRAGMA foreign_key_check"), [])
        new_schema = _schema(self.path)
        self.assertEqual(_changed(old_schema, new_schema), {"members"})
        self.assertEqual(set(new_schema) - set(old_schema), {"read_receipts", "post_keys", "post_pictures"})
        self.assertEqual(_query(self.path, "SELECT * FROM read_receipts"), [])

        fresh = self.path.with_name("fresh.db")
        SwarmDB(fresh).ensure_initialized()
        self.assertEqual(_schema(fresh), new_schema)

    def test_a_failed_step_leaves_the_v6_store_and_a_later_open_completes_it(self) -> None:
        with closing(sqlite3.connect(self.path)) as conn:
            conn.execute("CREATE VIEW read_receipts AS SELECT 1")
        with self.assertRaises(sqlite3.OperationalError):
            SwarmDB(self.path).ensure_initialized()
        self.assertEqual(self.version(), 6)
        with closing(sqlite3.connect(self.path)) as conn:
            conn.execute("DROP VIEW read_receipts")
        SwarmDB(self.path).ensure_initialized()
        self.assertEqual(self.version(), 10)
        self.assertEqual(_rows(self.path, self.old_tables), _with_manager(self.before))

    def test_a_newer_store_is_refused(self) -> None:
        with closing(sqlite3.connect(self.path)) as conn:
            conn.execute("PRAGMA user_version = 11")
        with self.assertRaisesRegex(SwarmBoardError, r"user_version=11 \(max supported 10\)"):
            SwarmDB(self.path).ensure_initialized()

    def test_a_member_of_a_migrated_store_reads_on_from_its_cursor(self) -> None:
        board = SwarmBoard(self.path)
        self.assertEqual(board.count_unread_mentions(_SID, "rev-1"), 3)
        page = board.read_messages(_SID, reader="impl-1", query=ReadQuery(limit=2))
        self.assertEqual((page.cursor_before, page.cursor_after), (2, 4))


if __name__ == "__main__":
    unittest.main()
