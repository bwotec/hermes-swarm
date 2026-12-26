"""Continue hints carry the message argument a continue requires."""

from __future__ import annotations

import unittest

from tests.hermes.fake_ctx import pre_llm_call_payload, subagent_stop_payload
from tests.hermes.test_hooks import LEAD, LEAD_CONV, HookTestCase

CONTINUE_CALL = 'delegate_task(action="continue", subagent_id="sa-0-impl", message="<next instruction>")'


class TestContinueHintMessage(HookTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.sid = self.start_swarm()

    def lead_post(self, text: str) -> int:
        posted = self.ctx.call_as_lead(
            "swarm_post", {"text": text}, session_id=LEAD, conversation_id=LEAD_CONV
        )
        self.assertTrue(posted["ok"], posted)
        return int(posted["seq"])

    def summary(self) -> str:
        (result,) = self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD))
        self.assertIsInstance(result, dict, result)
        text: str = result["context"]
        self.assertLessEqual(len(text), 800)
        return text

    def test_lead_summary_continue_hint_includes_message(self) -> None:
        self.spawn("sa-0-impl", "child-impl", goal=f"[swarm:{self.sid} member:impl-1] Build.")
        seq = self.lead_post("@impl-1 handle empty input")
        self.ctx.fire(
            "subagent_stop", **subagent_stop_payload(parent_session_id=LEAD, child_session_id="child-impl")
        )
        text = self.summary()
        self.assertIn(
            f"- Stopped with unread mentions; resume with @impl-1 #{seq}: {CONTINUE_CALL}",
            text.splitlines(),
        )
        self.assertIn("message=", text)

    def test_checkin_refusal_continue_call_includes_message(self) -> None:
        self.spawn("sa-0-a", "", goal=f"[swarm:{self.sid} member:impl-1]")
        self.spawn("sa-1-b", "child-b")
        self.assertTrue(self.checkin("impl-1", "sa-0-a", "child-a", swarm_id=self.sid)["ok"])
        self.core().finish_member_run("child-a")
        refused = self.checkin("impl-1", "sa-1-b", "child-b", swarm_id=self.sid)
        self.assertEqual(refused["error"], "conflict")
        self.assertIn(
            'delegate_task(action="continue", subagent_id="sa-0-a", message="<next instruction>")',
            refused["message"],
        )
        self.assertIn("message=", refused["message"])

    def test_crowded_summary_with_continue_hints_stays_within_800_chars(self) -> None:
        self.ctx.set_setting("max_live_members", 60)
        names = [f"member-with-a-long-nm{i:02d}" for i in range(12)]
        enlisted = self.ctx.call_as_lead(
            "swarm_admin",
            {"action": "enlist", "members": [{"name": n, "role": "scout"} for n in names]},
            session_id=LEAD,
            conversation_id=LEAD_CONV,
        )
        self.assertTrue(enlisted["ok"], enlisted)
        for i, name in enumerate(names):
            self.spawn(f"sa-{i:02d}-x", f"s-{i}", goal=f"[swarm:{self.sid} member:{name}] Scout.")
        self.lead_post("@all regroup")
        for i in range(12):
            self.ctx.fire(
                "subagent_stop",
                **subagent_stop_payload(parent_session_id=LEAD, child_session_id=f"s-{i}"),
            )
        self.ctx.clock.advance(3600)
        text = self.summary()
        self.assertIn("message=", text)
        self.assertIn("more)", text)


if __name__ == "__main__":
    unittest.main()
