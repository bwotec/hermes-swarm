"""Tests for counting nested Plan thread tasks in plan_audit_summary and History rows."""

from __future__ import annotations

import json
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from typing import Any, NamedTuple

from swarm_board.core.board import SwarmBoard
from swarm_board.core.models import SwarmSpec
from swarm_board.core.redact import plan_audit_summary, serialize_audit_detail

_EXPECTED_SUMMARY_KEYS: frozenset[str] = frozenset(
    {"plan_sha256", "key_count", "task_count", "thread_count", "byte_size"}
)


class _CountCase(NamedTuple):
    name: str
    plan: dict[str, Any]
    task_count: int
    thread_count: int


def _malformed_threads(prefix: str) -> tuple[list[dict[str, Any]], tuple[str, ...]]:
    s_val, m_key, m_val = f"{prefix}_STR_TASKS", f"{prefix}_MAP_K", f"{prefix}_MAP_V"
    threads: list[dict[str, Any]] = []
    markers: list[str] = [s_val, m_key, m_val]
    for kind, bad in (("STR", s_val), ("MAP", {m_key: m_val}), ("NONE", None)):
        title, goal = f"{prefix}_{kind}_TITLE", f"{prefix}_{kind}_GOAL"
        threads.append({"title": title, "goal": goal, "tasks": bad})
        markers.extend((title, goal))
    return threads, tuple(markers)


class TestPlanAuditSummaryTaskCount(unittest.TestCase):
    def test_documented_thread_example_counts_one_task(self) -> None:
        # Copied from the minimal valid Plan example in docs/plan-shape.md.
        plan: dict[str, Any] = {
            "goal": {"title": "Make checkout reliable", "summary": "One muted line under the title."},
            "threads": [
                {
                    "title": "Checkout form",
                    "goal": "Keep input predictable",
                    "tasks": [{"title": "Rewrite checkout form", "owner": "impl-1"}],
                }
            ],
        }
        summary = plan_audit_summary(plan)
        self.assertEqual(summary["task_count"], 1)
        self.assertEqual(summary["thread_count"], 1)

    def test_plan_shapes_and_malformed_threads_count_tasks(self) -> None:
        two_threads: list[dict[str, Any]] = [
            {"title": "Core", "tasks": [{"title": "Count tasks", "owner": "impl-1"}]},
            {"title": "Tests", "tasks": [{"title": "Unit tests"}, {"title": "History rows"}]},
        ]
        nested_task: dict[str, Any] = {"title": "Parent", "tasks": [{"title": "Sub A"}, {"title": "Sub B"}]}
        bad_scalars: list[Any] = ["label-only", 42, None, [{"tasks": ["ignored"]}], {"title": "No tasks"}]
        bad_tasks = [{"title": "Bad", "tasks": v} for v in ({"a": "b", "c": "d"}, "not-a-list", 99, None)]
        valid_thread: dict[str, Any] = {"title": "Valid", "tasks": [{"title": "T1"}, {"title": "T2"}]}
        mixed_malformed: list[Any] = [*bad_scalars, *bad_tasks, valid_thread]
        cases: tuple[_CountCase, ...] = (
            _CountCase("map_top_and_threads", {"tasks": {"a": "x", "b": "y"}, "threads": two_threads}, 5, 2),
            _CountCase("list_top_and_threads", {"tasks": ["x", "y"], "threads": two_threads}, 5, 2),
            _CountCase("non_obj_tasks", {"threads": [{"title": "M", "tasks": ["s", 7, None, [1]]}]}, 4, 1),
            _CountCase("one_level_only", {"threads": [{"title": "Checkout", "tasks": [nested_task]}]}, 1, 1),
            _CountCase("top_level_mapping", {"tasks": {"impl-1": "build", "verifier": "check"}}, 2, 0),
            _CountCase("top_level_list", {"tasks": ["t1", "t2", "t3"]}, 3, 0),
            _CountCase("label_only_threads", {"threads": ["storage", "redaction"]}, 0, 2),
            _CountCase("mapping_threads_scalar", {"threads": {"main": "x"}}, 0, 1),
            _CountCase("mapping_threads_nested", {"threads": {"main": {"tasks": ["t1", "t2"]}}}, 0, 1),
            _CountCase("empty_plan", {}, 0, 0),
            _CountCase("mixed_malformed_threads", {"threads": mixed_malformed}, 2, 10),
            _CountCase("bad_threads_str", {"tasks": ["t1", "t2"], "threads": "not-a-list"}, 2, 0),
            _CountCase("bad_threads_int", {"tasks": ["t1", "t2"], "threads": 7}, 2, 0),
            _CountCase("bad_threads_none", {"tasks": ["t1", "t2"], "threads": None}, 2, 0),
        )
        for case in cases:
            with self.subTest(case=case.name):
                summary = plan_audit_summary(case.plan)
                self.assertEqual(frozenset(summary.keys()), _EXPECTED_SUMMARY_KEYS)
                self.assertEqual(summary["task_count"], case.task_count)
                self.assertEqual(summary["thread_count"], case.thread_count)

    def test_summary_holds_no_plan_string(self) -> None:
        bad_threads, bad_markers = _malformed_threads("MK_SUM_BAD")
        valid_m = ("MK_GOAL_T", "MK_GOAL_S", "MK_TH_T", "MK_TH_G", "MK_TK_T", "MK_TK_O", "MK_EK", "MK_EV")
        plan: dict[str, Any] = {
            "goal": {"title": "MK_GOAL_T", "summary": "MK_GOAL_S"},
            "threads": [
                {"title": "MK_TH_T", "goal": "MK_TH_G", "tasks": [{"title": "MK_TK_T", "owner": "MK_TK_O"}]},
                *bad_threads,
            ],
            "MK_EK": "MK_EV",
        }
        summary = plan_audit_summary(plan)
        self.assertEqual(frozenset(summary.keys()), _EXPECTED_SUMMARY_KEYS)
        for key, value in summary.items():
            if key == "plan_sha256":
                self.assertIsInstance(value, str)
                assert isinstance(value, str)
                self.assertRegex(value, r"\A[0-9a-f]{64}\Z")
            else:
                self.assertIsInstance(value, int)
                self.assertNotIsInstance(value, bool)
        self.assertEqual((summary["task_count"], summary["thread_count"], summary["key_count"]), (1, 4, 3))
        raw_json, audit_json = json.dumps(summary), serialize_audit_detail(summary)
        for marker in (*valid_m, *bad_markers):
            with self.subTest(marker=marker):
                self.assertNotIn(marker, raw_json)
                self.assertNotIn(marker, audit_json)


