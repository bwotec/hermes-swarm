"""Optional Plan thread/task ids and the identity rule in core validation."""

from __future__ import annotations

import copy
import unittest
from typing import Any

from swarm_board.core.models import ValidationError, validate_plan

ID_PLAN: dict[str, Any] = {
    "goal": "Ship it",
    "threads": [
        {
            "id": "build",
            "title": "Build",
            "tasks": [
                {"id": "parser", "title": "Parser", "owner": "impl-1"},
                {"id": "cli", "title": "CLI", "owner": "impl-2"},
            ],
        },
        {
            "id": "docs",
            "title": "Docs",
            "tasks": [{"title": "README", "owner": "docs-1"}],
        },
    ],
}


def _without_ids(plan: dict[str, Any]) -> dict[str, Any]:
    stripped = copy.deepcopy(plan)
    for thread in stripped["threads"]:
        thread.pop("id", None)
        for task in thread.get("tasks", []):
            task.pop("id", None)
    return stripped


class TestPlanOptionalIds(unittest.TestCase):
    def test_ids_on_threads_and_tasks_are_accepted_and_preserved(self) -> None:
        self.assertEqual(validate_plan(ID_PLAN), ID_PLAN)

    def test_plans_without_any_id_are_accepted_unchanged(self) -> None:
        no_ids = _without_ids(ID_PLAN)
        self.assertEqual(validate_plan(no_ids), no_ids)

    def test_legacy_plan_shapes_are_accepted_unchanged(self) -> None:
        legacy_plans: list[dict[str, Any]] = [
            {},
            {"goal": "Ship it"},
            {"goal": "Ship it", "tasks": {"impl-1": "parser"}},
            {"goal": "Ship it", "threads": ["storage", "redaction"]},
            {"goal": "Ship it", "threads": {"main": "work"}},
            {"goal": "Ship it", "threads": []},
        ]
        for plan in legacy_plans:
            with self.subTest(plan=plan):
                self.assertEqual(validate_plan(plan), plan)


class TestPlanIdentityRefusal(unittest.TestCase):
    def _assert_refused(self, plan: dict[str, Any], duplicate: str) -> None:
        with self.assertRaises(ValidationError) as ctx:
            validate_plan(plan)
        self.assertIn(duplicate, str(ctx.exception))

    def test_two_threads_with_the_same_id_are_refused(self) -> None:
        plan = copy.deepcopy(ID_PLAN)
        plan["threads"][1]["id"] = "build"
        self._assert_refused(plan, "build")

    def test_two_threads_with_the_same_title_are_refused_without_ids(self) -> None:
        plan = copy.deepcopy(ID_PLAN)
        for thread in plan["threads"]:
            thread.pop("id")
        plan["threads"][1]["title"] = "Build"
        self._assert_refused(plan, "Build")

    def test_a_thread_id_matching_another_thread_title_is_refused(self) -> None:
        plan = copy.deepcopy(ID_PLAN)
        plan["threads"][0].pop("id")
        plan["threads"][1]["id"] = "Build"
        plan["threads"][1]["title"] = "Docs"
        self._assert_refused(plan, "Build")

    def test_two_tasks_with_the_same_id_in_one_thread_are_refused(self) -> None:
        plan = copy.deepcopy(ID_PLAN)
        plan["threads"][0]["tasks"][1]["id"] = "parser"
        self._assert_refused(plan, "parser")

    def test_two_tasks_with_the_same_title_in_one_thread_are_refused(self) -> None:
        plan = copy.deepcopy(ID_PLAN)
        for task in plan["threads"][0]["tasks"]:
            task.pop("id")
        plan["threads"][0]["tasks"][1]["title"] = "Parser"
        self._assert_refused(plan, "Parser")

    def test_a_task_id_matching_another_task_title_in_one_thread_is_refused(self) -> None:
        plan = copy.deepcopy(ID_PLAN)
        plan["threads"][0]["tasks"][0].pop("id")
        plan["threads"][0]["tasks"][1]["id"] = "Parser"
        plan["threads"][0]["tasks"][1]["title"] = "CLI"
        self._assert_refused(plan, "Parser")

    def test_same_task_identity_in_two_different_threads_is_allowed(self) -> None:
        plan = copy.deepcopy(ID_PLAN)
        plan["threads"][1]["tasks"][0]["id"] = "parser"
        plan["threads"][1]["tasks"][0]["title"] = "Parser"
        self.assertEqual(validate_plan(plan), plan)

    def test_duplicate_label_only_threads_are_refused(self) -> None:
        self._assert_refused({"threads": ["Build", "Build"]}, "Build")


class TestPlanIdTypeValidation(unittest.TestCase):
    def test_non_string_and_blank_thread_ids_are_refused(self) -> None:
        bad_values: tuple[Any, ...] = (7, None, True, [], "", "   ")
        for bad in bad_values:
            plan = copy.deepcopy(ID_PLAN)
            plan["threads"][0]["id"] = bad
            with self.subTest(id=bad):
                with self.assertRaises(ValidationError) as ctx:
                    validate_plan(plan)
                self.assertIn("id", str(ctx.exception))

    def test_non_string_and_blank_task_ids_are_refused(self) -> None:
        bad_values: tuple[Any, ...] = (7, None, False, {}, "", "   ")
        for bad in bad_values:
            plan = copy.deepcopy(ID_PLAN)
            plan["threads"][0]["tasks"][0]["id"] = bad
            with self.subTest(id=bad):
                with self.assertRaises(ValidationError) as ctx:
                    validate_plan(plan)
                self.assertIn("id", str(ctx.exception))


if __name__ == "__main__":
    unittest.main()
