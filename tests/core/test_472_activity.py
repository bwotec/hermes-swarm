"""Run activity migration from the complete v4 store."""

import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path

from swarm_board.core.db import _SCHEMA_V4_STATEMENTS, SwarmDB
from tests.core.test_thread_events_migration import _columns, _create_v3_store, _table_rows, _tables


class TestActivityMigration(unittest.TestCase):
    def test_v4_keeps_every_row_with_unknown_activity(self) -> None:
        with tempfile.TemporaryDirectory(dir="/var/tmp", prefix="swarm-board-coder-472-") as folder:
            path = Path(folder) / "swarm.db"
            _create_v3_store(path)
            with closing(sqlite3.connect(path, isolation_level=None)) as conn:
                for statement in _SCHEMA_V4_STATEMENTS:
                    conn.execute(statement)
                conn.execute(
                    "INSERT INTO plan_keys (swarm_id, thread_key, position) VALUES ('sw_v3', 't', 0)"
                )
                conn.execute(
                    "INSERT INTO thread_events (swarm_id, thread_key, kind, at) "
                    "VALUES ('sw_v3', 't', 'start', 300)"
                )
                conn.execute("PRAGMA user_version = 4")
            expected = {table: _table_rows(path, table) for table in _tables(path)}
            expected["member_runs"] = [(*row, None) for row in expected["member_runs"]]
            expected["members"] = [(*row, None) for row in expected["members"]]
            SwarmDB(path).ensure_initialized()
            self.assertIn("last_activity_at", _columns(path, "member_runs"))
            self.assertEqual(SwarmDB(path).inspect_health().user_version, 10)
            self.assertEqual({table: _table_rows(path, table) for table in expected}, expected)
