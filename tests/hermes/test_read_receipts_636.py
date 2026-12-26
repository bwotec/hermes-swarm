"""A post counts as read only after all of its text was returned, also out of order."""

from __future__ import annotations

import sqlite3
import unittest
from collections.abc import Callable
from contextlib import closing
from typing import Any
from unittest import mock

from swarm_board import register
from swarm_board.api.handlers import ApiContext, dispatch
from swarm_board.core.board import SwarmBoard
from swarm_board.core.db import SwarmDB
from swarm_board.core.decisions import AnswerItem
from swarm_board.core.projection import derive_overview, detect_stall, read_snapshot
from tests.core.test_decisions_551 import fields
from tests.hermes.fake_ctx import FakePluginContext, pre_llm_call_payload, subagent_stop_payload
from tests.hermes.test_hooks import LEAD, LEAD_CONV, HookTestCase


class ReceiptCase(HookTestCase):
    """`impl-1` works in a Swarm whose first posts it has not read."""

    def setUp(self) -> None:
        super().setUp()
        self.sid = self.start_swarm()
        self.spawn("sa-impl-1", "child-1", goal=f"[swarm:{self.sid} member:impl-1] Work.")

    def lead(self, tool: str, **args: Any) -> dict[str, Any]:
        result = self.ctx.call_as_lead(tool, args, session_id=LEAD, conversation_id=LEAD_CONV)
        self.assertTrue(result["ok"], result)
        return result

    def say(self, text: str) -> int:
        seq: int = self.lead("swarm_post", text=text)["seq"]
        return seq

    def read(self, **args: Any) -> dict[str, Any]:
        result = self.ctx.call_as_child(
            "swarm_read", args, session_id="child-1", conversation_id=LEAD_CONV, task_id="sa-impl-1"
        )
        self.assertTrue(result["ok"], result)
        return result

    def unread(self) -> int:
        """The count of `impl-1`, which every surface must agree on."""
        api = ApiContext(db_path=self.db_path, clock=self.ctx.clock)
        overview = dispatch(api, "GET", f"/swarms/{self.sid}", {}).body["overview"]["members"]
        in_pane = next(m["unread_mentions"] for m in overview if m["name"] == "impl-1")
        counts = {self.unread_in_status(), in_pane, self.core().count_unread_mentions(self.sid, "impl-1")}
        self.assertEqual(len(counts), 1, counts)
        return int(counts.pop())

    def member_row(self) -> dict[str, Any]:
        roster = self.lead("swarm_admin", action="status", detail="full")["roster"]
        row: dict[str, Any] = next(m for m in roster if m["name"] == "impl-1")
        return row

    def unread_in_status(self) -> int:
        """The count without the acceptances, which only the projection leaves out."""
        return int(self.member_row()["unread_mentions"])

    def stop(self) -> bool:
        """End the Run of `impl-1` and return its mark."""
        self.ctx.fire(
            "subagent_stop", **subagent_stop_payload(parent_session_id=LEAD, child_session_id="child-1")
        )
        return self.core().list_member_runs(self.sid, member="impl-1")[-1].ended_with_unread

    def receipts(self) -> list[tuple[Any, ...]]:
        with closing(sqlite3.connect(self.db_path)) as conn:
            return conn.execute("SELECT member, seq, next_offset FROM read_receipts ORDER BY 1, 2").fetchall()


