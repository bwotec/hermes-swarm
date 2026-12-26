"""`advice` in the row of a Member: how often it asked, how that ended, when, and which models answered."""

from __future__ import annotations

import json
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from typing import Any

from swarm_board.api.handlers import dispatch
from swarm_board.core.advice import ADVICE_ACTION, RESULTS

from .poll_story import T0, PartsClient, Story


class MemberAdviceTest(unittest.TestCase):
    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory(prefix="swarm-board-advice-", dir="/var/tmp")
        self.addCleanup(folder.cleanup)
        self.story = Story(Path(folder.name) / "swarm.db")
        self.story.start("impl-1")

    def rows(self, **query: str) -> dict[str, dict[str, Any]]:
        response = dispatch(self.story.ctx, "GET", f"/swarms/{self.story.sid}", query)
        self.assertEqual(response.status, 200, response.body)
        return {row["name"]: row for row in response.body["members"]}

    def advice(self, name: str = "impl-1") -> Any:
        return json.loads(json.dumps(self.rows()[name]["advice"]))

    def test_one_answered_call(self) -> None:
        self.story.ask_advice("impl-1")("answered", "big")
        self.assertEqual(
            self.advice(), {"calls": 1, "failed": 0, "unfinished": 0, "last_at": T0, "models": ["big"]}
        )

    def test_a_member_that_never_asked_has_no_such_field(self) -> None:
        self.story.ask_advice("impl-1")("answered", "big")
        having = [name for name, row in self.rows().items() if "advice" in row]
        self.assertEqual(having, ["impl-1"])

    def test_a_call_that_has_not_ended_is_neither_an_answer_nor_a_failure(self) -> None:
        self.story.ask_advice("impl-1")
        self.assertEqual(
            self.advice(), {"calls": 1, "failed": 0, "unfinished": 1, "last_at": T0, "models": []}
        )

    def test_every_result_but_an_answer_is_a_failed_call(self) -> None:
        run = 1
        for asked, result in enumerate(RESULTS, start=1):
            if asked > 3 * run:  # a Run has three calls
                self.story.stop("impl-1", run)
                run += 1
                self.story.start("impl-1", run)
            before = self.advice()["failed"] if asked > 1 else 0
            self.story.ask_advice("impl-1", run)(result, "big")
            with self.subTest(result=result):
                advice = self.advice()
                self.assertEqual(advice["calls"], asked)
                self.assertEqual(advice["failed"] - before, 0 if result == "answered" else 1)
                self.assertEqual(advice["unfinished"], 0)

    def test_the_model_of_a_failed_call_is_not_one_that_answered(self) -> None:
        self.story.ask_advice("impl-1")("other_model", "stranger")
        self.assertEqual(self.advice()["models"], [])

    def test_all_runs_of_the_member_count_and_no_other_member(self) -> None:
        self.story.ask_advice("impl-1")("answered", "old-model")
        self.story.stop("impl-1")
        self.story.start("impl-1", 2)
        self.story.start("impl-2")
        self.story.wait(60)
        self.story.ask_advice("impl-1", 2)("answered", "big")
        self.story.wait(60)
        self.story.ask_advice("impl-1", 2)("answered", "big")
        self.story.wait(60)
        self.story.ask_advice("impl-2")("slow")
        expected = {
            "impl-1": {
                "calls": 3,
                "failed": 0,
                "unfinished": 0,
                "last_at": T0 + 120,
                "models": ["big", "old-model"],  # the newest answer first, each model once
            },
            "impl-2": {"calls": 1, "failed": 1, "unfinished": 0, "last_at": T0 + 180, "models": []},
        }
        self.assertEqual({name: self.advice(name) for name in expected}, expected)
        self.story.stop("impl-1", 2)
        self.story.board.kill_member(self.story.sid, "impl-1")
        self.story.stop("impl-2")
        self.story.board.close_swarm(self.story.sid)
        self.assertEqual({name: self.advice(name) for name in expected}, expected)

    def test_a_call_reaches_the_next_poll_although_it_changes_no_revision(self) -> None:
        client = PartsClient(self.story.ctx, self.story.sid)
        client.poll()
        client.poll()
        self.assertTrue(client.answer["unchanged"])
        rev = client.rev

        def row(answer: dict[str, Any]) -> Any:
            return next(m for m in answer["members"] if m["name"] == "impl-1").get("advice")

        end = self.story.ask_advice("impl-1")
        self.assertEqual(row(client.poll())["unfinished"], 1)
        self.assertEqual(client.came(), ["members"])
        end("answered", "big")
        self.assertEqual(row(client.poll())["models"], ["big"])
        client.poll()
        self.assertTrue(client.answer["unchanged"])
        self.assertEqual(client.rev, rev)

    def test_nothing_else_of_an_entry_is_sent(self) -> None:
        self.story.ask_advice("impl-1")("answered", "big")
        entry = {"result": "answered", "model": "big", "question": "a private text", "question_chars": 14}
        with closing(sqlite3.connect(self.story.ctx.db_path)) as conn, conn:
            conn.execute(
                "UPDATE audit_events SET detail_redacted_json = ? WHERE action = ?",
                (json.dumps(entry), ADVICE_ACTION),
            )
        self.assertEqual(set(self.advice()), {"calls", "failed", "unfinished", "last_at", "models"})

    def test_a_pane_that_names_no_parts_gets_the_same_row(self) -> None:
        self.story.ask_advice("impl-1")("answered", "big")
        row = self.rows()["impl-1"]
        client = PartsClient(self.story.ctx, self.story.sid)
        sent = next(m for m in client.ask()["members"] if m["name"] == "impl-1")
        self.assertEqual(sent, json.loads(json.dumps(row)))


if __name__ == "__main__":
    unittest.main()
