"""Tests for unconfirmed open Run projection and Stall detection."""

from __future__ import annotations

import sqlite3
import unittest
from contextlib import closing

from swarm_board.core.models import COORDINATOR_NAME
from swarm_board.core.projection import StallInfo, derive_overview, detect_stall, read_snapshot
from tests.core.test_projection import _BoardCase

ACTIVE = ("working", "run_active")
UNCONFIRMED = ("needs_attention", "run_unconfirmed")


class TestRunStateProjection(_BoardCase):
    member_names = ("impl-1", "impl-2")

    def stall(self, *, stall_minutes: int = 10) -> StallInfo:
        snap = read_snapshot(self.board.db, self.swarm.id)
        assert snap is not None
        return detect_stall(snap, now=int(self.clock()), stall_minutes=stall_minutes)

    def test_open_run_boundary_and_custom_stall_minutes(self) -> None:
        self.start("impl-1")
        steps = [(3 * 5 * 60 - 1, 5, ACTIVE), (1, 5, UNCONFIRMED), (0, 10, ACTIVE)]
        steps += [(3 * 5 * 60 - 1, 10, ACTIVE), (1, 10, UNCONFIRMED), (500, 10, UNCONFIRMED)]
        for delta, mins, want in steps:
            self.clock.advance(delta)
            self.assertEqual(self.status_of("impl-1", stall_minutes=mins), want)

    def test_member_post_confirms_run_until_window_expires(self) -> None:
        self.start("impl-1")
        self.clock.advance(10 * 60)
        self.post("impl-1", "still crunching")
        self.clock.advance(20 * 60)  # 30m after start, 20m after post: confirmed
        self.assertEqual(self.status_of("impl-1"), ACTIVE)
        self.clock.advance(10 * 60)  # exact post cutoff (30m after post): still confirmed
        self.assertEqual(self.status_of("impl-1"), ACTIVE)
        self.clock.advance(1)  # 1s past cutoff after post: expires
        self.assertEqual(self.status_of("impl-1"), UNCONFIRMED)

    def test_pre_run_and_other_member_posts_do_not_confirm(self) -> None:
        self.post("impl-1", "note before run began")
        self.clock.advance(1)
        self.start("impl-1")
        self.start("impl-2")
        self.clock.advance(25 * 60)
        self.post(COORDINATOR_NAME, "@impl-2 status check?")
        self.clock.advance(5 * 60)
        self.assertEqual((self.status_of("impl-1"), self.status_of("impl-2")), (UNCONFIRMED, UNCONFIRMED))

    def test_killed_and_done_members_stay_done(self) -> None:
        self.start("impl-1")
        self.board.kill_member(self.swarm.id, "impl-1")
        self.start("impl-2")
        self.clock.advance(10)
        self.post("impl-2", "[done] finished cleanly")
        self.clock.advance(3 * 10 * 60 + 60)
        self.assertEqual(self.status_of("impl-1"), ("done", "member_killed"))
        row = self.overview()["impl-2"]
        self.assertEqual((row.status, row.rule, row.run_state), ("done", "latest_post_done", "running"))

    def test_run_open_since_populated_only_for_run_unconfirmed(self) -> None:
        self.assertIsNone(self.overview()["impl-2"].run_open_since)  # queued
        started_at = int(self.clock())
        self.start("impl-1")
        self.start("impl-2")
        self.board.kill_member(self.swarm.id, "impl-2")
        self.clock.advance(10 * 60)
        self.assertIsNone(self.overview()["impl-1"].run_open_since)  # young open Run
        self.post("impl-1", "still working")
        self.clock.advance(20 * 60)
        self.assertIsNone(self.overview()["impl-1"].run_open_since)  # confirmed by post
        self.clock.advance(10 * 60 + 1)
        ov = self.overview()
        self.assertEqual((ov["impl-1"].rule, ov["impl-1"].run_open_since), ("run_unconfirmed", started_at))
        self.assertEqual((ov["impl-2"].rule, ov["impl-2"].run_open_since), ("member_killed", None))
        self.post("impl-1", "[done] finished")
        self.clock.advance(3 * 10 * 60 + 60)
        done = self.overview()["impl-1"]
        self.assertEqual((done.rule, done.run_open_since), ("latest_post_done", None))

    def test_stall_fires_only_once_running_worker_is_run_unconfirmed(self) -> None:
        self.start("impl-1")
        self.clock.advance(3 * 10 * 60 - 1)
        self.assertEqual((self.stall().stalled, self.stall().reason), (False, None))
        self.clock.advance(1)
        s = self.stall()
        self.assertEqual((s.stalled, s.reason, s.idle_seconds), (True, "run_unconfirmed", 1800))

    def test_stall_does_not_fire_while_confirmed_by_post_or_other_worker(self) -> None:
        self.start("impl-1")
        self.clock.advance(15 * 60)
        self.post("impl-1", "checkpointing progress")
        self.clock.advance(15 * 60)
        self.assertEqual(self.status_of("impl-1"), ACTIVE)
        self.assertFalse(self.stall().stalled)
        self.start("impl-2")
        self.clock.advance(15 * 60 + 1)
        self.assertEqual((self.status_of("impl-1"), self.status_of("impl-2")), (UNCONFIRMED, ACTIVE))
        self.assertEqual((self.stall().stalled, self.stall().reason), (False, None))

    def test_derive_overview_and_detect_stall_leave_sqlite_byte_identical(self) -> None:
        self.start("impl-1")
        self.post(COORDINATOR_NAME, "@impl-1 kick off")
        self.mark_read("impl-1")
        self.clock.advance(3 * 10 * 60 + 120)
        with closing(sqlite3.connect(str(self.db_path))) as conn:
            before = "\n".join(conn.iterdump()).encode("utf-8")
        for table in ('"member_runs"', '"messages"', '"cursors"'):
            self.assertIn(f"INSERT INTO {table}".encode(), before)
        snap = read_snapshot(self.board.db, self.swarm.id)
        assert snap is not None
        rows = derive_overview(snap, now=int(self.clock()))
        stall = detect_stall(snap, now=int(self.clock()), overview=rows)
        self.assertEqual({r.name: r.rule for r in rows}["impl-1"], "run_unconfirmed")
        self.assertTrue(stall.stalled)
        with closing(sqlite3.connect(str(self.db_path))) as conn:
            after = "\n".join(conn.iterdump()).encode("utf-8")
        self.assertEqual(after, before)


if __name__ == "__main__":
    unittest.main()