class TestHistoryPlanTaskCount(unittest.TestCase):
    def test_history_rows_store_nested_count(self) -> None:
        start_bad, start_bad_m = _malformed_threads("MK_START_BAD")
        rev_bad, rev_bad_m = _malformed_threads("MK_REV_BAD")
        start_m = ("MK_S_GOAL_T", "MK_S_GOAL_S", "MK_S_THR_T", "MK_S_TASK_T", "MK_S_TASK_O")
        rev_m = ("MK_R_TOP", "MK_R_TA", "MK_R_KA", "MK_R_TB", "MK_R_KB1", "MK_R_KB2", "MK_R_EK", "MK_R_EV")
        initial_plan: dict[str, Any] = {
            "goal": {"title": "MK_S_GOAL_T", "summary": "MK_S_GOAL_S"},
            "threads": [
                {"title": "MK_S_THR_T", "tasks": [{"title": "MK_S_TASK_T", "owner": "MK_S_TASK_O"}]},
                *start_bad,
            ],
        }
        revised_plan: dict[str, Any] = {
            "tasks": {"impl-1": "MK_R_TOP", "verifier": "check-history"},
            "threads": [
                {"title": "MK_R_TA", "tasks": [{"title": "MK_R_KA", "owner": "impl-1"}]},
                {"title": "MK_R_TB", "tasks": [{"title": "MK_R_KB1", "owner": "a"}, {"title": "MK_R_KB2"}]},
                *rev_bad,
            ],
            "MK_R_EK": "MK_R_EV",
        }
        with tempfile.TemporaryDirectory(prefix="swarm-board-plan-count-", dir="/var/tmp") as tmpdir:
            db_path = Path(tmpdir) / "profile" / "swarm.db"
            board = SwarmBoard(db_path)
            swarm = board.create_swarm(
                SwarmSpec(
                    title="Plan Task Count History",
                    lead_session_id="lead-plan-count",
                    lead_conversation_id="conv-plan-count",
                    plan=initial_plan,
                )
            )
            board.update_plan(swarm.id, revised_plan)
            sql = "SELECT action, detail_redacted_json FROM audit_events WHERE swarm_id = ? ORDER BY id ASC"
            with closing(sqlite3.connect(db_path)) as conn:
                rows = conn.execute(sql, (swarm.id,)).fetchall()
        self.assertEqual([str(action) for action, _ in rows], ["swarm_start", "plan_revision"])
        raw_by_action = {str(action): str(raw) for action, raw in rows}
        for action, raw in raw_by_action.items():
            for marker in (*start_m, *rev_m, *start_bad_m, *rev_bad_m):
                with self.subTest(action=action, marker=marker):
                    self.assertNotIn(marker, raw)
        for action, expected in (("swarm_start", (1, 4)), ("plan_revision", (5, 5))):
            detail = json.loads(raw_by_action[action])
            self.assertEqual((detail["task_count"], detail["thread_count"]), expected)


if __name__ == "__main__":
    unittest.main()
