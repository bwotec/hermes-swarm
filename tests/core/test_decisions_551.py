"""Decisions through SwarmBoard: ask, revise, withdraw, answer, and what a closed Swarm does with them."""

from __future__ import annotations

import json
import sqlite3
import tempfile
import unittest
from collections.abc import Callable
from contextlib import closing
from functools import partial
from pathlib import Path
from typing import Any

from swarm_board.core.board import SwarmBoard
from swarm_board.core.db import SwarmDB
from swarm_board.core.decisions import AnswerBatch, AnswerItem, DecisionRecord
from swarm_board.core.models import (
    MAX_POST_BYTES,
    ConflictError,
    MemberSpec,
    MessageDraft,
    MessageRecord,
    NotFoundError,
    ReadQuery,
    SwarmRecord,
    SwarmSpec,
    ValidationError,
)
from swarm_board.core.projection import read_snapshot, read_snapshots

SIGNALS = "ping @all and @coder-1, see #1"


def fields(**overrides: Any) -> dict[str, Any]:
    return {
        "title": "Which store?",
        "summary": "Pick where the data lives.",
        "recommendation": {"option": "B", "why": "It is already installed."},
        "options": [
            {"key": "A", "label": "Files", "consequence": "No queries."},
            {"key": "B", "label": "SQLite", "consequence": "One more table."},
        ],
        **overrides,
    }


