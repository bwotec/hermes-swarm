"""One short advice for a call that brings a label over the guide length; nothing is refused or cut."""

from __future__ import annotations

import unittest
from pathlib import Path
from typing import Any

from swarm_board.core.plan_labels import long_labels, word_count
from tests.hermes.test_tools import AdminTestCase

REPO_ROOT = Path(__file__).resolve().parents[2]
LONG_TASK = "Rewrite the whole checkout form with tests"


def plan(
    *tasks: str, goal: Any = "Make checkout reliable", thread: str = "Form", **extra: Any
) -> dict[str, Any]:
    entries = [{"title": title, "owner": "impl-1"} for title in tasks]
    return {"goal": goal, "threads": [{"title": thread, "tasks": entries, **extra}]}


class TestWordCount(unittest.TestCase):
    def test_portuguese_and_english_count_the_same_way(self) -> None:
        for text, words in (
            ("Rewrite the checkout form", 4),
            ("Reescrever o formulário de compra", 5),
            ("  Two\n words\t", 2),
            ("d'água, guarda-chuva e pão", 4),
            ("Don't re-run it", 3),
            ("Rename & routes — part 2 / 3", 5),
            ("src/api/handlers.py", 1),
            ("Ac\u0327a\u0303o e reac\u0327a\u0303o", 3),
            ("… — 🐜", 0),
            ("", 0),
        ):
            with self.subTest(text=text):
                self.assertEqual(word_count(text), words)


class TestLongLabels(unittest.TestCase):
    def test_each_kind_has_its_length_and_the_length_itself_is_fine(self) -> None:
        for kind, most, build in (
            ("goal title", 8, lambda text: {"goal": {"title": text}}),
            ("goal title", 8, lambda text: {"goal": text}),
            ("summary", 12, lambda text: {"goal": {"summary": text}}),
            ("thread title", 4, lambda text: {"threads": [{"title": text}]}),
            ("thread title", 4, lambda text: {"threads": [text]}),
            ("task", 6, lambda text: {"threads": [{"title": "T", "tasks": [{"title": text}]}]}),
            ("task", 6, lambda text: {"threads": [{"title": "T", "tasks": [text]}]}),
            ("task", 6, lambda text: {"tasks": {"impl-1": text}}),
            ("task", 6, lambda text: {"tasks": [{"title": text}, text]}),
        ):
            fits = " ".join(["word"] * most)
            with self.subTest(kind=kind, plan=build("x")):
                self.assertEqual(long_labels({}, build(fits)), [])
                self.assertEqual(long_labels({}, build(f"{fits} more")), [(kind, f"{fits} more")])

    def test_ids_names_and_thread_goals_are_not_judged(self) -> None:
        words = "one two three four five six seven eight nine ten eleven twelve thirteen"
        task = {"id": words, "title": "Short", "owner": words}
        value = {"threads": [{"id": words, "title": "Short", "goal": words, "tasks": [task]}], "note": words}
        self.assertEqual(long_labels({}, value), [])

    def test_a_label_that_was_there_is_old_wherever_it_moves(self) -> None:
        old = plan(LONG_TASK)
        moved = {"threads": [{"title": "Other", "tasks": [{"id": "a", "title": f" {LONG_TASK}\n"}]}]}
        self.assertEqual(long_labels(old, moved), [])
        self.assertEqual(long_labels(old, plan(f"{LONG_TASK} too")), [("task", f"{LONG_TASK} too")])
        self.assertEqual(
            long_labels(old, {"goal": {"summary": "x"}, "threads": [LONG_TASK]}),
            [("thread title", LONG_TASK)],
        )

    def test_a_plan_of_any_form_raises_nothing(self) -> None:
        values: tuple[dict[str, Any], ...] = (
            {},
            {"goal": 3, "threads": 4, "tasks": 5},
            {"goal": None, "threads": [None, 7, {"tasks": {}}]},
        )
        for value in values:
            self.assertEqual(long_labels(value, value), [])


