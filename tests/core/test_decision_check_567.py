"""The operator asks whether open Decisions still hold, and the Lead records what it found."""

from __future__ import annotations

import json
import sqlite3
import threading
import unittest
from collections.abc import Callable
from contextlib import closing
from functools import partial
from typing import Any

from swarm_board.core.board import SwarmBoard
from swarm_board.core.decisions import (
    MAX_OPEN_DECISIONS,
    AnswerItem,
    CheckItem,
    ContextItem,
    DecisionCheck,
    DecisionRecord,
)
from swarm_board.core.models import COORDINATOR_NAME, ConflictError, NotFoundError, ReadQuery, ValidationError
from swarm_board.core.projection import detect_stall, read_snapshot

from .test_decisions_551 import DecisionCase, fields
from .test_projection import _BoardCase

SENTENCE = "Nothing changed for @all and @coder-1:\n<b>see</b> #1 in `src/a.py:3`. ".ljust(199, "x") + "."


class CheckCase(DecisionCase):
    def check(self, *numbers: int, rev: int = 1, batch: str = "chk-1") -> dict[int, str]:
        items = tuple(CheckItem(n, rev) for n in numbers or (1,))
        sent = self.board.request_checks(self.sid, batch, items)
        self.assertIsNone(sent.answer_seq)
        self.replayed = sent.replayed
        return {o.n: o.result for o in sent.outcomes}

    def stored(self, n: int = 1) -> DecisionRecord:
        return self.board.list_decisions(self.sid)[n - 1]

    def holds(self, n: int = 1, note: str = "Nothing changed.") -> DecisionRecord:
        return self.board.confirm_decision(self.sid, n, note)

    def row(self, n: int = 1) -> dict[str, Any]:
        with closing(sqlite3.connect(self.path)) as conn:
            conn.row_factory = sqlite3.Row
            return dict(conn.execute("SELECT * FROM decisions WHERE n = ?", (n,)).fetchone())

    def request(self, n: int = 1, rev: int = 1, *, batch: str = "req-1", note: str = "why?") -> None:
        sent = self.board.request_context(self.sid, batch, ContextItem(n, rev, ("today",), note))
        self.assertEqual([o.result for o in sent.outcomes], ["requested"])

    def waiting(self, n: int = 1) -> bool:
        check = self.stored(n).check
        return check is not None and check.result is None and check.rev == self.stored(n).rev


