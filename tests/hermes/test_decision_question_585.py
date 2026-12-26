"""How a Lead learns that the operator has a question, and what the coordinator skill tells it to do."""

from __future__ import annotations

import json
import unittest

from swarm_board.core.decisions import AnswerItem, CheckItem, ContextItem, ContextWish
from swarm_board.hermes.hooks import LEAD_SUMMARY_MAX_CHARS
from tests.hermes.fake_ctx import pre_llm_call_payload
from tests.hermes.test_decision_context_563 import REVISE, TEXT, ContextToolCase
from tests.hermes.test_hooks import LEAD
from tests.hermes.test_skills import MAX_SKILL_LINES
from tests.hermes.test_skills_acceptance_closeout import _SkillCase

ANSWER_IT = f"{REVISE[:-1]}; for a question, put the answer first in summary"


class QuestionCase(ContextToolCase):
    def wish(self, n: int, *wants: ContextWish) -> None:
        sent = self.core().request_context(self.sid, f"req-{n}", ContextItem(n, 1, wants, TEXT))
        self.assertEqual([o.result for o in sent.outcomes], ["requested"])

    def summary(self) -> str:
        (result,) = self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD))
        text: str = result["context"] if result else ""
        self.assertLessEqual(len(text), LEAD_SUMMARY_MAX_CHARS)
        return text

    def lines(self) -> list[str]:
        return [line for line in self.summary().splitlines() if "operator" in line]


class TestStatusAndBoard(QuestionCase):
    def test_status_names_the_question_and_the_board_never_shows_its_text(self) -> None:
        self.ask()
        self.wish(1, "question")
        self.assertEqual(self.decisions()[0]["context"], {"wants": ["question"], "note": TEXT})
        with_status = self.read(status=True)
        self.assertIn("decisions", with_status.pop("status"))
        shown = json.dumps([with_status, self.read(since=0)])
        self.assertIn("[context] D1: question (note)", shown)
        self.assertNotIn("I do not follow", shown)
        self.admin("ask", id="D1", summary="It loses nothing. Pick one.")
        self.assertNotIn("context", self.decisions()[0])


class TestNextTurnLine(QuestionCase):
    def test_a_question_has_words_of_its_own_until_the_lead_reads_it(self) -> None:
        for _ in range(4):
            self.ask()
        self.wish(2, "question")
        self.wish(4, "question", "today")
        self.assertEqual(
            self.lines(), [f"- The operator asks a question on D2, D4 before answering; {ANSWER_IT}."]
        )
        self.wish(1, "today")
        self.wish(3, "options")
        self.assertEqual(
            self.lines(),
            [
                "- The operator asks a question on D2, D4 and for more context on D1 and for other options "
                f"on D3 before answering; {ANSWER_IT}; for other options, write new ones."
            ],
        )
        self.read()
        self.assertEqual(self.lines(), [])

    def test_a_revision_ends_the_line(self) -> None:
        self.ask()
        self.wish(1, "question")
        self.admin("ask", id="D1", summary="It loses nothing. Pick one.")
        self.assertEqual(self.lines(), [])

    def crowd(self) -> None:
        """Every kind of request waits on ten Decisions, with ids of the longest kind that is common."""
        for start in (1, 51, 101):
            for _ in range(50):
                self.ask()
            if start < 101:
                items = [AnswerItem(n, 1, "A") for n in range(start, start + 50)]
                self.answer(*items, batch=f"send-{start}")
        while self.read()["has_more"]:
            pass
        for n in range(101, 111):
            self.answer(AnswerItem(n, 1, "discard"), batch=f"drop-{n}")
        for n in range(111, 122):
            self.wish(n, "question")
            self.wish(n + 11, "today")
            self.wish(n + 22, "options")

    def test_every_kind_at_its_longest_fits_with_what_to_do_about_each(self) -> None:
        self.crowd()
        answers, asks = self.lines()
        self.assertIn("answer(s) from the operator: D101 (discarded)", answers)
        for part in ("a question on D111", "for more context on D122", "for other options on D133"):
            self.assertIn(part, asks)
        self.assertTrue(asks.endswith(f"{ANSWER_IT}; for other options, write new ones."), asks)

        checks = [CheckItem(n, 1) for n in range(111, 151)]
        self.core().request_checks(self.sid, "chk-1", checks)
        *_, asks, check = self.lines()
        self.assertTrue(asks.endswith(f"{ANSWER_IT}; for other options, write new ones."), asks)
        self.assertRegex(
            check, r"^- The operator asks whether D111.* \(\+\d+ more\) still hold: .* withdraw\.$"
        )


class TestCoordinatorQuestion(_SkillCase):
    skill = "coordinator"

    def rule(self, label: str) -> str:
        body = self.section("## Decisions for the operator")
        bullets = [line for line in body.splitlines() if line.startswith(f"- **{label}**")]
        self.assertEqual(len(bullets), 1, f"Expected one {label!r} bullet in {self.where}")
        return bullets[0]

    def test_a_question_is_answered_on_its_own_card(self) -> None:
        self.has_sentences(
            self.rule("Give the context the operator asks for."),
            "When `wants` has `question`, the note is a question: revise that Decision with the answer first "
            "in `summary`, and never answer it with a new Decision or only in chat.",
        )

    def test_a_question_written_as_a_final_answer_gets_a_new_decision_that_names_the_old_one(self) -> None:
        self.has_sentences(
            self.rule("Act on each Decision id once."),
            "When the note of an `other` answer is a question, ask a new Decision whose title names the one "
            "it continues, as in `(continues D5)`.",
        )

    def test_the_skill_stays_within_its_line_limit(self) -> None:
        self.assertLessEqual(len(self.text.splitlines()), MAX_SKILL_LINES)


if __name__ == "__main__":
    unittest.main()
