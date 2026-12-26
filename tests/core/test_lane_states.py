"""The state of a manager that waits for its Members, and who counts as running in a lane."""

from __future__ import annotations

import unittest

from swarm_board.core.board import SwarmBoard
from swarm_board.core.db import SwarmDB
from swarm_board.core.projection import StallInfo, confirmed_running, detect_stall, read_snapshot
from tests.core.test_member_manager import LaneCase

MINUTE = 60


class LaneStateCase(LaneCase):
    def rule(self, name: str) -> str:
        return self.overview()[name].rule

    def stall(self) -> StallInfo:
        snapshot = read_snapshot(self.board.db, self.swarm.id)
        assert snapshot is not None
        return detect_stall(snapshot, now=int(self.clock()))

    def running(self) -> list[str]:
        rows = self.overview().values()
        return [row.name for row in rows if row.name != "coordinator" and confirmed_running(row)]


class TestTheSilenceOfAManager(LaneStateCase):
    def start_three_levels(self) -> None:
        self.start("head")
        self.start("coder", by="head")
        self.start("check", by="coder")

    def test_a_manager_is_not_stuck_while_a_member_far_below_it_works(self) -> None:
        self.start_three_levels()
        for _ in range(40):
            self.clock.advance(MINUTE)
            self.act("check")
        self.assertEqual([self.rule(name) for name in ("head", "coder", "check")], ["run_active"] * 3)
        self.assertEqual(self.overview()["head"].state, "working")

    def test_its_silence_counts_from_the_last_sign_below_it_an_end_included(self) -> None:
        self.start_three_levels()
        self.clock.advance(20 * MINUTE)
        self.finish("check")
        self.finish("coder")
        self.clock.advance(15 * MINUTE)
        self.assertEqual(self.rule("head"), "run_active")
        self.clock.advance(1)
        self.assertEqual(
            (self.rule("head"), self.overview()["head"].state_reason), ("run_unconfirmed", "silent_run")
        )

    def test_a_member_that_the_lead_started_says_nothing_about_its_manager(self) -> None:
        for by, rule in (("head", "run_active"), (None, "run_unconfirmed")):
            with self.subTest(by=by):
                self.start("head")
                self.start("coder", by="head")
                self.finish("coder")
                self.finish("head")
                self.start("head")
                self.start("coder", by=by)
                for _ in range(40):
                    self.clock.advance(MINUTE)
                    self.act("coder")
                self.assertEqual((self.managers()["coder"], self.rule("head")), ("head", rule))
                self.finish("coder")
                self.assertEqual(self.rule("head"), rule, "an end is a sign too")
                self.finish("head")

    def test_nor_do_those_below_a_member_that_the_lead_started(self) -> None:
        self.start("head")
        self.start("coder", by="head")
        self.finish("coder")
        self.start("coder")
        self.start("check", by="coder")
        for _ in range(16):
            self.clock.advance(MINUTE)
            self.act("check")
        self.assertEqual([self.rule(name) for name in ("head", "coder")], ["run_unconfirmed", "run_active"])

    def test_all_of_them_silent_are_all_stuck(self) -> None:
        self.start_three_levels()
        self.clock.advance(15 * MINUTE + 1)
        self.assertEqual([self.rule(name) for name in ("head", "coder", "check")], ["run_unconfirmed"] * 3)

    def test_a_post_of_a_member_counts_too_and_one_from_before_the_run_does_not(self) -> None:
        self.start("coder")
        self.lead_by(coder="head")
        self.post("coder", "Early.")
        self.finish("coder")
        self.clock.advance(5 * MINUTE)
        self.start("head")
        self.clock.advance(15 * MINUTE + 1)
        self.assertEqual(self.rule("head"), "run_unconfirmed")
        self.start("coder", by="head")
        self.post("coder", "Now.")
        self.assertEqual(self.rule("head"), "run_active")

    def test_the_signs_of_a_member_that_somebody_else_leads_change_nothing(self) -> None:
        self.start("head")
        self.start("free")
        self.clock.advance(15 * MINUTE + 1)
        self.act("free")
        self.assertEqual((self.rule("head"), self.rule("free")), ("run_unconfirmed", "run_active"))

    def test_a_manager_that_a_restart_cut_stays_interrupted_when_the_lead_continues_its_member(self) -> None:
        self.start("head")
        self.start("coder", by="head")
        self.clock.advance(MINUTE)
        started = int(self.clock())
        self.board = SwarmBoard(SwarmDB(self.db_path, host_start=lambda: started), clock=self.clock)
        self.clock.advance(MINUTE)
        self.start("coder")
        self.act("coder")
        self.assertEqual((self.rule("head"), self.rule("coder")), ("run_interrupted", "run_active"))


class TestWhoCountsAsRunning(LaneStateCase):
    def test_a_member_of_a_lane_with_done_and_an_open_run_is_done_and_not_running(self) -> None:
        self.start("head")
        self.start("solo", by="head")
        self.start("coder", by="head")
        self.post("solo", "[done] ready.")
        self.assertEqual(
            (self.overview()["solo"].status, self.overview()["solo"].run_state), ("done", "running")
        )
        self.assertEqual(self.running(), ["coder", "head"])

    def test_so_it_no_longer_hides_a_stall(self) -> None:
        self.start("head")
        self.start("solo", by="head")
        self.start("coder", by="head")
        self.post("solo", "[done] ready.")
        self.clock.advance(20 * MINUTE)
        stall = self.stall()
        self.assertEqual(
            (stall.stalled, stall.reason, stall.next_actor), (True, "run_unconfirmed", "coordinator")
        )

    def test_a_manager_that_goes_on_after_its_done_is_at_work_until_it_is_silent(self) -> None:
        self.start("head")
        self.post("head", "[done] lane.")
        for _ in range(20):
            self.clock.advance(MINUTE)
            self.act("head")
        self.assertEqual((self.running(), self.stall().stalled), (["head"], False))
        self.clock.advance(15 * MINUTE)
        self.assertFalse(self.stall().stalled)
        self.clock.advance(1)
        self.assertEqual((self.running(), self.stall().stalled), ([], True))

    def test_one_that_waits_after_its_done_for_a_delivered_member_hides_nothing(self) -> None:
        self.start("head")
        self.post("head", "[done] lane.")
        self.start("solo", by="head")
        self.post("solo", "[done] ready.")
        self.clock.advance(11 * MINUTE)
        self.assertEqual((self.running(), self.stall().stalled), ([], True))

    def test_a_direct_member_counts_as_before(self) -> None:
        self.start("free")
        self.post("free", "[done] ready.")
        self.clock.advance(20 * MINUTE)
        self.assertEqual(self.running(), ["free"])
        self.assertFalse(self.stall().stalled)


if __name__ == "__main__":
    unittest.main()