class AdviceCase(AdminTestCase):
    def advice(self, answer: dict[str, Any]) -> list[str]:
        self.assertTrue(answer["ok"], answer)
        self.assertFalse([w for w in answer.get("warnings", []) if "over 6" in w or "acima de" in w])
        return [
            n for n in answer.get("notes", []) if n.startswith(("Long for the pane", "Longo para o painel"))
        ]

    def begin(self, value: dict[str, Any]) -> dict[str, Any]:
        return self.start([{"name": "impl-1", "role": "worker"}], plan=value)

    def revise(self, value: dict[str, Any]) -> dict[str, Any]:
        return self.admin({"action": "plan", "plan": value})


class TestTheAdvice(AdviceCase):
    def test_start_says_it_in_one_line_for_all_labels_and_stores_them_whole(self) -> None:
        summary = "A summary that goes on and on until it has more than twelve words"
        value = plan(
            LONG_TASK, "Ask the operator which of both forms stays", goal={"title": "Ok", "summary": summary}
        )
        answer = self.begin(value)
        self.assertEqual(
            self.advice(answer),
            [
                "Long for the pane: 1 summary over 12 words, 2 task labels over 6 words, such as "
                f'"{summary[:59]}…". All are stored whole; use fewer words in the next labels.'
            ],
        )
        self.assertEqual(self.revise(value)["plan"], value)

    def test_short_labels_get_none(self) -> None:
        self.assertEqual(self.advice(self.begin(plan("Rewrite the form"))), [])
        answer = self.revise(plan("Rewrite the form", "Test the form"))
        self.assertNotIn("notes", answer)

    def test_a_revision_judges_only_new_and_changed_labels(self) -> None:
        self.begin(plan(LONG_TASK))
        self.assertEqual(self.advice(self.revise(plan(LONG_TASK, "Test the form"))), [])
        (line,) = self.advice(self.revise(plan(LONG_TASK, "Then test every field of the new form")))
        self.assertIn("1 task label over 6 words", line)
        self.assertIn("Then test every field of the new form", line)

    def test_enlist_judges_the_labels_that_it_adds(self) -> None:
        self.begin(plan(LONG_TASK))
        short = {"name": "impl-2", "role": "worker", "thread": "Form", "task": "Test the form"}
        self.assertEqual(self.advice(self.admin({"action": "enlist", "members": [short]})), [])
        long = {"name": "impl-3", "role": "worker", "thread": "Everything about the new form", "task": "Look"}
        (line,) = self.advice(self.admin({"action": "enlist", "members": [long]}))
        self.assertIn("1 thread title over 4 words", line)

    def test_a_swarm_without_a_plan_gets_none(self) -> None:
        self.assertEqual(self.advice(self.start([])), [])

    def test_the_advice_follows_the_language_of_the_plugin(self) -> None:
        self.ctx.set_setting("language", "pt-BR")
        (line,) = self.advice(self.begin(plan("Reescrever o formulário de compra com testes")))
        self.assertEqual(
            line,
            "Longo para o painel: 1 tarefa acima de 6 palavras, como "
            '"Reescrever o formulário de compra com testes". Tudo foi guardado inteiro; '
            "use menos palavras nos próximos rótulos.",
        )


class TestTheGuide(AdminTestCase):
    def test_the_parameter_and_the_guide_name_the_lengths(self) -> None:
        properties = self.ctx.tools["swarm_admin"].schema["parameters"]["properties"]
        self.assertEqual(
            properties["plan"]["description"],
            "start/plan: structured Plan (no status fields). Words: goal title 4-8, summary up to 12, "
            "thread title 1-4, task 2-6. owner of a task: a Member name, or a list when several must "
            "deliver it. Optional stage of the whole team, which only you move: "
            '{"name": "Review", "position": 3, "total": 3}',
        )
        guide = (REPO_ROOT / "docs" / "plan-shape.md").read_text(encoding="utf-8")
        for length in (
            "goal title 4 to 8 words",
            "summary up to 12",
            "thread title 1 to 4",
            "task title 2 to 6",
        ):
            self.assertIn(length, guide)
