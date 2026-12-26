"""A stopped producer's unread REJECT names the verdict in its state; the Stall rule stays."""

import unittest
from typing import Any

from swarm_board.core.models import COORDINATOR_NAME as LEAD
from swarm_board.core.models import MemberSpec, SwarmSpec
from tests.api.test_http_api import _ApiCase


class UnreadRejectStateTests(_ApiCase):
    def setUp(self) -> None:
        super().setUp()
        self.sid = (
            self.board()
            .create_swarm(
                SwarmSpec(
                    "Review",
                    "lead",
                    "conv",
                    members=(MemberSpec("p", brief="Build it with @v"), MemberSpec("v", "verifier")),
                )
            )
            .id
        )

    def detail(self) -> dict[str, Any]:
        return self.get_ok(f"/swarms/{self.sid}", tail="0")

    def row(self, name: str = "p") -> dict[str, Any]:
        return next(row for row in self.detail()["overview"]["members"] if row["name"] == name)

    def test_unread_reject_names_the_verdict_and_keeps_the_stall_rule(self) -> None:
        self.start(self.sid, "p")
        self.post(self.sid, "p", "[done] built")
        self.board().finish_member_run("cs-p")
        self.post(self.sid, "v", "[done]\nREJECT @p tests")
        reject_seq = self.detail()["head_seq"]
        row = self.row()
        self.assertEqual(
            (row["rule"], row["status"], row["state"], row["state_reason"]),
            ("ended_with_unread", "needs_attention", "must_act", "rejected"),
        )
        self.assertEqual(row["verdict"]["kind"], "rejected")
        self.assertEqual(row["verdict"]["seq"], reject_seq)
        self.assertEqual(
            (row["reason"], row["evidence_seq"], row["next_actor"]), ("ended_with_unread", reject_seq, LEAD)
        )
        stall = self.detail()["stall"]
        self.clock.advance(stall["threshold_seconds"] + 1)
        stall = self.detail()["stall"]
        self.assertEqual((stall["reason"], stall["evidence_seq"]), ("ended_with_unread", reject_seq))

    def test_unread_handoff_without_reject_keeps_no_reason(self) -> None:
        self.start(self.sid, "p")
        self.post(self.sid, LEAD, "@p please review the notes")
        self.board().finish_member_run("cs-p")
        row = self.row()
        self.assertEqual(
            (row["rule"], row["state"], row["state_reason"]), ("ended_with_unread", "must_act", None)
        )


if __name__ == "__main__":
    unittest.main()
