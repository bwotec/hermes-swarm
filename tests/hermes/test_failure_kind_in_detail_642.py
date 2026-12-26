"""The kind of a failure, from the events of the host to the row of the Member in the detail answer."""

from __future__ import annotations

import json
from typing import Any

from swarm_board.api.handlers import ApiContext, dispatch
from tests.hermes.test_failure_reason_641 import PRIVATE, FailureCase
from tests.hermes.test_hooks import LEAD_CONV


class TestTheKindInTheDetail(FailureCase):
    def detail(self, **query: str) -> dict[str, Any]:
        ctx = ApiContext(db_path=self.db_path, clock=self.ctx.clock, config_reader=lambda: self.ctx.config)
        response = dispatch(ctx, "GET", f"/swarms/{self.sid}", query)
        self.assertEqual(response.status, 200, response.body)
        return dict(response.body)

    def kinds_in_detail(self, **query: str) -> dict[str, str]:
        rows = self.detail(**query)["overview"]["members"]
        return {row["name"]: row["failure_kind"] for row in rows if "failure_kind" in row}

    def say(self, text: str, i: int = 1) -> None:
        result = self.ctx.call_as_child(
            "swarm_post",
            {"text": text},
            session_id=f"child-{i}",
            conversation_id=LEAD_CONV,
            task_id=f"sa-{i}",
        )
        self.assertTrue(result["ok"], result)

    def test_each_failed_member_has_its_kind_and_no_other_row_has_one(self) -> None:
        self.start_team(4)
        self.end_failed("auth", 1)
        self.end_failed("rate_limit", 2)
        self.stop(3, "completed")
        self.assertEqual(self.kinds_in_detail(), {"dev-1": "auth", "dev-2": "limit"})

    def test_a_failure_without_a_reason_is_unknown(self) -> None:
        self.start_team()
        self.stop()
        self.assertEqual(self.kinds_in_detail(), {"dev-1": "unknown"})

    def test_the_time_limit_of_the_host_is_a_failure(self) -> None:
        self.start_team()
        self.stop(1, "timeout")
        self.assertEqual(self.kinds_in_detail(), {"dev-1": "timeout"})

    def test_an_unchanged_answer_has_it_too(self) -> None:
        self.start_team()
        self.end_failed("auth")
        full = self.detail()
        same = self.detail(rev=str(full["rev"]), since=str(full["head_seq"]))
        self.assertTrue(same["unchanged"])
        self.assertEqual(same["overview"], full["overview"])
        self.assertEqual(self.kinds_in_detail(rev=str(full["rev"])), {"dev-1": "auth"})

    def test_a_working_and_an_interrupted_member_have_none(self) -> None:
        self.start_team(2)
        self.api_error("auth", 1)
        self.stop(2, "interrupted")
        self.assertEqual(self.kinds_in_detail(), {})

    def test_a_checkpoint_keeps_the_kind_and_a_delivery_of_that_run_has_none(self) -> None:
        self.start_team(2)
        self.say("[checkpoint] Half is ready.", 1)
        self.say("[done] All is ready.", 2)
        self.end_failed("auth", 1)
        self.end_failed("auth", 2)
        self.assertEqual(self.kinds_in_detail(), {"dev-1": "auth"})

    def test_a_run_that_fails_after_the_delivery_of_an_earlier_one_has_its_kind(self) -> None:
        self.start_team()
        self.say("[done] All is ready.")
        self.stop(1, "completed")
        self.ctx.clock.advance(60)
        self.run_member()
        self.assertEqual(self.kinds_in_detail(), {})
        self.end_failed("auth")
        self.assertEqual(self.kinds_in_detail(), {"dev-1": "auth"})

    def test_it_ends_with_a_new_run_a_retirement_and_the_close(self) -> None:
        self.start_team(3)
        for i in (1, 2, 3):
            self.end_failed("auth", i)
        self.assertEqual(list(self.kinds_in_detail()), ["dev-1", "dev-2", "dev-3"])
        self.run_member(1)
        self.admin("kill", member="dev-2")
        self.assertEqual(list(self.kinds_in_detail()), ["dev-3"])
        self.admin("close")
        self.assertEqual(self.kinds_in_detail(), {})

    def test_only_the_word_leaves_the_store_and_the_other_fields_stay(self) -> None:
        self.start_team()
        self.end_failed("rate_limit", resets_at=self.ctx.clock() + 3600)
        (row,) = (row for row in self.detail()["overview"]["members"] if row["name"] == "dev-1")
        self.assertNotIn(PRIVATE, json.dumps(row))
        self.assertEqual(
            {key: value for key, value in row.items() if "fail" in key or "reset" in key},
            {"failure_kind": "limit"},
        )
        self.assertEqual(
            (row["status"], row["rule"], row["state"], row["state_reason"]),
            ("idle", "run_ended", "must_act", "stopped_without_done"),
        )
