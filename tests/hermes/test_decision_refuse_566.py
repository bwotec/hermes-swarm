"""How a Lead learns that the operator refused the options, and what the coordinator skill tells it to do."""

from __future__ import annotations

import json
import unittest

from swarm_board.core.decisions import AnswerItem, ContextItem
from swarm_board.hermes.hooks import LEAD_SUMMARY_MAX_CHARS
from tests.hermes.fake_ctx import pre_llm_call_payload
from tests.hermes.test_decision_context_563 import REVISE, TEXT, ContextToolCase
from tests.hermes.test_decision_summary_552 import NOTES
from tests.hermes.test_hooks import LEAD
from tests.hermes.test_skills_acceptance_closeout import _SkillCase

NEW_ONES = f"{REVISE[:-1]}; for other options, write new ones."


class RefuseToolCase(ContextToolCase):
    def discard(self, n: int = 1, note: str | None = TEXT) -> None:
        self.answer(AnswerItem(n, 1, "discard", note), batch=f"drop-{n}")

    def refuse(self, n: int = 1, note: str | None = TEXT) -> None:
        sent = self.core().request_context(self.sid, f"req-{n}", ContextItem(n, 1, ("options",), note))
        self.assertEqual([o.result for o in sent.outcomes], ["requested"])


class TestStatus(RefuseToolCase):
    def test_a_discard_shows_as_one_with_its_full_text(self) -> None:
        self.ask()
        self.discard()
        expected = {
            "id": "D1",
            "status": "answered",
            "title": "Which store?",
            "choice": "discard",
            "label": None,
            "note": TEXT,
            "answer_seq": 2,
            "lead_read": False,
        }
        self.assertEqual(self.decisions(), [expected])
        self.read()
        self.assertEqual(self.decisions(), [{**expected, "lead_read": True}])

    def test_other_options_shows_among_the_wishes(self) -> None:
        self.ask()
        self.refuse()
        self.assertEqual(self.decisions()[0]["context"], {"wants": ["options"], "note": TEXT})

    def test_swarm_read_shows_neither_text(self) -> None:
        self.ask()
        self.ask()
        self.discard()
        self.refuse(2)
        with_status = self.read(status=True)
        self.assertIn("decisions", with_status.pop("status"))
        shown = json.dumps([with_status, self.read(since=0)])
        self.assertIn("[answer] D1 discarded (note)", shown)
        self.assertIn("[context] D2: other options (note)", shown)
        self.assertNotIn("I do not follow", shown)

    def test_no_lead_tool_answers_or_refuses(self) -> None:
        self.ask()
        for action, fields in (
            ("discard", {"id": "D1"}),
            ("ask", {"id": "D1", "answer": {"choice": "discard"}}),
            ("ask", {"id": "D1", "choice": "discard"}),
            ("ask", {"id": "D1", "context": {"wants": ["options"]}}),
        ):
            before = self.dump()
            self.assertFalse(self.admin(action, **fields)["ok"], action)
            self.assertEqual(self.dump(), before)


class TestNextTurnLines(RefuseToolCase):
    def lines(self) -> list[str]:
        (result,) = self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD))
        text: str = result["context"] if result else ""
        self.assertLessEqual(len(text), LEAD_SUMMARY_MAX_CHARS)
        return [line for line in text.splitlines() if "operator" in line]

    def test_a_discard_is_named_as_one_until_the_lead_reads(self) -> None:
        for _ in range(3):
            self.ask()
        self.answer(AnswerItem(1, 1, "A"))
        self.discard(3)
        self.assertEqual(
            self.lines(), [f"- 2 decision answer(s) from the operator: D1, D3 (discarded); {NOTES}"]
        )
        self.read()
        self.assertEqual(self.lines(), [])

    def test_other_options_asks_for_new_ones(self) -> None:
        for _ in range(3):
            self.ask()
        self.refuse(2)
        self.assertEqual(
            self.lines(), [f"- The operator asks for other options on D2 before answering; {NEW_ONES}"]
        )
        self.request(1)
        self.request(3, batch="req-3")
        self.assertEqual(
            self.lines(),
            [
                "- The operator asks for more context on D1, D3 and for other options on D2 before "
                f"answering; {NEW_ONES}"
            ],
        )
        self.read()
        self.assertEqual(self.lines(), [])
        self.ask()
        self.refuse(4)
        self.assertEqual(
            self.lines(), [f"- The operator asks for other options on D4 before answering; {NEW_ONES}"]
        )

    def test_the_longest_lines_fit(self) -> None:
        for _ in range(50):
            self.ask()
        for n in range(1, 21):
            self.discard(n)
        for n in range(21, 36):
            self.request(n, batch=f"req-{n}")
        for n in range(36, 51):
            self.refuse(n)
        dropped = ", ".join(f"D{n} (discarded)" for n in range(1, 11))
        context, options = (", ".join(f"D{n}" for n in range(start, start + 10)) for start in (21, 36))
        self.assertEqual(
            self.lines(),
            [
                f"- 20 decision answer(s) from the operator: {dropped} (+10 more); {NOTES}",
                f"- The operator asks for more context on {context} (+5 more) and for other options on "
                f"{options} (+5 more) before answering; {NEW_ONES}",
            ],
        )


class TestCoordinatorRefusal(_SkillCase):
    skill = "coordinator"

    def rule(self, label: str) -> str:
        body = self.section("## Decisions for the operator")
        bullets = [line for line in body.splitlines() if line.startswith(f"- **{label}**")]
        self.assertEqual(len(bullets), 1, f"Expected one {label!r} bullet in {self.where}")
        return bullets[0]

    def test_other_options_means_new_ones(self) -> None:
        self.has_sentences(
            self.rule("Give the context the operator asks for."),
            "When `wants` has `options`, the operator refused every option: revise the Decision with new "
            "`options` and a new `recommendation`, not only with a longer explanation.",
        )

    def test_a_discard_carries_out_nothing_and_is_not_asked_again(self) -> None:
        self.has_sentences(
            self.rule("Act on each Decision id once."),
            "The choice `discard` means the operator closed the question: carry out none of its options and "
            "do not ask the same again.",
        )


if __name__ == "__main__":
    unittest.main()