class TestReadByNumber(ReceiptCase):
    def test_a_post_read_by_number_is_not_unread_and_the_cursor_stays(self) -> None:
        self.say("some context")
        named = self.say("@impl-1 fix the parser")
        later = self.say("@all report back")
        self.assertEqual(self.unread(), 2)
        rev = self.lead("swarm_admin", action="status")["swarm"]["rev"]

        got = self.read(seqs=[named])
        self.assertEqual((got["cursor_before"], got["cursor_after"]), (0, 0))
        self.assertEqual(self.unread(), 1)
        self.assertEqual(got["rev"], rev + 1, "the pane must see the new count")
        self.read(seqs=[later])
        self.assertEqual(self.unread(), 0)
        self.assertFalse(self.stop())
        self.assertEqual(
            self.core().list_audit_events(swarm_id=self.sid)[0].detail["ended_with_unread"], False
        )

    def test_the_stall_names_the_first_post_that_was_not_returned(self) -> None:
        self.say("some context")
        first, second = self.say("@impl-1 fix the parser"), self.say("@impl-1 and the tests")
        self.read(seqs=[first])
        self.assertTrue(self.stop(), "the second post was never returned")

        def stall() -> tuple[str | None, int | None]:
            snapshot = read_snapshot(self.core().db, self.sid)
            assert snapshot is not None
            now = int(self.ctx.clock()) + 3_600
            row = next(r for r in derive_overview(snapshot, now=now) if r.name == "impl-1")
            return detect_stall(snapshot, now=now).reason, row.evidence_seq

        self.assertEqual(stall(), ("ended_with_unread", second))

    def test_only_posts_that_call_the_reader_are_kept_until_the_cursor_passes(self) -> None:
        self.say("one")
        for text in ("two", "@rev-1 look", "@impl-1 four", "@all five", "six"):
            self.say(text)
        own = self.post("@impl-1 is me", "sa-impl-1", "child-1")["seq"]
        self.read(seqs=[2, 3, 4, 5, 6, own])
        self.assertEqual(self.receipts(), [("impl-1", 4, None), ("impl-1", 5, None)])
        self.assertEqual(self.read(limit=2)["cursor_after"], 2)
        self.assertEqual(len(self.receipts()), 2)
        self.assertEqual(self.read(limit=2)["cursor_after"], 4)
        self.assertEqual(self.receipts(), [("impl-1", 5, None)])
        self.assertEqual(self.read()["cursor_after"], own)
        self.assertEqual(self.receipts(), [])

    def test_a_reread_changes_nothing(self) -> None:
        self.say("one")
        named = self.say("@impl-1 two")
        first = self.read(seqs=[named])
        again = self.read(seqs=[named])
        self.assertEqual((again["rev"], again["messages"]), (first["rev"], first["messages"]))
        self.assertEqual(self.receipts(), [("impl-1", named, None)])

    def test_verdicts_read_by_number_are_settled(self) -> None:
        self.spawn("sa-rev-1", "child-2", goal=f"[swarm:{self.sid} member:rev-1] Check.")
        self.say("one")
        self.post("[done] built", "sa-impl-1", "child-1")
        self.stop()
        accept = self.post("[done]\nACCEPT @impl-1", "sa-rev-1", "child-2")["seq"]
        self.assertEqual(self.unread_in_status(), 0)
        self.read(seqs=[accept])
        self.assertEqual(self.unread_in_status(), 0)
        reject = self.post("[done]\nREJECT @impl-1 tests", "sa-rev-1", "child-2")["seq"]
        self.assertEqual((self.unread_in_status(), self.member_row()["rule"]), (1, "ended_with_unread"))
        self.read(seqs=[reject])
        self.assertEqual((self.unread_in_status(), self.member_row()["rule"]), (0, "latest_post_done"))
        # The same with an unread post in front of the REJECT.
        self.say("@impl-1 thanks")
        reject = self.post("[done]\nREJECT @impl-1 docs", "sa-rev-1", "child-2")["seq"]
        self.assertEqual(self.member_row()["rule"], "ended_with_unread")
        self.read(seqs=[reject])
        self.assertEqual((self.unread_in_status(), self.member_row()["rule"]), (1, "latest_post_done"))

    def test_a_superseded_run_uses_the_same_rule(self) -> None:
        self.say("one")
        self.read(seqs=[self.say("@impl-1 two")])
        self.spawn("sa-impl-1", "child-1b", goal=f"[swarm:{self.sid} member:impl-1] Again.")
        runs = self.core().list_member_runs(self.sid, member="impl-1")
        self.assertEqual(
            [(r.end_status, r.ended_with_unread) for r in runs], [("unknown", False), (None, False)]
        )


LONG = "@impl-1 " + "\u0001" * 4_000  # six characters each in JSON, so four parts


