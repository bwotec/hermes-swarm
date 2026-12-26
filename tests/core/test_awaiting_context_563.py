"""Who moves on a Decision that waits for the Lead's context: the count of open Decisions and the Stall."""

from __future__ import annotations

import unittest

from swarm_board.core.decisions import MAX_OPEN_DECISIONS, AnswerItem, ContextItem
from swarm_board.core.models import COORDINATOR_NAME, ConflictError
from swarm_board.core.projection import detect_stall, read_snapshot

from .test_decisions_551 import fields
from .test_projection import _BoardCase

STALL_SECONDS = 10 * 60
OPERATOR = ("awaiting_decision", "operator", False)
LEAD = ("no_activity", COORDINATOR_NAME, True)


class TestAwaitingContext(_BoardCase):
    member_names = ("impl-1",)

    def ask(self) -> None:
        self.board.ask_decision(self.swarm.id, fields())

    def request(self, n: int, rev: int = 1) -> None:
        sent = self.board.request_context(self.swarm.id, f"req-{n}-{rev}", ContextItem(n, rev, ("today",)))
        self.assertEqual(sent.outcomes[0].result, "requested")

    def state(self) -> tuple[int, tuple[str | None, str | None, bool]]:
        self.clock.advance(STALL_SECONDS)
        snapshot = read_snapshot(self.board.db, self.swarm.id)
        assert snapshot is not None
        info = detect_stall(snapshot, now=int(self.clock()))
        return snapshot.open_decisions, (info.reason, info.next_actor, info.needs_you)

    def test_it_is_the_leads_turn_until_the_revision(self) -> None:
        self.ask()
        self.assertEqual(self.state(), (1, OPERATOR))
        self.request(1)
        self.assertEqual(self.state(), (0, LEAD))
        self.board.revise_decision(self.swarm.id, 1, {"summary": "Clearer."})
        self.assertEqual(self.state(), (1, OPERATOR))
        self.request(1, rev=2)
        self.assertEqual(self.state(), (0, LEAD))
        self.board.answer_decisions(self.swarm.id, "send-1", (AnswerItem(1, 2, "A"),))
        self.assertEqual(self.state(), (0, LEAD))

    def test_another_decision_still_waits_for_the_operator(self) -> None:
        self.ask()
        self.ask()
        self.request(1)
        self.assertEqual(self.state(), (1, OPERATOR))

    def test_it_still_takes_one_of_the_open_places(self) -> None:
        for _ in range(MAX_OPEN_DECISIONS):
            self.ask()
        self.request(1)
        with self.assertRaises(ConflictError):
            self.ask()


if __name__ == "__main__":
    unittest.main()
