"""How a Lead gives Decisions a subject and items to unblock, and what the skill tells it."""

from __future__ import annotations

from typing import Any

from tests.hermes.fake_ctx import pre_llm_call_payload
from tests.hermes.test_decision_context_563 import ContextToolCase
from tests.hermes.test_hooks import LEAD, LEAD_CONV
from tests.hermes.test_skills_acceptance_closeout import _SkillCase


class TestSubjectTool(ContextToolCase):
    def test_ask_takes_a_subject_and_a_list_and_answers_as_before(self) -> None:
        result = self.ask(subject="Tests", blocks=["D4", "issue 573"])
        self.assertEqual(result, {"ok": True, "decision": "D1", "seq": 1, "rev": 1})
        (decision,) = self.stored()
        self.assertEqual((decision.subject, decision.blocks), ("Tests", "D4\nissue 573"))

    def test_a_revision_of_only_these_says_that_it_was_a_classification_only(self) -> None:
        self.ask()
        self.request()
        self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD))
        head = self.core().get_swarm(self.sid)
        cases: tuple[dict[str, Any], ...] = (
            {"subject": "Tests"},
            {"blocks": ["D4"]},
            {"subject": None, "blocks": []},
        )
        for changes in cases:
            self.assertEqual(
                self.admin("ask", id="D1", **changes),
                {"ok": True, "decision": "D1", "seq": 1, "rev": 1, "classification_only": True},
            )
        self.assertIn("context", self.decisions()[0])
        after = self.core().get_swarm(self.sid)
        assert head is not None and after is not None
        self.assertEqual(after.head_seq, head.head_seq)
        self.assertEqual(
            self.admin("ask", id="D1", subject="Tests", title="Which cache?"),
            {"ok": True, "decision": "D1", "seq": 1, "rev": 2},
        )

    def test_a_refused_value_names_the_field_and_writes_nothing(self) -> None:
        self.ask()
        self.assert_refused("subject exceeds 24", lambda: self.admin("ask", id="D1", subject="s" * 25))
        self.assert_refused("blocks[1]", lambda: self.admin("ask", id="D1", blocks=["D4", ""]))
        self.assert_refused("blocks exceeds 200", lambda: self.admin("ask", id="D1", blocks=["i" * 101] * 2))
        self.assert_refused("at least one field", lambda: self.admin("ask", id="D1"))

    def test_a_member_cannot_classify(self) -> None:
        self.ask()
        self.spawn("sa-0-impl", "child-impl", goal=f"[swarm:{self.sid} member:impl-1] Work.")
        args = {"action": "ask", "decision": {"id": "D1", "subject": "Tests"}}
        self.assert_refused(
            "restricted to the Lead",
            lambda: self.ctx.call_as_child(
                "swarm_admin", args, session_id="child-impl", conversation_id=LEAD_CONV, task_id="sa-0-impl"
            ),
        )

    def test_status_shows_the_subjects_in_use(self) -> None:
        self.ask(subject="Tests")
        self.ask()
        head = {"status": "open", "title": "Which store?", "rev": 1}
        self.assertEqual(self.decisions(), [{"id": "D1", **head, "subject": "Tests"}, {"id": "D2", **head}])

    def test_the_schema_describes_both(self) -> None:
        properties = self.ctx.tools["swarm_admin"].schema["parameters"]["properties"]["decision"]
        self.assertIn("only subject or blocks", properties["description"])
        self.assertIn("24 characters", properties["properties"]["subject"]["description"])
        kinds = [kind["type"] for kind in properties["properties"]["blocks"]["anyOf"]]
        self.assertEqual(kinds, ["string", "array"])


class TestCoordinatorSubjects(_SkillCase):
    skill = "coordinator"

    def test_the_lead_gives_a_short_subject_and_lists_what_waits(self) -> None:
        self.has_sentences(
            self.section("## Decisions for the operator"),
            "Give each Decision a short `subject` (one line, at most 24 characters), and reuse a subject "
            "already in use, as `status` shows it, before you make a new one.",
            "List what waits for the answer in `blocks`, one item per Decision, issue, pull request or piece "
            "of work, and leave `blocks` out when nothing waits.",
            "A revision with only `subject` or `blocks` classifies the card: its revision, the operator's "
            "marks and a request for context stay, and nobody is told.",
        )
