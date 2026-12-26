"""A request for context: what the operator asks of one open Decision without answering it."""

from __future__ import annotations

import sqlite3
import unittest
from contextlib import closing
from functools import partial
from typing import Any

from swarm_board.core.decisions import AnswerItem, ContextItem, ContextRequest, DecisionRecord
from swarm_board.core.models import ConflictError, NotFoundError, ReadQuery, ValidationError

from .test_decisions_551 import DecisionCase

TRICKY = "Line one for @all and @coder-1\nsee #1 ".ljust(4_000, "x")


class ContextCase(DecisionCase):
    def request(
        self, n: int = 1, rev: int = 1, wants: Any = ("today",), note: Any = None, *, batch: str = "req-1"
    ) -> tuple[int, str, int | None, bool]:
        sent = self.board.request_context(self.sid, batch, ContextItem(n, rev, wants, note))
        ((number, result),) = [(o.n, o.result) for o in sent.outcomes]
        return number, result, sent.answer_seq, sent.replayed

    def stored(self, n: int = 1) -> DecisionRecord:
        return self.board.list_decisions(self.sid)[n - 1]

    def columns(self, n: int = 1) -> dict[str, Any]:
        with closing(sqlite3.connect(self.path)) as conn:
            conn.row_factory = sqlite3.Row
            return dict(conn.execute("SELECT * FROM decisions WHERE n = ?", (n,)).fetchone())


class TestRequest(ContextCase):
    def test_a_request_leaves_the_decision_open_and_tells_the_lead_without_the_text(self) -> None:
        self.assertEqual(len(TRICKY), 4_000)
        asked = self.ask()
        before, audits = self.swarm(), len(self.audit())
        self.now += 5
        self.assertEqual(self.request(wants=["compare", "today"], note=TRICKY), (1, "requested", None, False))

        record = self.stored()
        self.assertEqual(
            record.context,
            ContextRequest(
                batch="req-1", rev=1, seq=3, asked_at=self.now, wants=("today", "compare"), note=TRICKY
            ),
        )
        self.assertEqual(
            (record.status, record.rev, record.answer, record.answer_seq, record.answered_at),
            ("open", 1, None, None, None),
        )
        self.assert_one_write(before, audits)
        post = self.last_post()
        self.assertEqual(post.text, "[context] D1: picture of today, comparison (note)")
        self.assertEqual((post.author, post.kind, post.refs), ("system", "system", (asked.ask_seq,)))
        self.assertEqual((post.mentions, post.mention_all), (("coordinator",), False))
        self.assertEqual(
            self.audit()[-1], ("decision_context", "system", {"decision": 1, "rev": 1, "wants": 2, "seq": 3})
        )

    def test_the_post_names_each_wish_and_a_text_alone(self) -> None:
        self.ask()
        for wants, note, said in (
            (("explain",), None, "simpler explanation"),
            (("video",), None, "video"),
            (
                ("video", "compare", "explain", "today"),
                None,
                "simpler explanation, picture of today, comparison, video",
            ),
            ((), "why now?", "(note)"),
            (None, "why now?", "(note)"),
        ):
            self.request(wants=wants, note=note, batch=f"{wants}{note}")
            self.assertEqual(self.last_post().text, f"[context] D1: {said}")

    def test_a_malformed_request_writes_nothing(self) -> None:
        self.ask()
        for naming, call in (
            ("wants or note", partial(self.request, wants=())),
            ("wants or note", partial(self.request, wants=(), note=" \n ")),
            ("wants", partial(self.request, wants=("movie",))),
            ("wants", partial(self.request, wants="today")),
            ("wants", partial(self.request, wants=(["today"],))),
            ("wants", partial(self.request, wants=("today", "today"))),
            ("note exceeds 4000", partial(self.request, note="x" * 4_001)),
            ("note", partial(self.request, note=7)),
            ("n must be", partial(self.request, n=0)),
            ("rev must be", partial(self.request, rev=True)),
            ("batch", partial(self.request, batch=" ")),
        ):
            self.assert_refused_unchanged(ValidationError, naming, call)

    def test_a_request_that_no_longer_matches_is_reported_and_writes_nothing(self) -> None:
        for _ in range(3):
            self.ask()
        self.board.revise_decision(self.sid, 1, {"title": "New"})
        self.board.answer_decisions(self.sid, "send-1", (AnswerItem(2, 1, "A"),))
        self.board.withdraw_decision(self.sid, 3, "settled")
        before = self.dump()
        for n, result in ((1, "changed"), (2, "already_answered"), (3, "withdrawn"), (9, "not_found")):
            self.assertEqual(self.request(n), (n, result, None, False))
        self.assertEqual(self.dump(), before)

    def test_a_closed_or_unknown_swarm_takes_no_request(self) -> None:
        self.ask()
        self.board.close_swarm(self.sid)
        self.assert_refused_unchanged(ConflictError, "not active", self.request)
        self.sid = "sw_missing"
        with self.assertRaises(NotFoundError):
            self.request()


