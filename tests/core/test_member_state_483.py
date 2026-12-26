"""Member state and verdict history on the public projection and detail surfaces."""

import sqlite3
import unittest
from typing import Any, cast

from swarm_board.core import MemberDispatch, verdicts
from swarm_board.core.models import COORDINATOR_NAME as LEAD
from swarm_board.core.models import MemberSpec, ReadQuery, SwarmSpec
from swarm_board.core.projection import load_snapshot
from tests.api.test_http_api import _ApiCase
from tests.core.test_projection import _WriteBeforeRosterRead


class AcceptTests(unittest.TestCase):
    def test_whole_lines_outside_fences(self) -> None:
        text = (
            "~~~python\nACCEPT @x\n~~~\r\n```\nACCEPT @x\n```\n"
            "ACCEPT @x extra\naccept @x\n> ACCEPT @x\nACCEPT @unknown\n"
            " ACCEPT @p (checked).  \rACCEPT @q.\nACCEPT @p"
        )
        self.assertEqual(verdicts.parse_accepts(text, roster=("x", "p", "q")), ("p", "q"))


class MemberStateTests(_ApiCase):
    def setUp(self) -> None:
        super().setUp()
        self.sid = (
            self.board()
            .create_swarm(
                SwarmSpec(
                    "Review",
                    "lead",
                    "conv",
                    members=(
                        MemberSpec("p", brief="Work with @v"),
                        MemberSpec("q"),
                        MemberSpec("v", "verifier"),
                        MemberSpec("z", "verifier"),
                        MemberSpec("s", "scout"),
                    ),
                )
            )
            .id
        )

    def row(self, name: str = "p") -> dict[str, Any]:
        rows = self.get_ok(f"/swarms/{self.sid}", tail="0")["overview"]["members"]
        return next(row for row in rows if row["name"] == name)

    def check(self, rule: str, state: str, name: str = "p", reason: str | None = None) -> None:
        row = self.row(name)
        self.assertEqual(row["rule"], rule)
        self.assertEqual((row.get("state"), row["state_reason"]), (state, reason))

    def test_lead(self) -> None:
        self.check("run_active", "lead", LEAD)
        self.board().close_swarm(self.sid)
        self.check("swarm_closed", "lead", LEAD)

    def test_killed(self) -> None:
        self.board().kill_member(self.sid, "p")
        self.check("member_killed", "retired")

    def test_final_roles(self) -> None:
        for name in ("s", "v"):
            self.start(self.sid, name)
            self.post(self.sid, name, "[done]")
            self.check("latest_post_done", "done", name)
            self.assertEqual(self.row(name)["waiting_on"], [])

    def test_checkpoint(self) -> None:
        self.start(self.sid, "p")
        self.post(self.sid, "p", "[checkpoint] @p @v @s")
        self.board().finish_member_run("cs-p")
        self.check("checkpoint_awaiting_review", "waiting")
        self.assertEqual(self.row()["waiting_on"], ["v", "s"])
        for name in ("s", "v"):
            self.board().kill_member(self.sid, name)
        self.assertEqual(self.row()["waiting_on"], [LEAD])

    def test_unconfirmed(self) -> None:
        self.start(self.sid, "p")
        self.clock.advance(1801)
        self.check("run_unconfirmed", "must_act", reason="silent_run")

    def test_question(self) -> None:
        self.start(self.sid, "p")
        self.post(self.sid, "p", "@s ready?")
        self.clock.advance(601)
        self.check("run_active", "working")
        self.board().finish_member_run("cs-p")
        self.check("unanswered_question", "waiting")
        self.assertEqual(self.row()["waiting_on"], ["s"])

    def test_unread_on_stop(self) -> None:
        self.start(self.sid, "p")
        self.post(self.sid, LEAD, "@p review")
        self.board().finish_member_run("cs-p")
        self.check("ended_with_unread", "must_act")

    def test_stop_then_handoff(self) -> None:
        self.start(self.sid, "p")
        self.board().finish_member_run("cs-p")
        self.check("run_ended", "must_act", reason="stopped_without_done")
        self.post(self.sid, LEAD, "@p review")
        self.check("stopped_with_unread_mentions", "must_act")

    def test_dispatch(self) -> None:
        self.check("awaiting_start", "queued")
        self.board().record_member_dispatches(self.sid, (MemberDispatch("p"),))
        self.check("not_dispatched", "must_act")

    def test_all_linked_verifiers(self) -> None:
        self.start(self.sid, "p")
        self.post(self.sid, "z", "checking @p")
        self.post(self.sid, "p", "[done] ready")
        self.board().finish_member_run("cs-p")
        self.check("latest_post_done", "awaiting_verdict")
        self.assertEqual(self.row()["waiting_on"], ["v", "z"])
        self.assertIsNone(self.row()["next_actor"])
        self.post(self.sid, "z", "[done]\nACCEPT @p")
        self.check("latest_post_done", "awaiting_verdict")
        self.assertEqual(self.row()["waiting_on"], ["v"])
        self.post(self.sid, "v", "[done]\nACCEPT @p")
        self.check("latest_post_done", "accepted")
        self.assertEqual(
            self.row()["verdict"], {"kind": "accepted", "seq": 5, "by": ["v", "z"], "pending": []}
        )
        self.assertEqual(self.row()["waiting_on"], [])

    def test_lead_and_no_link_from_general_post(self) -> None:
        self.post(self.sid, LEAD, "@v @q begin")
        self.post(self.sid, "q", "[done]")
        self.post(self.sid, "s", "[done]\nACCEPT @q")
        self.check("latest_post_done", "awaiting_verdict", "q")
        self.assertEqual(self.row("q")["waiting_on"], [LEAD])
        self.post(self.sid, LEAD, "ACCEPT @q")
        self.check("latest_post_done", "accepted", "q")
        self.post(self.sid, LEAD, "REJECT @q key")
        self.check("latest_post_done", "must_act", "q", "rejected")
        self.assertEqual(self.board().reject_rounds(self.sid), ())

    def test_read_and_unread_reject_win_until_redelivery(self) -> None:
        self.start(self.sid, "p")
        self.post(self.sid, "p", "[done]")
        self.board().finish_member_run("cs-p")
        self.post(self.sid, "v", "[done]\nREJECT @p check")
        self.post(self.sid, "z", "[done]\nACCEPT @p")
        self.check("ended_with_unread", "must_act", reason="rejected")
        self.assertEqual(self.row()["verdict"]["seq"], 3)
        self.board().read_messages(self.sid, reader="p", query=ReadQuery(limit=100))
        self.check("latest_post_done", "must_act", reason="rejected")
        self.post(self.sid, "p", "[done] revision")
        self.check("latest_post_done", "awaiting_verdict")
        self.assertEqual(self.row()["waiting_on"], ["v", "z"])
        self.board().kill_member(self.sid, "v")
        self.assertEqual(self.row()["waiting_on"], ["z"])

    def test_replay_across_rounds_outside_tail(self) -> None:
        self.post(self.sid, "p", "[done]")
        self.post(self.sid, "v", "REJECT @p ignored")
        self.post(self.sid, "v", "[done]\nREJECT @p x,y")
        self.post(self.sid, "p", "[done] revision")
        self.post(self.sid, LEAD, "ACCEPT @p")
        for query in ({"tail": "0"}, {"since": "5"}):
            detail = self.get_ok(f"/swarms/{self.sid}", **query)
            self.assertEqual(
                detail.get("verdicts"),
                [
                    {"seq": 4, "by": "v", "producer": "p", "kind": "rejected", "delivery": 2},
                    {"seq": 6, "by": LEAD, "producer": "p", "kind": "accepted", "delivery": 5},
                ],
            )
        self.check("latest_post_done", "awaiting_verdict")

    def test_verdict_snapshot_excludes_concurrent_post_and_other_swarm(self) -> None:
        other = self.seed_swarm("other", ("q",))
        self.post(other, LEAD, "REJECT @q check")
        self.post(self.sid, "q", "[done]")
        self.post(self.sid, LEAD, "ACCEPT @q")

        def reject() -> None:
            self.post(self.sid, LEAD, "REJECT @q check")

        conn = sqlite3.connect(self.db_path, isolation_level=None)
        conn.row_factory = sqlite3.Row
        try:
            proxy = _WriteBeforeRosterRead(conn, reject)
            snap = load_snapshot(cast(sqlite3.Connection, proxy), self.sid, include_verdicts=True)
            self.assertFalse(conn.in_transaction)
        finally:
            conn.close()
        assert snap is not None and snap.facts["q"].verdict is not None
        self.assertEqual(snap.facts["q"].verdict.kind, "accepted")
        self.assertEqual([(e.seq, e.kind) for e in snap.verdicts], [(3, "accepted")])
        self.assertEqual(self.row("q")["verdict"]["kind"], "rejected")
