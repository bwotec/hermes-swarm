"""Schema 10 gives a Member a manager; in a schema 9 store everybody is led by the Lead."""

from __future__ import annotations

import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest import mock

from swarm_board.core.board import SwarmBoard
from swarm_board.core.db import SwarmDB
from swarm_board.core.models import SwarmBoardError
from tests.core.test_read_receipts_schema_636 import _changed, _query, _rows, _schema, _tables, _with_manager

_V9_DUMP = Path(__file__).resolve().parents[1] / "fixtures" / "swarm_v9.sql"


class TestSchema10(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory(prefix="swarm-board-manager-", dir="/var/tmp")
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "swarm.db"
        with closing(sqlite3.connect(self.path)) as conn:
            conn.executescript(_V9_DUMP.read_text(encoding="utf-8"))
        self.old_tables = _tables(self.path)
        self.before = _rows(self.path, self.old_tables)

    def version(self) -> int | None:
        return SwarmDB(self.path).inspect_health().user_version

    def test_a_v9_store_becomes_v10_with_every_row_and_nobody_has_a_manager(self) -> None:
        self.assertEqual(len(self.old_tables), 13)
        self.assertEqual([t for t, rows in self.before.items() if not rows], [], "the seed fills every table")
        self.assertEqual(self.version(), 9)
        old_schema = _schema(self.path)

        SwarmDB(self.path).ensure_initialized(read_only=True)

        self.assertEqual(self.version(), 10)
        self.assertEqual(_rows(self.path, self.old_tables), _with_manager(self.before))
        self.assertEqual(_query(self.path, "PRAGMA integrity_check"), [("ok",)])
        self.assertEqual(_query(self.path, "PRAGMA foreign_key_check"), [])
        new_schema = _schema(self.path)
        self.assertEqual(
            (_changed(old_schema, new_schema), set(new_schema) - set(old_schema)), ({"members"}, set())
        )
        members = SwarmBoard(self.path).list_members("sw_000000000001")
        self.assertEqual(
            {m.name: m.manager for m in members}, {"coordinator": None, "impl-1": None, "rev-1": None}
        )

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

    def test_a_failed_step_leaves_the_v9_store_and_a_later_open_completes_it(self) -> None:
        def deny_version_write(action: int, name: str | None, value: str | None, *_: object) -> int:
            if action == sqlite3.SQLITE_PRAGMA and name == "user_version" and value is not None:
                return sqlite3.SQLITE_DENY
            return sqlite3.SQLITE_OK

        connect = SwarmDB._connect

        def guarded(db: SwarmDB) -> sqlite3.Connection:
            conn = connect(db)
            conn.set_authorizer(deny_version_write)
            return conn

        with mock.patch.object(SwarmDB, "_connect", guarded), self.assertRaises(sqlite3.DatabaseError):
            SwarmDB(self.path).ensure_initialized()
        self.assertEqual((self.version(), _rows(self.path, self.old_tables)), (9, self.before))
        SwarmDB(self.path).ensure_initialized()
        self.assertEqual(
            (self.version(), _rows(self.path, self.old_tables)), (10, _with_manager(self.before))
        )

    def test_a_plugin_of_schema_9_refuses_the_store_with_its_message_and_leaves_it(self) -> None:
        SwarmDB(self.path).ensure_initialized()
        before = _rows(self.path, _tables(self.path))
        with (
            mock.patch("swarm_board.core.db.SCHEMA_VERSION", 9),
            self.assertRaisesRegex(SwarmBoardError, r"user_version=10 \(max supported 9\)"),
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
