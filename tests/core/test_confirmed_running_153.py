"""#153: confirmed running truth table and the Stall rule on a real store."""

from __future__ import annotations

import unittest
from typing import cast

from swarm_board.core.models import COORDINATOR_NAME, RunState
from swarm_board.core.projection import (
    MemberOverview,
    OverviewStatus,
    StallInfo,
    confirmed_running,
    detect_stall,
    read_snapshot,
)
from tests.core.test_projection import _BoardCase

STALL_SECONDS = 10 * 60
UNCONFIRMED_SECONDS = 15 * 60


def _row(*, run_state: str, rule: str, status: str = "working") -> MemberOverview:
    return MemberOverview(
        name="impl-1",
        role="worker",
        run_state=cast(RunState, run_state),
        status=cast(OverviewStatus, status),
        rule=rule,
        unread_mentions=0,
        last_post_seq=None,
        waiting_on=(),
        last_post_preview=None,
    )


class TestConfirmedRunningPredicate(unittest.TestCase):
    def test_only_a_confirmed_active_run_counts(self) -> None:
        cases = (
            ("confirmed active run", "running", "run_active", "working", True),
            ("done post on an open run", "running", "latest_post_done", "done", True),
            ("unconfirmed open run", "running", "run_unconfirmed", "needs_attention", False),
            ("stopped after a run", "stopped", "run_ended", "idle", False),
            ("killed member", "killed", "member_killed", "done", False),
            ("planned never started", "planned", "awaiting_start", "queued", False),
        )
        for label, run_state, rule, status, expected in cases:
            with self.subTest(label):
                row = _row(run_state=run_state, rule=rule, status=status)
                self.assertEqual(confirmed_running(row), expected)


class TestStallUsesConfirmedRunning(_BoardCase):
    member_names = ("impl-1", "impl-2")

    def stall(self) -> StallInfo:
        snapshot = read_snapshot(self.board.db, self.swarm.id)
        assert snapshot is not None
        return detect_stall(snapshot, now=int(self.clock()))

    def test_a_confirmed_run_prevents_stall_until_the_run_is_unconfirmed(self) -> None:
        self.start("impl-1")
        self.clock.advance(UNCONFIRMED_SECONDS - 1)
        snapshot = read_snapshot(self.board.db, self.swarm.id)
        assert snapshot is not None
        rows = {row.name: row for row in self.overview().values()}
        self.assertEqual(
            (rows["impl-1"].status, rows["impl-1"].rule),
            ("working", "run_active"),
        )
        self.assertEqual(confirmed_running(rows["impl-1"]), True)
        before = self.stall()
        self.assertEqual((before.stalled, before.reason), (False, None))

        self.clock.advance(1)
        rows = {row.name: row for row in self.overview().values()}
        self.assertEqual(
            (rows["impl-1"].status, rows["impl-1"].rule),
            ("needs_attention", "run_unconfirmed"),
        )
        self.assertEqual(confirmed_running(rows["impl-1"]), False)
        after = self.stall()
        self.assertEqual(
            (after.stalled, after.reason, after.next_actor, after.needs_you),
            (True, "run_unconfirmed", COORDINATOR_NAME, False),
        )

    def test_a_done_post_on_an_open_run_stays_confirmed_and_prevents_stall(self) -> None:
        self.start("impl-1")
        self.post("impl-1", "[done] shipped")
        self.clock.advance(STALL_SECONDS)
        rows = {row.name: row for row in self.overview().values()}
        self.assertEqual(
            (rows["impl-1"].status, rows["impl-1"].rule, rows["impl-1"].run_state),
            ("done", "latest_post_done", "running"),
        )
        self.assertEqual(confirmed_running(rows["impl-1"]), True)
        info = self.stall()
        self.assertEqual((info.stalled, info.reason), (False, None))


class TestLeadAndNeedsYouTruthTable(_BoardCase):
    member_names = ("impl-1", "impl-2")

    def stall(self) -> StallInfo:
        snapshot = read_snapshot(self.board.db, self.swarm.id)
        assert snapshot is not None
        return detect_stall(snapshot, now=int(self.clock()))

    def test_active_unstalled_lead_row_reads_working(self) -> None:
        self.clock.advance(STALL_SECONDS - 1)
        self.assertEqual(self.status_of(COORDINATOR_NAME), ("working", "run_active"))
        info = self.stall()
        self.assertEqual((info.stalled, info.reason, info.needs_you), (False, None, False))

    def test_stalled_with_no_open_run_and_next_actor_lead_needs_you(self) -> None:
        self.clock.advance(STALL_SECONDS)
        self.assertEqual(self.status_of(COORDINATOR_NAME), ("working", "run_active"))
        info = self.stall()
        self.assertEqual(
            (info.stalled, info.reason, info.next_actor, info.needs_you),
            (True, "no_activity", COORDINATOR_NAME, True),
        )

    def test_stalled_unknown_cause_does_not_need_you(self) -> None:
        self.start("impl-1")
        self.finish("impl-1")
        self.clock.advance(STALL_SECONDS)
        self.assertEqual(self.status_of(COORDINATOR_NAME), ("working", "run_active"))
        info = self.stall()
        self.assertEqual(
            (info.stalled, info.reason, info.next_actor, info.needs_you),
            (True, "unknown", COORDINATOR_NAME, False),
        )

    def test_stalled_with_a_member_next_actor_does_not_need_you(self) -> None:
        self.start("impl-1")
        self.post("impl-1", "@impl-2 which port?")
        self.finish("impl-1")
        self.clock.advance(STALL_SECONDS)
        self.assertEqual(self.status_of(COORDINATOR_NAME), ("working", "run_active"))
        info = self.stall()
        self.assertEqual(
            (info.stalled, info.reason, info.next_actor, info.needs_you),
            (True, "unanswered_question", "impl-2", False),
        )

    def test_closed_swarm_lead_row_reads_idle_and_never_stalls(self) -> None:
        self.board.close_swarm(self.swarm.id)
        self.clock.advance(STALL_SECONDS)
        self.assertEqual(self.status_of(COORDINATOR_NAME), ("idle", "swarm_closed"))
        self.assertFalse(self.stall().stalled)


if __name__ == "__main__":
    unittest.main()
