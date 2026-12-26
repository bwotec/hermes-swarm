"""Tests for the deterministic Overview projection and on-demand Stall detection."""

from __future__ import annotations

import sqlite3
import tempfile
import threading
import unittest
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import cast
from unittest import mock

from swarm_board.core.board import SwarmBoard
from swarm_board.core.models import (
    COORDINATOR_NAME,
    MemberSpec,
    MessageDraft,
    ReadQuery,
    RunBinding,
    SwarmSpec,
)
from swarm_board.core.projection import (
    MemberOverview,
    StallInfo,
    derive_overview,
    detect_stall,
    load_snapshot,
    read_snapshot,
)

T0 = 1_700_000_000


class _FakeClock:
    def __init__(self, start: float = float(T0)) -> None:
        self.now = start

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


class _BoardCase(unittest.TestCase):
    """Real SQLite WAL board under /var/tmp with an injectable clock."""

    member_names: tuple[str, ...] = ("impl-1",)

    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory(prefix="swarm-board-projection-", dir="/var/tmp")
        self.db_path = Path(self._tmpdir.name) / "swarm.db"
        self.clock = _FakeClock()
        self.board = SwarmBoard(self.db_path, clock=self.clock)
        self.swarm = self.board.create_swarm(
            SwarmSpec(
                title="Projection",
                lead_session_id="lead-1",
                lead_conversation_id="conv-1",
                members=tuple(MemberSpec(name=n, role="worker") for n in self.member_names),
            )
        )

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def start(self, name: str) -> None:
        self.board.bind_member_run(
            self.swarm.id, name, RunBinding(subagent_id=f"sa-{name}", child_session_id=f"cs-{name}")
        )

    def finish(self, name: str) -> None:
        self.board.finish_member_run(f"cs-{name}")

    def post(self, author: str, text: str) -> None:
        self.board.post_message(self.swarm.id, MessageDraft(author=author, text=text))

    def mark_read(self, name: str) -> None:
        self.board.read_messages(self.swarm.id, reader=name, query=ReadQuery(limit=100))

    def overview(self, *, stall_minutes: int = 10) -> dict[str, MemberOverview]:
        snapshot = read_snapshot(self.board.db, self.swarm.id)
        assert snapshot is not None
        rows = derive_overview(snapshot, now=int(self.clock()), stall_minutes=stall_minutes)
        return {row.name: row for row in rows}

    def status_of(self, name: str, *, stall_minutes: int = 10) -> tuple[str, str]:
        row = self.overview(stall_minutes=stall_minutes)[name]
        return row.status, row.rule


