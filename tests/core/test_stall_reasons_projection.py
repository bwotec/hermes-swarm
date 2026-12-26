"""Tests for Stall reasons, evidence_seq, next_actor, _waiting_on, and needs_you."""

from __future__ import annotations

import unittest

from swarm_board.core.models import COORDINATOR_NAME, MemberSpec
from swarm_board.core.projection import detect_stall, read_snapshot
from tests.core.test_projection import _BoardCase


class TestStallReasonsProjection(_BoardCase):
    member_names = ("impl-1", "impl-2")

    def ask_and_stop(self, text: str, *, advance: bool = True) -> None:
        self.start("impl-1")
        self.post("impl-1", text)
        self.finish("impl-1")
        if advance:
            self.clock.advance(10 * 60)

    def assert_row(
        self, name: str, waiting_on: tuple[str, ...], reason: str | None, seq: int | None, actor: str | None
    ) -> None:
        row = self.overview()[name]
        self.assertEqual(row.waiting_on, waiting_on)
        self.assertEqual((row.reason, row.evidence_seq, row.next_actor), (reason, seq, actor))

    def assert_stall(
        self, stalled: bool, reason: str | None, seq: int | None, actor: str | None, needs_you: bool
    ) -> None:
        snap = read_snapshot(self.board.db, self.swarm.id)
        assert snap is not None
        s = detect_stall(snap, now=int(self.clock()))
        want = (stalled, reason, seq, actor, needs_you)
        self.assertEqual((s.stalled, s.reason, s.evidence_seq, s.next_actor, s.needs_you), want)

    def test_slow_active_confirmed_run_has_no_reason_or_stall(self) -> None:
        self.start("impl-1")
        self.clock.advance(15 * 60)
        self.post("impl-1", "making steady progress")
        self.clock.advance(15 * 60)
        self.assertEqual(self.overview()["impl-1"].status, "working")
        self.assert_row("impl-1", (), None, None, None)
        self.assert_stall(False, None, None, None, False)

    def test_ended_with_unread_reports_first_unread_mention_seq(self) -> None:
        self.start("impl-1")
        self.post(COORDINATOR_NAME, "@impl-1 kick off")
        self.mark_read("impl-1")
        self.post(COORDINATOR_NAME, "@impl-1 first unread")
        self.post(COORDINATOR_NAME, "@impl-1 second unread")
        self.finish("impl-1")
        self.clock.advance(10 * 60)
        self.assert_row("impl-1", (), "ended_with_unread", 2, COORDINATOR_NAME)
        self.assert_stall(True, "ended_with_unread", 2, COORDINATOR_NAME, True)

    def test_stopped_with_handoff_and_threshold_needs_you(self) -> None:
        self.start("impl-1")
        self.finish("impl-1")
        self.post(COORDINATOR_NAME, "@impl-1 handoff one")
        self.post(COORDINATOR_NAME, "@impl-1 handoff two")
        self.clock.advance(10 * 60 - 1)
        self.assert_stall(False, None, None, None, False)
        self.clock.advance(1)
        self.assert_row("impl-1", (), "stopped_with_handoff", 1, COORDINATOR_NAME)
        self.assert_stall(True, "stopped_with_handoff", 1, COORDINATOR_NAME, True)

    def test_unconfirmed_run_sets_reason_and_needs_you_false(self) -> None:
        self.start("impl-1")
        self.clock.advance(3 * 10 * 60)
        self.assert_row("impl-1", (), "run_unconfirmed", None, COORDINATOR_NAME)
        self.assert_stall(True, "run_unconfirmed", None, COORDINATOR_NAME, False)

    def test_killed_target_dropped_preserving_mention_order(self) -> None:
        extras = (MemberSpec(name="impl-3", role="worker"), MemberSpec(name="impl-4", role="worker"))
        self.board.enlist_members(self.swarm.id, extras)
        self.ask_and_stop("@impl-3 @impl-4 @impl-2 which schema?", advance=False)
        self.board.kill_member(self.swarm.id, "impl-3")
        self.clock.advance(10 * 60)
        self.assert_row("impl-1", ("impl-4", "impl-2"), "unanswered_question", 1, "impl-4")
        self.assert_stall(True, "unanswered_question", 1, "impl-4", False)

    def test_prefix_mention_drops_asker_keeping_live_target(self) -> None:
        self.ask_and_stop("@impl can someone review?")
        self.assert_row("impl-1", ("impl-2",), "unanswered_question", 1, "impl-2")
        self.assert_stall(True, "unanswered_question", 1, "impl-2", False)

    def test_prefix_mention_drops_asker_and_killed_target_to_lead(self) -> None:
        self.ask_and_stop("@impl can someone review?", advance=False)
        self.board.kill_member(self.swarm.id, "impl-2")
        self.clock.advance(10 * 60)
        self.assert_row("impl-1", (COORDINATOR_NAME,), "unanswered_question", 1, COORDINATOR_NAME)
        self.assert_stall(True, "unanswered_question", 1, COORDINATOR_NAME, True)

    def test_mixed_mention_with_all_waits_on_named_member(self) -> None:
        self.ask_and_stop("@impl-2 @all ready?")
        self.assert_row("impl-1", ("impl-2",), "unanswered_question", 1, "impl-2")
        self.assert_stall(True, "unanswered_question", 1, "impl-2", False)

    def test_mixed_mention_with_a_quoted_name_waits_on_named_member(self) -> None:
        self.ask_and_stop("@impl-2 `@ghost` ready?")
        self.assert_row("impl-1", ("impl-2",), "unanswered_question", 1, "impl-2")
        self.assert_stall(True, "unanswered_question", 1, "impl-2", False)

    def test_recovered_handoff_clears_reason_on_resume_and_clean_stop(self) -> None:
        self.start("impl-1")
        self.finish("impl-1")
        self.post(COORDINATOR_NAME, "@impl-1 please patch")
        self.assert_row("impl-1", (), "stopped_with_handoff", 1, COORDINATOR_NAME)
        self.clock.advance(10)
        self.start("impl-1")
        self.assert_row("impl-1", (), None, None, None)
        self.assert_stall(False, None, None, None, False)
        self.mark_read("impl-1")
        self.finish("impl-1")
        self.assert_row("impl-1", (), None, None, None)

    def test_needs_you_true_when_only_a_killed_member_has_an_open_run(self) -> None:
        self.start("impl-2")
        self.board.kill_member(self.swarm.id, "impl-2")
        self.clock.advance(10 * 60)
        self.assert_stall(True, "no_activity", None, COORDINATOR_NAME, True)

    def test_needs_you_false_when_member_is_next_actor_after_read(self) -> None:
        self.start("impl-2")
        self.finish("impl-2")
        self.ask_and_stop("@impl-2 which port?", advance=False)
        self.mark_read("impl-2")
        self.clock.advance(10 * 60)
        self.assert_stall(True, "unanswered_question", 1, "impl-2", False)

    def test_needs_you_false_for_unknown_and_true_for_no_activity(self) -> None:
        self.clock.advance(10 * 60)
        self.assert_stall(True, "no_activity", None, COORDINATOR_NAME, True)
        self.start("impl-1")
        self.finish("impl-1")
        self.clock.advance(10 * 60)
        self.assert_stall(True, "unknown", None, COORDINATOR_NAME, False)

    def test_stall_tier_precedence_overrides_roster_order(self) -> None:
        self.board.enlist_members(self.swarm.id, (MemberSpec(name="impl-3", role="worker"),))
        self.start("impl-3")
        self.ask_and_stop("clarify?", advance=False)
        self.start("impl-2")
        self.finish("impl-2")
        self.post(COORDINATOR_NAME, "@impl-2 handle")
        self.clock.advance(3 * 10 * 60)
        self.assert_stall(True, "run_unconfirmed", None, COORDINATOR_NAME, False)
        self.post("impl-3", "[done] finished")
        self.finish("impl-3")
        self.clock.advance(10 * 60)
        self.assert_stall(True, "stopped_with_handoff", 2, COORDINATOR_NAME, True)
        self.mark_read("impl-2")
        self.assert_stall(True, "unanswered_question", 1, COORDINATOR_NAME, True)


if __name__ == "__main__":
    unittest.main()