class TestAskForACheck(CheckCase):
    def test_one_request_marks_each_decision_and_adds_one_post(self) -> None:
        asked = [self.ask() for _ in range(3)]
        before, audits, untouched = self.swarm(), len(self.audit()), self.row(2)
        self.now += 5
        self.assertEqual(self.check(3, 1), {3: "requested", 1: "requested"})
        self.assertFalse(self.replayed)

        record = self.stored()
        self.assertEqual(record.check, DecisionCheck(batch="chk-1", rev=1, seq=5, asked_at=self.now))
        self.assertEqual((record.status, record.rev, record.answer, record.context), ("open", 1, None, None))
        self.assertEqual(record.updated_at, asked[0].updated_at, "asking changes nothing in the question")
        self.assertEqual(self.row(2), untouched)
        self.assert_one_write(before, audits)
        post = self.last_post()
        self.assertEqual(post.text, "[check] D1, D3: do they still hold?")
        self.assertEqual((post.author, post.kind), ("system", "system"))
        self.assertEqual(post.refs, (asked[0].ask_seq, asked[2].ask_seq))
        self.assertEqual((post.mentions, post.mention_all), (("coordinator",), False))
        self.assertEqual(
            self.audit()[-1], ("decision_check", "system", {"decisions": [1, 3], "skipped": 0, "seq": 5})
        )

    def test_the_post_names_ten_decisions_and_counts_the_rest(self) -> None:
        for _ in range(MAX_OPEN_DECISIONS):
            self.ask()
        self.check(50)
        self.assertEqual(self.last_post().text, "[check] D50: does it still hold?")
        self.assertEqual(set(self.check(*range(1, 50), batch="chk-2").values()), {"requested"})
        named = ", ".join(f"D{n}" for n in range(1, 11))
        self.assertEqual(self.last_post().text, f"[check] {named} (+39 more): do they still hold?")

    def test_a_decision_that_moved_on_is_skipped_with_its_reason_and_the_others_are_asked(self) -> None:
        for _ in range(5):
            self.ask()
        self.board.revise_decision(self.sid, 1, {"title": "New"})
        self.board.answer_decisions(self.sid, "send-1", (AnswerItem(2, 1, "A"),))
        self.board.withdraw_decision(self.sid, 3, "settled")
        self.check(4)
        rows = [self.row(n) for n in (1, 2, 3, 4)]
        self.assertEqual(
            self.check(1, 2, 3, 4, 5, 9, batch="chk-2"),
            {
                1: "changed",
                2: "already_answered",
                3: "withdrawn",
                4: "already_requested",
                5: "requested",
                9: "not_found",
            },
        )
        self.assertEqual([self.row(n) for n in (1, 2, 3, 4)], rows)
        self.assertEqual(self.last_post().text, "[check] D5: does it still hold?")
        self.assertEqual(self.audit()[-1][2]["skipped"], 5)

    def test_a_request_that_records_nothing_writes_nothing(self) -> None:
        self.ask()
        self.check()
        before = self.dump()
        self.assertEqual(self.check(1, 7, batch="chk-2"), {1: "already_requested", 7: "not_found"})
        self.assertEqual(self.dump(), before)

    def test_a_malformed_request_writes_nothing(self) -> None:
        self.ask()
        self.ask()

        def send(*items: Any, batch: Any = "chk-1") -> Callable[[], object]:
            return partial(self.board.request_checks, self.sid, batch, items)

        good = CheckItem(1, 1)
        for naming, call in (
            ("1 to 50", send()),
            ("1 to 50", send(*(CheckItem(n, 1) for n in range(1, 52)))),
            ("repeats D1", send(good, good)),
            (r"items\[1\]\.n must be", send(good, CheckItem(0, 1))),
            (r"items\[0\]\.rev must be", send(CheckItem(1, True))),
            (r"items\[0\] must be a CheckItem", send(AnswerItem(1, 1, "A"))),
            ("batch", send(good, batch=" ")),
            ("batch exceeds", send(good, batch="b" * 101)),
        ):
            self.assert_refused_unchanged(ValidationError, naming, call)

    def test_a_closed_or_unknown_swarm_takes_none(self) -> None:
        self.ask()
        self.board.close_swarm(self.sid)
        self.assert_refused_unchanged(ConflictError, "not active", self.check)
        self.sid = "sw_missing"
        with self.assertRaises(NotFoundError):
            self.check()