class TestRepeatAndReplace(ContextCase):
    def test_the_same_request_again_is_recorded_once(self) -> None:
        self.ask()
        self.request(note="why?")
        before = self.dump()
        self.assertEqual(self.request(note="why?"), (1, "requested", None, True))
        self.assertEqual(self.dump(), before)

    def test_the_retry_of_a_stored_request_holds_after_a_revision_and_a_close(self) -> None:
        self.ask()
        self.request()
        self.board.revise_decision(self.sid, 1, {"title": "New"})
        self.assertEqual(self.request(), (1, "requested", None, True))
        self.board.close_swarm(self.sid)
        before = self.dump()
        self.assertEqual(self.request(), (1, "requested", None, True))
        self.assertEqual(self.dump(), before)

    def test_a_second_request_replaces_the_first(self) -> None:
        self.ask()
        self.request(wants=("today",), note="first")
        self.request(wants=("explain",), batch="req-2")
        context = self.stored().context
        assert context is not None
        self.assertEqual((context.batch, context.wants, context.note), ("req-2", ("explain",), None))
        self.assertFalse([line for line in self.dump() if "first" in line])

    def test_the_late_retry_of_a_replaced_request_keeps_the_newer_one(self) -> None:
        self.ask()
        self.request(note="first")
        self.request(note="second", batch="req-2")
        self.request(note="third", batch="req-3")
        before = self.dump()
        for batch, note in (("req-1", "first"), ("req-2", "second")):
            self.assertEqual(self.request(note=note, batch=batch), (1, "requested", None, True))
        self.assertEqual(self.dump(), before)
        self.board.revise_decision(self.sid, 1, {"title": "New"})
        self.request(rev=2, note="fourth", batch="req-4")
        before = self.dump()
        self.assertEqual(self.request(note="first"), (1, "requested", None, True))
        self.assertEqual(self.dump(), before)

    def test_a_request_and_an_answer_never_pass_for_each_other_on_a_shared_key(self) -> None:
        for _ in range(2):
            self.ask()
        self.request(1, batch="same")
        sent = self.board.answer_decisions(self.sid, "same", (AnswerItem(1, 1, "A"), AnswerItem(2, 1, "A")))
        self.assertEqual(([o.result for o in sent.outcomes], sent.replayed), (["answered"] * 2, False))
        self.assertEqual(self.request(2, batch="same"), (2, "already_answered", None, False))

    def test_an_answer_whose_key_is_the_stored_request_itself_is_a_new_send(self) -> None:
        self.ask()
        self.request(batch="r")
        key = self.columns()["batch_key"]
        self.assertLessEqual(len(key), 100)
        sent = self.board.answer_decisions(self.sid, key, (AnswerItem(1, 1, "A"),))
        self.assertEqual((sent.outcomes[0].result, sent.replayed), ("answered", False))
        self.assertTrue(self.board.answer_decisions(self.sid, key, (AnswerItem(1, 1, "A"),)).replayed)
        self.assertEqual(self.request(batch="r"), (1, "already_answered", None, False))


class TestRevision(ContextCase):
    def test_a_revision_ends_the_request_and_keeps_only_that_there_was_one(self) -> None:
        self.ask()
        self.request(note="private words")
        asked_at = self.now
        self.now += 60
        for rev in (2, 3):
            revised = self.board.revise_decision(self.sid, 1, {"title": f"Revision {rev}"})
            self.assertEqual(
                revised.context,
                ContextRequest(batch="req-1", rev=1, seq=3, asked_at=asked_at, wants=(), note=None),
            )
            self.assertFalse([line for line in self.dump() if "private words" in line], rev)
        self.assertEqual(self.request(rev=3, batch="req-2"), (1, "requested", None, False))

    def test_a_revision_by_a_build_that_does_not_know_requests_ends_it_too(self) -> None:
        self.ask()
        self.request(note="private words")
        with closing(sqlite3.connect(self.path)) as conn, conn:
            conn.execute("UPDATE decisions SET rev = 2")
        context = self.stored().context
        assert context is not None
        self.assertEqual((context.rev, context.wants, context.note), (1, (), None))


class TestAnswersStayTheSame(ContextCase):
    def test_a_decision_with_a_request_is_answered_like_any_other(self) -> None:
        for _ in range(2):
            self.ask()
        self.request(1, note="why?")
        sent = self.board.answer_decisions(self.sid, "send-1", (AnswerItem(1, 1, "B"), AnswerItem(2, 1, "B")))
        self.assertEqual([o.result for o in sent.outcomes], ["answered", "answered"])
        asked, plain = self.columns(1), self.columns(2)
        ids = {"n", "ask_seq"}
        self.assertEqual(
            {k: v for k, v in asked.items() if k not in ids}, {k: v for k, v in plain.items() if k not in ids}
        )
        self.assertIsNone(self.stored().context)

    def test_a_request_never_reads_as_an_answer(self) -> None:
        self.ask()
        self.request()
        with self.assertRaisesRegex(ValidationError, "choice"):
            self.board.answer_decisions(self.sid, "send-1", (AnswerItem(1, 1, "context", "why?"),))

    def test_a_withdrawn_or_closed_decision_shows_no_request(self) -> None:
        for n in (1, 2):
            self.ask()
            self.request(n, batch=f"req-{n}")
        self.assertEqual(self.board.withdraw_decision(self.sid, 1, "settled").context, None)
        self.board.close_swarm(self.sid)
        self.assertEqual([d.context for d in self.board.list_decisions(self.sid)], [None, None])

    def test_a_decision_never_asked_about_keeps_its_row(self) -> None:
        self.ask()
        self.board.revise_decision(self.sid, 1, {"title": "New"})
        self.assertIsNone(self.columns()["batch_key"])
        self.assertIsNone(self.stored().context)


class TestMembersCannotReadTheText(ContextCase):
    def test_no_post_carries_the_note(self) -> None:
        self.ask()
        self.request(note="private words")
        posts = self.board.read_messages(self.sid, query=ReadQuery(since=0, limit=100)).messages
        self.assertFalse([p for p in posts if "private" in p.text])


if __name__ == "__main__":
    unittest.main()
