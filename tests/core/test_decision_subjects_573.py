"""The subject of a Decision, what it unblocks as items, and a revision that only classifies."""

from __future__ import annotations

import json
import sqlite3
import threading
from collections.abc import Mapping
from contextlib import closing
from typing import Any

from swarm_board.core.board import SwarmBoard
from swarm_board.core.decisions import AnswerItem, ContextItem, DecisionRecord, validate_decision
from swarm_board.core.models import ConflictError, NotFoundError, ValidationError

from .test_decisions_551 import DecisionCase, fields

ODD = 'Ação "x" @all #1 🐜'


class SubjectCase(DecisionCase):
    def stored(self, n: int = 1) -> DecisionRecord:
        return self.board.list_decisions(self.sid)[n - 1]

    def row(self, n: int = 1) -> dict[str, Any]:
        with closing(sqlite3.connect(self.path)) as conn:
            conn.row_factory = sqlite3.Row
            return dict(conn.execute("SELECT * FROM decisions WHERE n = ?", (n,)).fetchone())

    def body(self, n: int = 1) -> dict[str, Any]:
        parsed: dict[str, Any] = json.loads(self.row(n)["body_json"])
        return parsed

    def classify(self, n: int = 1, **changes: Any) -> DecisionRecord:
        return self.board.revise_decision(self.sid, n, changes)

    def refused(self, naming: str, given: Mapping[str, Any]) -> None:
        with self.subTest(naming=naming, given=given), self.assertRaises(ValidationError) as raised:
            validate_decision({**fields(), **given})
        self.assertIn(naming, str(raised.exception))


class TestSubjectField(SubjectCase):
    def test_a_subject_is_stored_as_written_and_changes_nothing_when_left_out(self) -> None:
        self.assertEqual(self.ask(subject=f"  {ODD}  ").subject, ODD)
        self.assertEqual(self.body()["subject"], ODD)
        for blank in ({}, {"subject": None}, {"subject": "  "}):
            asked = self.ask(**blank)
            self.assertIsNone(asked.subject)
            self.assertEqual(
                list(self.body(asked.n)),
                ["title", "summary", "recommendation", "options", "evidence", "guard", "blocks"],
            )

    def test_it_is_one_line_of_up_to_24_characters(self) -> None:
        for good in ("s" * 24, "🐜" * 24, "דחוף מאוד"):
            self.assertEqual(self.ask(subject=good).subject, good)
        self.refused("subject exceeds 24 characters (25)", {"subject": "s" * 25})
        self.refused("subject must be one line", {"subject": "two\nlines"})
        self.refused("subject must be one line", {"subject": "two\u2028lines"})
        self.refused("subject must be a non-empty string", {"subject": ["Tests"]})
        self.refused("subject is not valid UTF-8 text", {"subject": "\ud800"})


class TestBlocksItems(SubjectCase):
    def test_a_list_is_stored_one_item_per_line_and_a_sentence_as_it_was(self) -> None:
        self.assertEqual(self.ask(blocks=["D4 ", " issue 573", "docs"]).blocks, "D4\nissue 573\ndocs")
        self.assertEqual(self.ask(blocks=["the release"]).blocks, "the release")
        self.assertEqual(self.ask(blocks="the release, and the guide").blocks, "the release, and the guide")

    def test_an_empty_list_blocks_nothing(self) -> None:
        self.assertIsNone(self.ask(blocks=[]).blocks)
        self.ask(blocks=["D4", "D5"])
        self.assertIsNone(self.classify(2, blocks=[]).blocks)

    def test_each_item_is_one_line_with_text_and_all_share_200_characters(self) -> None:
        self.assertEqual(len(self.ask(blocks=["i" * 99, "j" * 100]).blocks or ""), 200)
        self.refused("blocks exceeds 200 characters (201)", {"blocks": ["i" * 100, "j" * 100]})
        self.refused("blocks[1] must be a non-empty string", {"blocks": ["D4", "  "]})
        self.refused("blocks[0] must be one line", {"blocks": ["D4\nD5"]})
        self.refused("blocks[1] must be a non-empty string", {"blocks": ["D4", 5]})
        self.refused("blocks must be a non-empty string", {"blocks": {"D4": True}})


