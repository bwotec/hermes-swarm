"""How long a Member may be silent before it is Stuck: 15 minutes, or 1.5 Stall windows when longer."""

from __future__ import annotations

import unittest

from swarm_board.core.projection import StallInfo, detect_stall, read_snapshot
from tests.core.test_projection import _BoardCase

ACTIVE = ("working", "run_active")
STUCK = ("needs_attention", "run_unconfirmed")


class TestSilentAfter(_BoardCase):
    member_names = ("impl-1", "impl-2")

    def stall(self) -> StallInfo:
        snapshot = read_snapshot(self.board.db, self.swarm.id)
        assert snapshot is not None
        return detect_stall(snapshot, now=int(self.clock()))

    def test_the_mark_comes_after_fifteen_minutes_at_the_default(self) -> None:
        self.start("impl-1")
        self.clock.advance(14 * 60 + 59)
        self.assertEqual(self.status_of("impl-1"), ACTIVE)
        self.clock.advance(1)
        self.assertEqual(self.status_of("impl-1"), STUCK)

    def test_a_short_stall_window_keeps_fifteen_minutes_and_a_long_one_moves_the_mark_up(self) -> None:
        self.start("impl-1")
        at = 0
        for seconds, stall_minutes, want in (
            (14 * 60 + 59, 1, ACTIVE),
            (14 * 60 + 59, 5, ACTIVE),
            (15 * 60, 1, STUCK),
            (15 * 60, 5, STUCK),
            (15 * 60, 10, STUCK),
            (16 * 60 + 29, 11, ACTIVE),
            (16 * 60 + 30, 11, STUCK),
            (44 * 60 + 59, 30, ACTIVE),
            (45 * 60, 30, STUCK),
        ):
            self.clock.advance(seconds - at)
            at = seconds
            with self.subTest(seconds=seconds, stall_minutes=stall_minutes):
                self.assertEqual(self.status_of("impl-1", stall_minutes=stall_minutes), want)

    def test_a_sign_of_life_or_a_delivery_takes_the_mark_away(self) -> None:
        for name in ("impl-1", "impl-2"):
            self.start(name)
        self.clock.advance(15 * 60)
        self.assertEqual((self.status_of("impl-1"), self.status_of("impl-2")), (STUCK, STUCK))
        self.board.record_tool_activity(self.swarm.id, "sa-impl-1", "cs-impl-1")
        self.post("impl-2", "[done] ready")
        self.assertEqual(self.status_of("impl-1"), ACTIVE)
        self.assertEqual(self.status_of("impl-2"), ("done", "latest_post_done"))

    def test_the_stall_of_the_swarm_keeps_its_own_time(self) -> None:
        self.clock.advance(599)
        self.assertEqual((self.stall().stalled, self.stall().threshold_seconds), (False, 600))
        self.clock.advance(1)
        self.assertEqual((self.stall().stalled, self.stall().threshold_seconds), (True, 600))
        self.start("impl-1")
        self.assertFalse(self.stall().stalled, "a Member at work holds it back")


if __name__ == "__main__":
    unittest.main()
