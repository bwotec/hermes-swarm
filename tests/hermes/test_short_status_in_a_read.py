"""The short status beside a page of posts: one state, and two lists that each go on by their own call."""

from __future__ import annotations

import unittest
from typing import Any

from tests.hermes.test_short_status_639 import SmallCase, joined


class TestShortStatusInARead(SmallCase):
    def read(self, **args: Any) -> dict[str, Any]:
        got = self.lead("swarm_read", **args)
        self.assertTrue(got["ok"], got)
        self.assertLessEqual(len(self.ctx.last_raw), 8_000)
        return got

    def test_the_posts_and_the_rows_go_on_by_their_own_next(self) -> None:
        names = [f"coder-{i}" for i in range(1, 61)]
        for name in names:
            self.play.enlist(name)
        first = self.read(status=True, limit=1)
        self.assertEqual((first["next"], first["cut_by"]), ({"since": 1}, "limit"))
        self.assertEqual(first["status"]["next"]["action"], "status")

        rows = self.pages(first["status"], lambda **args: self.read(**args)["status"])
        self.assertEqual([row["name"] for row in joined(rows, "roster")], ["coordinator", *names])
        self.assertEqual(self.row("coordinator")["read_to"], 1, "the rows move no Cursor")

        posts = self.pages(first, self.read)
        self.assertEqual([m["seq"] for m in joined(posts, "messages")], [*range(1, 61)])

    def test_a_question_that_this_read_returns_is_no_longer_open_in_its_status(self) -> None:
        self.play.enlist("coder-1")
        self.play.run("coder-1")
        self.play.drain()
        question = self.play.post("coder-1", "@coordinator roll back, or wait?")
        self.play.stop("coder-1")
        self.core().kill_member(self.sid, "coder-1")
        self.assertEqual(self.row("coder-1")["evidence_seq"], question)
        got = self.read(status=True)
        self.assertEqual([m["seq"] for m in got["messages"]], [question])
        self.assertEqual([row["name"] for row in got["status"]["roster"]], ["coordinator"])
        self.assertNotIn("calls_you", got)

    def test_a_question_in_parts_keeps_its_row_until_the_last_part(self) -> None:
        self.play.enlist("coder-1")
        self.play.run("coder-1")
        self.play.drain()
        question = self.play.post("coder-1", "@coordinator " + "\u0001" * 3_000)
        self.play.stop("coder-1")
        self.core().kill_member(self.sid, "coder-1")
        got = self.read()
        while "next" in got:
            self.assertEqual(self.row("coder-1")["evidence_seq"], question)
            got = self.read(**got["next"])
        self.assertEqual([row["name"] for row in self.status()["roster"]], ["coordinator"])


if __name__ == "__main__":
    unittest.main()
