"""`brief_title` of the detail answer: the first line of each Member's brief, read once for the roster."""

from __future__ import annotations

import sqlite3
import tempfile
import unittest
from collections.abc import Iterator
from contextlib import closing, contextmanager
from pathlib import Path
from typing import Any
from unittest import mock

from swarm_board.api import handlers
from swarm_board.api.handlers import ApiContext, dispatch
from swarm_board.core.board import SwarmBoard
from swarm_board.core.db import StoreStamp
from swarm_board.core.kept_reads import KeptReads
from swarm_board.core.models import COORDINATOR_NAME, MemberSpec, MessageDraft, SwarmSpec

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


class BriefTitleTest(unittest.TestCase):
    def setUp(self) -> None:
        tmpdir = tempfile.TemporaryDirectory(prefix="swarm-board-brief-title-", dir="/var/tmp")
        self.addCleanup(tmpdir.cleanup)
        db_path = Path(tmpdir.name) / "swarm.db"
        self.board = SwarmBoard(db_path, clock=lambda: float(T0))
        self.ctx = ApiContext(db_path=db_path, clock=lambda: float(T0))

    def _swarm(self, briefs: dict[str, str | None], lead: str = "lead") -> str:
        members = tuple(MemberSpec(name=name, role="worker", brief=brief) for name, brief in briefs.items())
        return self.board.create_swarm(
            SwarmSpec(
                title="Briefs",
                lead_session_id=lead,
                lead_conversation_id=f"conv-{lead}",
                members=members,
                max_live_members=len(members),
            )
        ).id

    def _detail(self, sid: str, **query: str) -> dict[str, Any]:
        response = dispatch(self.ctx, "GET", f"/swarms/{sid}", query)
        self.assertEqual(response.status, 200)
        return response.body

    def _titles(self, sid: str, **query: str) -> dict[str, str | None]:
        return {m["name"]: m["brief_title"] for m in self._detail(sid, **query)["members"]}

    def test_first_line_that_is_not_empty_unchanged_and_null_without_a_brief(self) -> None:
        sid = self._swarm(
            {
                "blank-first": "\n \t\n  ## Check the *totals*  \nSecond line",
                "crlf": "\r\nRead the parser\r\nthen stop",
                "cr": "\rOld line end\rnext",
                "markup": "[checkpoint] @crlf <b>bold</b> `src/a.py` & ção 🐜",
                "separator": "One\u2028line\x0bstill",
                "none": None,
            }
        )
        self.assertEqual(
            self._titles(sid),
            {
                COORDINATOR_NAME: None,
                "blank-first": "  ## Check the *totals*  ",
                "crlf": "Read the parser",
                "cr": "Old line end",
                "markup": "[checkpoint] @crlf <b>bold</b> `src/a.py` & ção 🐜",
                "separator": "One\u2028line\x0bstill",
                "none": None,
            },
        )

    def test_at_most_200_characters(self) -> None:
        sid = self._swarm({"exact": "é" * 200, "over": "🐜" * 201 + "\nnext"})
        titles = self._titles(sid)
        self.assertEqual(titles["exact"], "é" * 200)
        self.assertEqual(titles["over"], "🐜" * 200)

    def test_full_and_delta_agree_when_the_brief_is_older_than_the_tail(self) -> None:
        sid = self._swarm({"w-1": "Old brief", "w-2": None})
        for n in range(12):
            self.board.post_message(sid, MessageDraft(author=COORDINATOR_NAME, text=f"note {n}"))
        full = self._detail(sid, tail="3")
        self.assertNotIn(1, [m["seq"] for m in full["messages"]])
        delta = self._detail(sid, since="12")
        self.assertEqual((full["mode"], delta["mode"]), ("full", "delta"))
        self.assertEqual(full["members"], delta["members"])
        self.assertEqual({m["name"]: m["brief_title"] for m in full["members"]}["w-1"], "Old brief")
        self.assertNotIn("members", self._detail(sid, since="13", rev=str(full["rev"])))

    def test_another_swarm_with_the_same_names_and_seqs_does_not_leak(self) -> None:
        mine = self._swarm({"w-1": "Mine", "w-2": None})
        other = self._swarm({"w-1": "Other", "w-2": "Other two"}, lead="lead-2")
        self.assertEqual(self._titles(mine), {COORDINATOR_NAME: None, "w-1": "Mine", "w-2": None})
        self.assertEqual(self._titles(other), {COORDINATOR_NAME: None, "w-1": "Other", "w-2": "Other two"})

    def test_the_posts_are_read_once_for_any_roster_and_tail(self) -> None:
        small = self._swarm({"w-1": "One brief"})
        large = self._swarm({f"w-{n}": f"Brief {n}" for n in range(30)}, lead="lead-2")
        for _ in range(60):
            self.board.post_message(large, MessageDraft(author=COORDINATOR_NAME, text="note"))
        self._detail(small)
        # Measured as just after a write, on a slow host too: a store at rest costs three statements more.
        just_written = mock.patch.object(StoreStamp, "is_settled", return_value=False)
        just_written.start()
        self.addCleanup(just_written.stop)
        nothing_kept = mock.patch.object(handlers, "_KEPT", KeptReads(limit=0))
        nothing_kept.start()
        self.addCleanup(nothing_kept.stop)
        counts = set()
        for sid in (small, large):
            for tail in ("1", "200"):  # `tail=0` skips the message window's own query
                with self.subTest(sid=sid, tail=tail), _traced_statements() as statements:
                    self._detail(sid, tail=tail)
                counts.add(len(statements))
                on_board = [i for i, sql in enumerate(statements) if " FROM messages " in sql]
                self.assertEqual(len(on_board), 2, statements)  # all rows at once, and the message window
                begin, end = statements.index("BEGIN"), statements.index("ROLLBACK")
                self.assertTrue(all(begin < i < end for i in on_board))
                self.assertEqual(statements.count("BEGIN"), 1)
                with closing(sqlite3.connect(self.ctx.db_path)) as conn:
                    for i in on_board:
                        plan = [str(step[3]) for step in conn.execute(f"EXPLAIN QUERY PLAN {statements[i]}")]
                        self.assertTrue(any("SEARCH messages" in step for step in plan), plan)
        self.assertEqual(len(counts), 1)

    def test_the_list_and_the_raw_export_do_not_carry_the_title(self) -> None:
        sid = self._swarm({"w-1": "One brief"})
        for path in ("/swarms", f"/swarms/{sid}/raw"):
            self.assertNotIn("brief_title", repr(dispatch(self.ctx, "GET", path, {}).body))


if __name__ == "__main__":
    unittest.main()
