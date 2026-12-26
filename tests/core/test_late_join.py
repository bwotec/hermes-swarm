"""A Member that joins late starts at its own Wave, and one rule says what is unread for it."""

from __future__ import annotations

import json
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path

from swarm_board.core.board import SwarmBoard
from swarm_board.core.models import (
    ConflictError,
    MemberSpec,
    MessageDraft,
    RunBinding,
    SwarmSpec,
)
from swarm_board.core.projection import derive_overview, detect_stall, read_snapshot

T0 = 1_700_000_000


class LateJoinCase(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="swarm-board-late-join-", dir="/var/tmp")
        self.addCleanup(self._tmp.cleanup)
        self.now = T0
        self.path = Path(self._tmp.name) / "swarm.db"
        self.board = SwarmBoard(self.path, clock=lambda: float(self.now))
        self.sid = self.board.create_swarm(
            SwarmSpec("Late", "l1", "c1", members=(MemberSpec("impl-1", brief="Parser."),))
        ).id

    def say(self, text: str, author: str = "coordinator") -> int:
        self.now += 1
        return self.board.post_message(self.sid, MessageDraft(author=author, text=text)).message.seq

    def enlist(self, *names: str, **briefs: str) -> None:
        self.now += 1
        specs = tuple(MemberSpec(name, brief=briefs.get(name.replace("-", "_"))) for name in names)
        self.board.enlist_members(self.sid, specs)

    def first_read(self, name: str) -> list[int]:
        return [m.seq for m in self.board.read_messages(self.sid, reader=name).messages]

    def cursor(self, name: str) -> int:
        record = self.board.get_cursor(self.sid, name)
        assert record is not None
        return record.last_read_seq

    def as_an_older_version_stored(self, *names: str) -> None:
        """The rows that `enlist` wrote before it kept a start."""
        with closing(sqlite3.connect(self.path)) as conn, conn:
            for name in names:
                conn.execute("UPDATE cursors SET last_read_seq = 0 WHERE member = ?", (name,))
            conn.execute(
                "UPDATE audit_events SET detail_redacted_json = json_remove(detail_redacted_json, "
                "'$.after_seq') WHERE action = 'enlist'"
            )


class TestTheStart(LateJoinCase):
    def test_the_first_read_returns_the_wave_with_the_briefs_of_the_colleagues(self) -> None:
        for n in range(3):
            self.say(f"old {n}")
        self.enlist("rev-1", "rev-2", "rev-3", rev_1="Check a.", rev_3="Check c.")
        after = self.say("after the Wave")
        for name in ("rev-1", "rev-2", "rev-3"):
            with self.subTest(name=name):
                self.assertEqual(self.first_read(name), [5, 6, after])
                self.assertEqual(self.cursor(name), after)

    def test_a_member_that_is_dispatched_much_later_still_starts_at_its_wave(self) -> None:
        self.say("old")
        self.enlist("rev-1", rev_1="Check a.")
        self.enlist("rev-2", rev_2="Check b.")
        for n in range(3):
            self.say(f"later {n}")
        self.board.bind_member_run(self.sid, "rev-1", RunBinding("sa-rev-1", "child-rev-1"))
        self.assertEqual(self.first_read("rev-1"), [3, 4, 5, 6, 7])

    def test_members_of_the_first_wave_read_from_the_first_post(self) -> None:
        self.assertEqual(self.first_read("impl-1"), [1])
        sid = self.board.create_swarm(SwarmSpec("Contract first", "l2", "c2")).id
        self.board.post_message(sid, MessageDraft(author="coordinator", text="@all the contract"))
        self.now += 1
        self.board.enlist_members(sid, (MemberSpec("impl-1", brief="Parser."),))
        self.assertEqual(self.board.count_unread_mentions(sid, "impl-1"), 1)
        got = self.board.read_messages(sid, reader="impl-1").messages
        self.assertEqual([m.seq for m in got], [1, 2])

    def test_a_refused_enlist_keeps_no_start(self) -> None:
        self.say("old")
        with self.assertRaises(ConflictError):
            self.board.enlist_members(self.sid, (MemberSpec("rev-1", brief="Check."), MemberSpec("impl-1")))
        self.assertIsNone(self.board.get_cursor(self.sid, "rev-1"))

    def test_a_wave_too_large_for_its_history_row_keeps_its_start(self) -> None:
        self.say("old")
        self.now += 1
        wave = tuple(MemberSpec(f"a-member-with-a-name-{n:03}") for n in range(200))
        self.board.enlist_members(self.sid, wave, max_live_members=500)
        self.assertEqual(self.board.member_starts(self.sid), {spec.name: 2 for spec in wave})
        self.assertEqual(self.board.member_starts(self.sid, wave[7].name), {wave[7].name: 2})

    def test_the_start_is_kept_apart_from_what_was_read(self) -> None:
        self.say("old")
        self.enlist("rev-1", "rev-2", rev_1="Check a.")
        self.say("later")
        self.first_read("rev-1")
        self.assertEqual(self.board.member_starts(self.sid), {"rev-1": 2, "rev-2": 2})
        self.as_an_older_version_stored()
        self.assertEqual(self.board.member_starts(self.sid), {})


