"""The rows of a Swarm come in few steps: Python gives its lock away at each row that it fetches."""

from __future__ import annotations

import sqlite3
import tempfile
import unittest
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any
from unittest import mock

from swarm_board.core.projection import load_snapshot
from swarm_board.core.swarm_rows import SwarmRows, read_texts

from ..api.poll_story import Story

DETAIL = {
    "include_audit": True,
    "include_thread_times": True,
    "include_verdicts": True,
    "include_briefs": True,
    "include_pictures": True,
}


class _CountingCursor(sqlite3.Cursor):
    fetched = 0

    def _count(self, rows: int) -> None:
        type(self).fetched += rows

    def fetchall(self) -> list[Any]:
        rows = super().fetchall()
        self._count(len(rows))
        return rows

    def fetchone(self) -> Any:
        row = super().fetchone()
        self._count(row is not None)
        return row

    def __next__(self) -> Any:
        row = super().__next__()
        self._count(1)
        return row


class _CountingConnection(sqlite3.Connection):
    def execute(self, *args: Any) -> sqlite3.Cursor:
        return self.cursor(_CountingCursor).execute(*args)


@contextmanager
def fetched_rows() -> Iterator[list[int]]:
    """How many rows the connections that are opened inside give to Python, one by one."""
    found = [0]
    _CountingCursor.fetched = 0
    real_connect = sqlite3.connect

    def connect(*args: Any, **kwargs: Any) -> sqlite3.Connection:
        return real_connect(*args, factory=_CountingConnection, **kwargs)

    with mock.patch("sqlite3.connect", connect):
        yield found
    found[0] = _CountingCursor.fetched


class TestSwarmRows(unittest.TestCase):
    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory(prefix="swarm-board-rows-", dir="/var/tmp")
        self.addCleanup(folder.cleanup)
        self.story = Story(Path(folder.name) / "swarm.db")

    def test_ten_times_the_posts_are_not_ten_times_the_steps(self) -> None:
        def steps() -> int:
            with fetched_rows() as found:
                snapshot = self.story.board.db.read(
                    lambda conn: load_snapshot(conn, self.story.sid, **DETAIL)
                )
            assert snapshot is not None
            return found[0]

        for _ in range(3):
            self.story.post("impl-1", "A note for @impl-2")
        few = steps()
        self.assertGreater(few, 0)
        for _ in range(60):
            self.story.post("impl-1", "A note for @impl-2")
        self.story.start("impl-1")
        for _ in range(20):
            self.story.use_tool("impl-1")
            self.story.wait(61)
        self.assertLessEqual(steps(), few + 5)

    def test_every_value_comes_as_the_store_has_it(self) -> None:
        self.story.post("impl-1", 'Line 1\nLine 2\t"quoted" \\ \x01 é 日本 🐜 </b>')
        self.story.start("impl-1")
        sid = self.story.sid

        def compare(conn: sqlite3.Connection) -> None:
            conn.execute("UPDATE messages SET text = text || char(0) || 'after a zero' WHERE seq = 1")
            read = SwarmRows(read_texts(conn, [sid])[sid])
            for table in ("members", "member_runs", "cursors", "messages", "audit_events", "plan_keys"):
                stored = conn.execute(f"SELECT * FROM {table} WHERE swarm_id = ?", (sid,)).fetchall()
                self.assertGreater(len(stored), 0, table)
                self.assertCountEqual(read.of(table), [dict(row) for row in stored], table)

        self.story.board.db.write_transaction(compare)


if __name__ == "__main__":
    unittest.main()
