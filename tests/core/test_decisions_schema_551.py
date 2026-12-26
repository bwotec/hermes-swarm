"""Schema 6 adds the Decision tables to a schema 5 store and changes no row that was there."""

from __future__ import annotations

import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from contextlib import closing
from pathlib import Path

from swarm_board.core.db import SwarmDB
from swarm_board.core.models import SwarmBoardError
from tests.core.test_read_receipts_schema_636 import _with_manager

_REPO_ROOT = Path(__file__).resolve().parents[2]
_V5_DUMP = _REPO_ROOT / "tests" / "fixtures" / "swarm_v5.sql"
_V5_TABLES = (
    "swarms",
    "members",
    "member_runs",
    "messages",
    "cursors",
    "audit_events",
    "thread_events",
    "plan_keys",
)

# Waits for the other process, then opens the store the way a hook or a route does.
_OPENER = """
import sys, time
from pathlib import Path
sys.path.insert(0, sys.argv[1])
from swarm_board.core.board import SwarmBoard
store, name = Path(sys.argv[2]), sys.argv[3]
board = SwarmBoard(store)
(store.parent / f"ready-{name}").touch()
while not (store.parent / "go").exists():
    time.sleep(0.001)
print(board.get_swarm("sw_000000000001").title)
"""


def _rows(path: Path) -> dict[str, list[tuple[object, ...]]]:
    with closing(sqlite3.connect(path)) as conn:
        return {t: conn.execute(f"SELECT rowid, * FROM {t} ORDER BY rowid").fetchall() for t in _V5_TABLES}


def _schema(path: Path) -> dict[str, str]:
    with closing(sqlite3.connect(path)) as conn:
        found = conn.execute("SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL").fetchall()
        return {str(name): " ".join(str(sql).split()) for name, sql in found}


class TestSchema6(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory(prefix="swarm-board-551-", dir="/var/tmp")
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "swarm.db"

    def seed_v5(self) -> dict[str, list[tuple[object, ...]]]:
        with closing(sqlite3.connect(self.path)) as conn:
            conn.executescript(_V5_DUMP.read_text(encoding="utf-8"))
        before = _rows(self.path)
        self.assertEqual(
            [table for table, rows in before.items() if not rows], [], "the seed fills every table"
        )
        self.assertEqual(SwarmDB(self.path).inspect_health().user_version, 5)
        return before

    def assert_migrated(self) -> None:
        self.assertEqual(SwarmDB(self.path).inspect_health().user_version, 10)
        with closing(sqlite3.connect(self.path)) as conn:
            self.assertEqual(conn.execute("PRAGMA integrity_check").fetchone(), ("ok",))
            self.assertEqual(conn.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_a_v5_store_is_migrated_with_every_row_unchanged(self) -> None:
        before = self.seed_v5()
        old_schema = _schema(self.path)

        SwarmDB(self.path).ensure_initialized(read_only=True)

        self.assert_migrated()
        self.assertEqual(_rows(self.path), _with_manager(before))
        new_schema = _schema(self.path)
        self.assertEqual({n for n in old_schema if new_schema[n] != old_schema[n]}, {"members"})
        self.assertEqual(
            set(new_schema) - set(old_schema),
            {
                "decisions",
                "decision_images",
                "idx_decisions_open",
                "read_receipts",
                "post_keys",
                "post_pictures",
            },
        )

    def test_a_fresh_store_has_the_same_schema_as_a_migrated_one(self) -> None:
        self.seed_v5()
        SwarmDB(self.path).ensure_initialized()
        fresh = self.path.with_name("fresh.db")
        SwarmDB(fresh).ensure_initialized()
        self.assertEqual(SwarmDB(fresh).inspect_health().user_version, 10)
        self.assertEqual(set(_schema(fresh)), set(_schema(self.path)))

    def test_two_processes_opening_one_v5_file_leave_one_valid_store(self) -> None:
        before = self.seed_v5()
        openers = [
            subprocess.Popen(
                [sys.executable, "-I", "-B", "-c", _OPENER, str(_REPO_ROOT), str(self.path), name],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            for name in ("a", "b")
        ]
        try:
            for name, opener in zip("ab", openers, strict=True):
                while not self.path.with_name(f"ready-{name}").exists():
                    self.assertIsNone(opener.poll(), "an opener ended before the start signal")
                    time.sleep(0.001)
            self.path.with_name("go").touch()
            results = [opener.communicate(timeout=30) for opener in openers]
        finally:
            for opener in openers:
                opener.kill()
                opener.wait()
        self.assertEqual([(out.strip(), err) for out, err in results], [("Release 1", "")] * 2)
        self.assertEqual([opener.returncode for opener in openers], [0, 0])
        self.assert_migrated()
        self.assertEqual(_rows(self.path), _with_manager(before))

    def test_a_failed_step_leaves_the_v5_store_and_a_later_open_completes_it(self) -> None:
        before = self.seed_v5()
        with closing(sqlite3.connect(self.path)) as conn:
            conn.execute("CREATE VIEW decision_images AS SELECT 1")
        with self.assertRaises(sqlite3.OperationalError):
            SwarmDB(self.path).ensure_initialized()
        self.assertEqual(SwarmDB(self.path).inspect_health().user_version, 5)
        self.assertNotIn("decisions", _schema(self.path))
        with closing(sqlite3.connect(self.path)) as conn:
            conn.execute("DROP VIEW decision_images")
        SwarmDB(self.path).ensure_initialized()
        self.assert_migrated()
        self.assertEqual(_rows(self.path), _with_manager(before))

    def test_a_newer_store_is_refused_unchanged(self) -> None:
        with closing(sqlite3.connect(self.path)) as conn:
            conn.execute("PRAGMA user_version = 11")
        with self.assertRaisesRegex(SwarmBoardError, r"user_version=11 \(max supported 10\)"):
            SwarmDB(self.path).ensure_initialized()


if __name__ == "__main__":
    unittest.main()