class TestOverviewStatusRules(_BoardCase):
    def test_planned_member_without_activity_is_queued(self) -> None:
        self.assertEqual(self.status_of("impl-1"), ("queued", "awaiting_start"))

    def test_killed_member_is_done(self) -> None:
        self.start("impl-1")
        self.board.kill_member(self.swarm.id, "impl-1")
        self.assertEqual(self.status_of("impl-1"), ("done", "member_killed"))

    def test_done_marker_wins_while_run_is_still_active(self) -> None:
        # independent_completions: false delays subagent_stop until the whole batch joins.
        self.start("impl-1")
        self.post("impl-1", "[DONE] All tests pass.")
        row = self.overview()["impl-1"]
        self.assertEqual((row.status, row.rule, row.run_state), ("done", "latest_post_done", "running"))

    def test_done_marker_from_an_earlier_run_goes_stale_when_a_new_run_starts(self) -> None:
        self.start("impl-1")
        self.clock.advance(100)
        self.post("impl-1", "[done] first wave")
        self.clock.advance(10)
        self.finish("impl-1")
        self.assertEqual(self.status_of("impl-1"), ("done", "latest_post_done"))
        self.clock.advance(90)  # continue: a fix wave starts a new Run on the same Member
        self.start("impl-1")
        self.assertEqual(self.status_of("impl-1"), ("working", "run_active"))
        self.clock.advance(50)
        self.post("impl-1", "[done] fix wave")
        self.assertEqual(self.status_of("impl-1"), ("done", "latest_post_done"))

    def test_checkpoint_from_an_earlier_run_goes_stale_when_a_new_run_starts(self) -> None:
        self.start("impl-1")
        self.clock.advance(100)
        self.post("impl-1", "[checkpoint] slice 1 ready")
        self.clock.advance(10)
        self.finish("impl-1")
        self.assertEqual(self.status_of("impl-1"), ("review", "checkpoint_awaiting_review"))
        self.clock.advance(90)
        self.start("impl-1")
        self.assertEqual(self.status_of("impl-1"), ("working", "run_active"))
        # The fix wave stops without a new checkpoint: the old one must not ask for review again.
        self.clock.advance(100)
        self.finish("impl-1")
        self.assertEqual(self.status_of("impl-1"), ("idle", "run_ended"))

    def test_member_that_ran_and_stopped_without_done_is_idle(self) -> None:
        self.start("impl-1")
        self.post("impl-1", "half way there")
        self.finish("impl-1")
        row = self.overview()["impl-1"]
        self.assertEqual((row.status, row.rule, row.run_state), ("idle", "run_ended", "stopped"))

    def test_idle_member_resumed_by_continue_is_working_again(self) -> None:
        self.start("impl-1")
        self.finish("impl-1")
        self.assertEqual(self.status_of("impl-1"), ("idle", "run_ended"))
        self.clock.advance(60)
        self.start("impl-1")
        self.assertEqual(self.status_of("impl-1"), ("working", "run_active"))

    def test_done_marker_only_counts_on_the_latest_post(self) -> None:
        self.start("impl-1")
        self.post("impl-1", "[done] first pass")
        self.post("impl-1", "Found a regression, reopening")
        self.assertEqual(self.status_of("impl-1"), ("working", "run_active"))

    def test_checkpoint_needs_a_stopped_run_to_await_review(self) -> None:
        self.start("impl-1")
        self.post("impl-1", "[Checkpoint] slice 1 ready")
        self.assertEqual(self.status_of("impl-1"), ("working", "run_active"))
        self.finish("impl-1")
        self.assertEqual(self.status_of("impl-1"), ("review", "checkpoint_awaiting_review"))

    def test_running_member_is_working(self) -> None:
        self.start("impl-1")
        self.assertEqual(self.status_of("impl-1"), ("working", "run_active"))

    def test_run_that_ended_with_unread_mentions_needs_attention(self) -> None:
        self.start("impl-1")
        self.post(COORDINATOR_NAME, "@impl-1 also cover the edge case")
        self.finish("impl-1")
        self.assertEqual(self.status_of("impl-1"), ("needs_attention", "ended_with_unread"))

    def test_mention_arriving_after_a_clean_stop_needs_attention(self) -> None:
        self.start("impl-1")
        self.finish("impl-1")
        self.post(COORDINATOR_NAME, "@impl-1 one more fix please")
        self.assertEqual(self.status_of("impl-1"), ("needs_attention", "stopped_with_unread_mentions"))

    def test_unanswered_question_needs_attention_only_after_the_threshold(self) -> None:
        self.start("impl-1")
        self.post("impl-1", "Should the API return 404 or 410?")
        self.finish("impl-1")
        self.clock.advance(5 * 60 - 1)
        self.assertEqual(self.status_of("impl-1", stall_minutes=5), ("idle", "run_ended"))
        self.clock.advance(1)
        self.assertEqual(
            self.status_of("impl-1", stall_minutes=5), ("needs_attention", "unanswered_question")
        )

    def test_question_answered_by_a_newer_mention_is_not_flagged(self) -> None:
        self.start("impl-1")
        self.post("impl-1", "Should the API return 404 or 410?")
        self.finish("impl-1")
        self.post(COORDINATOR_NAME, "@impl-1 404, please")
        self.mark_read("impl-1")
        self.clock.advance(3600)
        self.assertEqual(self.status_of("impl-1"), ("idle", "run_ended"))

    def test_coordinator_is_listed_with_its_own_status(self) -> None:
        rows = self.overview()
        self.assertEqual(list(rows), [COORDINATOR_NAME, "impl-1"])
        self.assertEqual(
            (rows[COORDINATOR_NAME].status, rows[COORDINATOR_NAME].role), ("working", "coordinator")
        )

    def test_overview_reports_unread_mentions_and_latest_post(self) -> None:
        self.start("impl-1")
        self.post("impl-1", "progress update")
        self.post(COORDINATOR_NAME, "@impl-1 noted")
        row = self.overview()["impl-1"]
        self.assertEqual((row.unread_mentions, row.last_post_seq), (1, 1))


