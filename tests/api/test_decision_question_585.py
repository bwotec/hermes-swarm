"""A question about a Decision through the answers route."""

from __future__ import annotations

import json
import sqlite3
import unittest
from contextlib import closing
from typing import Any

from swarm_board.api.handlers import dispatch

from .test_decision_context_563 import NOTE
from .test_decisions_553 import _DecisionCase
from .test_http_api import T0


class TestQuestion(_DecisionCase):
    def send(self, wants: list[str], note: str | None = NOTE) -> tuple[int, dict[str, Any]]:
        item = {"n": 1, "rev": 1, "choice": "context", "wants": wants, "note": note}
        body = json.dumps({"batch": "req-1", "items": [item]}).encode()
        answer = dispatch(self.ctx(), "POST", f"/swarms/{self.sid}/decisions/answers", {}, body)
        return answer.status, answer.body

    def dump(self) -> list[str]:
        with closing(sqlite3.connect(self.db_path)) as conn:
            return list(conn.iterdump())

    def test_it_is_recorded_and_the_card_waits_for_the_lead(self) -> None:
        self.ask()
        self.ask()
        status, body = self.send(["today", "question"])
        self.assertEqual((status, body["results"]), (200, [{"n": 1, "result": "requested"}]))
        self.assertEqual((body["answer_seq"], body["replayed"]), (None, False))
        asked = self.get_ok(f"/swarms/{self.sid}/decisions")["decisions"][0]
        self.assertEqual(asked["status"], "open")
        self.assertEqual(
            asked["context"],
            {
                "rev": 1,
                "seq": 3,
                "asked_at": T0,
                "wants": ["question", "today"],
                "note": NOTE,
                "lead_read": False,
            },
        )
        self.assertEqual(self.get_ok(f"/swarms/{self.sid}")["open_decisions"], 1)
        before = self.dump()
        self.assertTrue(self.send(["today", "question"])[1]["replayed"])
        self.assertEqual(self.dump(), before)

    def test_without_a_text_or_with_too_long_a_one_nothing_is_stored(self) -> None:
        self.ask()
        before = self.dump()
        for note, naming in (
            (None, "question needs a note"),
            ("  ", "question needs a note"),
            ("x" * 4_001, "note exceeds 4000"),
        ):
            for wants in (["question"], ["question", "video"]):
                status, body = self.send(wants, note)
                self.assertEqual((status, body["error"]["code"]), (400, "bad_request"))
                self.assertIn(naming, body["error"]["message"])
        self.assertEqual(self.dump(), before)

    def test_only_the_decision_list_carries_the_text(self) -> None:
        self.ask()
        self.assertEqual(self.send(["question"], "private words")[0], 200)
        for path in ("", "/messages", "/raw", "/decisions/1/details"):
            self.assertNotIn("private words", json.dumps(self.get_ok(f"/swarms/{self.sid}{path}")), path)


if __name__ == "__main__":
    unittest.main()
