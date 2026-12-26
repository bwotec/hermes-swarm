"""Refusing every option of a Decision: a request for other ones, or a discard, which is final."""

from __future__ import annotations

import json
import sqlite3
import threading
import unittest
from contextlib import closing
from functools import partial
from typing import Any

from swarm_board.core.board import SwarmBoard
from swarm_board.core.decisions import AnswerItem, ContextItem, DecisionAnswer, DecisionRecord
from swarm_board.core.models import ConflictError, ValidationError
from swarm_board.core.projection import read_snapshot

from .test_decisions_551 import DecisionCase

TEXT = "Neither fits @all and @coder-1.\nSee #1 ".ljust(4_000, "x")


class RefuseCase(DecisionCase):
    def discard(
        self, n: int = 1, rev: int = 1, note: Any = None, *, batch: str = "drop-1"
    ) -> tuple[str, int | None, bool]:
        sent = self.board.answer_decisions(self.sid, batch, (AnswerItem(n, rev, "discard", note),))
        ((number, result),) = [(o.n, o.result) for o in sent.outcomes]
        self.assertEqual(number, n)
        return result, sent.answer_seq, sent.replayed

    def stored(self, n: int = 1) -> DecisionRecord:
        return self.board.list_decisions(self.sid)[n - 1]


class TestDiscard(RefuseCase):
    def test_a_discard_ends_the_decision_with_no_option_and_one_post(self) -> None:
        self.assertEqual(len(TEXT), 4_000)
        asked = self.ask()
        before, audits = self.swarm(), len(self.audit())
        self.now += 5
        self.assertEqual(self.discard(note=TEXT), ("answered", 3, False))

        record = self.stored()
        self.assertEqual(record.answer, DecisionAnswer("discard", followed_recommendation=False, note=TEXT))
        self.assertEqual(
            (record.status, record.rev, record.answer_seq, record.answered_at), ("answered", 1, 3, self.now)
        )
        self.assert_one_write(before, audits)
        post = self.last_post()
        self.assertEqual(post.text, "[answer] D1 discarded (note)")
        self.assertEqual((post.author, post.kind, post.refs), ("system", "system", (asked.ask_seq,)))
        self.assertEqual((post.mentions, post.mention_all), (("coordinator",), False))
        self.assertEqual(
            self.audit()[-1], ("decision_answer", "system", {"decisions": [1], "skipped": 0, "seq": 3})
        )

    def test_the_text_is_optional(self) -> None:
        self.ask()
        self.discard(note=" \n ")
        self.assertEqual(self.last_post().text, "[answer] D1 discarded")
        self.assertEqual(self.stored().answer, DecisionAnswer("discard", False, None))

    def test_a_malformed_discard_writes_nothing(self) -> None:
        for _ in range(2):
            self.ask()
        both = (AnswerItem(1, 1, "discard"), AnswerItem(2, 1, "A"))
        for naming, call in (
            ("note exceeds 4000", partial(self.discard, note="x" * 4_001)),
            ("discard must be the only item", partial(self.board.answer_decisions, self.sid, "b", both)),
            (
                "discard must be the only item",
                partial(self.board.answer_decisions, self.sid, "b", both[::-1]),
            ),
        ):
            self.assert_refused_unchanged(ValidationError, naming, call)

    def test_no_later_write_changes_it(self) -> None:
        self.ask()
        self.discard(note="settled")
        before = self.dump()
        self.assertEqual(self.discard(batch="drop-2"), ("already_answered", None, False))
        sent = self.board.answer_decisions(self.sid, "send-1", (AnswerItem(1, 1, "A"),))
        self.assertEqual([o.result for o in sent.outcomes], ["already_answered"])
        asked = self.board.request_context(self.sid, "req-1", ContextItem(1, 1, ("options",)))
        self.assertEqual([o.result for o in asked.outcomes], ["already_answered"])
        for call in (
            partial(self.board.revise_decision, self.sid, 1, {"title": "Again"}),
            partial(self.board.withdraw_decision, self.sid, 1, "no"),
        ):
            self.assert_refused_unchanged(ConflictError, "answered", call)
        self.assertEqual(self.dump(), before)

    def test_a_revised_or_withdrawn_decision_is_not_changed(self) -> None:
        for _ in range(2):
            self.ask()
        self.board.revise_decision(self.sid, 1, {"title": "New"})
        self.board.withdraw_decision(self.sid, 2, "settled")
        before = self.dump()
        self.assertEqual(self.discard(1), ("changed", None, False))
        self.assertEqual(self.discard(2), ("withdrawn", None, False))
        self.assertEqual(self.dump(), before)

    def test_the_repeat_is_recorded_once_also_after_the_swarm_closed(self) -> None:
        self.ask()
        self.ask()
        self.discard(note="why")
        self.board.close_swarm(self.sid)
        before = self.dump()
        self.assertEqual(self.discard(note="why"), ("answered", 4, True))
        self.assertEqual(self.dump(), before)
        self.assert_refused_unchanged(ConflictError, "not active", partial(self.discard, 2, batch="drop-2"))

    def test_it_takes_a_decision_that_waits_for_context(self) -> None:
        self.ask()
        self.board.request_context(self.sid, "req-1", ContextItem(1, 1, ("options",), "private words"))
        self.assertEqual(self.discard()[0], "answered")
        self.assertIsNone(self.stored().context)
        self.assertFalse([line for line in self.dump() if "private words" in line])

    def test_a_discard_and_an_answer_at_the_same_time_leave_one_of_them_whole(self) -> None:
        boards = [SwarmBoard(self.path, clock=lambda: float(self.now)) for _ in range(2)]
        seen = set()
        for n in range(1, 26):
            self.ask()
            start = threading.Barrier(2)
            results: dict[str, Any] = {}

            def send(
                board: SwarmBoard, choice: str, n: int = n, start: Any = start, out: Any = results
            ) -> None:
                start.wait()
                item = AnswerItem(n, 1, choice, f"by {choice}")
                out[choice] = board.answer_decisions(self.sid, f"{choice}-{n}", (item,))

            threads = [
                threading.Thread(target=send, args=pair)
                for pair in zip(boards, ("discard", "A"), strict=True)
            ]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join(30)
            won = {choice for choice, sent in results.items() if sent.outcomes[0].result == "answered"}
            self.assertEqual(
                {sent.outcomes[0].result for sent in results.values()}, {"answered", "already_answered"}
            )
            answer = self.stored(n).answer
            assert answer is not None
            self.assertEqual(({answer.choice}, answer.note), (won, f"by {answer.choice}"))
            seen |= won
        posts = [line for line in self.dump() if "[answer]" in line]
        self.assertEqual(len(posts), 25, f"one post per Decision; won at least once: {seen}")


