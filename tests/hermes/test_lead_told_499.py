"""A Lead turn acknowledges only the Stall cause shown in its summary."""

from typing import Any

from swarm_board.api.handlers import ApiContext, dispatch
from swarm_board.core.models import MessageDraft, ReadQuery, RunBinding
from tests.hermes.fake_ctx import on_session_end_payload, pre_llm_call_payload
from tests.hermes.test_hooks import LEAD, HookTestCase


class TestLeadTold(HookTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.sid = self.start_swarm()
        board = self.core()
        board.bind_member_run(self.sid, "impl-1", RunBinding(subagent_id="sa", child_session_id="child"))
        board.finish_member_run("child")
        board.post_message(self.sid, MessageDraft(author="rev-1", text="Can we ship?"))
        board.post_message(self.sid, MessageDraft(author="coordinator", text="@impl-1 please check"))
        self.ctx.clock.advance(600)

    def stall(self) -> dict[str, Any]:
        ctx = ApiContext(db_path=self.db_path, config_reader=lambda: None, clock=self.ctx.clock)
        response = dispatch(ctx, "GET", f"/swarms/{self.sid}", {})
        self.assertEqual(response.status, 200, response.body)
        return dict(response.body["stall"])

    def turn(self) -> None:
        started = pre_llm_call_payload(session_id=LEAD)
        (result,) = self.ctx.fire("pre_llm_call", **started)
        self.assertIsNotNone(result)
        payload = on_session_end_payload(session_id=LEAD, failed=False, platform="desktop", task_id="t")
        # The turn is over: while the Lead works, Needs you is silent for another reason.
        self.ctx.fire("on_session_end", **{**payload, "turn_id": started["turn_id"]})

    def test_cursor_change_rearms_needs_you_and_the_next_turn_records_the_new_cause(self) -> None:
        before = self.stall()
        self.assertEqual((before["reason"], before["needs_you"]), ("stopped_with_handoff", True))
        self.turn()
        self.assertFalse(self.stall()["needs_you"])
        self.ctx.clock.advance(1)
        self.core().read_messages(self.sid, reader="impl-1", query=ReadQuery(limit=100))
        changed = self.stall()
        self.assertEqual(changed["last_activity_at"], before["last_activity_at"])
        self.assertEqual(changed["reason"], "unanswered_question")
        self.assertTrue(changed["needs_you"])
        self.assertIs(changed["lead_told"], False)
        self.turn()
        after = self.stall()
        self.assertIs(after["lead_told"], True)
        self.assertEqual(after["lead_turn_at"], int(self.ctx.clock()))
        self.assertFalse(after["needs_you"])
        rows = [e for e in self.core().list_audit_events(swarm_id=self.sid) if e.action == "lead_turn"]
        self.assertEqual(len(rows), 2)
        self.assertEqual(
            rows[0].detail,
            {
                "stall_since": before["last_activity_at"],
                "reason": "unanswered_question",
                "evidence_seq": 1,
                "next_actor": "coordinator",
            },
        )

    def test_unchanged_cause_expires_at_the_window_boundary(self) -> None:
        self.turn()
        self.ctx.clock.advance(599)
        self.assertIs(self.stall()["lead_told"], True)
        self.assertFalse(self.stall()["needs_you"])
        self.ctx.clock.advance(1)
        self.assertIs(self.stall()["lead_told"], False)
        self.assertTrue(self.stall()["needs_you"])

    def test_legacy_record_uses_only_time_even_after_the_cursor_moves(self) -> None:
        self.assertTrue(
            self.core().record_lead_turn(
                self.sid, lead_session_id=LEAD, observed_activity_at=self.stall()["last_activity_at"]
            )
        )
        self.core().read_messages(self.sid, reader="impl-1", query=ReadQuery(limit=100))
        self.assertIs(self.stall()["lead_told"], True)
        self.assertFalse(self.stall()["needs_you"])
        self.ctx.clock.advance(600)
        self.assertIs(self.stall()["lead_told"], False)
        self.assertTrue(self.stall()["needs_you"])

    def test_same_second_new_evidence_replaces_the_previous_turn(self) -> None:
        self.core().post_message(self.sid, MessageDraft(author="coordinator", text="@impl-1 next"))
        self.ctx.clock.advance(600)
        self.turn()
        self.assertEqual(self.stall()["evidence_seq"], 2)
        self.core().read_messages(self.sid, reader="impl-1", query=ReadQuery(limit=2))
        changed = self.stall()
        self.assertEqual((changed["reason"], changed["evidence_seq"]), ("stopped_with_handoff", 3))
        self.assertTrue(changed["needs_you"])
        self.assertIs(changed["lead_told"], False)
        self.turn()
        self.assertIs(self.stall()["lead_told"], True)

    def test_redelivery_that_ends_the_stall_does_not_rearm_needs_you(self) -> None:
        board = self.core()
        board.post_message(self.sid, MessageDraft(author="impl-1", text="[done] first"))
        board.post_message(self.sid, MessageDraft(author="rev-1", text="[done]\nREJECT @impl-1 tests"))
        self.ctx.clock.advance(600)
        self.assertTrue(self.stall()["needs_you"])
        self.turn()
        board.post_message(self.sid, MessageDraft(author="impl-1", text="[done] revision"))
        self.ctx.clock.advance(600)
        after = self.stall()
        self.assertEqual((after["stalled"], after["needs_you"], after["lead_told"]), (False, False, False))
