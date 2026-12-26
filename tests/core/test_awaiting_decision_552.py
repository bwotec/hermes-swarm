"""The awaiting_decision Stall reason: what an open Decision explains, and what it never hides."""

from __future__ import annotations

import unittest

from swarm_board.core.board import MemberDispatch
from swarm_board.core.decisions import AnswerItem
from swarm_board.core.models import COORDINATOR_NAME
from swarm_board.core.projection import detect_stall, read_snapshot
from tests.core.test_projection import _BoardCase

STALL_SECONDS = 10 * 60


class TestAwaitingDecision(_BoardCase):
    member_names = ("impl-1", "impl-2")

    def ask(self) -> None:
        self.board.ask_decision(
            self.swarm.id,
            {
                "title": "Which store?",
                "summary": "The cache needs a home.",
                "options": [
                    {"key": "A", "label": "Files", "consequence": "Simple."},
                    {"key": "B", "label": "SQLite", "consequence": "One more table."},
                ],
                "recommendation": {"option": "B", "why": "It is already open."},
            },
        )

    def run_and_stop(self, name: str, text: str | None = None) -> None:
        self.start(name)
        if text is not None:
            self.post(name, text)
        self.finish(name)

    def stall(self, *, idle: int = STALL_SECONDS) -> tuple[str | None, int | None, str | None, bool]:
        self.clock.advance(idle)
        snapshot = read_snapshot(self.board.db, self.swarm.id)
        assert snapshot is not None
        info = detect_stall(snapshot, now=int(self.clock()))
        self.assertTrue(info.stalled)
        return info.reason, info.evidence_seq, info.next_actor, info.needs_you

    def test_it_replaces_no_activity(self) -> None:
        self.assertEqual(self.stall(), ("no_activity", None, COORDINATOR_NAME, True))
        self.ask()
        self.assertEqual(self.stall(), ("awaiting_decision", None, "operator", False))

    def test_it_replaces_unknown(self) -> None:
        self.run_and_stop("impl-1", "partial result")
        self.assertEqual(self.stall(), ("unknown", None, COORDINATOR_NAME, False))
        self.ask()
        self.assertEqual(self.stall(), ("awaiting_decision", None, "operator", False))

    def test_an_answer_or_a_withdrawal_gives_the_turn_back_to_the_lead(self) -> None:
        self.ask()
        self.board.answer_decisions(self.swarm.id, "send-1", (AnswerItem(1, 1, "B"),))
        self.assertEqual(self.stall(), ("no_activity", None, COORDINATOR_NAME, True))
        self.ask()
        self.board.withdraw_decision(self.swarm.id, 2, "settled")
        self.assertEqual(self.stall(), ("no_activity", None, COORDINATOR_NAME, True))

    def test_a_more_specific_cause_keeps_its_result(self) -> None:
        self.ask()
        self.run_and_stop("impl-1", "which port?")
        self.assertEqual(self.stall(), ("unanswered_question", 2, COORDINATOR_NAME, True))
        self.post(COORDINATOR_NAME, "@impl-1 use 8080")
        self.assertEqual(self.stall(), ("stopped_with_handoff", 3, COORDINATOR_NAME, True))
        self.start("impl-2")
        self.assertEqual(
            self.stall(idle=3 * STALL_SECONDS), ("run_unconfirmed", None, COORDINATOR_NAME, False)
        )

    def test_a_lost_dispatch_and_a_mention_unread_at_the_end_keep_their_result(self) -> None:
        self.ask()
        self.board.record_member_dispatches(self.swarm.id, (MemberDispatch("impl-1", None),))
        self.assertEqual(self.stall(), ("not_dispatched", None, COORDINATOR_NAME, True))
        self.start("impl-2")
        self.post(COORDINATOR_NAME, "@impl-2 also check nulls")
        self.finish("impl-2")
        self.assertEqual(self.stall(), ("ended_with_unread", 2, COORDINATOR_NAME, True))

    def test_a_running_member_or_a_recent_ask_is_no_stall(self) -> None:
        self.ask()
        snapshot = read_snapshot(self.board.db, self.swarm.id)
        assert snapshot is not None
        self.assertFalse(detect_stall(snapshot, now=int(self.clock()) + STALL_SECONDS - 1).stalled)
        self.start("impl-1")
        self.post("impl-1", "working")
        self.clock.advance(STALL_SECONDS)
        running = read_snapshot(self.board.db, self.swarm.id)
        assert running is not None
        self.assertFalse(detect_stall(running, now=int(self.clock())).stalled)


if __name__ == "__main__":
    unittest.main()
