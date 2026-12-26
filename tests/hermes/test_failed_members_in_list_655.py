"""How many Members failed, from the events of the host to the summary of the Swarm in the list."""

from __future__ import annotations

from typing import Any
from unittest.mock import patch

from swarm_board.api import handlers
from swarm_board.api.handlers import ApiContext, dispatch
from tests.hermes.test_failure_reason_641 import FailureCase
from tests.hermes.test_hooks import LEAD_CONV


class TestTheFailuresInTheList(FailureCase):
    def listed(self, **query: str) -> dict[str, Any]:
        ctx = ApiContext(db_path=self.db_path, clock=self.ctx.clock, config_reader=lambda: self.ctx.config)
        response = dispatch(ctx, "GET", "/swarms", query)
        self.assertEqual(response.status, 200, response.body)
        return dict(response.body)

    def failed(self) -> int:
        (summary,) = self.listed()["swarms"]
        count = summary["failed_members"]
        self.assertIsInstance(count, int)
        return int(count)

    def test_it_counts_each_member_that_failed(self) -> None:
        self.start_team(4)
        self.assertEqual(self.failed(), 0)
        self.end_failed("auth", 1)
        self.stop(2, "timeout")
        self.stop(3, "completed")
        self.stop(4, "interrupted")
        self.assertEqual(self.failed(), 2)

    def test_a_delivery_of_that_run_stands(self) -> None:
        self.start_team()
        said = self.ctx.call_as_child(
            "swarm_post",
            {"text": "[done] All is ready."},
            session_id="child-1",
            conversation_id=LEAD_CONV,
            task_id="sa-1",
        )
        self.assertTrue(said["ok"], said)
        self.end_failed("auth")
        self.assertEqual(self.failed(), 0)

    def test_it_stays_while_time_passes_and_ends_with_a_new_run_a_retirement_and_the_close(self) -> None:
        self.start_team(3)
        for i in (1, 2, 3):
            self.end_failed("auth", i)
        self.ctx.clock.advance(7 * 86_400)
        self.assertEqual(self.failed(), 3)
        self.run_member(1)
        self.assertEqual(self.failed(), 2)
        self.admin("kill", member="dev-2")
        self.assertEqual(self.failed(), 1)
        self.admin("close")
        self.assertEqual(self.failed(), 0)

    def test_a_pane_that_read_the_list_before_gets_the_failure(self) -> None:
        self.start_team()
        before = self.listed()["rev"]
        self.end_failed("auth")
        after = self.listed(rev=before)
        self.assertFalse(after["unchanged"])
        self.assertTrue(self.listed(rev=after["rev"])["unchanged"])

    def test_an_engine_that_did_not_count_failures_had_another_token(self) -> None:
        self.start_team()
        self.end_failed("auth")
        with_count = self.listed()["rev"]
        with patch.object(handlers, "undelivered_failures", return_value={}):
            self.assertNotEqual(self.listed()["rev"], with_count)
