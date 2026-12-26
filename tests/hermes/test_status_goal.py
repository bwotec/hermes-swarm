"""Status goal resolution: status surfaces follow the Plan's goal using the pane's rule."""

from __future__ import annotations

import sqlite3
import unittest
from dataclasses import replace
from typing import Any, cast
from unittest import mock

from swarm_board.core import SwarmBoard
from swarm_board.core.projection import read_snapshot
from swarm_board.core.redact import plan_audit_summary
from swarm_board.hermes.config import read_settings
from swarm_board.hermes.status import status_view
from tests.hermes.fake_ctx import subagent_start_payload
from tests.hermes.test_commands import LEAD, CommandCase


def _goal_line(status_text: str) -> str:
    matches = [line for line in status_text.splitlines() if line.startswith("Goal:")]
    if len(matches) != 1:
        raise AssertionError(f"Expected exactly one Goal line, got {matches!r} in:\n{status_text}")
    return matches[0]


class StatusGoalCase(CommandCase):
    def start_swarm_with_goal(self, *, goal: str | None = "Add /swarm-board") -> str:
        args: dict[str, Any] = {
            "action": "start",
            "title": "Ship the slash command",
            "members": [{"name": "impl-1", "role": "worker", "option": "code"}],
        }
        if goal is not None:
            args["goal"] = goal
        result = self.ctx.call_as_lead("swarm_admin", args, session_id=LEAD)
        self.assertTrue(result["ok"], result)
        return str(result["swarm_id"])

    def checkin_member(self, swarm_id: str, member: str = "impl-1") -> None:
        self.ctx.fire(
            "subagent_start",
            **subagent_start_payload(
                parent_session_id=LEAD,
                child_subagent_id="sa-0-impl",
                child_session_id="",
                child_goal=f"[swarm:{swarm_id} member:{member}]",
            ),
        )
        checked = self.ctx.call_as_child(
            "swarm_read",
            {"action": "checkin", "swarm_id": swarm_id, "member": member},
            session_id="child-impl",
            conversation_id=LEAD,
            task_id="sa-0-impl",
        )
        self.assertTrue(checked["ok"], checked)

    def revise_plan(self, plan: dict[str, Any]) -> dict[str, Any]:
        result = self.ctx.call_as_lead(
            "swarm_admin",
            {"action": "plan", "plan": plan},
            session_id=LEAD,
        )
        self.assertTrue(result["ok"], result)
        return result

    def read_three_goals(self) -> tuple[str | None, str | None, str]:
        full = {"action": "status", "detail": "full"}
        admin_status = self.ctx.call_as_lead("swarm_admin", full, session_id=LEAD)
        self.assertTrue(admin_status["ok"], admin_status)
        read_status = self.ctx.call_as_child(
            "swarm_read",
            full,
            session_id="child-impl",
            conversation_id=LEAD,
            task_id="sa-0-impl",
        )
        self.assertTrue(read_status["ok"], read_status)
        slash_out = self.swarm_board("status")
        return (
            cast(str | None, admin_status["swarm"]["goal"]),
            cast(str | None, read_status["status"]["swarm"]["goal"]),
            _goal_line(slash_out),
        )


