"""Core tests for public brief posts created atomically on start/enlist."""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from swarm_board.core.board import SwarmBoard
from swarm_board.core.models import ConflictError, MemberSpec, SwarmSpec


class TestBriefPosts(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="swarm-board-agyT9-", dir="/var/tmp")
        self.board = SwarmBoard(Path(self._tmp.name) / "swarm.db", clock=lambda: 1_700_000_000.0)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_start_posts_one_brief_per_member(self) -> None:
        b1, b2 = "Own parser.py; hand off to @impl-2 (@impl-1).", "Verify parser tests."
        members = (
            MemberSpec("impl-1", "worker", brief=b1),
            MemberSpec("impl-2", "verifier", brief=b2),
            MemberSpec("scout-1", "scout"),
        )
        swarm = self.board.create_swarm(SwarmSpec("Briefs", "l1", "c1", members=members))
        msgs = self.board.read_messages(swarm.id).messages
        got = [(m.seq, m.kind, m.author, m.text, m.mentions) for m in msgs]
        want = [
            (1, "brief", "coordinator", b1, ("impl-1", "impl-2")),
            (2, "brief", "coordinator", b2, ("impl-2",)),
        ]
        self.assertEqual(got, want)
        for name, seq in (("impl-1", 1), ("impl-2", 2), ("scout-1", None)):
            rec = self.board.get_member(swarm.id, name)
            self.assertEqual(None if rec is None else (rec.name, rec.brief_seq), (name, seq))
        self.assertEqual((swarm.head_seq, swarm.rev), (2, 1))
        cursors = {c.member: c.last_read_seq for c in self.board.list_cursors(swarm.id)}
        self.assertEqual(cursors, {"coordinator": 0, "impl-1": 0, "impl-2": 0, "scout-1": 0})
        audit = json.dumps([e.detail for e in self.board.list_audit_events(swarm_id=swarm.id)])
        self.assertNotIn(b1, audit)
        self.assertNotIn(b2, audit)

    def test_failed_enlist_changes_nothing(self) -> None:
        swarm = self.board.create_swarm(SwarmSpec("Atomic", "l1", "c1", members=(MemberSpec("impl-1"),)))
        before = (self.board.list_members(swarm.id), self.board.read_messages(swarm.id).messages)
        with self.assertRaises(ConflictError):
            self.board.enlist_members(swarm.id, (MemberSpec("impl-2", brief="Ship."), MemberSpec("impl-1")))
        after = self.board.get_swarm(swarm.id)
        assert after is not None
        self.assertEqual((after.head_seq, after.rev), (swarm.head_seq, swarm.rev))
        now = (self.board.list_members(swarm.id), self.board.read_messages(swarm.id).messages)
        self.assertEqual(now, before)
