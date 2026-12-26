"""A pane with a kept Swarm sees each verdict, and each Run that decides which delivery it counts for."""

from __future__ import annotations

import sqlite3
import unittest
from collections.abc import Callable
from contextlib import closing
from typing import Any

from .poll_story import PartsClient
from .test_quiet_poll import _PollCase

Seen = tuple[str, str, int | None, list[str]]


class TestKeptVerdicts(_PollCase):
    def setUp(self) -> None:
        super().setUp()
        self.detail = f"/swarms/{self.story.sid}"
        self.client = PartsClient(self.story.ctx, self.story.sid)
        self.client.ask()
        self.polls()

    def seen(self) -> Seen:
        """What the pane shows of the producer after its next poll, which equals a cold read."""
        joined = self.client.poll()
        self.assert_true_answers()
        full = self.fresh(self.detail)
        for key, value in self.client.sections().items():
            self.assertEqual(value, full[key], key)
        (row,) = [one for one in joined["overview"]["members"] if one["name"] == "impl-1"]
        verdict = row["verdict"] or {"kind": "none", "seq": None, "pending": []}
        return row["state"], verdict["kind"], verdict["seq"], verdict["pending"]

    def deliver(self, run: int) -> None:
        self.story.start("impl-1", run)
        self.story.post("impl-1", f"[done] delivery {run}")
        self.story.stop("impl-1", run)

    def judge(self, author: str, line: str) -> None:
        self.story.post(author, f"[done] looked\n{line}")

    def play(self, *steps: tuple[Callable[[], object], Seen]) -> None:
        for number, (act, expected) in enumerate(steps, 1):
            self.story.wait(5)
            act()
            self.settle()
            with self.subTest(step=number):
                self.assertEqual(self.seen(), expected)

    def verdicts(self) -> list[Any]:
        return [(one["seq"], one["kind"], one["delivery"]) for one in self.client.sections()["verdicts"]]

    def test_each_step_of_two_deliveries_is_seen(self) -> None:
        story, waits = self.story, ("awaiting_verdict", "none", None, ["rev-1"])
        self.play(
            (lambda: self.deliver(1), waits),  # #5
            (lambda: story.start("rev-1"), waits),
            (lambda: self.deliver(2), waits),  # #6
            (lambda: self.judge("rev-1", "ACCEPT @impl-1"), waits),  # #7, of the first delivery
            (lambda: story.stop("rev-1"), waits),
            (lambda: story.start("rev-1", 2), waits),
            (lambda: self.judge("rev-1", "ACCEPT @impl-1"), ("accepted", "accepted", 8, [])),
            (lambda: self.judge("rev-1", "REJECT @impl-1 ac-1"), ("must_act", "rejected", 9, [])),
            (lambda: story.stop("rev-1", 2), ("must_act", "rejected", 9, [])),
            (lambda: story.post("coordinator", "ACCEPT @impl-1"), ("accepted", "accepted", 10, [])),
            (lambda: story.start("impl-1", 3), ("working", "none", None, [])),
            (lambda: story.stop("impl-1", 3), waits),  # without a post: the result is a new delivery
        )
        self.assertEqual(
            self.verdicts(), [(7, "accepted", 5), (8, "accepted", 6), (9, "rejected", 6), (10, "accepted", 6)]
        )

    def test_a_run_that_changes_without_a_new_revision_is_seen(self) -> None:
        """As in a restored store. The start of the Run alone decides that its verdict counts."""
        story = self.story
        self.play(
            (lambda: self.deliver(1), ("awaiting_verdict", "none", None, ["rev-1"])),
            (lambda: story.start("rev-1"), ("awaiting_verdict", "none", None, ["rev-1"])),
            (lambda: self.judge("rev-1", "ACCEPT @impl-1"), ("accepted", "accepted", 6, [])),
        )
        self.assertEqual(self.verdicts(), [(6, "accepted", 5)])
        rev = self.get(self.detail)["rev"]
        with closing(sqlite3.connect(self.db_path)) as conn, conn:
            conn.execute("UPDATE member_runs SET started_at = started_at - 60 WHERE member = 'rev-1'")
        self.settle()
        self.assertEqual(self.get(self.detail)["rev"], rev)
        # Nothing moved the revision or the posts, so the pane is told by the parts alone.
        self.assertEqual(self.seen(), ("awaiting_verdict", "none", None, ["rev-1"]))
        self.assertEqual(self.verdicts(), [(6, "accepted", 0)])


if __name__ == "__main__":
    unittest.main()