class TestClassification(SubjectCase):
    def test_it_keeps_the_revision_its_time_the_request_and_the_board(self) -> None:
        self.ask(blocks="the release", details="long")
        self.board.request_context(self.sid, "req-1", ContextItem(1, 1, ("today",), "private"))
        for changes in ({"subject": "Tests"}, {"blocks": ["D4", "D5"]}, {"subject": None, "blocks": None}):
            with self.subTest(changes=changes):
                row, before, audits = self.row(), self.swarm(), len(self.audit())
                self.now += 60
                self.classify(**changes)
                after, swarm = self.row(), self.swarm()
                changed = {key for key in row if row[key] != after[key]}
                self.assertEqual(changed, {"body_json"})
                self.assertEqual((swarm.rev, swarm.head_seq), (before.rev + 1, before.head_seq))
                self.assertEqual(self.audit()[-1], ("decision_classify", "coordinator", {"decision": 1}))
                self.assertEqual(len(self.audit()), audits + 1)
        self.assertEqual((self.stored().subject, self.stored().blocks), (None, None))
        self.assertIsNotNone(self.stored().context)

    def test_a_mark_made_before_it_is_still_a_valid_answer(self) -> None:
        self.ask()
        self.classify(subject="Tests", blocks=["D4"])
        sent = self.board.answer_decisions(self.sid, "send-1", (AnswerItem(1, 1, "A"),))
        self.assertEqual(sent.outcomes[0].result, "answered")
        self.assertEqual((self.stored().subject, self.stored().blocks), ("Tests", "D4"))

    def test_any_other_field_beside_it_makes_an_ordinary_revision(self) -> None:
        self.ask(subject="Tests")
        head = self.swarm().head_seq
        revised = self.classify(subject="Board", title="Which store?")
        self.assertEqual((revised.rev, revised.subject, self.swarm().head_seq), (2, "Board", head + 1))
        self.assertEqual(self.last_post().text, "[decision] D1 revised (rev 2)")
        self.assertEqual(self.classify(title="Which cache?").subject, "Board", "a revision keeps the subject")

    def test_it_passes_the_same_checks_as_any_revision(self) -> None:
        self.ask()
        self.ask()
        self.ask()
        self.board.withdraw_decision(self.sid, 2, "gone")
        self.board.answer_decisions(self.sid, "send-1", (AnswerItem(3, 1, "A"),))
        new = {"subject": "Tests"}
        revise = self.board.revise_decision
        self.assert_refused_unchanged(ConflictError, "withdrawn", lambda: revise(self.sid, 2, new))
        self.assert_refused_unchanged(ConflictError, "answered", lambda: revise(self.sid, 3, new))
        self.assert_refused_unchanged(NotFoundError, "D9", lambda: revise(self.sid, 9, new))
        self.assert_refused_unchanged(
            ValidationError, "subject", lambda: revise(self.sid, 1, {"subject": "s" * 25})
        )
        self.board.close_swarm(self.sid)
        self.assert_refused_unchanged(ConflictError, "closed", lambda: revise(self.sid, 1, new))

    def test_a_classification_and_an_answer_at_the_same_time_never_cost_the_answer(self) -> None:
        boards = [SwarmBoard(self.path, clock=lambda: float(self.now)) for _ in range(2)]
        for n in range(1, 26):
            self.ask()
            start = threading.Barrier(2)
            seen: dict[str, Any] = {}

            def answer(n: int = n, start: Any = start, seen: Any = seen) -> None:
                start.wait()
                seen["answer"] = (
                    boards[0].answer_decisions(self.sid, f"b{n}", (AnswerItem(n, 1, "A"),)).outcomes[0].result
                )

            def classify(n: int = n, start: Any = start, seen: Any = seen) -> None:
                start.wait()
                try:
                    seen["subject"] = boards[1].revise_decision(self.sid, n, {"subject": "Tests"}).subject
                except ConflictError as refused:
                    seen["subject"] = None
                    seen["why"] = str(refused)

            threads = [threading.Thread(target=answer), threading.Thread(target=classify)]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join(30)
            record = self.stored(n)
            self.assertEqual((seen["answer"], record.status, record.rev), ("answered", "answered", 1))
            self.assertEqual(record.subject, seen["subject"])
            if seen["subject"] is None:
                self.assertIn("is answered, not open", seen["why"])

    def test_the_schema_stays_6(self) -> None:
        self.ask(subject="Tests", blocks=["D4", "D5"])
        with closing(sqlite3.connect(self.path)) as conn:
            self.assertEqual(conn.execute("PRAGMA user_version").fetchone()[0], 10)