class TestOtherOptions(RefuseCase):
    def test_it_is_a_request_whose_post_says_other_options(self) -> None:
        self.ask()
        self.board.request_context(self.sid, "req-1", ContextItem(1, 1, ("options",), TEXT))
        self.assertEqual(self.last_post().text, "[context] D1: other options (note)")
        record = self.stored()
        assert record.context is not None
        self.assertEqual(
            (record.status, record.context.wants, record.context.note), ("open", ("options",), TEXT)
        )
        revised = self.board.revise_decision(self.sid, 1, {"title": "New"})
        assert revised.context is not None
        self.assertEqual((revised.context.wants, revised.context.note), ((), None))

    def test_the_snapshot_tells_it_from_the_other_requests_and_a_discard_from_an_answer(self) -> None:
        for _ in range(5):
            self.ask()
        self.board.request_context(self.sid, "req-1", ContextItem(1, 1, ("today",)))
        self.board.request_context(self.sid, "req-2", ContextItem(2, 1, ("options",)))
        self.board.answer_decisions(self.sid, "send-1", (AnswerItem(3, 1, "A"),))
        self.discard(4)
        snapshot = read_snapshot(self.board.db, self.sid)
        assert snapshot is not None
        self.assertEqual(snapshot.open_decisions, 1)
        self.assertEqual((snapshot.unread_requests, snapshot.unread_option_requests), ((1,), (2,)))
        self.assertEqual((snapshot.unread_answers, snapshot.unread_discards), ((3, 4), (4,)))


class TestTheStoreStaysTheSame(RefuseCase):
    def test_a_discard_is_a_row_like_any_answer_in_schema_6(self) -> None:
        for _ in range(2):
            self.ask()
        self.discard(1)
        self.board.answer_decisions(self.sid, "send-1", (AnswerItem(2, 1, "A"),))
        with closing(sqlite3.connect(self.path)) as conn:
            self.assertEqual(conn.execute("PRAGMA user_version").fetchone(), (10,))
            rows = conn.execute("SELECT status, answer_json, batch_key FROM decisions ORDER BY n").fetchall()
        self.assertEqual(
            [(status, key) for status, _, key in rows], [("answered", "drop-1"), ("answered", "send-1")]
        )
        self.assertEqual(
            [json.loads(answer) for _, answer, _ in rows],
            [
                {"choice": choice, "followed_recommendation": False, "note": None}
                for choice in ("discard", "A")
            ],
        )


if __name__ == "__main__":
    unittest.main()
