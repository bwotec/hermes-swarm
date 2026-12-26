"""A kept Swarm follows a Member that leads another one: its start, its wait, its silence and its end."""

from __future__ import annotations

import sqlite3
import unittest
from collections.abc import Callable
from contextlib import closing
from typing import Any

from swarm_board.core.models import RunBinding

from .test_changed_only_786 import _ManySwarms, derived

MINUTE = 60


class TestAKeptLane(_ManySwarms):
    """`impl-1` leads `impl-2`, and the Lead leads `impl-1`."""

    def lead_by(self, manager: str | None) -> None:
        """No code of the plugin sets a manager yet, and this write moves no revision."""
        with closing(sqlite3.connect(self.db_path)) as conn, conn:
            conn.execute(
                "UPDATE members SET manager = ? WHERE swarm_id = ? AND name = 'impl-2'",
                (manager, self.story.sid),
            )

    def start_below(self, run: int, manager_run: int) -> None:
        board, sid, task = self.story.board, self.story.sid, f"sa-impl-2-{run}"
        boss = f"sa-impl-1-{manager_run}"
        self.assertTrue(board.record_managed_child(sid, "impl-2", task, f"cs-impl-2-{run}", boss))
        board.bind_member_run(sid, "impl-2", RunBinding(task, f"cs-impl-2-{run}", manager_task=boss))

    def work_below(self, run: int, minutes: int) -> None:
        for _ in range(minutes):
            self.story.wait(MINUTE)
            self.story.board.record_tool_activity(
                self.story.sid, f"sa-impl-2-{run}", f"cs-impl-2-{run}", "edit"
            )

    def lane(self) -> tuple[Any, ...]:
        """The rule of the manager; the manager, the rule and the one who acts of its Member; the list."""
        detail = self.get(self.detail)
        rows = {row["name"]: row for row in detail["overview"]["members"]}
        (listed,) = [row for row in self.get("/swarms")["swarms"] if row["id"] == self.story.sid]
        led = next(row for row in detail["members"] if row["name"] == "impl-2")
        return (
            rows["impl-1"]["rule"],
            led.get("manager"),
            rows["impl-2"]["rule"],
            rows["impl-2"].get("acting"),
            (listed["running_count"], listed["needs_attention"]),
        )

    def test_each_step_of_a_lane_is_seen(self) -> None:
        story = self.story
        story.start("impl-1")
        runs, silent, boss = "run_active", "run_unconfirmed", "impl-1"
        unread = "stopped_with_unread_mentions"
        steps: tuple[tuple[str, Callable[[], object], tuple[Any, ...]], ...] = (
            ("a manager", lambda: self.lead_by(boss), (runs, boss, "awaiting_start", boss, (1, 0))),
            ("its start", lambda: self.start_below(1, 1), (runs, boss, runs, None, (2, 0))),
            ("its wait", lambda: self.work_below(1, 20), (runs, boss, runs, None, (2, 0))),
            ("a silence", lambda: story.wait(15 * MINUTE + 1), (silent, boss, silent, None, (0, 2))),
            ("a sign", lambda: self.work_below(1, 1), (runs, boss, runs, None, (2, 0))),
            (
                "the end below",
                lambda: story.stop("impl-2"),
                (runs, boss, "run_ended", boss, (1, 0)),
            ),
            ("a call", lambda: story.post("impl-1", "@impl-2 go on"), (runs, boss, unread, boss, (1, 0))),
            (
                "its [done]",
                lambda: story.post("impl-1", "[done] all"),
                ("latest_post_done", boss, unread, boss, (1, 0)),
            ),
            ("its end", lambda: story.stop("impl-1"), ("latest_post_done", boss, unread, None, (0, 1))),
            ("a second Run", lambda: story.start("impl-1", 2), (runs, boss, unread, boss, (1, 0))),
            ("a second start", lambda: self.start_below(2, 2), (runs, boss, runs, None, (2, 0))),
            (
                "the second end",
                lambda: story.stop("impl-2", 2),
                (runs, boss, "ended_with_unread", boss, (1, 0)),
            ),
            ("a start by the Lead", lambda: story.start("impl-2", 3), (runs, None, runs, None, (2, 0))),
            ("work for the Lead", lambda: self.work_below(3, 20), (silent, None, runs, None, (1, 1))),
        )
        for step, act, expected in steps:
            with self.subTest(step):
                self.poll_both()
                story.wait(5)
                act()
                self.assert_true_answers(step)
                self.assertEqual(self.lane(), expected)

    def test_time_alone_derives_nothing_and_still_shows_a_silent_manager(self) -> None:
        self.lead_by("impl-1")
        self.story.start("impl-1")
        self.start_below(1, 1)
        self.poll_both()
        self.settle()
        self.poll_both()
        self.story.wait(15 * MINUTE + 1)
        with derived() as swarm_ids:
            rule = self.lane()[0]
        self.assertEqual((rule, swarm_ids), ("run_unconfirmed", []))
        self.assert_true_answers()


if __name__ == "__main__":
    unittest.main()
