"""Tests for dispatch visibility in status_view and Lead pre_llm_call summaries."""

from __future__ import annotations

import unittest

from swarm_board.core import MemberDispatch
from tests.hermes.fake_ctx import pre_llm_call_payload
from tests.hermes.test_hooks import LEAD, LEAD_CONV, HookTestCase


class TestDispatchSurfaces(HookTestCase):
    def start_named(self, *names: str) -> str:
        members = [{"name": n, "role": "worker"} for n in names]
        res = self.ctx.call_as_lead(
            "swarm_admin",
            {"action": "start", "title": "Surfaces", "members": members},
            session_id=LEAD,
            conversation_id=LEAD_CONV,
        )
        self.assertTrue(res["ok"], res)
        return str(res["swarm_id"])

    def enlist(self, *names: str) -> None:
        res = self.ctx.call_as_lead(
            "swarm_admin",
            {"action": "enlist", "members": [{"name": n, "role": "worker"} for n in names]},
            session_id=LEAD,
            conversation_id=LEAD_CONV,
        )
        self.assertTrue(res["ok"], res)

    def pre_llm_context(self) -> str:
        (result,) = self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD))
        self.assertIsInstance(result, dict, result)
        text: str = result["context"]
        self.assertLessEqual(len(text), 800)
        return text

    def lead_cursor(self, sid: str) -> int:
        cursor = self.core().get_cursor(sid, "coordinator")
        assert cursor is not None
        return cursor.last_read_seq

    def test_not_dispatched_summary_alone_is_stable_and_read_only(self) -> None:
        sid = self.start_named("mm1", "mm2")
        self.core().record_member_dispatches(sid, (MemberDispatch("mm1", None, "d-1"),))
        self.pre_llm_context()  # the begin of a turn is written once; the summary itself writes nothing
        before = self.dump()
        first = self.pre_llm_context()
        second = self.pre_llm_context()
        self.assertEqual(second, first)
        self.assertEqual(self.dump(), before)
        self.assertEqual(self.lead_cursor(sid), 0)
        self.assertEqual(
            first.splitlines(),
            [
                f"[swarm-board] Swarm {sid} needs you:",
                "- Not dispatched (no subagent came back): @mm1. "
                "Send the task again with its marker, or retire the Member.",
            ],
        )

    def test_not_dispatched_stall_uses_specific_why_and_next_step(self) -> None:
        sid = self.start_named("mm1")
        self.core().record_member_dispatches(sid, (MemberDispatch("mm1", None, "d-1"),))
        self.ctx.clock.advance(10 * 60)
        first = self.pre_llm_context()
        after_first = self.dump()
        self.assertEqual(sum("lead_turn" in line for line in after_first), 1, "one Lead turn recorded")
        self.assertEqual(self.pre_llm_context(), first)
        self.assertEqual(self.dump(), after_first)
        self.assertEqual(self.lead_cursor(sid), 0)
        self.assertEqual(
            first.splitlines(),
            [
                f"[swarm-board] Swarm {sid} needs you:",
                "- Not dispatched (no subagent came back): @mm1. "
                "Send the task again with its marker, or retire the Member.",
                "- Stall: unfinished work, no Member running, no Board post or Run end for 10 min.",
                "- Why: not_dispatched; next: Send the task again with its marker, or retire the Member.",
            ],
        )

    def test_not_dispatched_summary_caps_at_five_names_and_shows_overflow(self) -> None:
        five = ("mm1", "mm2", "mm3", "mm4", "mm5")
        sid = self.start_named(*five)
        self.core().record_member_dispatches(sid, [MemberDispatch(m, None) for m in five])
        self.pre_llm_context()  # the begin of a turn is written once; the summary itself writes nothing
        before5 = self.dump()
        text5 = self.pre_llm_context()
        self.assertEqual(self.pre_llm_context(), text5)
        self.assertEqual(self.dump(), before5)
        self.assertEqual(self.lead_cursor(sid), 0)
        self.assertIn(
            "- Not dispatched (no subagent came back): @mm1, @mm2, @mm3, @mm4, @mm5. "
            "Send the task again with its marker, or retire the Member.",
            text5.splitlines(),
        )

        self.enlist("mm6", "mm7")
        self.core().record_member_dispatches(sid, [MemberDispatch("mm6", None), MemberDispatch("mm7", None)])
        before7 = self.dump()
        text7 = self.pre_llm_context()
        self.assertEqual(self.pre_llm_context(), text7)
        self.assertEqual(self.dump(), before7)
        self.assertEqual(self.lead_cursor(sid), 0)
        self.assertIn(
            "- Not dispatched (no subagent came back): @mm1, @mm2, @mm3, @mm4, @mm5 (+2 more). "
            "Send the task again with its marker, or retire the Member.",
            text7.splitlines(),
        )

    def test_not_dispatched_line_sits_between_unread_and_stall(self) -> None:
        sid = self.start_named("mm1", "mm2")
        self.spawn("sa-1", "cs-1", goal=f"[swarm:{sid} member:mm1] Work.")
        self.post("@coordinator ready?", "sa-1", "cs-1")
        self.core().finish_member_run("cs-1")
        self.core().record_member_dispatches(sid, (MemberDispatch("mm2", None),))
        self.ctx.clock.advance(10 * 60)
        lines = self.pre_llm_context().splitlines()
        unread_idx = next(i for i, line in enumerate(lines) if "unread @coordinator" in line)
        missing_idx = next(i for i, line in enumerate(lines) if line.startswith("- Not dispatched "))
        stall_idx = next(i for i, line in enumerate(lines) if line.startswith("- Stall: "))
        self.assertLess(unread_idx, missing_idx)
        self.assertLess(missing_idx, stall_idx)

    def test_status_surfaces_non_bound_dispatch_and_omits_bound_and_coordinator(self) -> None:
        sid = self.start_named("m-res", "m-sent", "m-miss", "m-bound")
        self.core().record_member_dispatches(
            sid,
            (MemberDispatch("m-sent", "sa-sent", "d-1"), MemberDispatch("m-miss", None, "d-1")),
        )
        self.spawn("sa-bound", "cs-bound", goal=f"[swarm:{sid} member:m-bound] Build.")

        admin_status = self.ctx.call_as_lead(
            "swarm_admin", {"action": "status"}, session_id=LEAD, conversation_id=LEAD_CONV
        )
        self.assertTrue(admin_status["ok"], admin_status)
        lead_read = self.ctx.call_as_lead(
            "swarm_read", {"status": True}, session_id=LEAD, conversation_id=LEAD_CONV
        )
        self.assertTrue(lead_read["ok"], lead_read)
        child_read = self.ctx.call_as_child(
            "swarm_read",
            {"status": True},
            session_id="cs-bound",
            conversation_id=LEAD_CONV,
            task_id="sa-bound",
        )
        self.assertTrue(child_read["ok"], child_read)

        for roster in (
            admin_status["roster"],
            lead_read["status"]["roster"],
            child_read["status"]["roster"],
        ):
            by_name = {entry["name"]: entry for entry in roster}
            self.assertEqual(by_name["m-res"].get("dispatch"), "reserved")
            self.assertEqual(by_name["m-sent"].get("dispatch"), "sent")
            self.assertEqual(by_name["m-miss"].get("dispatch"), "missing")
            self.assertNotIn("dispatch", by_name["m-bound"])
            self.assertNotIn("dispatch", by_name["coordinator"])


if __name__ == "__main__":
    unittest.main()
