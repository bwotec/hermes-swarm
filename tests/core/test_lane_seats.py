"""A manager that waits for its Members takes no seat, and going on is never refused."""

from __future__ import annotations

import sqlite3
import unittest
from contextlib import closing

from swarm_board.core.board import SeatLimitError, seats_used
from swarm_board.core.models import MemberSpec, RunBinding
from swarm_board.core.projection import read_snapshot
from tests.core.test_member_manager import LaneCase


class TestSeatsInALane(LaneCase):
    def used(self) -> int:
        used = seats_used(self.board.list_members(self.swarm.id), self.board.waiting_managers(self.swarm.id))
        snapshot = read_snapshot(self.board.db, self.swarm.id)
        assert snapshot is not None
        self.assertEqual(
            seats_used(snapshot.members, snapshot.waiting_managers), used, "the status says it too"
        )
        return used

    def enlist(self, name: str, limit: int) -> None:
        self.board.enlist_members(
            self.swarm.id, [MemberSpec(name=name, role="worker")], max_live_members=limit
        )

    def test_each_manager_that_waits_gives_its_seat_back(self) -> None:
        self.assertEqual(self.used(), 5)
        self.start("head")
        self.assertEqual(self.used(), 5, "it works by itself")
        self.start("coder", by="head")
        self.assertEqual(self.used(), 4)
        self.start("check", by="coder")
        self.assertEqual(self.used(), 3)
        self.finish("check")
        self.assertEqual(self.used(), 4)
        self.finish("coder")
        self.assertEqual(self.used(), 5)

    def test_a_manager_that_stopped_holds_its_seat_also_while_its_member_runs(self) -> None:
        self.start("head")
        self.start("coder", by="head")
        self.finish("head")
        self.assertEqual((self.used(), self.managers()["coder"]), (5, "head"))
        self.finish("coder")
        self.start("head")
        self.assertEqual(self.used(), 5)

    def test_a_member_that_the_lead_continued_frees_no_seat(self) -> None:
        self.start("head")
        self.start("coder", by="head")
        self.finish("coder")
        self.finish("head")
        self.start("head")
        self.start("coder")
        self.assertEqual((self.used(), self.managers()["coder"]), (5, "head"), "the manager is at work")
        with self.assertRaises(SeatLimitError):
            self.enlist("extra", 5)

    def test_only_the_wait_for_its_own_start_counts(self) -> None:
        self.start("head")
        self.start("solo", by="head")
        self.start("coder", by="head")
        self.finish("coder")
        self.start("coder")
        self.assertEqual(self.used(), 4)
        self.finish("solo")
        self.assertEqual(self.used(), 5)

    def test_what_an_earlier_run_of_the_manager_started_frees_nothing(self) -> None:
        self.start("head")
        self.start("coder", by="head")
        self.finish("head")
        self.board.bind_member_run(self.swarm.id, "head", RunBinding("sa-head-2", "cs-head-2"))
        self.assertEqual(self.used(), 5)

    def test_a_run_without_the_note_of_its_start_frees_nothing(self) -> None:
        self.start("head")
        self.start("coder", by="head")
        with closing(sqlite3.connect(self.db_path)) as conn, conn:
            conn.execute(
                "UPDATE audit_events SET detail_redacted_json = "
                "json_remove(detail_redacted_json, '$.manager_run') WHERE action = 'run_start'"
            )
        self.assertEqual(self.used(), 5)

    def test_a_retired_manager_takes_none_and_its_member_takes_one(self) -> None:
        self.start("head")
        self.start("coder", by="head")
        self.board.kill_member(self.swarm.id, "head")
        self.assertEqual(self.used(), 4)

    def test_the_free_seat_is_real_and_the_manager_goes_on_above_the_limit(self) -> None:
        self.start("head")
        self.start("coder", by="head")
        self.enlist("extra", 5)
        with self.assertRaises(SeatLimitError):
            self.enlist("more", 5)
        self.finish("coder")
        self.assertEqual(self.used(), 6)
        with self.assertRaises(SeatLimitError) as refused:
            self.enlist("more", 5)
        self.assertEqual(
            (refused.exception.used, refused.exception.free, refused.exception.missing), (6, 0, 2)
        )
        self.finish("head")
        self.start("head")
        self.start("coder", by="head")
        self.assertEqual(self.used(), 5, "neither of the two starts was refused")


if __name__ == "__main__":
    unittest.main()
