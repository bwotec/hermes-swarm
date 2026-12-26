"""The subject and the items of a Decision in the list the pane reads."""

from __future__ import annotations

from typing import Any

from .test_decisions_553 import _DecisionCase


class TestSubjectInTheList(_DecisionCase):
    def listed(self) -> list[dict[str, Any]]:
        decisions: list[dict[str, Any]] = self.get_ok(f"/swarms/{self.sid}/decisions")["decisions"]
        return decisions

    def test_only_a_decision_that_has_a_subject_names_it(self) -> None:
        self.ask(subject='Ação "x" @all #1', blocks=["D4", "issue 573"])
        self.ask(blocks="the release")
        named, plain = self.listed()
        self.assertEqual((named["subject"], named["blocks"]), ('Ação "x" @all #1', "D4\nissue 573"))
        self.assertNotIn("subject", plain)
        self.assertEqual(set(named) - set(plain), {"subject"})
        self.assertEqual(plain["blocks"], "the release")

    def test_a_classification_reaches_a_pane_that_has_the_list(self) -> None:
        self.ask()
        path = f"/swarms/{self.sid}/decisions"
        rev = str(self.get_ok(path)["rev"])
        before = self.listed()[0]
        self.board().revise_decision(self.sid, 1, {"subject": "Tests"})
        self.assertNotIn("unchanged", self.get_ok(path, rev=rev))
        self.assertEqual(self.listed()[0], {**before, "subject": "Tests"})
        self.assertEqual(self.get_ok(f"/swarms/{self.sid}")["open_decisions"], 1)
