"""Server Plan thread-state rule and its shared fixture with the Desktop pane rule."""

from __future__ import annotations

import json
import unittest
from pathlib import Path
from typing import Any

from swarm_board.core.plan_state import thread_state

FIXTURE = Path(__file__).resolve().parents[1] / "plan_thread_state_fixture.json"
TASK_STATUSES = frozenset({"done", "review", "working", "needs_attention", "idle", "queued"})
THREAD_STATES = frozenset({"needs_attention", "moving", "done", "stopped", "queued"})


def _fixture() -> dict[str, Any]:
    data: dict[str, Any] = json.loads(FIXTURE.read_text(encoding="utf-8"))
    return data


class TestThreadStateParityFixture(unittest.TestCase):
    def test_fixture_covers_every_task_status_and_thread_state(self) -> None:
        cases = _fixture()["cases"]
        statuses = {status for case in cases for status in case["tasks"]}
        expected = {case["thread"] for case in cases}
        self.assertEqual(statuses, TASK_STATUSES)
        self.assertEqual(expected, THREAD_STATES)
        self.assertGreaterEqual(len(cases), 10)

    def test_server_thread_state_matches_the_shared_fixture(self) -> None:
        for case in _fixture()["cases"]:
            with self.subTest(case=case["name"]):
                self.assertEqual(thread_state(case["tasks"]), case["thread"])


if __name__ == "__main__":
    unittest.main()
