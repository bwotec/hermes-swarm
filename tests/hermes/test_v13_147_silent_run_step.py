"""The run_unconfirmed next step waits or checks instead of reading a missing result."""

from __future__ import annotations

import unittest
from pathlib import Path

from swarm_board.core.projection import read_snapshot
from swarm_board.hermes.hooks import lead_summary
from tests.hermes.fake_ctx import pre_llm_call_payload
from tests.hermes.test_hooks import LEAD, HookTestCase

SKILL_PATH = Path(__file__).resolve().parents[2] / "skills" / "coordinator" / "SKILL.md"
STEP = (
    "@rev-1's Run is open but silent (unconfirmed); "
    'call delegate_task(action="list") once. Running or waiting_to_resume: wait. '
    "Hermes said that it can continue: check its work, then continue it. Not listed: unknown, "
    "an empty list closes nothing; check its work before you replace it"
)


class TestSilentRunStep(HookTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.sid = self.start_swarm()
        self.spawn("sa-1-rev", "child-rev", goal=f"[swarm:{self.sid} member:rev-1] Review.")
        self.ctx.clock.advance(30 * 60)

    def test_lead_summary_names_member_and_does_not_point_at_a_result(self) -> None:
        snapshot = read_snapshot(self.core().db, self.sid)
        assert snapshot is not None
        text = lead_summary(snapshot, now=int(self.ctx.clock()), stall_minutes=10) or ""
        self.assertLessEqual(len(text), 800)
        lines = text.splitlines()
        why = next(line for line in lines if line.startswith("- Why: "))
        self.assertEqual(why, f"- Why: run_unconfirmed; next: {STEP}.")
        self.assertIn("@rev-1", why)
        self.assertNotIn("read its delegate_task result", text)
        self.assertIn("waiting_to_resume: wait", why)
        self.assertIn("check its work", why)
        self.assertIn("before you replace it", why)

    def test_pre_llm_summary_shows_the_same_step_within_800_chars(self) -> None:
        (result,) = self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD))
        self.assertIsInstance(result, dict, result)
        text: str = result["context"]
        self.assertLessEqual(len(text), 800)
        self.assertIn(f"- Why: run_unconfirmed; next: {STEP}.", text.splitlines())

    def test_coordinator_skill_describes_the_same_silent_run_step(self) -> None:
        skill = SKILL_PATH.read_text(encoding="utf-8")
        bullet = next(line for line in skill.splitlines() if line.startswith("- ") and "**Stall**" in line)
        self.assertIn(
            'call `delegate_task(action="list")` once. Running or `waiting_to_resume`: wait. '
            "Resumable: check its work, then continue it. Not listed: unknown; check before you replace it.",
            bullet,
        )


if __name__ == "__main__":
    unittest.main()