class TestRepeat(CheckCase):
    def test_the_same_request_again_is_recorded_once_whatever_became_of_it(self) -> None:
        for _ in range(5):
            self.ask()
        self.board.revise_decision(self.sid, 5, {"title": "New"})
        first = self.check(1, 2, 3, 4, 5)
        self.assertEqual(
            first, {1: "requested", 2: "requested", 3: "requested", 4: "requested", 5: "changed"}
        )
        self.board.revise_decision(self.sid, 1, {"title": "New"})
        self.board.revise_decision(self.sid, 1, {"title": "Newer"})
        self.board.withdraw_decision(self.sid, 2, "settled")
        self.holds(3)
        for close in (False, True):
            if close:
                self.board.close_swarm(self.sid)
            before = self.dump()
            self.assertEqual(
                self.check(1, 2, 3, 4, 5),
                {**first, 5: "withdrawn"} if close else first,
            )
            self.assertTrue(self.replayed)
            self.assertEqual(self.dump(), before)

    def test_the_late_repeat_of_an_older_request_records_nothing_after_a_newer_one(self) -> None:
        self.ask()
        self.check()
        self.holds()
        self.check(batch="chk-2")
        self.holds()
        self.board.revise_decision(self.sid, 1, {"title": "New"})
        self.check(rev=2, batch="chk-3")
        before = self.dump()
        for batch in ("chk-1", "chk-2", "chk-3"):
            self.assertEqual((self.check(batch=batch), self.replayed), ({1: "requested"}, True))
        self.assertEqual(self.dump(), before)

    def test_the_repeat_says_again_that_a_decision_was_already_being_checked(self) -> None:
        self.ask()
        self.ask()
        self.check(1)
        self.assertEqual(self.check(1, 2, batch="chk-2"), {1: "already_requested", 2: "requested"})
        self.holds(1)
        before = self.dump()
        self.assertEqual(self.check(1, 2, batch="chk-2"), {1: "already_requested", 2: "requested"})
        self.assertEqual(self.dump(), before)

    def test_no_kind_of_send_passes_for_the_repeat_of_another(self) -> None:
        for _ in range(3):
            self.ask()
        self.check(1, 2, 3, batch="same")
        self.request(1, batch="same")
        self.assertEqual(self.last_post().text, "[context] D1: picture of today (note)")
        sent = self.board.answer_decisions(self.sid, "same", (AnswerItem(2, 1, "A"),))
        self.assertEqual((sent.outcomes[0].result, sent.replayed), ("answered", False))
        self.request(3, batch="req-3")
        self.assertEqual(self.check(3, batch="req-3"), {3: "already_requested"})