class DecisionCase(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory(prefix="swarm-board-551-", dir="/var/tmp")
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "swarm.db"
        self.now = 1_700_000_000
        self.board = SwarmBoard(self.path, clock=lambda: float(self.now))
        self.sid = self.start("lead-1")
        self.board.post_message(self.sid, MessageDraft(author="coder-1", text="hello"))

    def start(self, lead: str) -> str:
        return self.board.create_swarm(
            SwarmSpec(
                title="Release",
                lead_session_id=lead,
                lead_conversation_id=lead,
                members=(MemberSpec(name="coder-1"),),
            )
        ).id

    def ask(self, **overrides: Any) -> DecisionRecord:
        return self.board.ask_decision(self.sid, fields(**overrides))

    def swarm(self) -> SwarmRecord:
        swarm = self.board.get_swarm(self.sid)
        assert swarm is not None
        return swarm

    def last_post(self) -> MessageRecord:
        return self.board.read_messages(self.sid, query=ReadQuery(seqs=(self.swarm().head_seq,))).messages[0]

    def dump(self) -> list[str]:
        with closing(sqlite3.connect(self.path)) as conn:
            return list(conn.iterdump())

    def audit(self) -> list[tuple[str, str, dict[str, Any]]]:
        events = self.board.list_audit_events(swarm_id=self.sid)
        return [(e.action, e.actor, e.detail) for e in reversed(events)]

    def assert_one_write(self, before: SwarmRecord, audits_before: int) -> None:
        after = self.swarm()
        self.assertEqual((after.rev, after.head_seq), (before.rev + 1, before.head_seq + 1))
        self.assertEqual(after.updated_at, self.now)
        self.assertEqual(len(self.audit()), audits_before + 1)

    def assert_refused_unchanged(
        self, error: type[Exception], naming: str, call: Callable[[], object]
    ) -> None:
        before = self.dump()
        with self.assertRaisesRegex(error, naming):
            call()
        self.assertEqual(self.dump(), before)


class TestAsk(DecisionCase):
    def test_ask_stores_an_open_decision_and_announces_it(self) -> None:
        before, audits = self.swarm(), len(self.audit())
        self.now += 5
        asked = self.ask(
            details="# Long\n\ntext",
            guard={"kind": "install", "note": "adds a package"},
            blocks="the release",
            evidence=[{"kind": "post", "ref": 1, "caption": "the request"}],
        )

        self.assertEqual((asked.n, asked.status, asked.rev), (1, "open", 1))
        self.assertEqual((asked.title, asked.blocks), ("Which store?", "the release"))
        self.assertEqual([(o.key, o.label) for o in asked.options], [("A", "Files"), ("B", "SQLite")])
        self.assertEqual(asked.recommendation.option, "B")
        self.assertEqual((asked.created_at, asked.updated_at, asked.answer), (self.now, self.now, None))
        self.assertEqual(self.board.list_decisions(self.sid), (asked,))
        self.assertTrue(asked.has_details)
        self.assertEqual(self.board.decision_details(self.sid, 1), "# Long\n\ntext")

        self.assert_one_write(before, audits)
        post = self.last_post()
        self.assertEqual(asked.ask_seq, post.seq)
        self.assertEqual((post.author, post.kind), ("coordinator", "post"))
        self.assertEqual(post.text, "[decision] D1 · Which store? (recommended: B)")
        self.assertEqual(
            self.audit()[-1], ("decision_ask", "coordinator", {"decision": 1, "rev": 1, "seq": 2})
        )

    def test_numbers_run_per_swarm(self) -> None:
        self.assertEqual([self.ask().n, self.ask().n], [1, 2])
        other = self.start("lead-2")
        self.assertEqual(self.board.ask_decision(other, fields()).n, 1)
        self.assertEqual([d.n for d in self.board.list_decisions(self.sid)], [1, 2])

    def test_an_ask_reopens_a_task_the_lead_had_finished(self) -> None:
        self.board.update_plan(
            self.sid, {"threads": [{"title": "Lead", "tasks": [{"title": "Steer", "owner": "coordinator"}]}]}
        )
        self.board.post_message(self.sid, MessageDraft(author="coordinator", text="[done] steered"))
        self.ask()
        with closing(sqlite3.connect(self.path)) as conn:
            kinds = conn.execute("SELECT kind FROM thread_events WHERE task_key != '' ORDER BY id").fetchall()
        self.assertEqual(kinds, [("start",), ("end",), ("reopen",)])

    def test_details_are_none_without_text_and_an_unknown_decision_is_not_found(self) -> None:
        self.assertFalse(self.ask().has_details)
        self.assertIsNone(self.board.decision_details(self.sid, 1))
        with self.assertRaises(NotFoundError):
            self.board.decision_details(self.sid, 2)

    def test_a_refused_ask_writes_nothing(self) -> None:
        self.assert_refused_unchanged(ValidationError, "title", lambda: self.ask(title="t" * 121))
        self.assert_refused_unchanged(ValidationError, "author", lambda: self.ask(author="coder-1"))
        self.assert_refused_unchanged(
            ValidationError,
            "recommendation.option",
            lambda: self.ask(recommendation={"option": "C", "why": "w"}),
        )
        self.assert_refused_unchanged(
            ValidationError, r"evidence\[0\].ref", lambda: self.ask(evidence=[{"kind": "post", "ref": 9}])
        )
        self.assert_refused_unchanged(
            NotFoundError, "sw_missing", lambda: self.board.ask_decision("sw_missing", fields())
        )

    def test_the_51st_open_decision_is_refused(self) -> None:
        for _ in range(50):
            self.ask()
        self.assert_refused_unchanged(ConflictError, "50 open Decisions", self.ask)
        self.board.withdraw_decision(self.sid, 1, "Settled.")
        self.assertEqual(self.ask().n, 51)


class TestReviseAndWithdraw(DecisionCase):
    def test_revise_replaces_only_the_given_fields(self) -> None:
        asked = self.ask(details="old", blocks="the release")
        before, audits = self.swarm(), len(self.audit())
        self.now += 5
        revised = self.board.revise_decision(
            self.sid,
            1,
            {"title": "Which database?", "blocks": None, "recommendation": {"option": "A", "why": "w"}},
        )
        self.assertEqual((revised.rev, revised.title, revised.blocks), (2, "Which database?", None))
        self.assertEqual((revised.summary, revised.options), (asked.summary, asked.options))
        self.assertEqual((revised.ask_seq, revised.created_at), (asked.ask_seq, asked.created_at))
        self.assertEqual(revised.updated_at, self.now)
        self.assertEqual(self.board.decision_details(self.sid, 1), "old")
        self.assert_one_write(before, audits)
        self.assertEqual(self.last_post().text, "[decision] D1 revised (rev 2)")
        self.assertEqual(
            self.audit()[-1], ("decision_revise", "coordinator", {"decision": 1, "rev": 2, "seq": 3})
        )
        self.assertFalse(self.board.revise_decision(self.sid, 1, {"details": None}).has_details)

    def test_a_revision_is_validated_as_a_whole(self) -> None:
        self.ask()
        one_more = [{"key": k, "label": "l", "consequence": "c"} for k in "ABC"]
        self.board.revise_decision(
            self.sid, 1, {"options": one_more, "recommendation": {"option": "C", "why": "w"}}
        )
        for naming, change in (
            ("recommendation.option", {"options": one_more[:2]}),
            ("status", {"status": "answered"}),
            ("at least one field", {}),
        ):
            self.assert_refused_unchanged(
                ValidationError, naming, partial(self.board.revise_decision, self.sid, 1, change)
            )

    def test_withdraw_ends_the_decision(self) -> None:
        self.ask()
        before, audits = self.swarm(), len(self.audit())
        self.now += 5
        gone = self.board.withdraw_decision(self.sid, 1, " Settled in chat. ")
        self.assertEqual((gone.status, gone.rev, gone.withdraw_reason), ("withdrawn", 1, "Settled in chat."))
        self.assertEqual(gone.withdrawn_at, self.now)
        self.assert_one_write(before, audits)
        self.assertEqual(self.last_post().text, "[decision] D1 withdrawn: Settled in chat.")
        self.assertEqual(
            self.audit()[-1], ("decision_withdraw", "coordinator", {"decision": 1, "rev": 1, "seq": 3})
        )
        self.assert_refused_unchanged(
            ConflictError, "D1 is withdrawn", lambda: self.board.withdraw_decision(self.sid, 1, "again")
        )
        self.assert_refused_unchanged(
            ConflictError, "D1 is withdrawn", lambda: self.board.revise_decision(self.sid, 1, {"title": "t"})
        )

    def test_a_bad_reason_or_number_writes_nothing(self) -> None:
        self.ask()
        for reason in ("", "r" * 201):
            self.assert_refused_unchanged(
                ValidationError, "reason", partial(self.board.withdraw_decision, self.sid, 1, reason)
            )
        self.assert_refused_unchanged(
            NotFoundError, "D2", lambda: self.board.withdraw_decision(self.sid, 2, "gone")
        )
        self.assert_refused_unchanged(
            ValidationError, "n must", lambda: self.board.revise_decision(self.sid, 2**63, {"title": "t"})
        )


def results(sent: AnswerBatch) -> list[tuple[int, str]]:
    return [(outcome.n, outcome.result) for outcome in sent.outcomes]


class TestAnswer(DecisionCase):
    def send(self, batch: str, *items: AnswerItem) -> AnswerBatch:
        return self.board.answer_decisions(self.sid, batch, items)

    def test_one_send_answers_several_decisions_with_one_post(self) -> None:
        for _ in range(3):
            self.ask()
        before, audits = self.swarm(), len(self.audit())
        self.now += 5
        sent = self.send(
            "b1",
            AnswerItem(1, 1, "B"),
            AnswerItem(3, 1, "A", "cheaper"),
            AnswerItem(2, 1, "other", "neither"),
        )
        self.assertEqual(results(sent), [(1, "answered"), (3, "answered"), (2, "answered")])
        self.assertEqual((sent.batch, sent.answer_seq, sent.replayed), ("b1", 5, False))
        self.assert_one_write(before, audits)
        post = self.last_post()
        self.assertEqual((post.seq, post.author, post.kind), (5, "system", "system"))
        self.assertEqual(post.text, "[answer] D1 → B (recommended) · D3 → A (note) · D2 → other (note)")
        self.assertEqual((post.mentions, post.mention_all, post.refs), (("coordinator",), False, (2, 4, 3)))
        self.assertEqual(self.board.count_unread_mentions(self.sid, "coordinator"), 1)
        self.assertEqual(
            self.audit()[-1], ("decision_answer", "system", {"decisions": [1, 3, 2], "skipped": 0, "seq": 5})
        )
        answers = [d.answer for d in self.board.list_decisions(self.sid)]
        self.assertEqual(
            [(a.choice, a.followed_recommendation, a.note) for a in answers if a is not None],
            [("B", True, None), ("other", False, "neither"), ("A", False, "cheaper")],
        )
        first = self.board.list_decisions(self.sid)[0]
        self.assertEqual((first.status, first.answer_seq, first.answered_at), ("answered", 5, self.now))

    def test_items_that_no_longer_match_are_skipped_while_the_rest_commit(self) -> None:
        for _ in range(4):
            self.ask()
        self.send("b1", AnswerItem(1, 1, "A"))
        self.board.revise_decision(self.sid, 2, {"title": "Changed"})
        self.board.withdraw_decision(self.sid, 3, "gone")
        settled = self.board.list_decisions(self.sid)[:3]
        sent = self.send("b2", *(AnswerItem(n, 1, "B") for n in (1, 2, 3, 4, 9)))
        self.assertEqual(
            results(sent),
            [(1, "already_answered"), (2, "changed"), (3, "withdrawn"), (4, "answered"), (9, "not_found")],
        )
        self.assertEqual(self.board.list_decisions(self.sid)[:3], settled)
        self.assertEqual(self.last_post().text, "[answer] D4 → B (recommended)")
        self.assertEqual(self.audit()[-1][2], {"decisions": [4], "skipped": 4, "seq": self.swarm().head_seq})

    def test_a_send_with_nothing_to_answer_writes_nothing(self) -> None:
        self.ask()
        self.board.withdraw_decision(self.sid, 1, "gone")
        before = self.dump()
        sent = self.send("b1", AnswerItem(1, 1, "A"))
        self.assertEqual((results(sent), sent.answer_seq, sent.replayed), ([(1, "withdrawn")], None, False))
        self.assertEqual(self.dump(), before)

    def test_repeating_a_batch_reports_the_same_send_and_writes_nothing(self) -> None:
        self.ask()
        self.ask()
        self.board.revise_decision(self.sid, 2, {"title": "Changed"})
        items = (AnswerItem(1, 1, "A"), AnswerItem(2, 1, "A"))
        first = self.send("b1", *items)
        self.ask()
        before = self.dump()
        again = self.send("b1", *items)
        self.assertEqual((again.outcomes, again.answer_seq), (first.outcomes, first.answer_seq))
        self.assertEqual((first.replayed, again.replayed), (False, True))
        # A reused key never answers more, not even an item that would match on its own.
        self.assertEqual(results(self.send("b1", AnswerItem(3, 1, "A"))), [(3, "changed")])
        self.assertEqual(self.dump(), before)

    def test_a_retry_after_the_swarm_closed_still_reports_the_stored_send(self) -> None:
        self.ask()
        self.send("b1", AnswerItem(1, 1, "A"))
        self.board.close_swarm(self.sid)
        again = self.send("b1", AnswerItem(1, 1, "A"))
        self.assertEqual((results(again), again.replayed), ([(1, "answered")], True))
        self.assert_refused_unchanged(
            ConflictError, "not active", lambda: self.send("b2", AnswerItem(1, 1, "A"))
        )

    def test_a_batch_key_belongs_to_one_swarm(self) -> None:
        self.ask()
        self.send("b1", AnswerItem(1, 1, "A"))
        other = self.start("lead-2")
        self.board.ask_decision(other, fields())
        sent = self.board.answer_decisions(other, "b1", [AnswerItem(1, 1, "B")])
        self.assertEqual((results(sent), sent.replayed), ([(1, "answered")], False))

    def test_an_invalid_item_refuses_the_whole_send(self) -> None:
        self.ask()
        self.ask()
        good = AnswerItem(1, 1, "A")
        for naming, bad in (
            ("D2 has no option 'C'", AnswerItem(2, 1, "C")),
            ("choice", AnswerItem(2, 1, "F")),
            ("note", AnswerItem(2, 1, "other")),
            ("n repeats", good),
        ):
            self.assert_refused_unchanged(ValidationError, naming, partial(self.send, "b1", good, bad))
        self.assert_refused_unchanged(
            NotFoundError, "sw_missing", lambda: self.board.answer_decisions("sw_missing", "b1", [good])
        )

    def test_an_option_removed_by_a_revision_reads_as_changed(self) -> None:
        three = [{"key": k, "label": "l", "consequence": "c"} for k in "ABC"]
        self.ask(options=three)
        self.board.revise_decision(self.sid, 1, {"options": three[:2]})
        self.assertEqual(results(self.send("b1", AnswerItem(1, 1, "C"))), [(1, "changed")])

    def test_an_answer_is_final(self) -> None:
        self.ask()
        self.send("b1", AnswerItem(1, 1, "A"))
        for call in (
            partial(self.board.withdraw_decision, self.sid, 1, "gone"),
            partial(self.board.revise_decision, self.sid, 1, {"title": "t"}),
        ):
            self.assert_refused_unchanged(ConflictError, "D1 is answered", call)

    def test_fifty_answers_fit_one_post(self) -> None:
        for n in range(1, 61):
            self.ask()
            if n <= 10:
                self.board.withdraw_decision(self.sid, n, "gone")
        items = [AnswerItem(n, 1, "B", "é" * 4_000) for n in range(11, 61)]
        sent = self.send("b1", *items)
        self.assertEqual({outcome.result for outcome in sent.outcomes}, {"answered"})
        post = self.last_post()
        self.assertEqual((len(post.refs), post.text.count("→")), (50, 50))
        self.assertLessEqual(len(post.text.encode("utf-8")), MAX_POST_BYTES)
        self.assertEqual(len(self.audit()[-1][2]["decisions"]), 50)


class TestSwarmLifetime(DecisionCase):
    def test_closing_or_abandoning_withdraws_open_decisions_without_an_extra_post(self) -> None:
        for state in ("closed", "abandoned"):
            with self.subTest(state=state):
                self.sid = self.start(f"lead-{state}")
                for _ in range(3):
                    self.ask()
                self.board.answer_decisions(self.sid, "b1", [AnswerItem(1, 1, "A")])
                before, audits = self.swarm(), len(self.audit())
                self.now += 5
                self.board.close_swarm(self.sid, state=state)
                self.assert_one_write(before, audits)
                self.assertEqual(self.last_post().text, f"[done] Swarm {state}.")
                self.assertEqual(self.audit()[-1][2]["decisions_withdrawn"], 2)
                decisions = self.board.list_decisions(self.sid)
                self.assertEqual([d.status for d in decisions], ["answered", "withdrawn", "withdrawn"])
                self.assertEqual(
                    [(d.withdraw_reason, d.withdrawn_at) for d in decisions],
                    [(None, None), ("Swarm closed", self.now), ("Swarm closed", self.now)],
                )
                self.assert_refused_unchanged(ConflictError, "not active", self.ask)

    def test_retention_removes_the_decisions_of_a_pruned_swarm_only(self) -> None:
        self.ask()
        with closing(sqlite3.connect(self.path)) as conn:
            conn.execute(
                "INSERT INTO decision_images (swarm_id, n, k, mime, bytes) "
                "VALUES (?, 1, 1, 'image/png', x'00')",
                (self.sid,),
            )
            conn.commit()
        self.board.close_swarm(self.sid)
        kept = self.start("lead-2")
        self.board.ask_decision(kept, fields())
        self.now += 31 * 86400
        self.assertEqual(self.board.prune_closed_swarms(apply=True).deleted_ids, (self.sid,))
        with closing(sqlite3.connect(self.path)) as conn:
            self.assertEqual(conn.execute("SELECT swarm_id FROM decisions").fetchall(), [(kept,)])
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM decision_images").fetchone(), (0,))

    def test_the_snapshot_counts_open_decisions(self) -> None:
        for _ in range(3):
            self.ask()
        self.board.answer_decisions(self.sid, "b1", [AnswerItem(1, 1, "A")])
        quiet = self.start("lead-2")
        snapshot = read_snapshot(self.board.db, self.sid)
        assert snapshot is not None
        self.assertEqual(snapshot.open_decisions, 2)
        listed = {s.swarm.id: s.open_decisions for s in read_snapshots(self.board.db)}
        self.assertEqual(listed, {self.sid: 2, quiet: 0})


class TestTextIsNotASignal(DecisionCase):
    def test_lead_text_creates_no_mention_and_no_ref(self) -> None:
        self.ask(title=SIGNALS, summary=SIGNALS, blocks=SIGNALS)
        self.board.revise_decision(self.sid, 1, {"title": f"{SIGNALS} again"})
        self.board.withdraw_decision(self.sid, 1, SIGNALS)
        posts = self.board.read_messages(self.sid, query=ReadQuery(since=1)).messages
        self.assertEqual(len(posts), 3)
        self.assertIn(SIGNALS, posts[0].text)
        self.assertIn(SIGNALS, posts[2].text)
        self.assertEqual([(p.mentions, p.mention_all, p.refs) for p in posts], [((), False, ())] * 3)
        self.assertEqual(self.board.count_unread_mentions(self.sid, "coder-1"), 0)

    def test_a_note_creates_no_mention_and_no_ref(self) -> None:
        self.ask(title=SIGNALS)
        self.board.answer_decisions(self.sid, "b1", [AnswerItem(1, 1, "other", SIGNALS)])
        post = self.last_post()
        self.assertEqual((post.mentions, post.mention_all, post.refs), (("coordinator",), False, (2,)))
        self.assertNotIn("@", post.text)
        answer = self.board.list_decisions(self.sid)[0].answer
        assert answer is not None
        self.assertEqual(answer.note, SIGNALS)
        self.assertEqual(self.board.count_unread_mentions(self.sid, "coder-1"), 0)

    def test_the_audit_trail_holds_no_text(self) -> None:
        self.ask(title="SECRET", details="SECRET", guard={"kind": "other", "note": "SECRET"})
        self.board.revise_decision(self.sid, 1, {"summary": "SECRET"})
        self.board.withdraw_decision(self.sid, 1, "SECRET")
        self.ask()
        self.board.answer_decisions(self.sid, "SECRET", [AnswerItem(2, 1, "other", "SECRET")])
        self.assertNotIn("SECRET", json.dumps(self.audit()))


class TestAtomicity(DecisionCase):
    """A failure at each point after the row write must leave the store as it was."""

    def operations(self) -> dict[str, Callable[[SwarmBoard], object]]:
        return {
            "ask": lambda board: board.ask_decision(self.sid, fields()),
            "revise": lambda board: board.revise_decision(self.sid, 1, {"title": "New"}),
            "withdraw": lambda board: board.withdraw_decision(self.sid, 1, "gone"),
            "answer": lambda board: board.answer_decisions(self.sid, "b1", [AnswerItem(1, 1, "A")]),
            "close": lambda board: board.close_swarm(self.sid),
        }

    def assert_rolls_back(self, error: type[Exception], board: SwarmBoard) -> None:
        for name, operation in self.operations().items():
            with self.subTest(operation=name):
                before = self.dump()
                with self.assertRaises(error):
                    operation(board)
                self.assertEqual(self.dump(), before)

    def fail_when(self, name: str, event: str) -> None:
        with closing(sqlite3.connect(self.path)) as conn:
            conn.execute(f"CREATE TRIGGER {name} {event} BEGIN SELECT RAISE(ABORT, 'forced by {name}'); END")
            conn.commit()

    def test_a_failure_while_writing_the_decision_row(self) -> None:
        self.ask()
        self.fail_when("row_insert", "AFTER INSERT ON decisions")
        self.fail_when("row_update", "AFTER UPDATE ON decisions")
        self.assert_rolls_back(sqlite3.IntegrityError, self.board)

    def test_a_failure_while_writing_the_post(self) -> None:
        self.ask()
        self.fail_when("post", "AFTER INSERT ON messages")
        self.assert_rolls_back(sqlite3.IntegrityError, self.board)

    def test_a_failure_while_writing_the_audit_row(self) -> None:
        self.ask()
        self.fail_when("audit", "AFTER INSERT ON audit_events")
        self.assert_rolls_back(sqlite3.IntegrityError, self.board)

    def test_a_failure_before_the_commit(self) -> None:
        self.ask()
        seen: list[str] = []

        def refuse() -> None:
            seen.append("reached")
            raise RuntimeError("commit refused")

        board = SwarmBoard(SwarmDB(self.path, before_commit_hook=refuse), clock=lambda: float(self.now))
        self.assert_rolls_back(RuntimeError, board)
        self.assertEqual(len(seen), len(self.operations()))


if __name__ == "__main__":
    unittest.main()
