"""Tests for refined Stall next-step sentences and resume ordering in lead_summary."""

from __future__ import annotations

import sqlite3
import unittest
from contextlib import closing

from tests.hermes.fake_ctx import pre_llm_call_payload, subagent_stop_payload
from tests.hermes.test_hooks import LEAD, LEAD_CONV, HookTestCase


class TestSummarySteps(HookTestCase):
    def start_named(self, *names: str) -> str:
        if len(names) > 8:
            self.ctx.set_setting("max_live_members", len(names))
        members = [{"name": n, "role": "scout"} for n in names]
        res = self.ctx.call_as_lead(
            "swarm_admin",
            {"action": "start", "title": "Steps", "members": members},
            session_id=LEAD,
            conversation_id=LEAD_CONV,
        )
        self.assertTrue(res["ok"], res)
        return str(res["swarm_id"])

    def start_member(self, sid: str, member: str, task: str, session: str) -> None:
        self.spawn(task, session, goal=f"[swarm:{sid} member:{member}] Do the slice.")

    def stop(self, session: str) -> None:
        self.ctx.fire(
            "subagent_stop", **subagent_stop_payload(parent_session_id=LEAD, child_session_id=session)
        )

    def lead_post(self, text: str) -> int:
        res = self.ctx.call_as_lead("swarm_post", {"text": text}, session_id=LEAD, conversation_id=LEAD_CONV)
        self.assertTrue(res["ok"], res)
        return int(res["seq"])

    def stable_context(self, sid: str) -> str:
        before = self.dump()
        cursor_before = self.core().get_cursor(sid, "coordinator")
        assert cursor_before is not None
        (first_res,) = self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD))
        self.assertIsInstance(first_res, dict, first_res)
        first: str = first_res["context"]
        self.assertLessEqual(len(first), 800)
        (second_res,) = self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD))
        self.assertEqual(second_res, first_res)
        self.assertEqual(self.dump(), before)
        cursor_after = self.core().get_cursor(sid, "coordinator")
        assert cursor_after is not None
        self.assertEqual(cursor_after.last_read_seq, cursor_before.last_read_seq)
        return first

    def assert_why(self, text: str, expected: str) -> list[str]:
        lines = text.splitlines()
        stall_idx = next(i for i, line in enumerate(lines) if line.startswith("- Stall: "))
        self.assertEqual(lines[stall_idx + 1], expected)
        return lines

    def _assert_late_cause(self, *, ended_with_unread: bool) -> None:
        names = [f"worker-long-name-{i:02d}" for i in range(9)]
        cause = names[-1]
        sid = self.start_named(*names)
        for i, name in enumerate(names[:-1]):
            self.start_member(sid, name, f"sa-{i:02d}-abcdef", f"cs-{i:02d}")
            self.post("[checkpoint] ready", f"sa-{i:02d}-abcdef", f"cs-{i:02d}")
            self.stop(f"cs-{i:02d}")
        self.start_member(sid, cause, "sa-08-abcdef", "cs-08")
        if ended_with_unread:
            seq = self.lead_post(f"@{cause} finish edge case")
            self.stop("cs-08")
            self.lead_post(" ".join(f"@{n}" for n in names[:-1]) + " noted")
            reason = "ended_with_unread"
        else:
            self.stop("cs-08")
            self.lead_post(" ".join(f"@{n}" for n in names[:-1]) + " noted")
            seq = self.lead_post(f"@{cause} fix lint")
            reason = "stopped_with_handoff"
        self.ctx.clock.advance(10 * 60)
        lines = self.assert_why(
            self.stable_context(sid),
            f"- Why: {reason} #{seq}; next: resume @{cause} with the continue call below.",
        )
        resume_line = next(line for line in lines if line.startswith("- Stopped with unread"))
        self.assertTrue(
            resume_line.startswith(
                f"- Stopped with unread mentions; resume with @{cause} #{seq}: "
                'delegate_task(action="continue", subagent_id="sa-08-abcdef")'
            ),
            resume_line,
        )
        self.assertIn("more)", resume_line)

    def test_late_ended_with_unread_placed_first_in_resume(self) -> None:
        self._assert_late_cause(ended_with_unread=True)

    def test_late_stopped_with_handoff_placed_first_in_resume(self) -> None:
        self._assert_late_cause(ended_with_unread=False)

    def test_shared_all_handoff_places_late_cause_first_in_resume(self) -> None:
        names = [f"worker-long-name-{i:02d}" for i in range(10)]
        sid = self.start_named(*names)
        for i, name in enumerate(names):
            self.start_member(sid, name, f"sa-{i:02d}-abcdef", f"cs-{i:02d}")
            if i < 8:
                self.post("[checkpoint] done", f"sa-{i:02d}-abcdef", f"cs-{i:02d}")
            self.stop(f"cs-{i:02d}")
        seq = self.lead_post("@all rebase on main")
        self.ctx.clock.advance(10 * 60)
        cause = names[8]
        lines = self.assert_why(
            self.stable_context(sid),
            f"- Why: stopped_with_handoff #{seq}; next: resume @{cause} with the continue call below.",
        )
        resume_line = next(line for line in lines if line.startswith("- Stopped with unread"))
        self.assertTrue(
            resume_line.startswith(
                f"- Stopped with unread mentions; resume with @{cause} #{seq}: "
                'delegate_task(action="continue", subagent_id="sa-08-abcdef")'
            ),
            resume_line,
        )
        self.assertIn("more)", resume_line)

    def test_unanswered_question_step_for_queued_stopped_and_open_run_targets(self) -> None:
        sid = self.start_named("impl-1", "rev-1")
        self.start_member(sid, "impl-1", "sa-0-impl", "cs-impl")
        seq = int(self.post("@rev-1 ready to review?", "sa-0-impl", "cs-impl")["seq"])
        self.stop("cs-impl")
        self.ctx.clock.advance(10 * 60)
        self.assert_why(
            self.stable_context(sid),
            f"- Why: unanswered_question #{seq}; next: dispatch or resume @rev-1 first so it can answer.",
        )

        self.start_member(sid, "rev-1", "sa-1-rev", "cs-rev")
        self.ctx.call_as_child(
            "swarm_read", {}, session_id="cs-rev", conversation_id=LEAD_CONV, task_id="sa-1-rev"
        )
        self.stop("cs-rev")
        self.ctx.clock.advance(10 * 60)
        self.assert_why(
            self.stable_context(sid),
            f"- Why: unanswered_question #{seq}; next: dispatch or resume @rev-1 first so it can answer.",
        )

        self.start_member(sid, "rev-1", "sa-1-rev", "cs-rev-2")
        with closing(sqlite3.connect(self.db_path)) as conn:
            conn.execute(
                "UPDATE members SET run_state = 'starting' WHERE swarm_id = ? AND name = 'rev-1'", (sid,)
            )
            conn.commit()
        self.assert_why(
            self.stable_context(sid), f"- Why: unanswered_question #{seq}; next: @rev-1 has to answer."
        )

    def test_no_activity_step_plain_and_with_retired_open_run(self) -> None:
        sid = self.start_named("impl-1", "rev-1")
        self.ctx.clock.advance(10 * 60)
        plain = self.stable_context(sid)
        self.assert_why(plain, "- Why: no_activity; next: dispatch the queued Wave.")
        self.assertNotIn("close", plain.lower())

        self.start_member(sid, "impl-1", "sa-0-impl", "cs-impl")
        killed = self.ctx.call_as_lead(
            "swarm_admin", {"action": "kill", "member": "impl-1"}, session_id=LEAD, conversation_id=LEAD_CONV
        )
        self.assertTrue(killed["ok"], killed)
        self.ctx.clock.advance(10 * 60)
        self.assert_why(
            self.stable_context(sid),
            "- Why: no_activity; next: "
            "check that the retired Member's task has stopped before dispatching a writer.",
        )


if __name__ == "__main__":
    unittest.main()