class TestResults(CheckCase):
    def test_still_holds_keeps_the_question_and_says_when(self) -> None:
        self.assertEqual(len(SENTENCE), 200)
        self.ask()
        self.request(note="private words")
        self.check()
        old, body = self.stored(), self.row()["body_json"]
        before, audits = self.swarm(), len(self.audit())
        self.now += 60
        record = self.holds(note=f"  {SENTENCE}\n")
        self.assertEqual(
            record.check,
            DecisionCheck("chk-1", 1, 4, self.now - 60, result="holds", note=SENTENCE, checked_at=self.now),
        )
        self.assertEqual(record, self.stored())
        self.assertEqual(
            (record.status, record.rev, record.updated_at, record.context, self.row()["body_json"]),
            ("open", 1, old.updated_at, old.context, body),
        )
        self.assert_one_write(before, audits)
        post = self.last_post()
        self.assertEqual((post.text, post.author), ("[decision] D1 checked: still holds", "coordinator"))
        self.assertEqual((post.mentions, post.mention_all, post.refs), ((), False, ()))
        self.assertEqual(
            self.audit()[-1], ("decision_holds", "coordinator", {"decision": 1, "rev": 1, "seq": 5})
        )
        sent = self.board.answer_decisions(self.sid, "send-1", (AnswerItem(1, 1, "A"),))
        self.assertEqual(sent.outcomes[0].result, "answered", "an answer marked before it is still good")

    def test_changed_is_the_normal_revision_with_the_sentence(self) -> None:
        self.ask()
        self.check()
        self.now += 60
        record = self.board.revise_decision(self.sid, 1, {"summary": "Now it is two."}, check=SENTENCE)
        self.assertEqual(
            record.check,
            DecisionCheck("chk-1", 2, 3, self.now - 60, result="changed", note=SENTENCE, checked_at=self.now),
        )
        self.assertEqual((record.rev, record.summary, record.updated_at), (2, "Now it is two.", self.now))
        self.assertEqual(self.last_post().text, "[decision] D1 revised (rev 2)")
        self.assertEqual(self.check(rev=2, batch="chk-2"), {1: "requested"})

    def test_no_longer_holds_is_the_normal_withdrawal_with_its_reason(self) -> None:
        self.ask()
        self.check()
        self.now += 60
        record = self.board.withdraw_decision(self.sid, 1, "Fixed in #1.", checked=True)
        self.assertEqual((record.status, record.withdraw_reason), ("withdrawn", "Fixed in #1."))
        self.assertEqual(
            record.check,
            DecisionCheck("chk-1", 1, 3, self.now - 60, result="withdrawn", checked_at=self.now),
        )
        self.assertEqual(self.last_post().text, "[decision] D1 withdrawn: Fixed in #1.")
        self.board.close_swarm(self.sid)
        self.assertEqual(self.stored().check, record.check)

    def test_a_result_needs_a_check_that_waits(self) -> None:
        self.ask()
        self.ask()
        self.check(2)
        self.holds(2)
        self.ask()
        self.check(3)
        self.board.revise_decision(self.sid, 3, {"title": "New"})
        for n in (1, 2, 3):
            for call in (
                partial(self.holds, n),
                partial(self.board.revise_decision, self.sid, n, {"title": "x"}, check="It changed."),
                partial(self.board.withdraw_decision, self.sid, n, "gone", checked=True),
            ):
                self.assert_refused_unchanged(ConflictError, f"No check waits on D{n}", call)

    def test_a_malformed_result_writes_nothing(self) -> None:
        self.ask()
        self.check()
        revise = partial(self.board.revise_decision, self.sid, 1)
        for error, naming, call in (
            (ValidationError, "check exceeds 200", partial(self.holds, note="x" * 201)),
            (ValidationError, "check must be a non-empty", partial(self.holds, note=" \n ")),
            (ValidationError, "check exceeds 200", partial(revise, {"title": "x"}, check="x" * 201)),
            (ValidationError, "title exceeds", partial(revise, {"title": "x" * 121}, check="It changed.")),
            (ValidationError, "subject", partial(revise, {"subject": "Tests"}, check="It changed.")),
            (ValidationError, "at least one field", partial(revise, {}, check="It changed.")),
            (NotFoundError, "D7", partial(self.holds, 7)),
        ):
            self.assert_refused_unchanged(error, naming, call)
        self.board.answer_decisions(self.sid, "send-1", (AnswerItem(1, 1, "A"),))
        self.assert_refused_unchanged(ConflictError, "D1 is answered", self.holds)

    def test_an_ordinary_revision_or_withdrawal_ends_the_check_without_a_result(self) -> None:
        for _ in range(2):
            self.ask()
        self.check(1, 2)
        for rev in (2, 3):
            record = self.board.revise_decision(self.sid, 1, {"title": f"Revision {rev}"})
            assert record.check is not None
            self.assertEqual((record.rev, record.check.rev, record.check.result), (rev, 1, None))
        self.assertIsNone(self.board.withdraw_decision(self.sid, 2, "settled").check)

    def test_a_later_revision_drops_an_old_result_and_its_sentence(self) -> None:
        self.ask()
        self.ask()
        self.check(1, 2)
        self.holds(1, "private words")
        self.board.revise_decision(self.sid, 2, {"title": "New"}, check="private words")
        for n in (1, 2):
            self.assertIsNone(self.board.revise_decision(self.sid, n, {"title": "Newer"}).check)
        self.assertFalse([line for line in self.dump() if "private words" in line])

    def test_a_new_check_replaces_the_last_result(self) -> None:
        self.ask()
        self.check()
        self.holds(note="private words")
        self.now += 60
        self.assertEqual(self.check(batch="chk-2"), {1: "requested"})
        self.assertEqual(
            self.stored().check,
            DecisionCheck(batch="chk-2", rev=1, seq=5, asked_at=self.now, earlier=("chk-1",)),
        )
        self.assertFalse([line for line in self.dump() if "private words" in line])

    def test_a_classification_keeps_the_check(self) -> None:
        self.ask()
        self.check()
        before = self.stored().check
        self.assertEqual(self.board.revise_decision(self.sid, 1, {"subject": "Tests"}).check, before)