class TestBriefIsNotItsAuthorsProgress(_BoardCase):
    """A brief is an assignment for another Member, never a progress marker of the coordinator."""

    done_brief = "Review @impl-1. Post [done] with the commit when finished."

    def start_swarm_with_brief(self, brief: str) -> None:
        self.swarm = self.board.create_swarm(
            SwarmSpec(
                title="Briefed",
                lead_session_id="lead-2",
                lead_conversation_id="conv-2",
                members=(MemberSpec(name="impl-1", role="worker", brief=brief),),
            )
        )

    def test_start_brief_naming_done_leaves_the_coordinator_working(self) -> None:
        self.start_swarm_with_brief(self.done_brief)
        row = self.overview()[COORDINATOR_NAME]
        self.assertEqual(
            (row.status, row.rule, row.run_state, row.last_post_seq),
            ("working", "run_active", "running", 1),
        )

    def test_enlist_brief_naming_done_leaves_the_coordinator_working(self) -> None:
        self.board.enlist_members(self.swarm.id, (MemberSpec(name="rev-1", brief=self.done_brief),))
        row = self.overview()[COORDINATOR_NAME]
        self.assertEqual(
            (row.status, row.rule, row.run_state, row.last_post_seq),
            ("working", "run_active", "running", 1),
        )

    def test_ordinary_coordinator_post_naming_done_still_counts(self) -> None:
        self.start_swarm_with_brief(self.done_brief)
        self.post(COORDINATOR_NAME, "[done] Wave 1 merged.")
        self.assertEqual(self.status_of(COORDINATOR_NAME), ("done", "latest_post_done"))

    def test_briefed_member_posting_done_is_done(self) -> None:
        self.start_swarm_with_brief(self.done_brief)
        self.start("impl-1")
        self.post("impl-1", "[done] Reviewed, commit abc123.")
        self.assertEqual(self.status_of("impl-1"), ("done", "latest_post_done"))


class TestClosedSwarmLead(_BoardCase):
    """A closed or abandoned Swarm's Lead reads idle, whatever its stored run state."""

    member_names = ("impl-1", "rev-1")

    def run_to_done(self, name: str) -> None:
        self.start(name)
        self.post(name, f"[done] {name} finished")
        self.finish(name)

    def lead_row(self) -> tuple[str, str, str]:
        row = self.overview()[COORDINATOR_NAME]
        return row.status, row.rule, row.run_state

    def test_real_shape_reads_the_lead_idle_and_both_members_done(self) -> None:
        self.swarm = self.board.create_swarm(
            SwarmSpec(
                title="Closed",
                lead_session_id="lead-2",
                lead_conversation_id="conv-2",
                members=(
                    MemberSpec(name="impl-1", role="worker", brief="Build the parser."),
                    MemberSpec(name="rev-1", role="verifier", brief="Review the parser."),
                ),
            )
        )
        self.run_to_done("impl-1")
        self.run_to_done("rev-1")
        self.board.close_swarm(self.swarm.id)
        rows = self.overview()
        self.assertEqual(
            {name: (row.status, row.rule, row.run_state) for name, row in rows.items()},
            {
                COORDINATOR_NAME: ("idle", "swarm_closed", "running"),
                "impl-1": ("done", "latest_post_done", "stopped"),
                "rev-1": ("done", "latest_post_done", "stopped"),
            },
        )
        self.assertEqual(rows[COORDINATOR_NAME].last_post_seq, 2)  # its brief to rev-1

    def test_abandoned_swarm_reads_the_lead_idle(self) -> None:
        self.run_to_done("impl-1")
        self.board.close_swarm(self.swarm.id, state="abandoned")
        self.assertEqual(self.lead_row(), ("idle", "swarm_closed", "running"))

    def test_lead_done_post_on_a_closed_swarm_still_reads_idle(self) -> None:
        self.post(COORDINATOR_NAME, "[done] Everything merged.")
        self.board.close_swarm(self.swarm.id)
        self.assertEqual(self.lead_row(), ("idle", "swarm_closed", "running"))

    def test_member_whose_run_was_open_at_close_keeps_working(self) -> None:
        self.start("impl-1")
        self.board.close_swarm(self.swarm.id)
        self.assertEqual(self.status_of("impl-1"), ("working", "run_active"))
        self.assertEqual(self.lead_row(), ("idle", "swarm_closed", "running"))

    def test_active_swarm_lead_still_reads_working(self) -> None:
        self.run_to_done("impl-1")
        self.assertEqual(self.lead_row(), ("working", "run_active", "running"))

    def test_close_leaves_the_lead_member_row_identical(self) -> None:
        def lead_member_row() -> tuple[object, ...]:
            return self.board.db.read(
                lambda conn: tuple(
                    conn.execute(
                        "SELECT * FROM members WHERE swarm_id = ? AND name = ?",
                        (self.swarm.id, COORDINATOR_NAME),
                    ).fetchone()
                )
            )

        before = lead_member_row()
        self.clock.advance(60)
        self.board.close_swarm(self.swarm.id)
        self.assertEqual(lead_member_row(), before)


