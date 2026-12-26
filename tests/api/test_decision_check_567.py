"""A request to check Decisions through the answers route, and what the list says about it."""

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


class TestCheckRequest(_DecisionCase):
    def send(self, *items: Any, batch: str = "req-1") -> tuple[int, dict[str, Any]]:
        body = json.dumps({"batch": batch, "items": list(items)}).encode()
        answer = dispatch(self.ctx(), "POST", f"/swarms/{self.sid}/decisions/answers", {}, body)
        return answer.status, answer.body

    def listed(self) -> list[dict[str, Any]]:
        decisions: list[dict[str, Any]] = self.get_ok(f"/swarms/{self.sid}/decisions")["decisions"]
        return decisions

    def dump(self) -> list[str]:
        with closing(sqlite3.connect(self.db_path)) as conn:
            return list(conn.iterdump())

    def checks(self, *numbers: int, rev: int = 1) -> list[dict[str, Any]]:
        return [{"n": n, "rev": rev, "choice": "check"} for n in numbers]

    def test_each_decision_gets_its_own_result_and_the_list_shows_the_check(self) -> None:
        for _ in range(3):
            self.ask()
        self.board().withdraw_decision(self.sid, 3, "settled")
        status, body = self.send(*self.checks(1, 3))
        self.assertEqual(
            (status, body),
            (
                200,
                {
                    "batch": "req-1",
                    "answer_seq": None,
                    "replayed": False,
                    "results": [{"n": 1, "result": "requested"}, {"n": 3, "result": "withdrawn"}],
                },
            ),
        )
        asked, plain, _ = self.listed()
        waits = {
            "rev": 1,
            "seq": 5,
            "asked_at": T0,
            "result": None,
            "note": None,
            "checked_at": None,
            "lead_read": False,
        }
        self.assertEqual(asked["check"], waits)
        self.assertNotIn("context", asked)
        self.assertNotIn("check", plain)

        before = self.dump()
        self.assertEqual(self.send(*self.checks(1, 3))[1], {**body, "replayed": True})
        self.assertEqual(self.dump(), before)
        self.lead_reads()
        self.assertTrue(self.listed()[0]["check"]["lead_read"])

    def test_the_list_shows_each_of_the_three_results(self) -> None:
        for _ in range(3):
            self.ask()
        self.send(*self.checks(1, 2, 3))
        board = self.board()
        board.confirm_decision(self.sid, 1, "Nothing changed.")
        board.revise_decision(self.sid, 2, {"title": "New"}, check="It is two now.")
        board.withdraw_decision(self.sid, 3, "Fixed.", checked=True)
        shown = [(d["status"], d["rev"], d["check"]) for d in self.listed()]
        self.assertEqual(
            [
                (status, rev, check["rev"], check["result"], check["note"], check["checked_at"])
                for status, rev, check in shown
            ],
            [
                ("open", 1, 1, "holds", "Nothing changed.", T0),
                ("open", 2, 2, "changed", "It is two now.", T0),
                ("withdrawn", 1, 1, "withdrawn", None, T0),
            ],
        )
        board.revise_decision(self.sid, 1, {"title": "New"})
        self.assertNotIn("check", self.listed()[0])

    def test_the_shared_fixture_is_what_the_route_takes_and_answers(self) -> None:
        for _ in range(2):
            self.ask()
        self.board().withdraw_decision(self.sid, 2, "settled")
        request = FIXTURE["check_request"]
        status, body = self.send(*request["items"], batch=request["batch"])
        self.assertEqual((status, body), (200, FIXTURE["check_response"]))
        self.assertEqual(set(self.listed()[0]["check"]), set(FIXTURE["check_field"]))

    def test_a_check_travels_with_checks_only_and_a_malformed_one_writes_nothing(self) -> None:
        self.ask()
        self.ask()
        before = self.dump()
        check, other = self.checks(1, 2)
        for naming, items in (
            ("hold nothing else", [check, {"n": 2, "rev": 1, "choice": "A"}]),
            ("hold nothing else", [{"n": 2, "rev": 1, "choice": "discard"}, check]),
            ("only item", [check, {"n": 2, "rev": 1, "choice": "context", "wants": ["today"]}]),
            ("hold nothing else", [check, 7]),
            ("Unknown key 'note'", [{**check, "note": "why?"}]),
            ("Unknown key 'wants'", [other, {**check, "wants": []}]),
            ("repeats D1", [check, check]),
            ("rev must be", [{"n": 1, "choice": "check"}]),
            ("1 to 50", self.checks(*range(1, 52))),
        ):
            status, body = self.send(*items)
            self.assertEqual((status, body["error"]["code"]), (400, "bad_request"), naming)
            self.assertIn(naming, body["error"]["message"])
        self.assertEqual(self.dump(), before)

    def test_a_closed_swarm_takes_no_new_check_and_still_answers_the_repeat(self) -> None:
        self.ask()
        self.ask()
        self.send(*self.checks(1))
        self.board().close_swarm(self.sid)
        status, body = self.send(*self.checks(2), batch="req-2")
        self.assertEqual((status, body["error"]["code"]), (409, "conflict"))
        self.assertEqual(self.send(*self.checks(1))[1]["results"], [{"n": 1, "result": "requested"}])

    def test_open_decisions_leaves_out_what_is_being_checked(self) -> None:
        self.ask()
        self.ask()

        def counts() -> list[int]:
            (listed,) = [s for s in self.get_ok("/swarms")["swarms"] if s["id"] == self.sid]
            return [listed["open_decisions"], self.get_ok(f"/swarms/{self.sid}")["open_decisions"]]

        self.send(*self.checks(1))
        self.assertEqual(counts(), [1, 1])
        self.board().confirm_decision(self.sid, 1, "Nothing changed.")
        self.assertEqual(counts(), [2, 2])

    def test_only_the_decision_list_carries_the_sentence(self) -> None:
        self.ask()
        self.send(*self.checks(1))
        self.board().confirm_decision(self.sid, 1, "private words")
        for path in ("", "/messages", "/raw", "/decisions/1/details"):
            self.assertNotIn("private words", json.dumps(self.get_ok(f"/swarms/{self.sid}{path}")), path)
        self.assertNotIn("private words", json.dumps(self.get_ok("/activity")))


class TestCheckThroughTheRealRouter(_RouterCase):
    def test_a_request_and_its_retry(self) -> None:
        self.board().ask_decision(self.sid, ask_fields())
        root = f"swarms/{self.sid}/decisions"
        body = {"batch": "chk-1", "items": [{"n": 1, "rev": 1, "choice": "check"}]}

        def session(client: Any) -> list[Any]:
            sent = [client.post(f"{root}/answers", json=body).json() for _ in range(2)]
            return [*sent, client.get(root).json()["decisions"][0]["check"]["rev"]]

        first, again, rev = self.with_client(session)
        self.assertEqual((first["results"], first["replayed"]), ([{"n": 1, "result": "requested"}], False))
        self.assertEqual((again["results"], again["replayed"], rev), (first["results"], True, 1))


if __name__ == "__main__":
    unittest.main()
