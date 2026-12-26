"""Unread verdicts in the Overview and the injected Lead turn."""

from swarm_board.core.projection import derive_overview, read_snapshot
from tests.hermes.fake_ctx import pre_llm_call_payload, subagent_stop_payload
from tests.hermes.test_hooks import LEAD, LEAD_CONV, HookTestCase


class TestDoneResume(HookTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.sid = self.start_swarm()
        for name in ("impl-1", "rev-1"):
            self.spawn(f"sa-{name}", name, goal=f"[swarm:{self.sid} member:{name}] Work.")

    def stop(self) -> None:
        self.ctx.fire(
            "subagent_stop", **subagent_stop_payload(parent_session_id=LEAD, child_session_id="impl-1")
        )

    def review(self, verdict: str) -> None:
        self.assertTrue(self.post(f"[done] @coordinator\n{verdict}", "sa-rev-1", "rev-1")["ok"])
        decision = self.ctx.call_as_lead(
            "swarm_post",
            {"text": "Decision recorded for @impl-1"},
            session_id=LEAD,
            conversation_id=LEAD_CONV,
        )
        self.assertTrue(decision["ok"])

    def check_result(
        self,
        status: str,
        rule: str,
        *,
        resume: bool,
        unread: int = 2,
        cause: str = "Stopped with unread mentions",
    ) -> None:
        snapshot = read_snapshot(self.core().db, self.sid)
        assert snapshot is not None
        rows = derive_overview(snapshot, now=int(self.ctx.clock()))
        row = next(item for item in rows if item.name == "impl-1")
        self.assertEqual(row.unread_mentions, unread)
        with self.subTest(surface="overview"):
            self.assertEqual((row.status, row.rule), (status, rule))
        for language in ("en", "pt-BR"):
            with self.subTest(language=language):
                self.ctx.set_setting("language", language)
                (result,) = self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD))
                text = result["context"]
                self.assertIn("unread @coordinator", text)
                if resume:
                    self.assertIn(f"- {cause}; resume with @impl-1 #", text)
                else:
                    self.assertNotIn("resume", text)

    def test_accepted_delivery(self) -> None:
        self.assertTrue(self.post("[done] delivered", "sa-impl-1", "impl-1")["ok"])
        self.review("ACCEPT @impl-1")
        self.stop()
        self.check_result("done", "latest_post_done", resume=False, unread=1)

    def test_rejection_after_stop(self) -> None:
        self.assertTrue(self.post("[done] delivered", "sa-impl-1", "impl-1")["ok"])
        self.stop()
        self.review("REJECT @impl-1 ac-1")
        self.check_result("needs_attention", "ended_with_unread", resume=True, cause="Delivery rejected")

    def test_unfinished_member(self) -> None:
        self.stop()
        self.review("ACCEPT @impl-1")
        self.check_result("needs_attention", "stopped_with_unread_mentions", resume=True)

    def test_other_target_and_fenced_example(self) -> None:
        self.assertTrue(self.post("[done] delivered", "sa-impl-1", "impl-1")["ok"])
        self.stop()
        self.review("ACCEPT @impl-1\nREJECT @rev-1 ac-1\n```\nREJECT @impl-1 ac-1\n```")
        self.check_result("done", "latest_post_done", resume=False, unread=1)
