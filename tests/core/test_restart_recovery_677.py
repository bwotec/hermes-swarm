"""A Run cut by a restart of the host is calm for a stated time, then one warning, and never silence."""

from __future__ import annotations

import unittest
from typing import ClassVar

from swarm_board.core.board import SwarmBoard
from swarm_board.core.db import SwarmDB
from swarm_board.core.models import COORDINATOR_NAME, MemberSpec, RunBinding, SwarmSpec
from swarm_board.core.projection import (
    StallInfo,
    confirmed_running,
    derive_overview,
    detect_stall,
    interrupted_members,
    read_snapshot,
    read_snapshots,
)
from tests.core.test_projection import _BoardCase

STALL = 10 * 60
CALM = ("idle", "run_interrupted", "interrupted", None)
WARNING = ("needs_attention", "run_unconfirmed", "must_act", "interrupted")
WORKING = ("working", "run_active", "working", None)
TIMES_OFF = (5 * 60, 8 * 3600)


class _RestartCase(_BoardCase):
    member_names: tuple[str, ...] = ("impl-1", "impl-2")

    def setUp(self) -> None:
        super().setUp()
        self.host_started_at: int | None = None
        self.board = SwarmBoard(
            SwarmDB(self.db_path, host_start=lambda: self.host_started_at), clock=self.clock
        )

    def resume(self, name: str) -> None:
        """What the start hook does when the host or the Lead continues a Member."""
        binding = RunBinding(subagent_id=f"sa-{name}", child_session_id=f"cs-{name}")
        self.board.bind_member_run(self.swarm.id, name, binding, supersede_open=True)

    def restart(self, off: float) -> None:
        self.clock.advance(off)
        self.host_started_at = int(self.clock())

    def activity(self, name: str) -> None:
        self.board.record_tool_activity(self.swarm.id, f"sa-{name}", f"cs-{name}")

    def says(self, name: str = "impl-1") -> tuple[str, str, str, str | None]:
        row = self.overview()[name]
        return row.status, row.rule, row.state, row.state_reason

    def stall(self) -> StallInfo:
        snapshot = read_snapshot(self.board.db, self.swarm.id)
        assert snapshot is not None
        return detect_stall(snapshot, now=int(self.clock()))


class TestInterrupted(_RestartCase):
    def test_the_time_off_is_never_silence(self) -> None:
        for off in TIMES_OFF:
            with self.subTest(off=off):
                self.start("impl-1")
                self.clock.advance(60)
                self.restart(off)
                self.assertEqual(self.says(), CALM)
                self.clock.advance(STALL - 1)
                self.assertEqual(self.says(), CALM)
                self.assertFalse(self.stall().stalled)
                self.assertEqual(self.stall().idle_seconds, STALL - 1)

    def test_a_dead_member_is_a_warning_after_the_stated_time(self) -> None:
        for off in TIMES_OFF:
            with self.subTest(off=off):
                self.start("impl-1")
                self.restart(off)
                self.clock.advance(STALL)
                self.assertEqual(self.says(), WARNING)
                row = self.overview()["impl-1"]
                self.assertEqual((row.reason, row.next_actor), ("run_unconfirmed", COORDINATOR_NAME))
                stall = self.stall()
                self.assertEqual((stall.stalled, stall.reason), (True, "run_unconfirmed"))
                self.clock.advance(30 * 24 * 3600)
                self.assertEqual(self.says(), WARNING)

    def test_an_interrupted_member_does_not_count_as_running(self) -> None:
        self.start("impl-1")
        self.restart(60)
        self.assertFalse(confirmed_running(self.overview()["impl-1"]))

    def test_a_new_run_ends_every_sign_of_it(self) -> None:
        for name in ("impl-1", "impl-2"):
            self.start(name)
        self.restart(8 * 3600)
        self.clock.advance(120)
        self.resume("impl-1")
        self.assertEqual((self.says("impl-1"), self.says("impl-2")), (WORKING, CALM))
        self.clock.advance(STALL)
        self.assertEqual((self.says("impl-1"), self.says("impl-2")), (WORKING, WARNING))

    def test_a_sign_of_life_after_the_start_ends_it(self) -> None:
        for name in ("impl-1", "impl-2"):
            self.start(name)
        self.restart(60)
        self.clock.advance(5)
        self.activity("impl-1")
        self.post("impl-2", "still here")
        self.assertEqual((self.says("impl-1"), self.says("impl-2")), (WORKING, WORKING))
        self.clock.advance(3 * STALL + 1)
        self.assertEqual(
            self.says("impl-1"), ("needs_attention", "run_unconfirmed", "must_act", "silent_run")
        )

    def test_a_second_crash_during_the_recovery(self) -> None:
        for name in ("impl-1", "impl-2"):
            self.start(name)
        self.restart(300)
        self.clock.advance(100)
        self.resume("impl-1")
        self.clock.advance(STALL - 200)
        self.restart(300)
        self.assertEqual((self.says("impl-1"), self.says("impl-2")), (CALM, CALM))
        self.clock.advance(STALL)
        self.assertEqual((self.says("impl-1"), self.says("impl-2")), (WARNING, WARNING))

    def test_done_and_retired_stay_as_they_are(self) -> None:
        for name in ("impl-1", "impl-2"):
            self.start(name)
        self.post("impl-1", "[done] ready")
        self.board.kill_member(self.swarm.id, "impl-2")
        self.restart(300)
        self.assertEqual(self.overview()["impl-1"].rule, "latest_post_done")
        self.assertEqual(self.overview()["impl-2"].rule, "member_killed")

    def test_two_swarms_at_once(self) -> None:
        other = self.board.create_swarm(
            SwarmSpec(
                title="Other",
                lead_session_id="lead-2",
                lead_conversation_id="conv-2",
                members=(MemberSpec(name="data-1", role="worker"),),
            )
        )
        self.board.bind_member_run(
            other.id, "data-1", RunBinding(subagent_id="sa-data-1", child_session_id="cs-data-1")
        )
        self.start("impl-1")
        self.restart(8 * 3600)
        now = int(self.clock())
        found = {
            snapshot.swarm.id: interrupted_members(derive_overview(snapshot, now=now))
            for snapshot in read_snapshots(self.board.db, state="active")
        }
        self.assertEqual(found, {self.swarm.id: ("impl-1",), other.id: ("data-1",)})

    def test_a_closed_swarm_never_shows_it(self) -> None:
        self.start("impl-1")
        self.board.close_swarm(self.swarm.id)
        for off, rule in ((300, "run_active"), (8 * 3600, "run_unconfirmed")):
            self.restart(off)
            self.assertEqual(self.says()[1], rule)
            self.assertNotIn("interrupted", self.says())

    def test_a_living_run_outside_the_gateway_clears_itself(self) -> None:
        """A Lead on the command line: the gateway starts again and its Members never stopped."""
        self.start("impl-1")
        self.clock.advance(50)
        self.activity("impl-1")
        self.restart(5)
        self.assertEqual(self.says(), CALM)
        self.clock.advance(55)
        self.activity("impl-1")
        self.assertEqual(self.says(), WORKING)

    def test_the_second_of_the_start_is_not_before_it(self) -> None:
        self.start("impl-1")
        self.host_started_at = int(self.clock())
        self.assertEqual(self.says(), WORKING)
        self.host_started_at += 1
        self.clock.advance(1)
        self.assertEqual(self.says(), CALM)


