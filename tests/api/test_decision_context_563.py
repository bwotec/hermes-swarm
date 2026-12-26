"""A request for context through the answers route, and what the list says about it."""

from __future__ import annotations

import json
import sqlite3
import unittest
from contextlib import closing
from pathlib import Path
from typing import Any

from swarm_board.api.handlers import dispatch

from .test_decisions_553 import _DecisionCase, _RouterCase, ask_fields
from .test_http_api import T0

FIXTURE = json.loads(
    (Path(__file__).parents[1] / "fixtures" / "decisions-api.json").read_text(encoding="utf-8")
)
NOTE = "I do not follow the second option.\nWhat does @impl-1 lose?"


class TestContextRequest(_DecisionCase):
    def send(self, *items: Any, batch: str = "req-1") -> tuple[int, dict[str, Any]]:
        body = json.dumps({"batch": batch, "items": list(items)}).encode()
        answer = dispatch(self.ctx(), "POST", f"/swarms/{self.sid}/decisions/answers", {}, body)
        return answer.status, answer.body

    def item(self, n: int = 1, **overrides: Any) -> dict[str, Any]:
        return {"n": n, "rev": 1, "choice": "context", "wants": ["today"], "note": NOTE, **overrides}

    def listed(self) -> list[dict[str, Any]]:
        decisions: list[dict[str, Any]] = self.get_ok(f"/swarms/{self.sid}/decisions")["decisions"]
        return decisions

    def dump(self) -> list[str]:
        with closing(sqlite3.connect(self.db_path)) as conn:
            return list(conn.iterdump())

    def test_a_request_is_recorded_and_shown_until_the_lead_revises(self) -> None:
        self.ask()
        self.ask()
        sent = {"batch": "req-1", "answer_seq": None, "results": [{"n": 1, "result": "requested"}]}
        self.assertEqual(self.send(self.item()), (200, {**sent, "replayed": False}))
        asked, plain = self.listed()
        self.assertEqual(
            asked["context"],
            {"rev": 1, "seq": 3, "asked_at": T0, "wants": ["today"], "note": NOTE, "lead_read": False},
        )
        self.assertEqual((asked["status"], asked["answer"], asked["lead_read"]), ("open", None, False))
        self.assertNotIn("context", plain)

        before = self.dump()
        self.assertEqual(self.send(self.item()), (200, {**sent, "replayed": True}))
        self.assertEqual(self.dump(), before)

        self.lead_reads()
        self.assertTrue(self.listed()[0]["context"]["lead_read"])
        self.board().revise_decision(self.sid, 1, {"summary": "Clearer."})
        self.assertEqual(
            self.listed()[0]["context"],
            {"rev": 1, "seq": 3, "asked_at": T0, "wants": [], "note": None, "lead_read": True},
        )

    def test_the_shared_fixture_is_what_the_route_takes_and_answers(self) -> None:
        self.ask()
        request = FIXTURE["context_request"]
        status, body = self.send(*request["items"], batch=request["batch"])
        self.assertEqual((status, body), (200, FIXTURE["context_response"]))
        (item,), context = request["items"], self.listed()[0]["context"]
        self.assertEqual(
            {k: context[k] for k in ("rev", "wants", "note")}, {k: item[k] for k in ("rev", "wants", "note")}
        )

    def test_wishes_or_a_text_alone_are_enough(self) -> None:
        self.ask()
        for item in (
            {"n": 1, "rev": 1, "choice": "context", "wants": ["compare"]},
            {"n": 1, "rev": 1, "choice": "context", "note": "why?"},
        ):
            self.assertEqual(self.send(item, batch=json.dumps(item))[0], 200)
        self.assertEqual([self.listed()[0]["context"][k] for k in ("wants", "note")], [[], "why?"])

    def test_a_request_travels_alone_and_a_malformed_one_writes_nothing(self) -> None:
        self.ask()
        self.ask()
        before = self.dump()
        for naming, items in (
            ("only item", [self.item(), {"n": 2, "rev": 1, "choice": "A"}]),
            ("only item", [self.item(), self.item(2)]),
            ("wants or note", [self.item(wants=[], note=None)]),
            ("wants", [self.item(wants=["movie"])]),
            ("4000", [self.item(note="x" * 4_001)]),
            ("Unknown key 'text'", [self.item(text="x")]),
            ("Unknown key 'wants'", [{"n": 1, "rev": 1, "choice": "A", "wants": ["today"]}]),
        ):
            status, body = self.send(*items)
            self.assertEqual((status, body["error"]["code"]), (400, "bad_request"), naming)
            self.assertIn(naming, body["error"]["message"])
        self.assertEqual(self.dump(), before)

    def test_a_revised_decision_and_a_closed_swarm_take_no_request(self) -> None:
        self.ask()
        self.board().revise_decision(self.sid, 1, {"summary": "Clearer."})
        self.assertEqual(self.send(self.item())[1]["results"], [{"n": 1, "result": "changed"}])
        self.board().close_swarm(self.sid)
        status, body = self.send(self.item(rev=2), batch="req-2")
        self.assertEqual((status, body["error"]["code"]), (409, "conflict"))

    def test_open_decisions_counts_only_what_waits_for_the_operator(self) -> None:
        self.ask()
        self.ask()
        path = f"/swarms/{self.sid}"

        def counts() -> list[int]:
            (listed,) = [s for s in self.get_ok("/swarms")["swarms"] if s["id"] == self.sid]
            detail = self.get_ok(path)
            again = self.get_ok(path, rev=str(detail["rev"]))
            return [body["open_decisions"] for body in (listed, detail, again)]

        self.send(self.item())
        self.assertEqual(counts(), [1, 1, 1])
        self.board().revise_decision(self.sid, 1, {"summary": "Clearer."})
        self.assertEqual(counts(), [2, 2, 2])

    def test_only_the_decision_list_carries_the_text(self) -> None:
        self.ask()
        self.send(self.item(note="private words"))
        for path in ("", "/messages", "/raw", "/decisions/1/details"):
            self.assertNotIn("private words", json.dumps(self.get_ok(f"/swarms/{self.sid}{path}")), path)
        self.assertNotIn("private words", json.dumps(self.get_ok("/activity")))


class TestContextThroughTheRealRouter(_RouterCase):
    def test_a_request_and_its_retry(self) -> None:
        self.board().ask_decision(self.sid, ask_fields())
        item = {"n": 1, "rev": 1, "choice": "context", "wants": ["explain"], "note": NOTE}
        root = f"swarms/{self.sid}/decisions"

        def session(client: Any) -> list[Any]:
            body = {"batch": "req-1", "items": [item]}
            return [client.post(f"{root}/answers", json=body).json() for _ in range(2)] + [
                client.get(root).json()["decisions"][0]["context"]["note"]
            ]

        first, again, note = self.with_client(session)
        self.assertEqual((first["results"], first["replayed"]), ([{"n": 1, "result": "requested"}], False))
        self.assertEqual((again["results"], again["replayed"]), (first["results"], True))
        self.assertEqual(note, NOTE)


if __name__ == "__main__":
    unittest.main()
