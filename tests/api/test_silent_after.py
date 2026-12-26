"""The engine sends how long a silent Member may be silent, so that no reader works the rule out again."""

from __future__ import annotations

import unittest
from typing import Any

from .test_http_api import _ApiCase


class TestSilentAfter(_ApiCase):
    def rows(self, swarm_id: str) -> dict[str, dict[str, Any]]:
        detail = self.get_ok(f"/swarms/{swarm_id}")
        return {row["name"]: row for row in detail["overview"]["members"]}

    def test_only_the_row_of_a_silent_member_has_the_time_of_its_mark(self) -> None:
        for minutes, seconds in ((5, 900), (10, 900), (30, 2700)):
            with self.subTest(stall_minutes=minutes):
                self.config = {
                    "plugins": {"entries": {"swarm-board": {"settings": {"stall_minutes": minutes}}}}
                }
                swarm_id = self.seed_swarm(f"lead-{minutes}")
                self.start(swarm_id, "impl-1")
                self.clock.advance(seconds - 1)
                self.assertNotIn("silent_after_seconds", self.rows(swarm_id)["impl-1"])
                self.clock.advance(1)
                rows = self.rows(swarm_id)
                self.assertEqual(rows["impl-1"]["silent_after_seconds"], seconds)
                named = [name for name, row in rows.items() if "silent_after_seconds" in row]
                self.assertEqual(named, ["impl-1"])


if __name__ == "__main__":
    unittest.main()
