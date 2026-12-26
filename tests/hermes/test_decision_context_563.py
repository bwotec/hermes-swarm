"""How a Lead learns that the operator asked for context, and what the coordinator skill tells it to do."""

from __future__ import annotations

import json
import unittest
from typing import Any

from swarm_board.core.decisions import AnswerItem, ContextItem
from swarm_board.hermes.hooks import LEAD_SUMMARY_MAX_CHARS
from tests.hermes.fake_ctx import pre_llm_call_payload
from tests.hermes.test_decision_summary_552 import NOTES
from tests.hermes.test_decision_tool_552 import DecisionToolCase
from tests.hermes.test_hooks import LEAD, LEAD_CONV
from tests.hermes.test_skills import MAX_SKILL_LINES
from tests.hermes.test_skills_acceptance_closeout import _SkillCase

TEXT = "I do not follow option B.\nWhat does @impl-1 lose?".ljust(4_000, "x")
REVISE = 'the full request is in swarm_admin(action="status"); revise the Decision with ask and its id.'


class ContextToolCase(DecisionToolCase):
    def request(self, n: int = 1, *, rev: int = 1, note: str | None = TEXT, batch: str = "req-1") -> None:
        sent = self.core().request_context(self.sid, batch, ContextItem(n, rev, ("today", "video"), note))
        self.assertEqual([o.result for o in sent.outcomes], ["requested"])

    def read(self, **args: Any) -> dict[str, Any]:
        return self.ctx.call_as_lead("swarm_read", args, session_id=LEAD, conversation_id=LEAD_CONV)

    def decisions(self) -> list[dict[str, Any]]:
        listed: list[dict[str, Any]] = self.admin("status")["decisions"]
        return listed


class TestStatusShowsTheRequest(ContextToolCase):
    def test_the_lead_sees_the_wishes_and_the_full_text_until_it_revises(self) -> None:
        self.ask()
        self.ask()
        self.request()
        head = {"id": "D1", "status": "open", "title": "Which store?"}
        self.assertEqual(
            self.decisions(),
            [
                {**head, "rev": 1, "context": {"wants": ["today", "video"], "note": TEXT}},
                {**head, "id": "D2", "rev": 1},
            ],
        )
        self.admin("ask", id="D1", summary="Clearer.")
        self.assertEqual(self.decisions()[0], {**head, "rev": 2})

    def test_swarm_read_never_shows_the_text(self) -> None:
        self.ask()
        self.request()
        with_status = self.read(status=True)
        self.assertIn("decisions", with_status.pop("status"))
        shown = json.dumps([with_status, self.read(since=0)])
        self.assertIn("[context] D1: picture of today, video (note)", shown)
        self.assertNotIn("I do not follow", shown)


class TestContextLine(ContextToolCase):
    def summary(self) -> str:
        (result,) = self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD))
        text: str = result["context"] if result else ""
        self.assertLessEqual(len(text), LEAD_SUMMARY_MAX_CHARS)
        return text

    def lines(self) -> list[str]:
        return [line for line in self.summary().splitlines() if "context" in line]

    def test_the_line_names_the_decisions_until_the_lead_reads_the_request(self) -> None:
        for _ in range(3):
            self.ask()
        self.request(3)
        self.request(1, batch="req-2")
        expected = [f"- The operator asks for more context on D1, D3 before answering; {REVISE}"]
        self.assertEqual(self.lines(), expected)
        self.admin("status")
        self.assertEqual(self.lines(), expected)
        self.read()
        self.assertEqual(self.lines(), [])
        self.request(2, batch="req-3")
        self.assertEqual(
            self.lines(), [f"- The operator asks for more context on D2 before answering; {REVISE}"]
        )

    def test_a_revision_ends_the_line_before_the_lead_reads(self) -> None:
        self.ask()
        self.request()
        self.admin("ask", id="D1", summary="Clearer.")
        self.assertEqual(self.lines(), [])

    def test_a_stalled_lead_is_told_to_revise_and_never_to_end_its_turn(self) -> None:
        self.ask()
        self.request()
        self.ctx.clock.advance(600)
        text = self.summary()
        self.assertEqual(len(self.lines()), 1)
        self.assertIn("revise the Decision with ask and its id.", text)
        self.assertNotIn("end your turn", text)
        self.assertNotIn("awaiting_decision", text)

    def test_it_sits_after_the_answers_and_both_fit(self) -> None:
        for _ in range(50):
            self.ask()
        self.core().answer_decisions(self.sid, "send-1", [AnswerItem(n, 1, "A") for n in range(1, 26)])
        for n in range(26, 51):
            self.request(n, batch=f"req-{n}")
        shown = [", ".join(f"D{n}" for n in range(start, start + 10)) for start in (1, 26)]
        lines = self.summary().splitlines()
        self.assertEqual(
            lines[1:3],
            [
                f"- 25 decision answer(s) from the operator: {shown[0]} (+15 more); {NOTES}",
                f"- The operator asks for more context on {shown[1]} (+15 more) before answering; {REVISE}",
            ],
        )


class TestCoordinatorContext(_SkillCase):
    skill = "coordinator"

    def rule(self, label: str) -> str:
        body = self.section("## Decisions for the operator")
        bullets = [line for line in body.splitlines() if line.startswith(f"- **{label}**")]
        self.assertEqual(len(bullets), 1, f"Expected one {label!r} bullet in {self.where}")
        return bullets[0]

    def test_a_request_for_context_is_answered_by_a_revision(self) -> None:
        self.has_sentences(
            self.rule("Give the context the operator asks for."),
            "A `[context]` post means the operator cannot decide yet: read `wants` and the full note in "
            '`swarm_admin(action="status")`, then answer by revising that Decision with `ask` and its `id`, '
            "never in chat or on the Board alone.",
            "For a video, attach a short silent clip as an animated WebP image, which plays on the card "
            "within the same 1 MiB; give a longer one, or one with sound, in the chat and say so on "
            "the card.",
        )

    def test_a_visible_choice_starts_with_pictures_of_today_and_of_the_result(self) -> None:
        self.has_sentences(
            self.rule("Show what the choice looks like."),
            "When a Decision is about something the operator sees, attach a picture of today and one of the "
            "recommended result from the start.",
        )

    def test_the_skill_stays_within_its_line_limit(self) -> None:
        self.assertLessEqual(len(self.text.splitlines()), MAX_SKILL_LINES)


if __name__ == "__main__":
    unittest.main()