class TestBesideARequestForContext(CheckCase):
    def test_both_wait_in_any_order_and_neither_deletes_the_other(self) -> None:
        for _ in range(2):
            self.ask()
        self.request(1, batch="req-1")
        self.check(1, 2)
        self.request(2, batch="req-2")
        for n in (1, 2):
            record = self.stored(n)
            assert record.context is not None and record.check is not None
            self.assertEqual((record.context.batch, record.context.note), (f"req-{n}", "why?"))
            self.assertEqual((record.check.batch, record.check.seq), ("chk-1", 5))
        self.request(1, batch="req-3")
        self.assertTrue(self.waiting())
        context = self.stored().context
        assert context is not None
        self.assertEqual(context.earlier, ("req-1",))

    def test_a_decision_that_only_waits_for_a_check_has_no_request_for_context(self) -> None:
        self.ask()
        self.check()
        self.assertIsNone(self.stored().context)
        self.board.revise_decision(self.sid, 1, {"title": "New"})
        self.assertIsNone(self.stored().context)
        self.request(rev=2)
        context = self.stored().context
        assert context is not None
        self.assertEqual(context.earlier, ())

    def test_a_revision_ends_both_and_deletes_the_text(self) -> None:
        self.ask()
        self.request(note="private words")
        self.check()
        record = self.board.revise_decision(self.sid, 1, {"title": "New"}, check="It changed.")
        assert record.context is not None and record.check is not None
        self.assertEqual((record.context.rev, record.context.wants, record.context.note), (1, (), None))
        self.assertEqual((record.check.rev, record.check.result), (2, "changed"))
        self.assertFalse([line for line in self.dump() if "private words" in line])


class TestStoredShape(CheckCase):
    """What lets build 816788a, which reads `batch_key` as one request for context, keep using the store."""

    def test_the_row_stays_a_request_that_build_can_read_and_carries_the_check_in_earlier(self) -> None:
        self.ask()
        shape = {"batch", "rev", "seq", "asked_at", "wants", "note", "earlier"}
        self.check()
        waits = json.loads(self.row()["batch_key"])
        self.assertEqual(set(waits), shape)
        self.assertEqual((waits["batch"], waits["rev"], waits["wants"]), ("", 1, []))
        self.assertEqual([entry["batch"] for entry in waits["earlier"]], ["chk-1"])
        self.holds()
        self.assertEqual(json.loads(self.row()["batch_key"])["rev"], 0, "it waits for nobody any more")
        self.request()
        both = json.loads(self.row()["batch_key"])
        self.assertEqual((set(both), both["batch"], both["rev"]), (shape, "req-1", 1))

    def test_what_that_build_writes_reads_back(self) -> None:
        self.ask()
        self.check()
        with closing(sqlite3.connect(self.path)) as conn, conn:
            stored = json.loads(self.row()["batch_key"])
            newer = {**stored, "batch": "req-1", "wants": ["today"], "earlier": [*stored["earlier"], ""]}
            conn.execute("UPDATE decisions SET batch_key = ?", (json.dumps(newer),))
        record = self.stored()
        assert record.context is not None
        self.assertEqual((record.context.batch, record.context.earlier), ("req-1", ()))
        self.assertTrue(self.waiting())
        self.holds()
        with closing(sqlite3.connect(self.path)) as conn, conn:
            conn.execute("UPDATE decisions SET rev = 2")
        self.assertIsNone(self.stored().check, "its revision ends a result too")

    def test_a_row_never_checked_keeps_its_bytes(self) -> None:
        self.ask()
        self.request()
        self.assertEqual(
            self.row()["batch_key"],
            '{"batch":"req-1","rev":1,"seq":3,"asked_at":1700000000,"wants":["today"],"note":"why?","earlier":[]}',
        )
        with closing(sqlite3.connect(self.path)) as conn:
            self.assertEqual(conn.execute("PRAGMA user_version").fetchone(), (10,))


