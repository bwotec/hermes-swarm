"""Schema 9 adds the pictures of posts to a schema 8 store and changes no row that was there."""

from __future__ import annotations

import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest import mock

from swarm_board.core.db import SwarmDB
from swarm_board.core.models import SwarmBoardError
from tests.core.test_read_receipts_schema_636 import _changed, _query, _rows, _schema, _tables, _with_manager

_V8_DUMP = Path(__file__).resolve().parents[1] / "fixtures" / "swarm_v8.sql"


class TestSchema9(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory(prefix="swarm-board-pictures-", dir="/var/tmp")
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "swarm.db"
        with closing(sqlite3.connect(self.path)) as conn:
            conn.executescript(_V8_DUMP.read_text(encoding="utf-8"))
        self.old_tables = _tables(self.path)
        self.before = _rows(self.path, self.old_tables)

    def version(self) -> int | None:
        return SwarmDB(self.path).inspect_health().user_version

    def test_a_v8_store_becomes_v10_with_every_row_unchanged(self) -> None:
        self.assertEqual(len(self.old_tables), 12)
        self.assertEqual([t for t, rows in self.before.items() if not rows], [], "the seed fills every table")
        self.assertEqual(self.version(), 8)
        old_schema = _schema(self.path)

        SwarmDB(self.path).ensure_initialized(read_only=True)

        self.assertEqual(self.version(), 10)
        self.assertEqual(_rows(self.path, self.old_tables), _with_manager(self.before))
        self.assertEqual(_query(self.path, "PRAGMA integrity_check"), [("ok",)])
        self.assertEqual(_query(self.path, "PRAGMA foreign_key_check"), [])
        new_schema = _schema(self.path)
        self.assertEqual(_changed(old_schema, new_schema), {"members"})
        self.assertEqual(set(new_schema) - set(old_schema), {"post_pictures"})
        self.assertEqual(_query(self.path, "SELECT * FROM post_pictures"), [], "an old post gets no picture")

        fresh = self.path.with_name("fresh.db")
        SwarmDB(fresh).ensure_initialized()
        self.assertEqual(_schema(fresh), new_schema)

    def test_a_second_open_changes_nothing(self) -> None:
        SwarmDB(self.path).ensure_initialized()
        with closing(sqlite3.connect(self.path)) as conn:
            first = list(conn.iterdump())
        SwarmDB(self.path).ensure_initialized()
        with closing(sqlite3.connect(self.path)) as conn:
            self.assertEqual(list(conn.iterdump()), first)
        self.assertEqual(self.version(), 10)

    def test_a_failed_step_leaves_the_v8_store_and_a_later_open_completes_it(self) -> None:
        with closing(sqlite3.connect(self.path)) as conn:
            conn.execute("CREATE VIEW post_pictures AS SELECT 1")
        with self.assertRaises(sqlite3.OperationalError):
            SwarmDB(self.path).ensure_initialized()
        self.assertEqual(self.version(), 8)
        self.assertEqual(_rows(self.path, self.old_tables), self.before)
        with closing(sqlite3.connect(self.path)) as conn:
            conn.execute("DROP VIEW post_pictures")
        SwarmDB(self.path).ensure_initialized()
        self.assertEqual(self.version(), 10)
        self.assertEqual(_rows(self.path, self.old_tables), _with_manager(self.before))

    def test_a_plugin_of_schema_8_refuses_the_store_with_its_message_and_leaves_it(self) -> None:
        SwarmDB(self.path).ensure_initialized()
        before = _rows(self.path, _tables(self.path))
        with (
            mock.patch("swarm_board.core.db.SCHEMA_VERSION", 8),
            self.assertRaisesRegex(SwarmBoardError, r"user_version=10 \(max supported 8\)"),
        ):
            SwarmDB(self.path).ensure_initialized()
        self.assertEqual((self.version(), _rows(self.path, _tables(self.path))), (10, before))

    def test_a_newer_store_is_refused(self) -> None:
        with closing(sqlite3.connect(self.path)) as conn:
            conn.execute("PRAGMA user_version = 11")
        with self.assertRaisesRegex(SwarmBoardError, r"user_version=11 \(max supported 10\)"):
            SwarmDB(self.path).ensure_initialized()


if __name__ == "__main__":
    unittest.main()
