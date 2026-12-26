"""Which new posts call a working Member: the lookup behind the line."""

from __future__ import annotations

import sqlite3
import tempfile
import unittest
from collections.abc import Callable
from contextlib import closing
from pathlib import Path

from swarm_board.core.board import SwarmBoard
from swarm_board.core.call_notice import OpenRun, find_open_run, new_calls
from swarm_board.core.db import SwarmDB
from swarm_board.core.models import MemberSpec, MessageDraft, ReadQuery, RunBinding, SwarmSpec

TASK = "sa-1"


class LookupCase(unittest.TestCase):
    """@dev-1 works in Run sa-1 since second 100; @dev-2 and @rev-1 are planned."""

    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory(prefix="swarm-board-692-core-", dir="/var/tmp")
        self.addCleanup(self._tmpdir.cleanup)
        self.db_path = Path(self._tmpdir.name) / "swarm.db"
        self.now = 50.0
        self.board = SwarmBoard(self.db_path, clock=lambda: self.now)
        members = tuple(
            MemberSpec(name=n, role="worker", brief=f"Slice of {n}") for n in ("dev-1", "dev-2", "rev-1")
        )
        self.sid = self.board.create_swarm(
            SwarmSpec(title="Calls", lead_session_id="lead", lead_conversation_id="conv", members=members)
        ).id
        self.now = 100.0
        self.start()

    def start(self, task: str = TASK) -> None:
        self.board.bind_member_run(
            self.sid, "dev-1", RunBinding(subagent_id=task, child_session_id="child-1"), supersede_open=True
        )

    def post(self, text: str, author: str = "coordinator") -> int:
        return self.board.post_message(self.sid, MessageDraft(author=author, text=text)).message.seq

    def run_of(self, task: str = TASK) -> OpenRun | None:
        return self.board.db.read(lambda conn: find_open_run(conn, self.sid, task))

    def calls(self, after: int = 0) -> tuple[int, ...] | None:
        run = self.run_of()
        assert run is not None
        return self.board.db.read(lambda conn: new_calls(conn, run, after))


class TestNewCalls(LookupCase):
    def test_a_call_by_name_group_or_everyone(self) -> None:
        self.assertEqual(self.calls(), ())
        by_name, by_group, to_all = self.post("@dev-1 a"), self.post("@dev b"), self.post("@all c")
        self.post("@dev-2 not this one")
        self.post("nobody")
        self.assertEqual(self.calls(), (by_name, by_group, to_all))

    def test_only_after_the_post_that_was_already_announced(self) -> None:
        first, second = self.post("@dev-1 a"), self.post("@dev-1 b")
        self.assertEqual(self.calls(after=first), (second,))
        self.assertEqual(self.calls(after=second), ())

    def test_a_post_that_was_read_gives_none(self) -> None:
        first, second, third = (self.post(f"@dev-1 {n}") for n in "abc")
        self.board.read_messages(self.sid, reader="dev-1", query=ReadQuery(seqs=(second,)))
        self.assertEqual(self.calls(), (first, third))
        self.board.read_messages(self.sid, reader="dev-1", query=ReadQuery())
        self.assertEqual(self.calls(), ())

    def test_the_count_is_the_one_of_the_board(self) -> None:
        for text in ("@dev-1 a", "@all b", "@dev-2 c"):
            self.post(text)
        self.assertEqual(len(self.calls() or ()), self.board.count_unread_mentions(self.sid, "dev-1"))

    def test_its_own_post_its_brief_and_a_system_post_give_none(self) -> None:
        self.post("@dev-1 @all mine", author="dev-1")
        self.board.post_message(
            self.sid, MessageDraft(author="system", text="@dev-1 [system] x", kind="system")
        )
        self.assertEqual(self.calls(), ())

    def test_a_post_from_before_the_run_gives_none(self) -> None:
        self.now = 200.0
        self.post("@all before")
        self.board.finish_member_run("child-1")
        self.now = 300.0
        self.start()
        seq = self.post("@dev-1 now")
        self.assertEqual(self.calls(), (seq,))


class TestOpenRun(LookupCase):
    def test_only_the_task_of_an_open_run(self) -> None:
        run = self.run_of()
        assert run is not None
        self.assertEqual((run.swarm_id, run.member), (self.sid, "dev-1"))
        self.assertIsNone(self.run_of("sa-9"))
        self.assertIsNone(self.board.db.read(lambda conn: find_open_run(conn, "sw_0", TASK)))

    def assert_over_after(self, end: Callable[[], object]) -> None:
        self.post("@dev-1 a")
        run = self.run_of()
        assert run is not None
        end()
        self.assertIsNone(self.board.db.read(lambda conn: new_calls(conn, run, 0)))
        self.assertIsNone(self.run_of())

    def test_a_run_that_ended_is_over(self) -> None:
        self.assert_over_after(lambda: self.board.finish_member_run("child-1"))

    def test_a_killed_member_is_over(self) -> None:
        self.assert_over_after(lambda: self.board.kill_member(self.sid, "dev-1"))

    def test_a_closed_swarm_is_over(self) -> None:
        self.assert_over_after(lambda: self.board.close_swarm(self.sid))

    def test_a_run_that_a_newer_one_replaced_is_over(self) -> None:
        run = self.run_of()
        assert run is not None
        self.start()
        self.assertIsNone(self.board.db.read(lambda conn: new_calls(conn, run, 0)))


class TestCost(LookupCase):
    def test_it_is_five_statements_that_walk_an_index_and_works_on_a_read_only_file(self) -> None:
        self.post("@dev-1 a")
        run = self.run_of()
        assert run is not None
        seen: list[str] = []

        def look(conn: sqlite3.Connection) -> list[str]:
            conn.set_trace_callback(seen.append)
            new_calls(conn, run, 0)
            conn.set_trace_callback(None)
            reads = [s for s in seen if s.lstrip().upper().startswith("SELECT")]
            # The open Run, then what the one rule of "unread" reads: roster, Cursor, receipts, calls.
            self.assertEqual(len(reads), 5, seen)
            return [str(row[3]) for sql in reads for row in conn.execute(f"EXPLAIN QUERY PLAN {sql}")]

        plan = SwarmDB(self.db_path).read_existing(look)
        assert plan is not None
        scans = [
            step
            for step in plan
            if step.startswith("SCAN") and "json_each" not in step and "CONSTANT" not in step
        ]
        self.assertEqual(scans, [], plan)

    def test_nothing_is_written(self) -> None:
        self.post("@dev-1 a")
        with closing(sqlite3.connect(self.db_path)) as conn:
            before = list(conn.iterdump())
        self.calls()
        with closing(sqlite3.connect(self.db_path)) as conn:
            self.assertEqual(list(conn.iterdump()), before)


if __name__ == "__main__":
    unittest.main()