class TestRaces(CheckCase):
    def race(self, *calls: Callable[[SwarmBoard], object]) -> list[Any]:
        start = threading.Barrier(len(calls))
        results: list[Any] = [None] * len(calls)

        def run(at: int, call: Callable[[SwarmBoard], object]) -> None:
            board = SwarmBoard(self.path, clock=lambda: float(self.now))
            start.wait()
            try:
                results[at] = call(board)
            except ConflictError as exc:
                results[at] = exc

        threads = [threading.Thread(target=run, args=pair) for pair in enumerate(calls)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(30)
        return results

    def test_a_check_against_every_other_write_leaves_one_order_of_both(self) -> None:
        def check(board: SwarmBoard) -> object:
            return board.request_checks(self.sid, "chk-1", (CheckItem(1, 1),)).outcomes[0].result

        rivals: dict[str, tuple[Callable[[SwarmBoard], object], set[str]]] = {
            "answer": (
                lambda b: b.answer_decisions(self.sid, "send", (AnswerItem(1, 1, "A"),)),
                {"already_answered"},
            ),
            "revision": (lambda b: b.revise_decision(self.sid, 1, {"title": "New"}), {"changed"}),
            "withdrawal": (lambda b: b.withdraw_decision(self.sid, 1, "gone"), {"withdrawn"}),
            "close": (lambda b: b.close_swarm(self.sid), {"conflict"}),
            "check": (
                lambda b: b.request_checks(self.sid, "chk-2", (CheckItem(1, 1),)),
                {"already_requested"},
            ),
        }
        for name, (rival, late) in rivals.items():
            for lead in range(8):
                self.sid = self.start(f"{name}-{lead}")
                self.ask()
                asked, other = self.race(check, rival)
                self.assertNotIsInstance(other, Exception, name)
                asked = "conflict" if isinstance(asked, ConflictError) else asked
                self.assertIn(asked, {"requested"} | late, name)
                posts = self.board.read_messages(self.sid, query=ReadQuery(since=0, limit=20)).messages
                checks = [p for p in posts if p.text.startswith("[check]")]
                expected = 1 if name == "check" or asked == "requested" else 0
                self.assertEqual(len(checks), expected, name)
                self.assertEqual([p.seq for p in posts], list(range(1, len(posts) + 1)))
                (record,) = self.board.list_decisions(self.sid)
                self.assertEqual(
                    record.status,
                    {"answer": "answered", "withdrawal": "withdrawn", "close": "withdrawn"}.get(name, "open"),
                )
                if name == "check":
                    assert record.check is not None
                    self.assertEqual(record.check.batch, "chk-1" if asked == "requested" else "chk-2")


class TestWaitsForTheLead(_BoardCase):
    member_names = ("impl-1",)

    def state(self) -> tuple[int, tuple[int, ...], str | None, str | None]:
        self.clock.advance(10 * 60)
        snapshot = read_snapshot(self.board.db, self.swarm.id)
        assert snapshot is not None
        info = detect_stall(snapshot, now=int(self.clock()))
        return snapshot.open_decisions, snapshot.unread_checks, info.reason, info.next_actor

    def check(self, *numbers: int, batch: str = "chk-1") -> None:
        self.board.request_checks(self.swarm.id, batch, [CheckItem(n, 1) for n in numbers])

    def test_it_is_the_leads_turn_until_the_result(self) -> None:
        sid = self.swarm.id
        operator, lead = ("awaiting_decision", "operator"), ("no_activity", COORDINATOR_NAME)
        for _ in range(3):
            self.board.ask_decision(sid, fields())
        self.assertEqual(self.state(), (3, (), *operator))
        self.check(1, 2, 3)
        self.assertEqual(self.state(), (0, (1, 2, 3), *lead))
        self.board.request_context(sid, "req-1", ContextItem(1, 1, ("today",)))
        self.assertEqual(self.state(), (0, (1, 2, 3), *lead), "one that waits for both counts once")
        self.board.confirm_decision(sid, 1, "Nothing changed.")
        self.assertEqual(self.state(), (0, (2, 3), *lead), "it still waits for the context")
        self.board.confirm_decision(sid, 2, "Nothing changed.")
        self.assertEqual(self.state(), (1, (3,), *operator))
        self.board.read_messages(sid, reader=COORDINATOR_NAME)
        self.assertEqual(self.state(), (1, (), *operator), "read, and D3 still waits for the Lead")
        self.board.revise_decision(sid, 3, {"title": "New"})
        self.assertEqual(self.state(), (2, (), *operator))


if __name__ == "__main__":
    unittest.main()
