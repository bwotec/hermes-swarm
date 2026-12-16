"""Tests that the documented optional Plan shape passes core validation."""

from __future__ import annotations

import copy
import json
import re
import unittest
from pathlib import Path
from typing import Any

from swarm_board.core.models import FORBIDDEN_PLAN_KEYS, ValidationError, validate_plan

REPO_ROOT = Path(__file__).resolve().parents[2]
PLAN_SHAPE_DOC = REPO_ROOT / "docs" / "plan-shape.md"
JSON_FENCE_RE = re.compile(r"```json\n(.*?)\n```", re.DOTALL)


def _load_documented_plan() -> dict[str, Any]:
    text = PLAN_SHAPE_DOC.read_text(encoding="utf-8")
    blocks = JSON_FENCE_RE.findall(text)
    if len(blocks) != 1:
        raise AssertionError(f"Expected 1 json code block in {PLAN_SHAPE_DOC}, found {len(blocks)}")
    raw: object = json.loads(blocks[0])
    if not isinstance(raw, dict):
        raise AssertionError("Documented Plan example must be a JSON object")
    return {str(key): value for key, value in raw.items()}


class TestDocumentedPlanShape(unittest.TestCase):
    def test_documented_shape_passes_core_validator(self) -> None:
        plan = _load_documented_plan()
        self.assertIsInstance(plan.get("goal"), dict)
        self.assertIn("title", plan["goal"])
        self.assertIn("summary", plan["goal"])
        self.assertIsInstance(plan.get("threads"), list)
        self.assertGreaterEqual(len(plan["threads"]), 1)
        first_thread = plan["threads"][0]
        self.assertIsInstance(first_thread, dict)
        self.assertIn("title", first_thread)
        self.assertIn("goal", first_thread)
        self.assertIsInstance(first_thread.get("tasks"), list)
        self.assertGreaterEqual(len(first_thread["tasks"]), 1)
        first_task = first_thread["tasks"][0]
        self.assertIn("title", first_task)
        self.assertIn("owner", first_task)
        self.assertEqual(validate_plan(plan), plan)

    def test_plain_string_goal_variant_passes_core_validator(self) -> None:
        plan = copy.deepcopy(_load_documented_plan())
        plan["goal"] = "Make checkout reliable"
        self.assertEqual(validate_plan(plan), plan)

    def test_optional_thread_goal_and_unowned_task_pass_core_validator(self) -> None:
        plan = copy.deepcopy(_load_documented_plan())
        plan["threads"].append({"title": "Unowned follow-up", "tasks": [{"title": "Audit error copy"}]})
        self.assertEqual(validate_plan(plan), plan)

    def test_status_keys_inside_task_are_refused(self) -> None:
        base_plan = _load_documented_plan()
        for key in ("status", "state", "progress"):
            self.assertIn(key, FORBIDDEN_PLAN_KEYS)

        forbidden_variants = (*sorted(FORBIDDEN_PLAN_KEYS), " Status ", "STATE", "Progress")
        for key in forbidden_variants:
            bad = copy.deepcopy(base_plan)
            bad["threads"][0]["tasks"][0][key] = "running"
            with self.subTest(key=key), self.assertRaises(ValidationError):
                validate_plan(bad)

    def test_status_key_on_thread_is_refused(self) -> None:
        base_plan = _load_documented_plan()
        for key in ("status", "state", "progress"):
            bad = copy.deepcopy(base_plan)
            bad["threads"][0][key] = "Moving"
            with self.subTest(key=key), self.assertRaises(ValidationError):
                validate_plan(bad)


if __name__ == "__main__":
    unittest.main()