class TestReadInParts(ReceiptCase):
    def offsets(self, seq: int) -> list[int]:
        """Where each part starts, as `rev-1` gets them, so the record of `impl-1` does not change."""
        self.spawn("sa-rev-1", "child-2", goal=f"[swarm:{self.sid} member:rev-1] Check.")
        starts: list[int] = []
        at: int | None = 0
        while at is not None:
            starts.append(at)
            part = self.ctx.call_as_child(
                "swarm_read",
                {"seqs": [seq], "offset": at},
                session_id="child-2",
                conversation_id=LEAD_CONV,
                task_id="sa-rev-1",
            )
            at = part["partial"]["next_offset"]
        self.assertGreater(len(starts), 2)
        return starts

    def test_a_long_post_above_a_gap_counts_after_its_last_part(self) -> None:
        self.say("one")
        seq = self.say(LONG)
        got = self.read(seqs=[seq])
        text = got["messages"][0]["text"]
        while (at := got["partial"]["next_offset"]) is not None:
            self.assertTrue(got["has_more"], "a part is left")
            self.assertEqual((self.unread(), self.receipts()), (1, [("impl-1", seq, at)]))
            got = self.read(seqs=[seq], offset=at)
            text += got["messages"][0]["text"]
        self.assertEqual(text, LONG)
        self.assertFalse(got["has_more"])
        self.assertEqual((self.unread(), got["cursor_after"]), (0, 0))
        self.assertEqual(self.receipts(), [("impl-1", seq, None)])
        self.assertFalse(self.stop())

    def test_a_jump_to_the_last_part_does_not_count(self) -> None:
        for gap in (True, False):
            with self.subTest(gap=gap):
                if gap:
                    self.say("one")
                seq = self.say(LONG)
                starts = self.offsets(seq)
                before = self.receipts()
                last = self.read(seqs=[seq], offset=starts[-1])
                self.assertIsNone(last["partial"]["next_offset"])
                self.assertEqual((self.receipts(), last["cursor_after"]), (before, last["cursor_before"]))
                self.assertEqual(self.unread(), 1)
                # The middle is missing: only the parts up to the first gap in the text count.
                at = self.read(seqs=[seq], offset=starts[0])["partial"]["next_offset"]
                self.read(seqs=[seq], offset=starts[-1])
                self.assertEqual(self.unread(), 1)
                while at is not None:
                    at = self.read(seqs=[seq], offset=at)["partial"]["next_offset"]
                self.assertEqual(self.unread(), 0)
                self.read()

    def test_a_plain_read_goes_on_with_the_next_part_and_then_the_next_post(self) -> None:
        for body in (LONG, LONG.replace("@impl-1", "nobody")):
            with self.subTest(body=body[:8]):
                seq, tail = self.say(body), self.say("short tail")
                text, reads = "", 0
                while len(text) < len(body):
                    got = self.read()
                    self.assertEqual([m["seq"] for m in got["messages"]], [seq])
                    self.assertEqual(got["partial"]["offset"], len(text))
                    text += got["messages"][0]["text"]
                    self.assertTrue(got["has_more"])
                    self.assertEqual(got["cursor_after"], seq if len(text) == len(body) else seq - 1)
                    reads += 1
                self.assertEqual((text, reads > 2), (body, True))
                self.assertEqual(self.receipts(), [])
                got = self.read()
                self.assertEqual(([m["seq"] for m in got["messages"]], got["has_more"]), ([tail], False))

    def test_a_long_post_already_read_in_parts_does_not_hold_the_cursor_again(self) -> None:
        self.say("one")
        seq = self.say(LONG)
        at: int | None = 0
        while at is not None:
            at = self.read(seqs=[seq], offset=at)["partial"]["next_offset"]
        self.assertEqual(self.read()["cursor_after"], 1)
        self.assertEqual(self.read()["cursor_after"], seq)
        self.assertEqual((self.read()["messages"], self.receipts()), ([], []))

    def test_a_part_that_ends_the_feed_is_reported_as_a_part(self) -> None:
        self.say(LONG)
        got = self.read()
        self.assertEqual((got["has_more"], got["cursor_after"]), (True, 0))
        self.assertEqual(got["partial"]["next_offset"], len(got["messages"][0]["text"]))

    def test_a_restart_in_the_middle_loses_nothing(self) -> None:
        self.say("one")
        seq = self.say(LONG)
        at = self.read(seqs=[seq])["partial"]["next_offset"]
        self.ctx = FakePluginContext(db_path=self.db_path)
        register(self.ctx)
        while at is not None:
            at = self.read(seqs=[seq], offset=at)["partial"]["next_offset"]
        self.assertEqual(self.unread(), 0)


