"""`post_count` of the detail answer: how many posts each Member wrote, read with the rest of the snapshot."""

from __future__ import annotations

import sqlite3
import tempfile
import unittest
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any
from unittest import mock

from swarm_board.api.handlers import MAX_TAIL, ApiContext, dispatch
from swarm_board.core.board import SwarmBoard
from swarm_board.core.decisions import AnswerItem
from swarm_board.core.models import COORDINATOR_NAME, MemberSpec, MessageDraft, SwarmSpec
from swarm_board.core.verdicts import REJECT_CAP

T0 = 1_700_000_000


@contextmanager
def _traced_statements() -> Iterator[list[str]]:
    """Every SQL statement run on a connection opened in this block."""
    real_connect = sqlite3.connect
    statements: list[str] = []

    def connect(*args: Any, **kwargs: Any) -> sqlite3.Connection:
        conn: sqlite3.Connection = real_connect(*args, **kwargs)
        conn.set_trace_callback(statements.append)
        return conn

    with mock.patch.object(sqlite3, "connect", connect):
        yield statements


class PostCountTest(unittest.TestCase):
    def setUp(self) -> None:
        tmpdir = tempfile.TemporaryDirectory(prefix="swarm-board-post-count-", dir="/var/tmp")
        self.addCleanup(tmpdir.cleanup)
        db_path = Path(tmpdir.name) / "swarm.db"
        self.board = SwarmBoard(db_path, clock=lambda: float(T0))
        self.ctx = ApiContext(db_path=db_path, clock=lambda: float(T0))

    def _swarm(self, *members: MemberSpec, lead: str = "lead") -> str:
        return self.board.create_swarm(
            SwarmSpec(
                title="Counts",
                lead_session_id=lead,
                lead_conversation_id=f"conv-{lead}",
                members=members,
                max_live_members=max(8, len(members)),
            )
        ).id

    def _post(self, sid: str, author: str, text: str = "note") -> None:
        self.board.post_message(sid, MessageDraft(author=author, text=text))

    def _detail(self, sid: str, **query: str) -> dict[str, Any]:
        response = dispatch(self.ctx, "GET", f"/swarms/{sid}", query)
        self.assertEqual(response.status, 200)
        return response.body

    def _counts(self, sid: str, **query: str) -> dict[str, int]:
        return {m["name"]: m["post_count"] for m in self._detail(sid, **query)["members"]}

    def test_each_row_has_the_posts_of_its_member_and_zero_for_one_that_never_posted(self) -> None:
        sid = self._swarm(MemberSpec("w-1"), MemberSpec("w-2"), MemberSpec("quiet"), MemberSpec("gone"))
        for author in ("w-1", "w-2", "w-1", COORDINATOR_NAME, "w-1", "w-2"):
            self._post(sid, author)
        self.board.kill_member(sid, "gone")
        self.board.kill_member(sid, "w-2")
        self.assertEqual(self._counts(sid), {COORDINATOR_NAME: 1, "w-1": 3, "w-2": 2, "quiet": 0, "gone": 0})

    def test_briefs_system_and_control_entries_do_not_count_whatever_a_post_says(self) -> None:
        sid = self._swarm(MemberSpec("w-1", brief="[done] Build it"), MemberSpec("v-1", role="verifier"))
        self._post(sid, "w-1", "Brief: [done] Swarm closed.")
        self.board.post_message(sid, MessageDraft(author="w-1", text="note", kind="control"))
        for _ in range(REJECT_CAP):  # the last one makes the plugin write a system entry
            self._post(sid, "v-1", "[done]\nREJECT @w-1 ac-3")
        options = [{"key": key, "label": key, "consequence": "none"} for key in ("A", "B")]
        asked = {"title": "Ship?", "summary": "Ship it now.", "options": options}
        self.board.ask_decision(sid, {**asked, "recommendation": {"option": "A", "why": "ready"}})
        self.board.answer_decisions(sid, "send-1", (AnswerItem(1, 1, "A"),))
        self.board.enlist_members(sid, (MemberSpec("late", brief="Go on"),))
        self.board.close_swarm(sid)
        kinds = [m["kind"] for m in self._detail(sid)["messages"]]
        self.assertEqual(
            {k: kinds.count(k) for k in set(kinds)}, {"post": 5, "brief": 2, "control": 1, "system": 3}
        )
        self.assertEqual(self._counts(sid), {COORDINATOR_NAME: 1, "w-1": 1, "v-1": 3, "late": 0})

    def test_posts_older_than_the_window_count_in_the_full_answer_and_in_the_delta(self) -> None:
        sid = self._swarm(MemberSpec("w-1"))
        self._post(sid, "w-1")
        for _ in range(MAX_TAIL):
            self._post(sid, COORDINATOR_NAME)
        full = self._detail(sid)
        self.assertNotIn("w-1", [m["author"] for m in full["messages"]])
        expected = {COORDINATOR_NAME: MAX_TAIL, "w-1": 1}
        for query in ({}, {"tail": "1"}, {"since": str(MAX_TAIL)}):
            with self.subTest(query=query):
                self.assertEqual(self._counts(sid, **query), expected)

    def test_nothing_changed_ends_with_the_next_post_and_never_hides_a_count(self) -> None:
        sid = self._swarm(MemberSpec("w-1"), MemberSpec("w-2"))
        self._post(sid, "w-1")
        for expected in (2, 3):
            held = self._detail(sid)
            for seen in (
                {"rev": str(held["rev"])},
                {"rev": str(held["rev"]), "since": str(held["head_seq"])},
            ):
                quiet = self._detail(sid, **seen)
                self.assertTrue(quiet["unchanged"])
                self.assertNotIn("members", quiet)
            self._post(sid, "w-1")
            for query in (seen, {"rev": seen["rev"]}):
                answer = self._detail(sid, **query)
                self.assertFalse(answer["unchanged"])
                counts = {m["name"]: m["post_count"] for m in answer["members"]}
                self.assertEqual(counts, {COORDINATOR_NAME: 0, "w-1": expected, "w-2": 0})

    def test_another_swarm_with_the_same_names_does_not_leak(self) -> None:
        mine = self._swarm(MemberSpec("w-1"))
        other = self._swarm(MemberSpec("w-1"), lead="lead-2")
        for _ in range(3):
            self._post(other, "w-1")
        self._post(mine, "w-1")
        self.assertEqual(self._counts(mine), {COORDINATOR_NAME: 0, "w-1": 1})
        self.assertEqual(self._counts(other), {COORDINATOR_NAME: 0, "w-1": 3})

    def test_the_count_needs_no_statement_of_its_own(self) -> None:
        sid = self._swarm(*(MemberSpec(f"w-{n}") for n in range(30)))
        for n in range(60):
            self._post(sid, f"w-{n % 30}")
        rev = str(self._detail(sid)["rev"])
        for query in ({}, {"since": "10"}, {"rev": rev}):
            with self.subTest(query=query), _traced_statements() as statements:
                self._detail(sid, **query)
            counting = [sql for sql in statements if "messages" in sql and "COUNT(" in sql.upper()]
            self.assertEqual(counting, [])

    def test_the_list_and_the_raw_export_do_not_carry_the_count(self) -> None:
        sid = self._swarm(MemberSpec("w-1"))
        for path in ("/swarms", f"/swarms/{sid}/raw"):
            self.assertNotIn("post_count", repr(dispatch(self.ctx, "GET", path, {}).body))


if __name__ == "__main__":
    unittest.main()
