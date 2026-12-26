"""#153: running_count counts only confirmed active Runs, matching the Stall."""

from __future__ import annotations

import unittest
from typing import Any

from swarm_board.core.models import COORDINATOR_NAME

from .test_http_api import _ApiCase

STALL_SECONDS = 10 * 60
UNCONFIRMED_SECONDS = 15 * 60


class TestConfirmedRunningCount(_ApiCase):
    def summary(self, swarm_id: str) -> dict[str, Any]:
        return next(s for s in self.get_ok("/swarms")["swarms"] if s["id"] == swarm_id)

    def detail(self, swarm_id: str) -> dict[str, Any]:
        return self.get_ok(f"/swarms/{swarm_id}")

    def overview_row(self, swarm_id: str, name: str) -> dict[str, Any]:
        detail = self.detail(swarm_id)
        return next(row for row in detail["overview"]["members"] if row["name"] == name)

    def test_an_unconfirmed_member_gives_running_count_zero(self) -> None:
        swarm_id = self.seed_swarm()
        self.start(swarm_id, "impl-1")
        self.clock.advance(UNCONFIRMED_SECONDS - 1)
        before = self.summary(swarm_id)
        self.assertEqual((before["running_count"], before["stalled"], before["reason"]), (1, False, None))

        self.clock.advance(1)
        summary = self.summary(swarm_id)
        self.assertEqual(
            (summary["running_count"], summary["stalled"], summary["reason"], summary["needs_you"]),
            (0, True, "run_unconfirmed", False),
        )
        detail = self.detail(swarm_id)
        stall = detail["stall"]
        self.assertEqual(
            (stall["stalled"], stall["reason"], stall["next_actor"], stall["needs_you"]),
            (True, "run_unconfirmed", COORDINATOR_NAME, False),
        )
        self.assertEqual(
            {row["name"]: (row["status"], row["rule"]) for row in detail["overview"]["members"]},
            {
                COORDINATOR_NAME: ("working", "run_active"),
                "impl-1": ("needs_attention", "run_unconfirmed"),
                "impl-2": ("queued", "awaiting_start"),
            },
        )

    def test_a_done_post_on_an_open_run_stays_counted_in_both(self) -> None:
        swarm_id = self.seed_swarm()
        self.start(swarm_id, "impl-1")
        self.post(swarm_id, "impl-1", "[done] shipped")
        self.clock.advance(STALL_SECONDS)
        summary = self.summary(swarm_id)
        self.assertEqual((summary["running_count"], summary["stalled"]), (1, False))
        detail = self.detail(swarm_id)
        self.assertFalse(detail["stall"]["stalled"])
        self.assertEqual(
            (self.overview_row(swarm_id, "impl-1")["status"], self.overview_row(swarm_id, "impl-1")["rule"]),
            ("done", "latest_post_done"),
        )

    def test_a_needs_you_stall_has_running_count_zero_and_unchanged_api_rows(self) -> None:
        swarm_id = self.seed_swarm()
        self.clock.advance(STALL_SECONDS)
        summary = self.summary(swarm_id)
        self.assertEqual(
            (
                summary["running_count"],
                summary["stalled"],
                summary["reason"],
                summary["next_actor"],
                summary["needs_you"],
            ),
            (0, True, "no_activity", COORDINATOR_NAME, True),
        )
        detail = self.detail(swarm_id)
        self.assertEqual(
            {key: detail["stall"][key] for key in ("stalled", "reason", "next_actor", "needs_you")},
            {
                "stalled": True,
                "reason": "no_activity",
                "next_actor": COORDINATOR_NAME,
                "needs_you": True,
            },
        )
        lead = self.overview_row(swarm_id, COORDINATOR_NAME)
        self.assertEqual(
            (lead["status"], lead["rule"], lead["run_state"]),
            ("working", "run_active", "running"),
        )
        statuses = {row["status"] for row in detail["overview"]["members"]}
        self.assertIn("queued", statuses)
        self.assertNotIn("lead_waiting", statuses)
        self.assertNotIn("lead_ended", statuses)

    def test_the_list_token_reports_the_falling_running_count(self) -> None:
        swarm_id = self.seed_swarm()
        self.start(swarm_id, "impl-1")
        before = self.get_ok("/swarms")
        self.assertEqual(before["swarms"][0]["running_count"], 1)
        token = before["rev"]

        self.clock.advance(UNCONFIRMED_SECONDS)
        changed = self.get_ok("/swarms", rev=token)
        self.assertFalse(changed["unchanged"])
        self.assertNotEqual(changed["rev"], token)
        listed = next(s for s in changed["swarms"] if s["id"] == swarm_id)
        self.assertEqual(
            (listed["running_count"], listed["stalled"], listed["reason"]), (0, True, "run_unconfirmed")
        )


if __name__ == "__main__":
    unittest.main()