class TestTrueRecord(ReceiptCase):
    """What is stored is what went out, whatever happens around the call."""

    def setUp(self) -> None:
        super().setUp()
        self.say("one")
        self.seq = self.say(LONG)

    def during_the_commit(self, act: Callable[[], object]) -> Any:
        """Run `act` once, after the next read has begun and before its one transaction."""
        in_one_transaction = SwarmBoard.in_one_transaction
        ran: list[bool] = []

        def interleaved(board: SwarmBoard, *args: Any, **kwargs: Any) -> Any:
            if not ran:
                ran.append(True)
                act()
            return in_one_transaction(board, *args, **kwargs)

        return mock.patch.object(SwarmBoard, "in_one_transaction", interleaved)

    def test_two_reads_of_one_member_at_once(self) -> None:
        inner: list[dict[str, Any]] = []
        with self.during_the_commit(lambda: inner.append(self.read(seqs=[self.seq]))):
            outer = self.read(seqs=[self.seq])
        at = outer["partial"]["next_offset"]
        self.assertEqual(inner[0]["partial"], outer["partial"])
        self.assertEqual(self.receipts(), [("impl-1", self.seq, at)])

        # The other call gets further than the one that is recorded last.
        def rest() -> None:
            offset = at
            while offset is not None:
                offset = self.read(seqs=[self.seq], offset=offset)["partial"]["next_offset"]

        with self.during_the_commit(rest):
            self.read(seqs=[self.seq], offset=at)
        self.assertEqual((self.receipts(), self.unread()), ([("impl-1", self.seq, None)], 0))

        with self.during_the_commit(self.read):
            late = self.read(limit=1)
        self.assertGreater(late["cursor_after"], 0)
        self.assertEqual(self.unread(), 0)

    def test_two_members_keep_their_own_record(self) -> None:
        self.spawn("sa-rev-1", "child-2", goal=f"[swarm:{self.sid} member:rev-1] Check.")
        both = self.say("@all stop")

        def other() -> None:
            who = {"session_id": "child-2", "conversation_id": LEAD_CONV, "task_id": "sa-rev-1"}
            self.ctx.call_as_child("swarm_read", {"seqs": [both]}, **who)

        with self.during_the_commit(other):
            self.read(seqs=[self.seq])
        self.assertEqual([row[:2] for row in self.receipts()], [("impl-1", self.seq), ("rev-1", both)])
        self.assertEqual(self.unread(), 2)

    def test_a_failure_before_the_commit_records_nothing_and_returns_nothing(self) -> None:
        write = SwarmDB.write_transaction

        def failing(db: SwarmDB, act: Callable[[sqlite3.Connection], Any], **kwargs: Any) -> Any:
            def then_fail(conn: sqlite3.Connection) -> Any:
                act(conn)
                raise sqlite3.OperationalError("disk I/O error")

            return write(db, then_fail, **kwargs)

        before = self.dump()
        for args in ({}, {"seqs": [self.seq]}):
            with self.subTest(args=args), mock.patch.object(SwarmDB, "write_transaction", failing):
                lost = self.ctx.call_as_child(
                    "swarm_read", args, session_id="child-1", conversation_id=LEAD_CONV, task_id="sa-impl-1"
                )
                self.assertEqual((lost["ok"], "messages" in lost), (False, False))
                self.assertEqual(self.dump(), before)
        part = self.read(seqs=[self.seq])["partial"]
        self.assertEqual(self.receipts(), [("impl-1", self.seq, part["next_offset"])])

    def test_a_replay_of_a_call_records_the_same(self) -> None:
        at = self.read(seqs=[self.seq])["partial"]["next_offset"]
        after_first = self.receipts()
        self.read(seqs=[self.seq])
        self.assertEqual(self.receipts(), after_first)
        while at is not None:
            args = {"seqs": [self.seq], "offset": at}
            got, again = self.read(**args), self.read(**args)
            self.assertEqual(got["messages"], again["messages"])
            at = got["partial"]["next_offset"]
        done = self.dump()
        self.read(seqs=[self.seq])
        self.read(seqs=[self.seq], offset=100)
        self.assertEqual(self.dump(), done)


class TestLeadDecisions(ReceiptCase):
    def test_an_answer_read_by_number_keeps_waiting_for_the_cursor(self) -> None:
        self.say("one")
        self.core().ask_decision(self.sid, fields())
        self.post("@coordinator ready", "sa-impl-1", "child-1")
        seq = self.core().answer_decisions(self.sid, "send-1", [AnswerItem(1, 1, "A")]).answer_seq

        def seen() -> tuple[int, bool, str]:
            status = self.lead("swarm_admin", action="status")
            lead = next(m for m in status["roster"] if m["name"] == "coordinator")
            (result,) = self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD))
            return (
                lead["unread_mentions"],
                status["decisions"][0]["lead_read"],
                (result or {}).get("context", ""),
            )

        def cursor() -> int:
            record = self.core().get_cursor(self.sid, "coordinator")
            assert record is not None
            return record.last_read_seq

        self.assertEqual(seen()[:2], (2, False))
        self.lead("swarm_read", seqs=[3, seq])
        self.assertEqual(cursor(), 0, "neither status nor a read above a gap moves it")
        unread, lead_read, summary = seen()
        self.assertEqual((unread, lead_read), (0, False))
        self.assertIn("1 decision answer(s) from the operator: D1", summary)
        self.assertNotIn("unread @coordinator", summary)
        self.lead("swarm_read")
        self.assertEqual((cursor(), seen()), (seq, (0, True, "")))


if __name__ == "__main__":
    unittest.main()