class TestPowerCut(_RestartCase):
    """The sequence that a real power cut left: nine minutes off, then the Members come back one by one."""

    member_names = ("impl-1", "impl-2", "impl-3", "impl-4")
    # Seconds from the start of the host to the new Run of each Member. impl-4 never comes back.
    BACK: ClassVar[dict[str, int]] = {"impl-1": 83, "impl-2": 170, "impl-3": 258}

    def test_the_whole_sequence(self) -> None:
        for name in self.member_names:
            self.start(name)
        self.post("impl-1", "@impl-2 @impl-3 @impl-4 look")
        self.post("impl-2", "@impl-1 look")
        self.clock.advance(60)
        for name in self.member_names:
            self.activity(name)
        last_sign = int(self.clock())
        self.restart(511)
        started = int(self.clock())
        self.assertEqual({self.says(name) for name in self.member_names}, {CALM})
        back: set[str] = set()
        for name, seconds in self.BACK.items():
            self.clock.advance(started + seconds - int(self.clock()))
            self.assertEqual(self.says(name), CALM)
            self.resume(name)
            back.add(name)
            for other in self.member_names:
                self.assertEqual(self.says(other), WORKING if other in back else CALM, other)
            self.assertFalse(self.stall().stalled)
        self.clock.advance(started + STALL - int(self.clock()))
        self.assertEqual({self.says(name) for name in self.BACK}, {WORKING})
        self.assertEqual(self.says("impl-4"), WARNING)
        # As in the real store: closed only by the next Run, in its second, with unread Mentions.
        for name, seconds in self.BACK.items():
            cut, new = self.board.list_member_runs(self.swarm.id, member=name)
            self.assertEqual((cut.end_status, cut.ended_with_unread), ("unknown", True))
            self.assertEqual((cut.last_activity_at, cut.ended_at), (last_sign, started + seconds))
            self.assertEqual(
                (new.subagent_id, new.started_at, new.ended_at), (cut.subagent_id, cut.ended_at, None)
            )


class TestUnknownStart(_RestartCase):
    """Without a start that can be trusted, every rule is as before."""

    def test_no_start_and_a_start_in_the_future(self) -> None:
        self.start("impl-1")
        self.clock.advance(60)
        for started in (None, int(self.clock()) + 1):
            with self.subTest(started=started):
                self.host_started_at = started
                self.assertEqual(self.says(), WORKING)
                self.assertEqual(self.stall().idle_seconds, 60)

    def test_a_start_before_the_run_changes_nothing(self) -> None:
        self.host_started_at = int(self.clock())
        self.clock.advance(60)
        self.start("impl-1")
        self.clock.advance(3 * STALL)
        self.assertEqual(self.says(), ("needs_attention", "run_unconfirmed", "must_act", "silent_run"))


class TestOtherClocks(_RestartCase):
    def test_a_question_waits_from_the_start(self) -> None:
        self.start("impl-1")
        self.post("impl-1", "Which colour?")
        self.finish("impl-1")
        self.mark_read("impl-1")
        self.restart(8 * 3600)
        self.assertNotEqual(self.says()[1], "unanswered_question")
        self.clock.advance(STALL)
        self.assertEqual(self.says()[1], "unanswered_question")

    def test_a_stall_from_before_comes_back_with_its_own_activity(self) -> None:
        self.start("impl-1")
        self.finish("impl-1")
        self.clock.advance(STALL)
        before = self.stall()
        self.restart(300)
        self.assertFalse(self.stall().stalled)
        self.clock.advance(STALL)
        after = self.stall()
        self.assertTrue(before.stalled and after.stalled)
        self.assertEqual((after.last_activity_at, after.reason), (before.last_activity_at, before.reason))


if __name__ == "__main__":
    unittest.main()
