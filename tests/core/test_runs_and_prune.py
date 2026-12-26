"""Tests for Member Run lineage, Check-in, unread detection, and retention pruning."""

from __future__ import annotations

import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from typing import Any, cast

from swarm_board.core.board import MemberDispatch, SwarmBoard
from swarm_board.core.models import (
    COORDINATOR_NAME,
    AuthorizationError,
    CheckinRequest,
    ConflictError,
    MemberSpec,
    MessageDraft,
    ReadQuery,
    RunBinding,
    SwarmSpec,
    ValidationError,
)


class _FakeClock:
    def __init__(self, start: float = 1_700_000_000.0) -> None:
        self.now = start

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


class TestMemberRunsAndCheckin(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory(prefix="swarm-board-runs-", dir="/var/tmp")
        self.db_path = Path(self._tmpdir.name) / "swarm.db"
        self.clock = _FakeClock()
        self.board = SwarmBoard(self.db_path, clock=self.clock)
        self.swarm = self.board.create_swarm(
            SwarmSpec(
                title="Run Lineage Test",
                lead_session_id="lead-1",
                lead_conversation_id="conv-1",
                members=(
                    MemberSpec(name="impl-1", role="worker"),
                    MemberSpec(name="verifier", role="verifier"),
                ),
            )
        )
        # Check-in admits only subagents the Lead started (recorded by the subagent_start hook).
        for task in ("sa-1", "sa-2", "sa-hijack", "sa-live"):
            self.board.record_lead_child(
                parent_session_id="lead-1", subagent_id=task, marker=(self.swarm.id, "impl-1")
            )

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def test_continue_reusing_subagent_and_child_session_id_creates_multiple_runs(self) -> None:
        run1 = self.board.bind_member_run(
            self.swarm.id,
            "impl-1",
            RunBinding(
                subagent_id="sa-1",
                child_session_id="child-sess-1",
                parent_session_id="lead-1",
            ),
        )
        self.assertEqual(run1.subagent_id, "sa-1")
        self.assertEqual(run1.child_session_id, "child-sess-1")
        self.assertIsNone(run1.ended_at)

        # Runtime lookup resolves active member cleanly
        found = self.board.find_member_by_runtime_id(subagent_id="sa-1")
        assert found is not None
        self.assertEqual(found[0].id, self.swarm.id)
        self.assertEqual(found[1].name, "impl-1")
        self.assertEqual(found[1].run_state, "running")

        # Attach delegation_id from post_tool_call
        updated_count = self.board.attach_delegation_id(
            self.swarm.id,
            delegation_id="del-1",
            subagent_ids=("sa-1",),
        )
        self.assertEqual(updated_count, 1)

        # Coordinator mentions @impl-1 while impl-1 has cursor=0 -> unread mention exists
        self.board.post_message(
            self.swarm.id,
            MessageDraft(author=COORDINATOR_NAME, text="@impl-1 please check #1"),
        )
        self.assertEqual(self.board.count_unread_mentions(self.swarm.id, "impl-1"), 1)

        finished1 = self.board.finish_member_run(
            "child-sess-1",
            end_status="completed",
        )
        assert finished1 is not None
        self.assertEqual(finished1.id, run1.id)
        self.assertEqual(finished1.end_status, "completed")
        self.assertTrue(finished1.ended_with_unread)
        self.assertIsNone(finished1.summary_redacted)

        member_after = self.board.get_member(self.swarm.id, "impl-1")
        assert member_after is not None
        self.assertEqual(member_after.run_state, "stopped")

        # Mentioning a stopped member emits a continue hint warning
        post_stopped = self.board.post_message(
            self.swarm.id,
            MessageDraft(author=COORDINATOR_NAME, text="@impl-1 follow-up needed"),
        )
        self.assertEqual(post_stopped.stopped_mentions, ("impl-1",))
        self.assertTrue(any("continue" in w for w in post_stopped.warnings))

        # Resume via continue: reuses exact same (subagent_id, child_session_id)
        self.clock.advance(10)
        run2 = self.board.bind_member_run(
            self.swarm.id,
            "impl-1",
            RunBinding(
                subagent_id="sa-1",
                child_session_id="child-sess-1",
                delegation_id="del-2",
                parent_session_id="lead-1",
            ),
        )
        self.assertNotEqual(run2.id, run1.id)

        # Member reads all messages before stopping -> ended_with_unread becomes False
        self.board.read_messages(self.swarm.id, reader="impl-1", query=ReadQuery(limit=50))
        finished2 = self.board.finish_member_run("child-sess-1", end_status="completed")
        assert finished2 is not None
        self.assertEqual(finished2.id, run2.id)
        self.assertFalse(finished2.ended_with_unread)
        self.assertIsNone(finished2.summary_redacted)

        runs = self.board.list_member_runs(self.swarm.id, member="impl-1")
        self.assertEqual([r.id for r in runs], [run1.id, run2.id])
        self.assertEqual(runs[0].delegation_id, "del-1")
        self.assertEqual(runs[1].delegation_id, "del-2")

    def test_finish_member_run_never_downgrades_killed_member_to_stopped(self) -> None:
        self.board.bind_member_run(
            self.swarm.id,
            "impl-1",
            RunBinding(subagent_id="sa-kill", child_session_id="child-kill"),
        )
        self.board.kill_member(self.swarm.id, "impl-1", reason="abort")

        finished = self.board.finish_member_run("child-kill", end_status="interrupted")
        assert finished is not None
        self.assertEqual(finished.end_status, "interrupted")

        member = self.board.get_member(self.swarm.id, "impl-1")
        assert member is not None
        self.assertEqual(member.run_state, "killed")

        # Unknown child_session_id is a clean no-op
        self.assertIsNone(self.board.finish_member_run("non-swarm-child-session"))

    def test_finish_member_run_leaves_summary_redacted_null_and_rejects_summary_arg(
        self,
    ) -> None:
        run = self.board.bind_member_run(
            self.swarm.id,
            "impl-1",
            RunBinding(
                subagent_id="sa-null",
                child_session_id="child-null",
                parent_session_id="lead-1",
            ),
        )
        with self.assertRaises(TypeError):
            cast(Any, self.board.finish_member_run)(
                "child-null",
                end_status="completed",
                summary="free-text summary must not be accepted",
            )

        finished = self.board.finish_member_run("child-null", end_status="completed")
        assert finished is not None
        self.assertIsNone(finished.summary_redacted)

        with closing(sqlite3.connect(self.db_path)) as conn:
            row = conn.execute(
                "SELECT summary_redacted FROM member_runs WHERE id = ?",
                (run.id,),
            ).fetchone()
        assert row is not None
        self.assertIsNone(row[0])

    def test_bind_member_run_enforces_parent_lineage_and_killed_rejection(self) -> None:
        with self.assertRaises(AuthorizationError):
            self.board.bind_member_run(
                self.swarm.id,
                "impl-1",
                RunBinding(
                    subagent_id="sa-bad",
                    child_session_id="child-bad",
                    parent_session_id="foreign-lead",
                ),
            )

        self.board.kill_member(self.swarm.id, "impl-1")
        with self.assertRaises(ConflictError):
            self.board.bind_member_run(
                self.swarm.id,
                "impl-1",
                RunBinding(subagent_id="sa-after-kill", child_session_id="child-after-kill"),
            )

    def test_checkin_member_validates_conversation_lineage_killed_and_live_ownership(self) -> None:
        # Wrong conversation_id fails closed
        with self.assertRaises(AuthorizationError):
            self.board.checkin_member(
                self.swarm.id,
                "impl-1",
                CheckinRequest(conversation_id="foreign-conv", subagent_id="sa-1"),
            )

        # Cannot check in as coordinator
        with self.assertRaises(AuthorizationError):
            self.board.checkin_member(
                self.swarm.id,
                COORDINATOR_NAME,
                CheckinRequest(conversation_id="conv-1", subagent_id="sa-1"),
            )

        # Valid check-in binds slot and opens a run
        claimed = self.board.checkin_member(
            self.swarm.id,
            "impl-1",
            CheckinRequest(
                conversation_id="conv-1",
                subagent_id="sa-1",
                child_session_id="child-1",
            ),
        )
        self.assertEqual(claimed.run_state, "running")
        self.assertEqual(claimed.subagent_id, "sa-1")
        self.assertEqual(len(self.board.list_member_runs(self.swarm.id, member="impl-1")), 1)

        # Idempotent repeat check-in by the SAME subagent does not duplicate open run
        claimed_again = self.board.checkin_member(
            self.swarm.id,
            "impl-1",
            CheckinRequest(
                conversation_id="conv-1",
                subagent_id="sa-1",
                child_session_id="child-1",
            ),
        )
        self.assertEqual(claimed_again.subagent_id, "sa-1")
        self.assertEqual(len(self.board.list_member_runs(self.swarm.id, member="impl-1")), 1)

        # Different live task cannot hijack the slot
        with self.assertRaises(ConflictError):
            self.board.checkin_member(
                self.swarm.id,
                "impl-1",
                CheckinRequest(conversation_id="conv-1", subagent_id="sa-hijack"),
            )

        # Same task cannot also claim a second slot in the same swarm
        self.board.record_member_dispatches(self.swarm.id, (MemberDispatch("verifier", "sa-1"),))
        with self.assertRaises(ConflictError):
            self.board.checkin_member(
                self.swarm.id,
                "verifier",
                CheckinRequest(conversation_id="conv-1", subagent_id="sa-1"),
            )

        # Killed slot cannot be claimed
        self.board.kill_member(self.swarm.id, "verifier")
        with self.assertRaises(ConflictError):
            self.board.checkin_member(
                self.swarm.id,
                "verifier",
                CheckinRequest(conversation_id="conv-1", subagent_id="sa-2"),
            )

    def test_checkin_cannot_switch_a_stopped_slot_to_another_task(self) -> None:
        self.board.bind_member_run(
            self.swarm.id,
            "impl-1",
            RunBinding(subagent_id="sa-1", child_session_id="sess-1", parent_session_id="lead-1"),
        )
        finished = self.board.finish_member_run("sess-1", end_status="completed")
        assert finished is not None

        with self.assertRaises(ConflictError):
            self.board.checkin_member(
                self.swarm.id,
                "impl-1",
                CheckinRequest(conversation_id="conv-1", subagent_id="sa-2", child_session_id=None),
            )
        member = self.board.get_member(self.swarm.id, "impl-1")
        assert member is not None
        self.assertEqual((member.subagent_id, member.child_session_id), ("sa-1", "sess-1"))

    def test_repeat_checkin_backfills_open_run_child_session_id(self) -> None:
        first = self.board.checkin_member(
            self.swarm.id,
            "impl-1",
            CheckinRequest(conversation_id="conv-1", subagent_id="sa-1", child_session_id=None),
        )
        self.assertIsNone(first.child_session_id)

        second = self.board.checkin_member(
            self.swarm.id,
            "impl-1",
            CheckinRequest(conversation_id="conv-1", subagent_id="sa-1", child_session_id="sess-1"),
        )
        self.assertEqual(second.child_session_id, "sess-1")

        finished = self.board.finish_member_run("sess-1", end_status="completed")
        assert finished is not None
        self.assertEqual(finished.child_session_id, "sess-1")
        self.assertEqual(finished.end_status, "completed")
        member_after = self.board.get_member(self.swarm.id, "impl-1")
        assert member_after is not None
        self.assertEqual(member_after.run_state, "stopped")

    def test_bind_member_run_is_idempotent_for_live_task_and_rejects_session_mismatch(self) -> None:
        # (a1) checkin_member with child_session_id=None followed by bind_member_run reuses 1 open run
        self.board.checkin_member(
            self.swarm.id,
            "impl-1",
            CheckinRequest(conversation_id="conv-1", subagent_id="sa-live", child_session_id=None),
        )
        bound = self.board.bind_member_run(
            self.swarm.id,
            "impl-1",
            RunBinding(
                subagent_id="sa-live",
                child_session_id="sess-live",
                delegation_id="deleg-1",
                parent_session_id="lead-1",
            ),
        )
        runs_after_checkin_bind = self.board.list_member_runs(self.swarm.id, member="impl-1")
        self.assertEqual(len(runs_after_checkin_bind), 1)
        self.assertEqual(runs_after_checkin_bind[0].id, bound.id)
        self.assertEqual(runs_after_checkin_bind[0].child_session_id, "sess-live")
        self.assertEqual(runs_after_checkin_bind[0].delegation_id, "deleg-1")

        # (a2) repeat bind_member_run for same live (subagent_id, child_session_id) yields same 1 open run
        bound_again = self.board.bind_member_run(
            self.swarm.id,
            "impl-1",
            RunBinding(
                subagent_id="sa-live",
                child_session_id="sess-live",
                parent_session_id="lead-1",
            ),
        )
        self.assertEqual(bound_again.id, bound.id)
        self.assertEqual(len(self.board.list_member_runs(self.swarm.id, member="impl-1")), 1)

        # (b) rebinding a live task with a DIFFERENT child_session_id raises ConflictError
        with self.assertRaises(ConflictError):
            self.board.bind_member_run(
                self.swarm.id,
                "impl-1",
                RunBinding(
                    subagent_id="sa-live",
                    child_session_id="sess-different",
                    parent_session_id="lead-1",
                ),
            )
        self.assertEqual(len(self.board.list_member_runs(self.swarm.id, member="impl-1")), 1)

        # (c) continue after finish_member_run creates run #2 cleanly
        finished = self.board.finish_member_run("sess-live", end_status="completed")
        assert finished is not None
        self.assertEqual(finished.id, bound.id)

        run2 = self.board.bind_member_run(
            self.swarm.id,
            "impl-1",
            RunBinding(
                subagent_id="sa-live",
                child_session_id="sess-live",
                delegation_id="deleg-2",
                parent_session_id="lead-1",
            ),
        )
        self.assertNotEqual(run2.id, bound.id)
        self.assertEqual(len(self.board.list_member_runs(self.swarm.id, member="impl-1")), 2)

    def test_attach_delegation_id_only_inspects_latest_run(self) -> None:
        run1 = self.board.bind_member_run(
            self.swarm.id,
            "impl-1",
            RunBinding(
                subagent_id="sa-1",
                child_session_id="sess-1",
                delegation_id=None,
                parent_session_id="lead-1",
            ),
        )
        self.assertIsNotNone(self.board.finish_member_run("sess-1", end_status="completed"))

        self.clock.advance(5)
        run2 = self.board.bind_member_run(
            self.swarm.id,
            "impl-1",
            RunBinding(
                subagent_id="sa-1",
                child_session_id="sess-1",
                delegation_id="deleg-2",
                parent_session_id="lead-1",
            ),
        )

        updated = self.board.attach_delegation_id(
            self.swarm.id,
            delegation_id="deleg-3",
            subagent_ids=["sa-1"],
        )
        self.assertEqual(updated, 0)

        runs = self.board.list_member_runs(self.swarm.id, member="impl-1")
        self.assertEqual([r.id for r in runs], [run1.id, run2.id])
        self.assertIsNone(runs[0].delegation_id)
        self.assertEqual(runs[1].delegation_id, "deleg-2")

    def test_find_member_by_runtime_id_returns_none_after_swarm_closed(self) -> None:
        self.board.bind_member_run(
            self.swarm.id,
            "impl-1",
            RunBinding(subagent_id="sa-close", child_session_id="sess-close", parent_session_id="lead-1"),
        )
        self.assertIsNotNone(self.board.find_member_by_runtime_id(subagent_id="sa-close"))
        self.assertIsNotNone(self.board.find_member_by_runtime_id(child_session_id="sess-close"))

        self.board.close_swarm(self.swarm.id)
        self.assertIsNone(self.board.find_member_by_runtime_id(subagent_id="sa-close"))
        self.assertIsNone(self.board.find_member_by_runtime_id(child_session_id="sess-close"))


class TestPruneClosedSwarms(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory(prefix="swarm-board-prune-", dir="/var/tmp")
        self.db_path = Path(self._tmpdir.name) / "prune" / "swarm.db"
        self.clock = _FakeClock(start=1_700_000_000.0)
        self.board = SwarmBoard(self.db_path, clock=self.clock)

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def test_prune_on_missing_db_is_noop_and_creates_no_files(self) -> None:
        res = self.board.prune_closed_swarms(retention_days=30, apply=False)
        self.assertFalse(res.applied)
        self.assertEqual(res.candidate_ids, ())
        self.assertEqual(res.deleted_ids, ())
        self.assertFalse(self.db_path.exists())

    def test_prune_dry_run_default_and_apply_deletes_only_old_closed_swarms(self) -> None:
        with self.assertRaises(ValidationError):
            self.board.prune_closed_swarms(retention_days=-1)

        # T=0: old closed swarm
        s_old_closed = self.board.create_swarm(
            SwarmSpec(title="Old Closed", lead_session_id="l1", lead_conversation_id="c1")
        )
        self.board.close_swarm(s_old_closed.id)

        # T=0: old active swarm (must NEVER be pruned even if older than retention_days)
        s_old_active = self.board.create_swarm(
            SwarmSpec(title="Old Active", lead_session_id="l2", lead_conversation_id="c2")
        )

        # T=0: old abandoned swarm (only state='closed' is pruned)
        s_old_abandoned = self.board.create_swarm(
            SwarmSpec(title="Old Abandoned", lead_session_id="l3", lead_conversation_id="c3")
        )
        self.board.close_swarm(s_old_abandoned.id, state="abandoned")

        # Advance 25 days -> create and close a recent swarm (only 10 days old at T=35d)
        self.clock.advance(25 * 86400)
        s_recent_closed = self.board.create_swarm(
            SwarmSpec(title="Recent Closed", lead_session_id="l4", lead_conversation_id="c4")
        )
        self.board.close_swarm(s_recent_closed.id)

        # Advance 10 more days (total 35 days since T=0)
        self.clock.advance(10 * 86400)

        # Default dry-run lists s_old_closed only and deletes nothing
        dry = self.board.prune_closed_swarms(retention_days=30)
        self.assertFalse(dry.applied)
        self.assertEqual(dry.candidate_ids, (s_old_closed.id,))
        self.assertEqual(dry.deleted_ids, ())
        self.assertIsNotNone(self.board.get_swarm(s_old_closed.id))

        # Apply deletes only s_old_closed and logs a profile-level audit event
        applied = self.board.prune_closed_swarms(retention_days=30, apply=True)
        self.assertTrue(applied.applied)
        self.assertEqual(applied.deleted_ids, (s_old_closed.id,))
        self.assertIsNone(self.board.get_swarm(s_old_closed.id))
        self.assertIsNotNone(self.board.get_swarm(s_old_active.id))
        self.assertIsNotNone(self.board.get_swarm(s_old_abandoned.id))
        self.assertIsNotNone(self.board.get_swarm(s_recent_closed.id))

        events = self.board.list_audit_events(limit=10)
        self.assertTrue(any(e.action == "prune" and e.swarm_id is None for e in events))


if __name__ == "__main__":
    unittest.main()
