"""Tests for core domain models, constants, and boundary validators."""

from __future__ import annotations

import unittest
from typing import Any

from swarm_board.core.models import (
    COORDINATOR_NAME,
    MAX_POST_BYTES,
    ValidationError,
    validate_member_name,
    validate_plan,
    validate_post_text,
)


class TestMemberNameValidation(unittest.TestCase):
    def test_accepts_valid_member_names(self) -> None:
        for name in ("a", "worker-1", "impl_2", "scout-a9_b", "a" * 24):
            self.assertEqual(validate_member_name(name), name)

    def test_rejects_invalid_format_and_length(self) -> None:
        invalid = [
            "",
            " ",
            "-lead",
            "_worker",
            "Worker-1",
            "worker 1",
            "worker.1",
            "worker@1",
            "impl-1\n",
            "a" * 25,
        ]
        for bad in invalid:
            with self.subTest(bad=bad), self.assertRaises(ValidationError):
                validate_member_name(bad)

    def test_rejects_reserved_names_and_coordinator_by_default(self) -> None:
        for reserved in ("all", "here", "main", "system", COORDINATOR_NAME):
            with self.subTest(reserved=reserved), self.assertRaises(ValidationError):
                validate_member_name(reserved)

    def test_allows_coordinator_only_when_explicitly_permitted(self) -> None:
        self.assertEqual(
            validate_member_name(COORDINATOR_NAME, allow_coordinator=True),
            COORDINATOR_NAME,
        )


class TestPostTextValidation(unittest.TestCase):
    def test_accepts_text_up_to_4096_utf8_bytes(self) -> None:
        exact_ascii = "x" * MAX_POST_BYTES
        self.assertEqual(validate_post_text(exact_ascii), exact_ascii)
        # 1024 four-byte emoji characters == 4096 UTF-8 bytes
        exact_multibyte = "\U0001f680" * 1024
        self.assertEqual(len(exact_multibyte.encode("utf-8")), MAX_POST_BYTES)
        self.assertEqual(validate_post_text(exact_multibyte), exact_multibyte)

    def test_rejects_empty_and_oversized_utf8_posts(self) -> None:
        for bad in ("", "   \n\t  ", "x" * (MAX_POST_BYTES + 1), ("\U0001f680" * 1024) + "a"):
            with self.subTest(size=len(bad.encode("utf-8"))), self.assertRaises(ValidationError):
                validate_post_text(bad)


class TestPlanValidation(unittest.TestCase):
    def test_accepts_structured_plan_without_status_keys(self) -> None:
        plan = {
            "goal": "Ship durable SQLite core",
            "tasks": {"impl-1": "schema + WAL", "verifier-1": "concurrency tests"},
            "threads": ["storage", "redaction"],
        }
        self.assertEqual(validate_plan(plan), plan)

    def test_rejects_status_tracking_top_level_keys(self) -> None:
        for forbidden in ("status", "statuses", "member_status", "member_statuses", "state", "progress"):
            with self.subTest(key=forbidden), self.assertRaises(ValidationError):
                validate_plan({"goal": "x", forbidden: {"impl-1": "done"}})

    def test_recursively_rejects_nested_status_keys_and_non_string_keys(self) -> None:
        nested_valid = {
            "tasks": {"impl-1": {"label": "build db"}},
            "steps": [{"name": "schema"}, {"name": "tests"}],
        }
        self.assertEqual(validate_plan(nested_valid), nested_valid)

        rejected_cases: list[dict[str, Any]] = [
            {"tasks": {"impl-1": {"status": "done"}}},
            {"steps": [{"name": "db", " Progress ": 50}]},
            {"waves": [[{"member_statuses": {"impl-1": "running"}}]]},
            {"tasks": {1: "build db"}},
        ]
        for bad in rejected_cases:
            with self.subTest(bad=bad), self.assertRaises(ValidationError):
                validate_plan(bad)

    def test_rejects_non_json_serializable_values(self) -> None:
        with self.assertRaises(ValidationError):
            validate_plan({"goal": "x", "bad": float("nan")})
        with self.assertRaises(ValidationError):
            validate_plan({"goal": "x", "bad": {1, 2}})


if __name__ == "__main__":
    unittest.main()