class TestStatusGoal(StatusGoalCase):
    def test_plan_revision_updates_goal_across_all_three_status_entry_points(self) -> None:
        swarm_id = self.start_swarm()
        self.checkin_member(swarm_id)
        self.assertEqual(
            self.read_three_goals(),
            ("Add /swarm-board", "Add /swarm-board", "Goal: Add /swarm-board"),
        )

        self.revise_plan({"goal": {"title": "Revised goal", "summary": "one line"}, "threads": []})

        admin_goal, read_goal, slash_line = self.read_three_goals()
        self.assertEqual(admin_goal, "Revised goal")
        self.assertEqual(read_goal, "Revised goal")
        self.assertEqual(slash_line, "Goal: Revised goal")

    def test_plain_string_plan_goal_is_returned_verbatim(self) -> None:
        swarm_id = self.start_swarm()
        self.checkin_member(swarm_id)

        for goal_text in ("Ship v1 hardening", "   "):
            with self.subTest(goal_text=goal_text):
                self.revise_plan({"goal": goal_text, "threads": []})
                self.assertEqual(
                    self.read_three_goals(),
                    (goal_text, goal_text, f"Goal: {goal_text}"),
                )

    def test_object_plan_goal_picks_first_string_of_title_label_name_id(self) -> None:
        swarm_id = self.start_swarm()
        self.checkin_member(swarm_id)

        cases: list[tuple[dict[str, Any], str]] = [
            (
                {"title": "From title", "label": "From label", "name": "From name", "id": "From id"},
                "From title",
            ),
            ({"label": "From label", "name": "From name", "id": "From id"}, "From label"),
            ({"name": "From name", "id": "From id"}, "From name"),
            ({"id": "From id"}, "From id"),
            ({"title": 123, "label": "Label beats int title"}, "Label beats int title"),
            ({"title": None, "label": False, "name": "Name beats null/bool"}, "Name beats null/bool"),
            ({"title": ["x"], "id": "Id beats list title"}, "Id beats list title"),
            # No string in title/label/name/id falls through to JSON.stringify like planText.
            ({"summary": "only summary"}, '{"summary":"only summary"}'),
            ({}, "{}"),
        ]
        for goal_obj, expected in cases:
            with self.subTest(goal_obj=goal_obj):
                self.revise_plan({"goal": goal_obj, "threads": []})
                self.assertEqual(
                    self.read_three_goals(),
                    (expected, expected, f"Goal: {expected}"),
                )

    def test_missing_empty_null_or_empty_object_text_falls_back_to_start_goal(self) -> None:
        swarm_id = self.start_swarm()
        self.checkin_member(swarm_id)

        fallback_plans: list[dict[str, Any]] = [
            {"threads": []},
            {"goal": None, "threads": []},
            {"goal": "", "threads": []},
            {"goal": {"title": ""}, "threads": []},
            {"goal": {"title": "", "label": "Ignored because title is a string"}, "threads": []},
            {"goal": {"label": ""}, "threads": []},
            {"goal": {"title": 123, "name": ""}, "threads": []},
        ]
        for plan in fallback_plans:
            with self.subTest(plan=plan):
                self.revise_plan(plan)
                self.assertEqual(
                    self.read_three_goals(),
                    ("Add /swarm-board", "Add /swarm-board", "Goal: Add /swarm-board"),
                )

    def test_no_start_goal_and_no_plan_goal_returns_none_and_dash(self) -> None:
        swarm_id = self.start_swarm_with_goal(goal=None)
        self.checkin_member(swarm_id)
        self.assertEqual(self.read_three_goals(), (None, None, "Goal: -"))

        no_goal_plans: list[dict[str, Any]] = [
            {"threads": []},
            {"goal": None},
            {"goal": ""},
            {"goal": {"title": ""}},
        ]
        for plan in no_goal_plans:
            with self.subTest(plan=plan):
                self.revise_plan(plan)
                self.assertEqual(self.read_three_goals(), (None, None, "Goal: -"))

        self.revise_plan({"goal": "Added via Plan"})
        self.assertEqual(
            self.read_three_goals(),
            ("Added via Plan", "Added via Plan", "Goal: Added via Plan"),
        )

    def test_non_string_scalars_and_lists_return_compact_json_text(self) -> None:
        swarm_id = self.start_swarm()
        self.checkin_member(swarm_id)

        cases: list[tuple[Any, str]] = [
            (42, "42"),
            (0, "0"),
            (True, "true"),
            (False, "false"),
            ([1, 2], "[1,2]"),
            ([], "[]"),
            (["ação", True, None], '["ação",true,null]'),
        ]
        for raw_goal, expected in cases:
            with self.subTest(raw_goal=raw_goal):
                self.revise_plan({"goal": raw_goal, "threads": []})
                self.assertEqual(
                    self.read_three_goals(),
                    (expected, expected, f"Goal: {expected}"),
                )

    def test_malformed_plan_content_never_raises(self) -> None:
        swarm_id = self.start_swarm()
        board = SwarmBoard(self.db_path)
        swarm = board.get_swarm(swarm_id)
        assert swarm is not None
        snapshot = read_snapshot(board.db, swarm_id)
        assert snapshot is not None
        settings = read_settings(self.ctx)

        circular_list: list[Any] = []
        circular_list.append(circular_list)
        circular_dict: dict[str, Any] = {}
        circular_dict["self"] = circular_dict

        malformed_plans: list[Any] = [
            None,
            ["not-a-dict"],
            "not-a-dict",
            123,
            {"goal": object()},
            {"goal": float("nan")},
            {"goal": float("inf")},
            {"goal": circular_list},
            {"goal": circular_dict},
            {"goal": {(1, 2): "unserializable-key"}},
        ]
        for bad_plan in malformed_plans:
            with self.subTest(bad_plan=repr(bad_plan)):
                corrupted = replace(snapshot, swarm=replace(snapshot.swarm, plan=cast(Any, bad_plan)))
                with mock.patch("swarm_board.hermes.status.read_snapshot", return_value=corrupted):
                    view = status_view(board, swarm, settings, now=int(self.ctx.clock.now))
                self.assertEqual(view["swarm"]["goal"], "Add /swarm-board")

        # Also prove a non-object plan_json stored directly in SQLite falls back cleanly.
        conn = sqlite3.connect(str(self.db_path))
        try:
            conn.execute("UPDATE swarms SET plan_json = ? WHERE id = ?", ("[1,2]", swarm_id))
            conn.commit()
        finally:
            conn.close()
        full = {"action": "status", "detail": "full"}
        admin_status = self.ctx.call_as_lead("swarm_admin", full, session_id=LEAD)
        self.assertTrue(admin_status["ok"], admin_status)
        self.assertEqual(admin_status["swarm"]["goal"], "Add /swarm-board")

    def test_plan_revision_preserves_swarm_row_goal_and_audit_shape(self) -> None:
        swarm_id = self.start_swarm()
        revised_plan: dict[str, Any] = {
            "goal": {"title": "Revised goal", "summary": "one line"},
            "threads": ["t1"],
        }
        self.revise_plan(revised_plan)

        board = SwarmBoard(self.db_path)
        stored = board.get_swarm(swarm_id)
        assert stored is not None
        self.assertEqual(stored.goal, "Add /swarm-board")

        snapshot = read_snapshot(board.db, swarm_id)
        assert snapshot is not None
        self.assertEqual(snapshot.swarm.goal, "Add /swarm-board")

        revision_events = [
            e for e in board.list_audit_events(swarm_id=swarm_id, order="asc") if e.action == "plan_revision"
        ]
        self.assertEqual(len(revision_events), 1)
        event = revision_events[0]
        self.assertEqual(event.swarm_id, swarm_id)
        self.assertEqual(event.actor, "coordinator")
        self.assertEqual(event.detail, plan_audit_summary(revised_plan))
        self.assertEqual(
            set(event.detail),
            {"plan_sha256", "key_count", "task_count", "thread_count", "byte_size"},
        )
        self.assertNotIn("Revised goal", str(event.detail))


if __name__ == "__main__":
    unittest.main()
