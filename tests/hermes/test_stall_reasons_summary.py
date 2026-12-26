"""Tests for Stall reason/next-step lines and handoff seqs in Lead pre_llm_call summaries."""

from __future__ import annotations

import unittest

from tests.hermes.fake_ctx import pre_llm_call_payload, subagent_stop_payload
from tests.hermes.test_hooks import LEAD, LEAD_CONV, HookTestCase


class TestStallReasonsSummary(HookTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.sid = self.start_swarm()

    def start_member(self, member: str, task: str, session: str) -> None:
        self.spawn(task, session, goal=f"[swarm:{self.sid} member:{member}] Do the work.")

    def stop(self, session: str = "child-impl") -> None:
        self.ctx.fire(
            "subagent_stop", **subagent_stop_payload(parent_session_id=LEAD, child_session_id=session)
        )

    def lead_post(self, text: str) -> int:
        posted = self.ctx.call_as_lead(
            "swarm_post", {"text": text}, session_id=LEAD, conversation_id=LEAD_CONV
        )
        self.assertTrue(posted["ok"], posted)
        return int(posted["seq"])

    def pre_llm_context(self) -> str:
        (result,) = self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD))
        self.assertIsInstance(result, dict, result)
        text: str = result["context"]
        self.assertLessEqual(len(text), 800)
        return text

    def lead_cursor(self) -> int:
        cursor = self.core().get_cursor(self.sid, "coordinator")
        assert cursor is not None
        return cursor.last_read_seq

    def assert_why(self, text: str, expected: str) -> list[str]:
        lines = text.splitlines()
        stall_idx = next(i for i, line in enumerate(lines) if line.startswith("- Stall: "))
        self.assertLess(stall_idx + 1, len(lines), f"Missing - Why: line after Stall in:\n{text}")
        self.assertEqual(lines[stall_idx + 1], expected)
        return lines

    def test_unanswered_question_for_coordinator_is_stable_and_read_only(self) -> None:
        self.start_member("impl-1", "sa-0-impl", "child-impl")
        seq = int(self.post("@coordinator which target branch?", "sa-0-impl", "child-impl")["seq"])
        self.stop()
        self.ctx.clock.advance(10 * 60)
        first = self.pre_llm_context()
        after_first = self.dump()
        self.assertEqual(sum("lead_turn" in line for line in after_first), 1, "one Lead turn recorded")
        second = self.pre_llm_context()
        self.assertEqual(second, first)
        self.assertEqual(self.dump(), after_first)
        self.assertEqual(self.lead_cursor(), 0)
        self.assert_why(first, f"- Why: unanswered_question #{seq}; next: answer it on the Board.")

    def test_unanswered_question_for_member_names_next_actor(self) -> None:
        self.start_member("impl-1", "sa-0-impl", "child-impl")
        seq = int(self.post("@rev-1 ready to review?", "sa-0-impl", "child-impl")["seq"])
        self.stop()
        self.ctx.clock.advance(10 * 60)
        text = self.pre_llm_context()
        self.assert_why(
            text,
            f"- Why: unanswered_question #{seq}; next: dispatch or resume @rev-1 first so it can answer.",
        )

    def test_ended_with_unread_includes_why_and_resume_handoff_seq(self) -> None:
        self.start_member("impl-1", "sa-0-impl", "child-impl")
        self.post("started work", "sa-0-impl", "child-impl")
        seq = self.lead_post("@impl-1 handle empty input")
        self.lead_post("@impl-1 also check nulls")
        self.stop()
        self.ctx.clock.advance(10 * 60)
        lines = self.assert_why(
            self.pre_llm_context(),
            f"- Why: ended_with_unread #{seq}; next: resume @impl-1 with the continue call below.",
        )
        self.assertIn(
            f"- Stopped with unread mentions; resume with @impl-1 #{seq}: "
            'delegate_task(action="continue", subagent_id="sa-0-impl", message="<next instruction>")',
            lines,
        )

    def test_stopped_with_handoff_includes_why_and_resume_handoff_seq(self) -> None:
        self.start_member("impl-1", "sa-0-impl", "child-impl")
        self.stop()
        self.lead_post("general note")
        seq = self.lead_post("@impl-1 fix lint")
        self.ctx.clock.advance(10 * 60)
        lines = self.assert_why(
            self.pre_llm_context(),
            f"- Why: stopped_with_handoff #{seq}; next: resume @impl-1 with the continue call below.",
        )
        self.assertIn(
            f"- Stopped with unread mentions; resume with @impl-1 #{seq}: "
            'delegate_task(action="continue", subagent_id="sa-0-impl", message="<next instruction>")',
            lines,
        )

    def test_run_unconfirmed_names_worker_without_resume_advice(self) -> None:
        self.start_member("rev-1", "sa-1-rev", "child-rev")
        self.ctx.clock.advance(3 * 10 * 60)
        text = self.pre_llm_context()
        lines = self.assert_why(
            text,
            "- Why: run_unconfirmed; next: @rev-1's Run is open but silent (unconfirmed); "
            'call delegate_task(action="list") once. Running or waiting_to_resume: wait. '
            "Hermes said that it can continue: check its work, then continue it. Not listed: unknown, "
            "an empty list closes nothing; check its work before you replace it.",
        )
        self.assertIn(
            "- Stall: unfinished work, no Member confirmed running, no Board post or Run end for 30 min.",
            lines,
        )
        self.assertNotIn("resume with", text)
        self.assertNotIn('action="continue"', text)

    def test_no_activity_and_unknown_reasons(self) -> None:
        self.ctx.clock.advance(10 * 60)
        self.assert_why(self.pre_llm_context(), "- Why: no_activity; next: dispatch the queued Wave.")
        self.start_member("impl-1", "sa-0-impl", "child-impl")
        self.stop()
        self.ctx.clock.advance(10 * 60)
        self.assert_why(
            self.pre_llm_context(),
            "- Why: unknown; next: cause not proven; read the Board and each Member's delegate_task result.",
        )

    def test_forty_stopped_members_with_stall_stays_within_800_chars(self) -> None:
        self.ctx.set_setting("max_live_members", 60)
        names = [f"member-with-a-long-nm{i:02d}" for i in range(40)]
        enlisted = self.ctx.call_as_lead(
            "swarm_admin",
            {"action": "enlist", "members": [{"name": n, "role": "scout"} for n in names]},
            session_id=LEAD,
            conversation_id=LEAD_CONV,
        )
        self.assertTrue(enlisted["ok"], enlisted)
        for i, name in enumerate(names):
            self.start_member(name, f"sa-{i}-x", f"s-{i}")
            self.stop(f"s-{i}")
        seq = self.lead_post("@all regroup")
        self.ctx.clock.advance(3600)
        text = self.pre_llm_context()
        after_first = self.dump()
        self.assertEqual(sum("lead_turn" in line for line in after_first), 1, "one Lead turn recorded")
        self.assertLessEqual(len(text), 800)
        self.assertEqual(self.pre_llm_context(), text)
        self.assertEqual(self.dump(), after_first)
        self.assertEqual(self.lead_cursor(), 0)
        self.assert_why(
            text,
            f"- Why: stopped_with_handoff #{seq}; next: "
            "resume @member-with-a-long-nm00 with the continue call below.",
        )
        self.assertIn("more)", text)


if __name__ == "__main__":
    unittest.main()
