"""Lead summary heading follows Stall needs_you and Lead-directed actions."""

from __future__ import annotations

import unittest
from pathlib import Path

from swarm_board.core import MemberDispatch
from tests.hermes.fake_ctx import pre_llm_call_payload, subagent_stop_payload
from tests.hermes.test_hooks import LEAD, LEAD_CONV, HookTestCase

SKILL_PATH = Path(__file__).resolve().parents[2] / "skills" / "coordinator" / "SKILL.md"


class TestLeadSummaryHeading(HookTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.sid = self.start_swarm()

    def heading(self) -> str:
        (result,) = self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD))
        self.assertIsInstance(result, dict, result)
        text: str = result["context"]
        self.assertLessEqual(len(text), 800)
        return text.splitlines()[0]

    def start_member(self, member: str, task: str, session: str) -> None:
        self.spawn(task, session, goal=f"[swarm:{self.sid} member:{member}] Do the work.")

    def stop(self, session: str) -> None:
        self.ctx.fire(
            "subagent_stop", **subagent_stop_payload(parent_session_id=LEAD, child_session_id=session)
        )

    def lead_post(self, text: str) -> int:
        posted = self.ctx.call_as_lead(
            "swarm_post", {"text": text}, session_id=LEAD, conversation_id=LEAD_CONV
        )
        self.assertTrue(posted["ok"], posted)
        return int(posted["seq"])

    def test_silent_open_run_stall_uses_needs_attention_heading(self) -> None:
        self.start_member("rev-1", "sa-1-rev", "child-rev")
        self.ctx.clock.advance(30 * 60)
        first = self.heading()
        self.assertEqual(first, f"[swarm-board] Swarm {self.sid} needs attention:")
        self.assertNotIn("needs you", first.lower())

    def test_member_owned_question_stall_uses_needs_attention_heading(self) -> None:
        self.start_member("impl-1", "sa-0-impl", "child-impl")
        self.post("@rev-1 ready to review?", "sa-0-impl", "child-impl")
        self.stop("child-impl")
        self.ctx.clock.advance(10 * 60)
        first = self.heading()
        self.assertEqual(first, f"[swarm-board] Swarm {self.sid} needs attention:")
        self.assertNotIn("needs you", first.lower())

    def test_lead_owned_stall_uses_needs_you_heading(self) -> None:
        self.ctx.clock.advance(10 * 60)
        self.assertEqual(self.heading(), f"[swarm-board] Swarm {self.sid} needs you:")

    def test_coordinator_question_stall_uses_needs_you_heading(self) -> None:
        self.start_member("impl-1", "sa-0-impl", "child-impl")
        self.post("@coordinator which branch?", "sa-0-impl", "child-impl")
        self.stop("child-impl")
        self.ctx.clock.advance(10 * 60)
        self.assertEqual(self.heading(), f"[swarm-board] Swarm {self.sid} needs you:")

    def test_unread_coordinator_mention_uses_needs_you_heading(self) -> None:
        self.start_member("impl-1", "sa-0-impl", "child-impl")
        self.post("@coordinator ping", "sa-0-impl", "child-impl")
        self.assertEqual(self.heading(), f"[swarm-board] Swarm {self.sid} needs you:")

    def test_not_dispatched_uses_needs_you_heading(self) -> None:
        self.core().record_member_dispatches(self.sid, (MemberDispatch("impl-1", None),))
        self.assertEqual(self.heading(), f"[swarm-board] Swarm {self.sid} needs you:")

    def test_stopped_member_resume_uses_needs_you_heading(self) -> None:
        self.start_member("impl-1", "sa-0-impl", "child-impl")
        self.lead_post("@impl-1 fix lint")
        self.stop("child-impl")
        self.assertEqual(self.heading(), f"[swarm-board] Swarm {self.sid} needs you:")

    def test_coordinator_skill_names_both_summary_headings(self) -> None:
        text = SKILL_PATH.read_text(encoding="utf-8")
        bullet = next(line for line in text.splitlines() if line.startswith("- ") and "**Stall**" in line)
        self.assertIn("`needs you`", bullet)
        self.assertIn("`needs attention`", bullet)


if __name__ == "__main__":
    unittest.main()
