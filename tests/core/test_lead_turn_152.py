"""#152: a Lead turn seen while a Stall needs you records one lead_turn row and clears needs_you."""

from __future__ import annotations

import sqlite3
import unittest
from contextlib import closing
from typing import Any

from swarm_board.core.models import COORDINATOR_NAME
from swarm_board.core.projection import StallInfo, detect_stall, read_snapshot, read_snapshots
from tests.core.test_projection import _BoardCase

STALL_SECONDS = 10 * 60


class TestLeadTurnCore(_BoardCase):
    member_names = ("impl-1", "impl-2")

    def snapshot(self) -> Any:
        snapshot = read_snapshot(self.board.db, self.swarm.id)
        assert snapshot is not None
        return snapshot

    def stall(self) -> StallInfo:
        return detect_stall(self.snapshot(), now=int(self.clock()))

    def lead_turn_rows(self) -> list[sqlite3.Row]:
        with closing(sqlite3.connect(self.db_path)) as conn:
            conn.row_factory = sqlite3.Row
            return conn.execute(
                "SELECT * FROM audit_events WHERE swarm_id = ? AND action = 'lead_turn' ORDER BY id",
                (self.swarm.id,),
            ).fetchall()

    def record(self, **overrides: Any) -> bool:
        values: dict[str, Any] = {
            "lead_session_id": "lead-1",
            "observed_activity_at": self.snapshot().last_activity_at,
            "threshold_seconds": STALL_SECONDS,
        }
        values.update(overrides)
        return self.board.record_lead_turn(self.swarm.id, **values)

    def test_needs_you_clears_after_a_lead_turn_and_returns_after_stall_minutes(self) -> None:
        self.clock.advance(STALL_SECONDS)
        before = self.stall()
        self.assertEqual(
            (before.stalled, before.reason, before.needs_you, before.lead_turn_at),
            (True, "no_activity", True, None),
        )
        turned_at = int(self.clock())
        self.assertTrue(self.record())

        self.assertEqual(self.snapshot().lead_turn_at, turned_at)
        listed = {s.swarm.id: s for s in read_snapshots(self.board.db, limit=100)}
        self.assertEqual(listed[self.swarm.id].lead_turn_at, turned_at)

        after = self.stall()
        self.assertEqual(
            (after.stalled, after.reason, after.next_actor, after.needs_you, after.lead_turn_at),
            (True, "no_activity", COORDINATOR_NAME, False, turned_at),
        )

        self.clock.advance(STALL_SECONDS - 1)
        self.assertFalse(self.stall().needs_you)
        self.clock.advance(1)
        returned = self.stall()
        self.assertEqual(
            (returned.stalled, returned.needs_you, returned.lead_turn_at), (True, True, turned_at)
        )

    def test_a_lead_turn_before_the_last_activity_does_not_clear_needs_you(self) -> None:
        self.clock.advance(STALL_SECONDS)
        turned_at = int(self.clock())
        self.assertTrue(self.record())
        self.clock.advance(5)
        self.post("impl-1", "new activity")
        self.clock.advance(STALL_SECONDS)
        info = self.stall()
        self.assertEqual((info.stalled, info.needs_you, info.lead_turn_at), (True, True, turned_at))

    def test_record_lead_turn_requires_the_lead_session(self) -> None:
        self.clock.advance(STALL_SECONDS)
        self.assertFalse(self.record(lead_session_id="other-lead"))
        self.assertEqual(self.lead_turn_rows(), [])
        self.assertTrue(self.stall().needs_you)

    def test_record_lead_turn_requires_an_active_swarm(self) -> None:
        self.clock.advance(STALL_SECONDS)
        self.board.close_swarm(self.swarm.id)
        self.assertFalse(self.record())
        self.assertEqual(self.lead_turn_rows(), [])

    def test_record_lead_turn_requires_no_open_run(self) -> None:
        self.start("impl-1")
        self.assertFalse(self.record())
        self.assertEqual(self.lead_turn_rows(), [])

    def test_an_open_run_of_a_retired_member_keeps_neither_needs_you_nor_the_record_away(self) -> None:
        self.start("impl-1")
        self.board.kill_member(self.swarm.id, "impl-1")
        self.clock.advance(STALL_SECONDS)
        self.assertTrue(self.stall().needs_you)
        self.assertTrue(self.record())
        told = self.stall()
        self.assertEqual((told.stalled, told.needs_you, told.lead_told), (True, False, True))
        (run,) = self.snapshot().runs
        self.assertIsNone(run.ended_at)

    def test_an_open_run_of_a_live_member_still_counts_beside_a_retired_one(self) -> None:
        for name in self.member_names:
            self.start(name)
        self.board.kill_member(self.swarm.id, "impl-1")
        self.clock.advance(3 * STALL_SECONDS)  # silent long enough for a Stall with an open Run
        info = self.stall()
        self.assertEqual((info.stalled, info.reason, info.needs_you), (True, "run_unconfirmed", False))
        self.assertFalse(self.record())
        self.assertEqual(self.lead_turn_rows(), [])

    def test_record_lead_turn_requires_unchanged_activity(self) -> None:
        self.clock.advance(STALL_SECONDS)
        observed = self.snapshot().last_activity_at
        self.clock.advance(1)
        self.post("impl-1", "moved")
        self.assertFalse(self.record(observed_activity_at=observed))
        self.assertEqual(self.lead_turn_rows(), [])

    def test_record_lead_turn_inserts_one_row_per_window_and_bumps_rev(self) -> None:
        self.clock.advance(STALL_SECONDS)
        before = self.board.get_swarm(self.swarm.id)
        assert before is not None
        observed = self.snapshot().last_activity_at
        turned_at = int(self.clock())
        self.assertTrue(self.record())
        rows = self.lead_turn_rows()
        self.assertEqual(len(rows), 1)
        self.assertEqual(
            (rows[0]["actor"], rows[0]["action"], rows[0]["at"], rows[0]["detail_redacted_json"]),
            (COORDINATOR_NAME, "lead_turn", turned_at, f'{{"stall_since":{observed}}}'),
        )
        after = self.board.get_swarm(self.swarm.id)
        assert after is not None
        self.assertEqual((after.rev, after.updated_at), (before.rev + 1, turned_at))
        self.clock.advance(STALL_SECONDS - 1)
        self.assertFalse(self.record())
        self.assertEqual(len(self.lead_turn_rows()), 1)
        self.clock.advance(1)
        self.assertTrue(self.record())
        self.assertEqual(len(self.lead_turn_rows()), 2)

    def test_the_schema_version_stays_four(self) -> None:
        self.clock.advance(STALL_SECONDS)
        self.assertTrue(self.record())
        with closing(sqlite3.connect(self.db_path)) as conn:
            version = conn.execute("PRAGMA user_version").fetchone()[0]
        self.assertEqual(version, 10)


if __name__ == "__main__":
    unittest.main()
