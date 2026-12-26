"""Unread verdicts follow the current delivery without changing the reader's Cursor."""

from swarm_board.core.projection import MemberOverview, derive_overview, read_snapshot
from tests.hermes.fake_ctx import pre_llm_call_payload, subagent_stop_payload
from tests.hermes.test_hooks import LEAD, LEAD_CONV, HookTestCase


class TestDeliveryUnread(HookTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.sid = self.start_swarm()
        for name in ("impl-1", "rev-1"):
            self.spawn(f"sa-{name}", name, goal=f"[swarm:{self.sid} member:{name}] Work.")

    def stop(self) -> None:
        self.ctx.fire(
            "subagent_stop", **subagent_stop_payload(parent_session_id=LEAD, child_session_id="impl-1")
        )

    def row(self) -> MemberOverview:
        snapshot = read_snapshot(self.core().db, self.sid)
        assert snapshot is not None
        rows = derive_overview(snapshot, now=int(self.ctx.clock()))
        return next(row for row in rows if row.name == "impl-1")

    def test_redelivery_settles_unread_reject(self) -> None:
        self.assertTrue(self.post("[done] delivered", "sa-impl-1", "impl-1")["ok"])
        self.stop()
        self.assertTrue(self.post("[done]\nREJECT @impl-1 tests", "sa-rev-1", "rev-1")["ok"])
        self.assertTrue(self.post("[done] revision @coordinator", "sa-impl-1", "impl-1")["ok"])
        row = self.row()
        self.assertEqual((row.state, row.rule), ("awaiting_verdict", "latest_post_done"))
        self.assertEqual(row.waiting_on, ("rev-1",))
        self.assertEqual(row.unread_mentions, 1)
        (result,) = self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD))
        self.assertIn("unread @coordinator", result["context"])
        self.assertNotIn("resume with @impl-1", result["context"])

    def check_unread(self, expected: int) -> None:
        row = self.row()
        status = self.ctx.call_as_lead(
            "swarm_admin", {"action": "status"}, session_id=LEAD, conversation_id=LEAD_CONV
        )
        producer = next(m for m in status["roster"] if m["name"] == "impl-1")
        self.assertEqual((row.unread_mentions, producer["unread_mentions"]), (expected, expected))

    def test_acceptance_is_still_readable_but_only_the_decision_counts(self) -> None:
        self.assertTrue(self.post("[done] delivered", "sa-impl-1", "impl-1")["ok"])
        self.stop()
        self.ctx.clock.advance(5)
        self.spawn("sa-rev-1", "rev-1", goal=f"[swarm:{self.sid} member:rev-1] Work.")
        self.ctx.clock.advance(5)
        verdict = "[done]\nACCEPT @impl-1"
        self.assertTrue(self.post(verdict, "sa-rev-1", "rev-1")["ok"])
        self.assertEqual(self.row().state, "accepted")
        self.check_unread(0)
        decision = self.ctx.call_as_lead(
            "swarm_post", {"text": "Decision for @impl-1"}, session_id=LEAD, conversation_id=LEAD_CONV
        )
        self.assertTrue(decision["ok"])
        self.check_unread(1)
        result = self.ctx.call_as_child(
            "swarm_read", {}, session_id="impl-1", conversation_id=LEAD_CONV, task_id="sa-impl-1"
        )
        self.assertIn(verdict, [m["text"] for m in result["messages"]])
        self.assertEqual((result["cursor_before"], result["cursor_after"]), (0, decision["seq"]))
        self.check_unread(0)

    def test_reject_still_counts_on_a_post_with_both_verdicts(self) -> None:
        self.assertTrue(self.post("[done] delivered", "sa-impl-1", "impl-1")["ok"])
        self.stop()
        verdict = "[done]\nACCEPT @impl-1\nREJECT @impl-1 tests"
        self.assertTrue(self.post(verdict, "sa-rev-1", "rev-1")["ok"])
        self.assertEqual(self.row().state, "must_act")
        self.check_unread(1)

    def test_unfinished_member_still_needs_to_act_on_reject(self) -> None:
        self.stop()
        self.assertTrue(self.post("[done]\nREJECT @impl-1 tests", "sa-rev-1", "rev-1")["ok"])
        row = self.row()
        self.assertEqual((row.state, row.rule), ("must_act", "stopped_with_unread_mentions"))
        self.assertEqual(row.unread_mentions, 1)
