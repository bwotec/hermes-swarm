"""A question about an open Decision: a request for context that needs a text and leaves the card open."""

from __future__ import annotations

import json
import sqlite3
import unittest
from contextlib import closing
from functools import partial

from swarm_board.core.decisions import AnswerItem, ContextItem, ContextRequest
from swarm_board.core.models import ValidationError
from swarm_board.core.projection import read_snapshot

from .test_decision_context_563 import TRICKY, ContextCase

# The columns that builds without questions wrote for these two requests, byte for byte.
OLDER_ROWS = {
    1: (
        '{"batch":"req-1","rev":1,"seq":4,"asked_at":1800000000,"wants":["today","video"],'
        '"note":"why?","earlier":["req-0"]}'
    ),
    2: (
        '{"batch":"req-2","rev":1,"seq":5,"asked_at":1800000000,"wants":["options"],"note":null,"earlier":[]}'
    ),
}


class TestQuestion(ContextCase):
    def test_it_leaves_the_decision_open_and_the_post_calls_it_a_question(self) -> None:
        asked = self.ask()
        self.now += 5
        self.assertEqual(self.request(wants=("question",), note=TRICKY), (1, "requested", None, False))
        record = self.stored()
        self.assertEqual(
            record.context,
            ContextRequest(batch="req-1", rev=1, seq=3, asked_at=self.now, wants=("question",), note=TRICKY),
        )
        self.assertEqual((record.status, record.rev, record.answer), ("open", 1, None))
        post = self.last_post()
        self.assertEqual(post.text, "[context] D1: question (note)")
        self.assertEqual((post.mentions, post.refs), (("coordinator",), (asked.ask_seq,)))
        sent = self.board.answer_decisions(self.sid, "send-1", (AnswerItem(1, 1, "A"),))
        self.assertEqual(sent.outcomes[0].result, "answered")

    def test_it_comes_first_among_the_wishes_it_is_asked_with(self) -> None:
        self.ask()
        self.request(wants=("video", "options", "question", "today"), note="why?")
        self.assertEqual(
            self.last_post().text, "[context] D1: question, picture of today, video, other options (note)"
        )

    def test_it_needs_a_text_of_at_most_4000_characters(self) -> None:
        self.ask()
        for note in (None, "", " \n "):
            for wants in (("question",), ("today", "question")):
                self.assert_refused_unchanged(
                    ValidationError, "question needs a note", partial(self.request, wants=wants, note=note)
                )
        self.assert_refused_unchanged(
            ValidationError, "note exceeds 4000", partial(self.request, wants=("question",), note="x" * 4_001)
        )
        for size in (1, 4_000):
            self.assertEqual(
                self.request(wants=("question",), note="x" * size, batch=f"req-{size}")[1], "requested"
            )
            context = self.stored().context
            assert context is not None
            self.assertEqual(context.note, "x" * size)

    def test_the_retry_is_recorded_once_also_after_the_lead_answered(self) -> None:
        self.ask()
        ask = partial(self.request, wants=("question",), note="why?")
        ask()
        before = self.dump()
        self.assertEqual(ask(), (1, "requested", None, True))
        self.assertEqual(self.dump(), before)
        self.board.revise_decision(self.sid, 1, {"summary": "Because. Pick one."})
        before = self.dump()
        self.assertEqual(ask(), (1, "requested", None, True))
        self.assertEqual(self.dump(), before)

    def test_each_revision_ends_a_question_and_the_next_one_can_follow(self) -> None:
        self.ask()
        for rev in (1, 2, 3):
            words = f"private words {rev}"
            asked = self.request(rev=rev, wants=("question",), note=words, batch=f"req-{rev}")
            self.assertEqual(asked, (1, "requested", None, False))
            revised = self.board.revise_decision(self.sid, 1, {"summary": f"Answer {rev}. Pick one."})
            assert revised.context is not None
            self.assertEqual(
                (revised.rev, revised.status, revised.context.wants, revised.context.note),
                (rev + 1, "open", (), None),
            )
            self.assertFalse([line for line in self.dump() if words in line])


class TestSnapshot(ContextCase):
    def test_a_question_is_told_from_the_other_requests(self) -> None:
        for _ in range(5):
            self.ask()
        for n, wants in enumerate((("today",), ("question",), ("options",), ("question", "today")), 1):
            self.request(n, wants=wants, note="why?", batch=f"req-{n}")
        snapshot = read_snapshot(self.board.db, self.sid)
        assert snapshot is not None
        self.assertEqual(
            (snapshot.unread_questions, snapshot.unread_requests, snapshot.unread_option_requests),
            ((2, 4), (1,), (3,)),
        )
        self.assertEqual(snapshot.open_decisions, 1, "a card that waits for the Lead is not your call")

    def test_a_question_with_other_options_counts_as_both(self) -> None:
        self.ask()
        self.request(wants=("question", "options"), note="why?")
        snapshot = read_snapshot(self.board.db, self.sid)
        assert snapshot is not None
        self.assertEqual(
            (snapshot.unread_questions, snapshot.unread_requests, snapshot.unread_option_requests),
            ((1,), (), (1,)),
        )


class TestTheStoreStaysTheSame(ContextCase):
    def test_a_question_is_a_request_like_any_other_in_schema_6(self) -> None:
        self.ask()
        self.request(wants=("question",), note="why?")
        with closing(sqlite3.connect(self.path)) as conn:
            self.assertEqual(conn.execute("PRAGMA user_version").fetchone(), (10,))
        self.assertEqual(
            json.loads(self.columns()["batch_key"]),
            {
                "batch": "req-1",
                "rev": 1,
                "seq": 3,
                "asked_at": self.now,
                "wants": ["question"],
                "note": "why?",
                "earlier": [],
            },
        )

    def test_requests_of_an_older_build_read_the_same(self) -> None:
        for _ in range(2):
            self.ask()
        with closing(sqlite3.connect(self.path)) as conn, conn:
            for n, stored in OLDER_ROWS.items():
                conn.execute("UPDATE decisions SET batch_key = ? WHERE n = ?", (stored, n))
        self.assertEqual(
            [self.stored(n).context for n in (1, 2)],
            [
                ContextRequest("req-1", 1, 4, 1800000000, ("today", "video"), "why?", ("req-0",)),
                ContextRequest("req-2", 1, 5, 1800000000, ("options",), None),
            ],
        )
        before = self.dump()
        for batch in ("req-0", "req-1"):
            sent = self.board.request_context(self.sid, batch, ContextItem(1, 1, ("today",), "why?"))
            self.assertTrue(sent.replayed)
        self.assertEqual(self.dump(), before)


if __name__ == "__main__":
    unittest.main()
