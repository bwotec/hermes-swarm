"""Tests for structural allowlist audit serialization and plan metadata hashing."""

from __future__ import annotations

import hashlib
import json
import unittest
from typing import Any

from swarm_board.core import redact as redact_module
from swarm_board.core.redact import (
    DEFAULT_AUDIT_JSON_MAX_BYTES,
    plan_audit_summary,
    serialize_audit_detail,
)


class TestPlanAuditSummary(unittest.TestCase):
    def test_emits_only_structural_hash_and_counts_with_zero_caller_strings(self) -> None:
        secret_key = "api_key_secret_field"
        secret_val = "live-supersecret-1234567890"
        plan = {
            "goal": f"Rotate {secret_val}",
            secret_key: "Basic dXNlcjpzZWNyZXQ=",
            "tasks": {"impl-1": "db_password=hunter2", "verifier": "check #1"},
            "threads": ["auth", "secret-thread-name"],
        }

        summary = plan_audit_summary(plan)

        canonical = json.dumps(
            plan, ensure_ascii=False, allow_nan=False, separators=(",", ":"), sort_keys=True
        ).encode("utf-8")
        self.assertEqual(
            summary,
            {
                "plan_sha256": hashlib.sha256(canonical).hexdigest(),
                "key_count": 4,
                "task_count": 2,
                "thread_count": 2,
                "byte_size": len(canonical),
            },
        )
        serialized = json.dumps(summary)
        for forbidden in (secret_key, secret_val, "dXNlcjpzZWNyZXQ=", "hunter2", "secret-thread-name"):
            with self.subTest(forbidden=forbidden):
                self.assertNotIn(forbidden, serialized)

    def test_handles_list_tasks_mapping_threads_and_non_container_values(self) -> None:
        self.assertEqual(plan_audit_summary({})["key_count"], 0)
        self.assertEqual(plan_audit_summary({})["task_count"], 0)
        self.assertEqual(plan_audit_summary({})["thread_count"], 0)

        summary = plan_audit_summary({"tasks": ["t1", "t2", "t3"], "threads": {"main": "x"}})
        self.assertEqual(summary["task_count"], 3)
        self.assertEqual(summary["thread_count"], 1)

        non_container = plan_audit_summary({"tasks": "not-a-list", "threads": 42})
        self.assertEqual(non_container["task_count"], 0)
        self.assertEqual(non_container["thread_count"], 0)

    def test_removes_legacy_regex_redaction_api(self) -> None:
        for removed in ("redact_text", "redact_value", "redact_json_detail", "REDACTED"):
            with self.subTest(removed=removed):
                self.assertFalse(hasattr(redact_module, removed))


class TestSerializeAuditDetail(unittest.TestCase):
    def test_serializes_safe_primitives_and_lists_compactly(self) -> None:
        detail = {
            "count": 2,
            "members": ["impl-1", "verifier"],
            "has_summary": True,
            "surface": None,
            "ratio": 0.5,
            "tags": ("a", 1, False, None),
        }

        serialized = serialize_audit_detail(detail)

        self.assertEqual(
            serialized,
            '{"count":2,"has_summary":true,"members":["impl-1","verifier"],"ratio":0.5,"surface":null,"tags":["a",1,false,null]}',
        )

    def test_rejects_nested_mappings_arbitrary_objects_non_finite_floats_and_invalid_utf8(
        self,
    ) -> None:
        invalid_details: list[dict[str, Any]] = [
            {"nested": {"k": "v"}},
            {"items": [{"name": "impl-1"}]},
            {"obj": object()},
            {"nan_val": float("nan")},
            {"inf_val": float("inf")},
            {"ninf_val": float("-inf")},
            {"list_nan": [1.0, float("nan")]},
            {"bad_utf8": "\ud800"},
        ]
        for detail in invalid_details:
            with self.subTest(detail=detail), self.assertRaises((TypeError, ValueError)):
                serialize_audit_detail(detail)

        with self.assertRaises(TypeError):
            serialize_audit_detail({1: "non-string-key"})  # type: ignore[dict-item]

    def test_truncates_cleanly_when_max_bytes_exceeded(self) -> None:
        oversized = {"members": [f"member-{i}" for i in range(400)]}

        serialized = serialize_audit_detail(oversized, max_bytes=DEFAULT_AUDIT_JSON_MAX_BYTES)
        self.assertEqual(serialized, '{"_truncated":true}')
        self.assertLessEqual(len(serialized.encode("utf-8")), DEFAULT_AUDIT_JSON_MAX_BYTES)

        tiny = serialize_audit_detail({"member": "impl-1", "count": 1}, max_bytes=20)
        self.assertEqual(tiny, '{"_truncated":true}')


if __name__ == "__main__":
    unittest.main()
