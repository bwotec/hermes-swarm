"""Who judges in a lane: a manager starts the repair, and only the Lead settles a REJECT."""

from __future__ import annotations

import json
import unittest
from typing import Any
from unittest import mock

from swarm_board.api import handlers
from swarm_board.api.handlers import ApiContext, dispatch
from swarm_board.core.kept_reads import KeptReads
from swarm_board.core.models import MessageDraft
from tests.hermes.test_acting_coordinator import MINUTE, ActingHookCase

LEAD_NAME = "coordinator"


class VerdictStory(ActingHookCase):
    """`head` leads `coder`. The Desktop test of the lane verdicts plays it too."""

    def setUp(self) -> None:
        super().setUp()
        self.api = ApiContext(
            db_path=self.db_path, config_reader=lambda: self.ctx.config, clock=self.ctx.clock
        )

    def answer(self, path: str) -> dict[str, Any]:
        response = dispatch(self.api, "GET", path, {})
        self.assertEqual(response.status, 200, response.body)
        return dict(response.body)

    def read(self) -> dict[str, Any]:
        """What each reader says now. A poll with its kept reads answers like one that keeps nothing."""
        polled = {}
        for path in (f"/swarms/{self.sid}", "/swarms"):
            polled[path] = self.answer(path)
            with mock.patch.object(handlers, "_KEPT", KeptReads(limit=0)):
                self.assertEqual(json.dumps(polled[path]), json.dumps(self.answer(path)))
        detail = polled[f"/swarms/{self.sid}"]
        (listed,) = polled["/swarms"]["swarms"]
        return {
            "row": next(row for row in detail["overview"]["members"] if row["name"] == "coder"),
            "detail": detail,
            "listed": listed["needs_attention"],
            "status": self.row("coder"),
            "summary": self.summary(),
        }

    def say(self, author: str, text: str) -> int:
        self.ctx.clock.advance(5)
        if author == LEAD_NAME:
            draft = MessageDraft(author=author, text=text)
            return self.core().post_message(self.sid, draft).message.seq
        return int(self.call(author, "swarm_post", {"text": text})["seq"])

    def play(self) -> dict[str, dict[str, Any]]:
        self.start("head")
        self.start("coder", by="head")
        self.say("coder", "[done] built")
        self.stop("coder", by="head")
        # An ACCEPT of a Run from before the delivery would not count anyway, so the manager runs again.
        self.stop("head")
        self.ctx.clock.advance(5)
        self.start("head")
        self.say("head", "ACCEPT @coder")
        found = {"delivered": self.read()}
        self.rejected = self.say(LEAD_NAME, "REJECT @coder ac-1")
        found["rejected"] = self.read()
        self.say("head", "ACCEPT @coder")
        found["the manager accepts"] = self.read()
        self.stop("head")
        self.ctx.clock.advance(20 * MINUTE)
        found["the manager is over"] = self.read()
        self.start("head")
        self.say("head", "ACCEPT @coder")
        found["a later Run of the manager accepts"] = self.read()
        self.accepted = self.say(LEAD_NAME, "ACCEPT @coder")
        found["the Lead accepts"] = self.read()
        return found


class TestVerdictsInALane(VerdictStory):
    def test_only_the_lead_settles_a_reject_of_a_member_that_a_manager_leads(self) -> None:
        seen = {}
        for step, said in self.play().items():
            row, status, stall = said["row"], said["status"], said["detail"]["stall"]
            self.assertEqual(status["state"], row["state"], step)
            self.assertEqual(status.get("next_actor"), row["next_actor"], step)
            self.assertEqual(status.get("waiting_on", []), row["waiting_on"], step)
            seen[step] = (
                (row["state"], row["verdict"]["kind"], row["verdict"]["seq"]),
                (row["next_actor"], row["waiting_on"]),
                (stall["stalled"], stall["next_actor"], stall["evidence_seq"]),
                said["listed"],
                [part for part in ("Stall:", "Delivery rejected") if part in said["summary"]],
            )
        calm = (False, None, None)
        stalled = (True, LEAD_NAME, self.rejected)
        by_manager: tuple[Any, ...] = (("must_act", "rejected", self.rejected), ("head", []), calm, 0, [])
        self.assertEqual(
            seen,
            {
                "delivered": (("awaiting_verdict", "none", None), (None, [LEAD_NAME]), calm, 0, []),
                "rejected": by_manager,
                "the manager accepts": by_manager,
                "the manager is over": (
                    ("must_act", "rejected", self.rejected),
                    (LEAD_NAME, []),
                    stalled,
                    1,
                    ["Stall:", "Delivery rejected"],
                ),
                "a later Run of the manager accepts": by_manager,
                "the Lead accepts": (("accepted", "accepted", self.accepted), (None, []), calm, 0, []),
            },
        )


if __name__ == "__main__":
    unittest.main()