class TestWaitingOn(_BoardCase):
    member_names = ("impl-1", "impl-2", "impl-3")

    def ask(self, text: str) -> MemberOverview:
        """impl-1 ran, asked `text`, stopped, and nobody answered past the threshold."""
        self.start("impl-1")
        self.post("impl-1", text)
        self.finish("impl-1")
        self.clock.advance(10 * 60)
        row = self.overview()["impl-1"]
        self.assertEqual(row.rule, "unanswered_question")
        return row

    def test_lists_the_members_the_question_mentions(self) -> None:
        row = self.ask("@impl-3 @impl-2 which schema version do you ship?")
        self.assertEqual(row.waiting_on, ("impl-3", "impl-2"))

    def test_a_question_that_names_nobody_waits_on_the_lead(self) -> None:
        self.assertEqual(self.ask("Should the API return 404 or 410?").waiting_on, (COORDINATOR_NAME,))

    def test_a_question_to_all_only_waits_on_the_lead(self) -> None:
        self.assertEqual(self.ask("@all is anyone touching the schema?").waiting_on, (COORDINATOR_NAME,))

    def test_is_empty_under_every_other_rule(self) -> None:
        self.start("impl-1")
        self.post("impl-1", "Can someone take the parser?")  # a question, but its Run is active
        self.start("impl-2")
        self.post("impl-2", "@impl-3 will you review it?")
        self.finish("impl-2")
        self.clock.advance(10 * 60 - 1)  # impl-2's question is not overdue yet
        rows = self.overview()
        self.assertEqual(
            {name: (row.rule, row.waiting_on) for name, row in rows.items()},
            {
                COORDINATOR_NAME: ("run_active", ()),
                "impl-1": ("run_active", ()),
                "impl-2": ("run_ended", ()),
                "impl-3": ("awaiting_start", ()),
            },
        )


class TestLastPostPreview(_BoardCase):
    def test_is_null_for_a_member_that_has_not_posted(self) -> None:
        self.post(COORDINATOR_NAME, "@impl-1 kick-off")
        self.assertIsNone(self.overview()["impl-1"].last_post_preview)

    def test_is_the_latest_post_whole_when_short(self) -> None:
        self.post("impl-1", "first note")
        self.post(COORDINATOR_NAME, "an unrelated post by someone else")
        self.post("impl-1", "Parser done, writing tests now")
        self.assertEqual(self.overview()["impl-1"].last_post_preview, "Parser done, writing tests now")

    def test_keeps_the_first_120_characters_not_bytes(self) -> None:
        # 2-byte and 4-byte UTF-8 characters: a byte cut would keep fewer than 120 of them.
        text = "é" * 100 + "🐜" * 30 + "tail"
        self.post("impl-1", text)
        preview = self.overview()["impl-1"].last_post_preview
        self.assertEqual(preview, "é" * 100 + "🐜" * 20)
        self.assertEqual(len(self.overview()["impl-1"].last_post_preview or ""), 120)


