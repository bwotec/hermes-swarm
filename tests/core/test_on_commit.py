"""Who is told about a commit, and when: once, after the lock is free, for what a pane can show."""

from __future__ import annotations

import json
import sqlite3
import tempfile
import unittest
from collections.abc import Callable
from pathlib import Path

from swarm_board.api.handlers import dispatch
from swarm_board.core.board import SwarmBoard
from swarm_board.core.db import SwarmDB
from swarm_board.core.models import COORDINATOR_NAME, MessageDraft, ReadQuery, SwarmSpec
from tests.api.poll_story import Story

READS = {"a read receipt"}


def _create(conn: sqlite3.Connection) -> None:
    conn.execute("CREATE TABLE IF NOT EXISTS notes (text TEXT)")


def _insert(conn: sqlite3.Connection) -> int:
    conn.execute("INSERT INTO notes VALUES ('a')")
    return 7


class OnCommitTestCase(unittest.TestCase):
    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory(prefix="swarm-board-commit-", dir="/var/tmp")
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "swarm.db"
        self.told = 0

    def tell(self) -> None:
        self.told += 1

    def store(self, on_commit: Callable[[], None] | None = None) -> SwarmDB:
        db = SwarmDB(self.path, on_commit=on_commit or self.tell)
        db.write_transaction(_create)
        self.told = 0
        return db


class TestOneWrite(OnCommitTestCase):
    def test_a_stored_write_is_told_once_and_gives_its_answer(self) -> None:
        self.assertEqual(self.store().write_transaction(_insert), 7)
        self.assertEqual(self.told, 1)

    def test_the_lock_is_free_and_the_write_is_visible_when_it_is_told(self) -> None:
        seen: list[int] = []

        def look() -> None:
            other = sqlite3.connect(self.path, timeout=0, isolation_level=None)
            other.execute("BEGIN IMMEDIATE")
            seen.append(other.execute("SELECT COUNT(*) FROM notes").fetchone()[0])
            other.execute("ROLLBACK")
            other.close()

        db = self.store(look)
        seen.clear()
        db.write_transaction(_insert)
        self.assertEqual(seen, [1])

    def test_a_write_that_is_rolled_back_is_not_told(self) -> None:
        def refuse(conn: sqlite3.Connection) -> None:
            _insert(conn)
            raise ValueError("refused")

        with self.assertRaises(ValueError):
            self.store().write_transaction(refuse)
        self.assertEqual(self.told, 0)

    def test_a_write_that_changed_no_row_is_not_told(self) -> None:
        db = self.store()
        db.write_transaction(lambda _: None)
        db.write_transaction(lambda conn: conn.execute("UPDATE notes SET text = 'b'").rowcount)
        self.assertEqual(self.told, 0)

    def test_a_write_that_no_screen_shows_is_not_told(self) -> None:
        self.store().write_transaction(_insert, tell=False)
        self.assertEqual(self.told, 0)

    def test_a_failure_of_the_listener_does_not_reach_the_writer(self) -> None:
        def fail() -> None:
            self.told += 1
            raise RuntimeError("no gateway")

        self.assertEqual(self.store(fail).write_transaction(_insert), 7)
        self.assertEqual(self.told, 1)

    def test_a_write_that_waits_for_the_lock_is_told_once(self) -> None:
        db = self.store()
        tries = 0

        def busy_once(conn: sqlite3.Connection) -> int:
            nonlocal tries
            tries += 1
            answer = _insert(conn)
            if tries == 1:
                raise sqlite3.OperationalError("database is locked")
            return answer

        db.write_transaction(busy_once)
        self.assertEqual((tries, self.told), (2, 1))


class TestTheWorkOfASwarm(OnCommitTestCase):
    def test_each_step_that_changes_an_answer_is_told_except_a_read_mark_and_a_tool(self) -> None:
        """The hook of a tool wakes the panes itself, at the rate of the live actions."""
        story = Story(self.path)
        story.board = SwarmBoard(SwarmDB(self.path, on_commit=self.tell), clock=lambda: story.now)

        def answers() -> str:
            paths = ("/swarms", f"/swarms/{story.sid}", f"/swarms/{story.sid}/decisions")
            return json.dumps([dispatch(story.ctx, "GET", path, {}).body for path in paths], default=str)

        steps = 0
        for name, act in story.steps():
            before, self.told, began = answers(), 0, story.now
            act()
            with self.subTest(step=name):
                is_changed = story.now == began and answers() != before
                self.assertEqual(self.told > 0, is_changed and name not in (*READS, "a tool runs"))
            steps += is_changed
            story.wait(5)
        self.assertGreater(steps, 14)

    def test_what_no_answer_holds_is_not_told(self) -> None:
        board = SwarmBoard(SwarmDB(self.path, on_commit=self.tell))
        sid = board.create_swarm(
            SwarmSpec(title="First", goal="g", lead_session_id="s", lead_conversation_id="c")
        ).id
        self.assertEqual(self.told, 1, "the first Swarm")
        board.post_once(sid, MessageDraft(author=COORDINATOR_NAME, text="hello"), "k", lambda *_: {})
        self.assertEqual(self.told, 2)
        board.post_once(sid, MessageDraft(author=COORDINATOR_NAME, text="hello"), "k", lambda *_: {})
        self.assertEqual(self.told, 2, "the same key again stores nothing")
        board.count_oversized_post(sid, COORDINATOR_NAME, 9000)
        board.read_messages(sid, reader=COORDINATOR_NAME, query=ReadQuery(limit=10))
        self.assertEqual(self.told, 2)


if __name__ == "__main__":
    unittest.main()
