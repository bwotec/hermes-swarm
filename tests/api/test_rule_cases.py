"""The engine shows what the shared stories expect, and the answers that the pane is tested with are its own.

The other reader of tests/fixtures/rule-cases.json is tests/desktop/rule-cases.test.mjs.
"""

from __future__ import annotations

import json
import unittest
from collections import Counter
from typing import Any

from swarm_board.core.models import COORDINATOR_NAME
from tests.rule_cases import ANSWERS_PATH, load_cases, play_all


class TestRuleCases(unittest.TestCase):
    answers: dict[str, dict[str, Any]]

    @classmethod
    def setUpClass(cls) -> None:
        cls.answers = play_all()

    def test_each_rule_has_cases_and_each_case_a_document(self) -> None:
        cases = load_cases()
        self.assertEqual(len(self.answers), len(cases), "two cases have one name")
        rules = Counter(case["rule"] for case in cases)
        self.assertEqual(
            set(rules), {"markers", "verdicts", "waits", "failures", "decisions", "tasks", "reach"}
        )
        self.assertEqual([case["case"] for case in cases if not case.get("from")], [])

    def test_the_state_the_verdict_and_the_waits_of_every_member(self) -> None:
        for case in load_cases():
            rows = {row["name"]: row for row in self.answers[case["case"]]["overview"]}
            del rows[COORDINATOR_NAME]
            with self.subTest(case=case["case"]):
                self.assertEqual(set(rows), set(case["expect"]["members"]))
            for name, wanted in case["expect"]["members"].items():
                if "words" in wanted:
                    continue
                row = rows[name]
                with self.subTest(case=case["case"], member=name):
                    self.assertEqual(
                        (row["state"], row["state_reason"], row["waiting_on"], row.get("failure_kind")),
                        (
                            wanted["state"],
                            wanted.get("reason"),
                            wanted.get("waiting_on", []),
                            wanted.get("failure"),
                        ),
                    )
                    if "verdict" in wanted:
                        self.assertEqual(row["verdict"], wanted["verdict"])
                    if "run_open" in wanted:
                        self.assertEqual(row["run_state"] == "running", wanted["run_open"])

    def test_the_owner_and_the_state_of_every_task(self) -> None:
        for case in load_cases():
            if "threads" in case["expect"]:
                with self.subTest(case=case["case"]):
                    self.assertEqual(self.answers[case["case"]]["threads"], case["expect"]["threads"])

    def test_the_decisions_that_wait_for_the_operator(self) -> None:
        for case in load_cases():
            if "open_decisions" in case["expect"]:
                with self.subTest(case=case["case"]):
                    self.assertEqual(
                        self.answers[case["case"]]["open_decisions"], case["expect"]["open_decisions"]
                    )

    def test_a_post_to_everyone_is_unread_for_the_members_it_reached(self) -> None:
        for case in load_cases():
            if "reach" not in case["expect"]:
                continue
            for row in self.answers[case["case"]]["overview"]:
                name = row["name"]
                if name == COORDINATOR_NAME:
                    continue
                reached = case["expect"]["reach"].get(f"{COORDINATOR_NAME}->{name}", 0)
                wanted, _ = case["expect"].get("unread", {}).get(name, (reached, None))
                with self.subTest(case=case["case"], member=name):
                    self.assertEqual(row["unread_mentions"], wanted)

    def test_the_recorded_answers_are_those_of_this_engine(self) -> None:
        recorded = json.loads(ANSWERS_PATH.read_text(encoding="utf-8"))
        self.assertEqual(list(recorded), list(self.answers))
        for name, answer in self.answers.items():
            with self.subTest(case=name):
                self.assertEqual(recorded[name], answer, "python3 -m tests.rule_cases records them again")


if __name__ == "__main__":
    unittest.main()
