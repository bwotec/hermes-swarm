"""Refusing a Decision through the answers route: other options, or a discard."""

from __future__ import annotations

import json
import sqlite3
import unittest
from contextlib import closing
from typing import Any

from swarm_board.api.handlers import dispatch

from .test_decision_context_563 import FIXTURE
from .test_decisions_553 import _DecisionCase, _RouterCase, ask_fields
from .test_http_api import T0

NOTE = "Neither fits a narrow pane.\nAsk @impl-1."


class TestRefuse(_DecisionCase):
    def send(self, *items: Any, batch: str = "drop-1") -> tuple[int, dict[str, Any]]:
        body = json.dumps({"batch": batch, "items": list(items)}).encode()
        answer = dispatch(self.ctx(), "POST", f"/swarms/{self.sid}/decisions/answers", {}, body)
        return answer.status, answer.body

    def listed(self) -> list[dict[str, Any]]:
        decisions: list[dict[str, Any]] = self.get_ok(f"/swarms/{self.sid}/decisions")["decisions"]
        return decisions

    def dump(self) -> list[str]:
        with closing(sqlite3.connect(self.db_path)) as conn:
            return list(conn.iterdump())

    def test_a_discard_in_the_shape_of_the_shared_fixture_is_a_final_answer(self) -> None:
        self.ask()
        self.ask()
        request, response = FIXTURE["discard_request"], FIXTURE["discard_response"]
        self.assertEqual(self.send(*request["items"], batch=request["batch"]), (200, response))
        discarded = self.listed()[0]
        note = request["items"][0]["note"]
        self.assertEqual(
            discarded["answer"], {"choice": "discard", "followed_recommendation": False, "note": note}
        )
        self.assertEqual(
            [discarded[k] for k in ("status", "answer_seq", "answered_at", "lead_read")],
            ["answered", response["answer_seq"], T0, False],
        )
        self.assertEqual(self.get_ok(f"/swarms/{self.sid}")["open_decisions"], 1)
        before = self.dump()
        self.assertEqual(
            self.send(*request["items"], batch=request["batch"]), (200, {**response, "replayed": True})
        )
        self.assertEqual(self.dump(), before)
        self.lead_reads()
        self.assertTrue(self.listed()[0]["lead_read"])

    def test_a_discard_travels_alone(self) -> None:
        self.ask()
        self.ask()
        before = self.dump()
        drop = {"n": 1, "rev": 1, "choice": "discard"}
        for naming, items in (
            ("discard must be the only item", [drop, {"n": 2, "rev": 1, "choice": "A"}]),
            ("discard must be the only item", [{**drop, "n": 2}, drop]),
            ("request for context must be the only item", [drop, {"n": 2, "rev": 1, "choice": "context"}]),
            ("Unknown key 'wants'", [{**drop, "wants": ["options"]}]),
        ):
            status, body = self.send(*items)
            self.assertEqual((status, body["error"]["code"]), (400, "bad_request"), naming)
            self.assertIn(naming, body["error"]["message"])
        self.assertEqual(self.dump(), before)

    def test_other_options_is_a_request_the_list_names(self) -> None:
        self.ask()
        item = {"n": 1, "rev": 1, "choice": "context", "wants": ["options"], "note": NOTE}
        self.assertEqual(self.send(item, batch="req-1")[1]["results"], [{"n": 1, "result": "requested"}])
        self.assertEqual(
            self.listed()[0]["context"],
            {"rev": 1, "seq": 2, "asked_at": T0, "wants": ["options"], "note": NOTE, "lead_read": False},
        )
        self.assertEqual(self.get_ok(f"/swarms/{self.sid}")["open_decisions"], 0)

    def test_only_the_decision_list_carries_the_text(self) -> None:
        self.ask()
        self.ask()
        self.send({"n": 1, "rev": 1, "choice": "discard", "note": "private words"})
        item = {"n": 2, "rev": 1, "choice": "context", "wants": ["options"], "note": "private words"}
        self.assertEqual(self.send(item, batch="req-1")[0], 200)
        for path in ("", "/messages", "/raw", "/decisions/1/details"):
            self.assertNotIn("private words", json.dumps(self.get_ok(f"/swarms/{self.sid}{path}")), path)
        self.assertNotIn("private words", json.dumps(self.get_ok("/activity")))


class TestDiscardThroughTheRealRouter(_RouterCase):
    def test_a_discard_and_its_retry(self) -> None:
        self.board().ask_decision(self.sid, ask_fields())
        root = f"swarms/{self.sid}/decisions"
        body = {"batch": "drop-1", "items": [{"n": 1, "rev": 1, "choice": "discard", "note": NOTE}]}

        def session(client: Any) -> list[Any]:
            sent = [client.post(f"{root}/answers", json=body).json() for _ in range(2)]
            return [*sent, client.get(root).json()["decisions"][0]["answer"]]

        first, again, answer = self.with_client(session)
        self.assertEqual((first["results"], first["replayed"]), ([{"n": 1, "result": "answered"}], False))
        self.assertEqual(again, {**first, "replayed": True})
        self.assertEqual((answer["choice"], answer["note"]), ("discard", NOTE))


if __name__ == "__main__":
    unittest.main()