class TestUnread(LateJoinCase):
    def unread(self, name: str) -> int:
        """The count of `name`, which the Board and the projection must agree on."""
        snapshot = read_snapshot(self.board.db, self.sid)
        assert snapshot is not None
        row = next(r for r in derive_overview(snapshot, now=self.now) if r.name == name)
        counts = {
            self.board.count_unread_mentions(self.sid, name),
            len(self.board.unread_posts(self.sid, name)),
            row.unread_mentions,
        }
        self.assertEqual(len(counts), 1, counts)
        return counts.pop()

    def test_a_broadcast_from_before_the_start_is_not_unread(self) -> None:
        self.say("@all read the contract")
        self.enlist("rev-1", rev_1="Check a.")
        for stored in ("now", "by an older version"):
            with self.subTest(stored=stored):
                self.assertEqual(self.unread("rev-1"), 0)
                self.assertEqual(self.unread("impl-1"), 1)
            self.as_an_older_version_stored("rev-1")
        self.assertEqual(self.first_read("rev-1"), [1, 2, 3], "an existing Member reads as before")

    def test_the_cases_that_the_mentions_map_shares(self) -> None:
        cases = json.loads((Path(__file__).parents[1] / "fixtures" / "broadcast_reach.json").read_text())
        for number, case in enumerate(cases):
            with self.subTest(case=case["case"]):
                name = f"late-{number}"
                self.now = T0 + 1_000 * number + case["joined"]
                self.board.enlist_members(self.sid, (MemberSpec(name),))
                self.as_an_older_version_stored(name)
                before = self.unread(name)
                if case["retired"]:
                    self.now = T0 + 1_000 * number + case["retired"]
                    self.board.kill_member(self.sid, name)
                self.now = T0 + 1_000 * number + case["at"]
                self.board.post_message(self.sid, MessageDraft(author="coordinator", text="@all"))
                self.assertEqual(self.unread(name) - before, int(case["reached"]))

    def test_a_broadcast_of_the_same_second_before_the_enlist(self) -> None:
        self.say("@all read the contract")
        self.board.enlist_members(self.sid, (MemberSpec("rev-1", brief="Check a."),))
        self.assertEqual(self.unread("rev-1"), 0, "the stored start needs no clock")
        self.as_an_older_version_stored("rev-1")
        self.assertEqual(self.unread("rev-1"), 1, "without a start the order is not known, so it counts")

    def test_a_broadcast_in_a_brief_of_the_own_wave_is_unread(self) -> None:
        self.say("old")
        self.enlist("rev-1", "rev-2", rev_1="Check a. @all share the rubric.", rev_2="Check b.")
        self.assertEqual((self.unread("rev-1"), self.unread("rev-2")), (0, 1))
        self.as_an_older_version_stored("rev-1", "rev-2")
        self.assertEqual((self.unread("rev-1"), self.unread("rev-2")), (0, 1))

    def test_a_broadcast_from_after_the_retirement_is_not_unread(self) -> None:
        self.say("@all while it works")
        self.now += 1
        self.board.kill_member(self.sid, "impl-1")
        self.board.post_message(self.sid, MessageDraft(author="coordinator", text="@all in the same second"))
        self.say("@all later")
        self.assertEqual(self.unread("impl-1"), 1)

    def test_a_call_by_name_keeps_its_rule(self) -> None:
        self.say("old")
        self.enlist("rev-1", rev_1="Check a.")
        named = self.say("@rev-1 and @impl-1 look")
        everyone = self.say("@all look", author="rev-1")
        self.assertEqual((self.unread("rev-1"), self.unread("impl-1")), (1, 2))
        self.now += 1
        self.board.kill_member(self.sid, "impl-1")
        got = self.board.unread_posts(self.sid, "impl-1")
        self.assertEqual(
            [(p.seq, p.author, p.kind, p.broadcast, p.offset) for p in got],
            [(named, "coordinator", "post", False, 0), (everyone, "rev-1", "post", True, 0)],
        )

    def test_the_end_of_a_run_and_the_stall_do_not_name_an_old_broadcast(self) -> None:
        self.say("@all read the contract")
        self.enlist("rev-1", rev_1="Check a.")
        self.as_an_older_version_stored("rev-1")
        for stored in ("completed", "superseded"):
            self.now += 1
            binding = RunBinding("sa-rev-1", f"child-{stored}")
            self.board.bind_member_run(self.sid, "rev-1", binding, supersede_open=True)
        self.now += 1
        self.board.finish_member_run("child-superseded", end_status="completed")
        runs = self.board.list_member_runs(self.sid, member="rev-1")
        self.assertEqual([run.ended_with_unread for run in runs], [False, False])
        snapshot = read_snapshot(self.board.db, self.sid)
        assert snapshot is not None
        now = self.now + 3_600
        row = next(r for r in derive_overview(snapshot, now=now) if r.name == "rev-1")
        self.assertEqual((row.rule, detect_stall(snapshot, now=now).reason), ("run_ended", "unknown"))


if __name__ == "__main__":
    unittest.main()
