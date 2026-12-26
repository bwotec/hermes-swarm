"""While a producer is at work after its delivery, it acts on its checkers. All readers name the same one."""

from __future__ import annotations

import unittest
from typing import Any

from swarm_board.api.handlers import ApiContext, dispatch
from tests.hermes.fake_ctx import pre_llm_call_payload
from tests.hermes.test_division import DividedCase, checker, member
from tests.hermes.test_hooks import LEAD


class TestWhoActsOnAChecker(DividedCase):
    def setUp(self) -> None:
        super().setUp()
        self.begin(member("coder"), checker("rev-1"), member("docs"))
        self.start("coder")
        self.start("docs")
        self.post("coder", "[done] revision 1a")
        self.start("rev-1", by="coder")
        self.post("rev-1", "REJECT @coder tests")  # without a `[done]`: somebody has to act on it
        self.stop("rev-1", by="coder")

    def read_by_all(self) -> dict[str, Any]:
        """Who acts on the stopped checker, by each place that tells it."""
        warning = self.post("docs", "@rev-1 and at the pictures.")["warnings"][0]
        rows = {row["name"]: row for row in self.admin("status", detail="full")["roster"]}
        short = {row["name"]: row for row in self.admin("status")["roster"]}
        ctx = ApiContext(db_path=self.db_path, config_reader=lambda: self.ctx.config, clock=self.ctx.clock)
        body: Any = dispatch(ctx, "GET", f"/swarms/{self.sid}", {}).body
        pane = {row["name"]: row for row in body["overview"]["members"]}
        summary = "".join(
            answer["context"]
            for answer in self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD))
            if answer
        )
        return {
            "warning": "@coder resumes it" in warning,
            "row": rows["rev-1"]["next_actor"],
            "status": short["rev-1"]["next_actor"],
            "pane": pane["rev-1"].get("acting", "coordinator"),  # a row without it means the Lead
            "summary asks the Lead": "@rev-1" in summary,
        }

    def test_all_name_the_producer_and_later_the_lead(self) -> None:
        self.assertEqual(
            self.read_by_all(),
            {
                "warning": True,
                "row": "coder",
                "status": "coder",
                "pane": "coder",
                "summary asks the Lead": False,
            },
        )
        self.stop("coder")
        self.assertEqual(
            self.read_by_all(),
            {
                "warning": False,
                "row": "coordinator",
                "status": "coordinator",
                "pane": "coordinator",
                "summary asks the Lead": True,
            },
        )


if __name__ == "__main__":
    unittest.main()