class TestOnDemandStall(_BoardCase):
    member_names = ("impl-1", "impl-2")

    def stall(self, *, stall_minutes: int = 10) -> StallInfo:
        snapshot = read_snapshot(self.board.db, self.swarm.id)
        assert snapshot is not None
        return detect_stall(snapshot, now=int(self.clock()), stall_minutes=stall_minutes)

    def idle_after_runs(self) -> None:
        """Both workers ran and stopped without finishing; last activity is the second stop."""
        self.start("impl-1")
        self.start("impl-2")
        self.clock.advance(30)
        self.finish("impl-1")
        self.clock.advance(10)
        self.finish("impl-2")

    def test_idle_active_swarm_stalls_exactly_at_the_threshold(self) -> None:
        self.idle_after_runs()
        last_stop = int(self.clock())
        self.clock.advance(10 * 60 - 1)
        before = self.stall()
        self.assertFalse(before.stalled)
        self.assertIsNone(before.reason)
        self.assertEqual((before.idle_seconds, before.threshold_seconds), (599, 600))
        self.clock.advance(1)
        after = self.stall()
        self.assertEqual(
            (
                after.stalled,
                after.reason,
                after.idle_seconds,
                after.threshold_seconds,
                after.last_activity_at,
            ),
            (True, "unknown", 600, 600, last_stop),
        )

    def test_stall_minutes_sets_the_threshold(self) -> None:
        self.idle_after_runs()
        self.clock.advance(60)
        self.assertEqual((self.stall(stall_minutes=1).stalled, self.stall().stalled), (True, False))

    def test_a_running_member_prevents_stall(self) -> None:
        self.start("impl-1")
        # Past the 10-minute stall threshold, still inside the 15 minutes of silence that a Run may have.
        self.clock.advance(14 * 60)
        info = self.stall()
        self.assertFalse(info.stalled)
        self.assertEqual(info.idle_seconds, 14 * 60)

    def test_board_post_counts_as_activity(self) -> None:
        self.idle_after_runs()
        self.clock.advance(9 * 60)
        self.post(COORDINATOR_NAME, "Reviewing results now")
        self.clock.advance(5 * 60)
        info = self.stall()
        self.assertFalse(info.stalled)
        self.assertEqual(info.idle_seconds, 5 * 60)

    def test_an_idle_member_alone_is_still_unfinished_work(self) -> None:
        self.start("impl-1")
        self.start("impl-2")
        self.post("impl-1", "[done] shipped")
        self.finish("impl-1")
        self.finish("impl-2")
        self.assertEqual(
            {name: row.status for name, row in self.overview().items() if name != COORDINATOR_NAME},
            {"impl-1": "done", "impl-2": "idle"},
        )
        self.clock.advance(10 * 60 - 1)
        self.assertFalse(self.stall().stalled)
        self.clock.advance(1)
        self.assertEqual(self.stall().reason, "unknown")

    def test_swarm_without_unfinished_members_never_stalls(self) -> None:
        self.start("impl-1")
        self.post("impl-1", "[done] shipped")
        self.finish("impl-1")
        self.board.kill_member(self.swarm.id, "impl-2")
        self.clock.advance(24 * 3600)
        self.assertFalse(self.stall().stalled)

    def test_closed_swarm_never_stalls(self) -> None:
        self.idle_after_runs()
        self.board.close_swarm(self.swarm.id)
        self.clock.advance(24 * 3600)
        self.assertFalse(self.stall().stalled)

    def test_untouched_swarm_measures_idle_time_from_creation(self) -> None:
        self.clock.advance(10 * 60)
        info = self.stall()
        self.assertEqual((info.stalled, info.last_activity_at), (True, T0))

    def test_stall_is_computed_without_threads_or_timers(self) -> None:
        self.idle_after_runs()
        self.clock.advance(3600)
        before = set(threading.enumerate())
        forbidden = AssertionError("stall detection must not start threads or timers")
        with (
            mock.patch.object(threading.Thread, "start", side_effect=forbidden),
            mock.patch.object(threading, "Timer", side_effect=forbidden),
        ):
            info = self.stall()
        self.assertTrue(info.stalled)
        self.assertEqual(set(threading.enumerate()), before)


class _WriteBeforeRosterRead:
    """Connection proxy that lets another connection commit right before the roster query runs."""

    def __init__(self, conn: sqlite3.Connection, write: Callable[[], None]) -> None:
        self._conn = conn
        self._write: Callable[[], None] | None = write

    @property
    def in_transaction(self) -> bool:
        return self._conn.in_transaction

    def execute(self, sql: str, params: Sequence[object] = ()) -> sqlite3.Cursor:
        if self._write is not None and "FROM members" in sql:
            write, self._write = self._write, None
            write()
        return self._conn.execute(sql, params)


class TestSnapshotConsistency(_BoardCase):
    def test_concurrent_commit_never_splits_one_snapshot(self) -> None:
        self.start("impl-1")
        self.post("impl-1", "first")

        def concurrent_writer() -> None:
            self.post("impl-1", "[done] landed mid-read")
            self.finish("impl-1")

        conn = sqlite3.connect(str(self.db_path), isolation_level=None)
        conn.row_factory = sqlite3.Row
        try:
            proxy = _WriteBeforeRosterRead(conn, concurrent_writer)
            snapshot = load_snapshot(cast(sqlite3.Connection, proxy), self.swarm.id, tail=50)
            self.assertFalse(conn.in_transaction)
        finally:
            conn.close()

        assert snapshot is not None
        self.assertEqual(snapshot.swarm.head_seq, 1)
        self.assertEqual([m.seq for m in snapshot.messages], [1])
        self.assertEqual({m.name: m.run_state for m in snapshot.members}["impl-1"], "running")
        rows = {r.name: r for r in derive_overview(snapshot, now=int(self.clock()))}
        self.assertEqual((rows["impl-1"].status, rows["impl-1"].rule), ("working", "run_active"))

        fresh = read_snapshot(self.board.db, self.swarm.id, tail=50)
        assert fresh is not None
        self.assertEqual((fresh.swarm.head_seq, [m.seq for m in fresh.messages]), (2, [1, 2]))


if __name__ == "__main__":
    unittest.main()
