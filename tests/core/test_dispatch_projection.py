"""Tests for Member dispatch accounting, mapping enforcement, and projection."""

from __future__ import annotations

import unittest

from swarm_board.core import MEMBER_DISPATCH_ACTION, MemberDispatch
from swarm_board.core.models import (
    COORDINATOR_NAME,
    AuthorizationError,
    CheckinRequest,
    MemberRunRecord,
    MemberSpec,
    RunBinding,
)
from swarm_board.core.projection import DispatchState, detect_stall, read_snapshot
from tests.core.test_projection import _BoardCase

UNMAPPED = "Member 'impl-1' was dispatched to another subagent; report this refusal in your final answer."


class TestDispatchProjection(_BoardCase):
    member_names = ("impl-1", "impl-2", "impl-3")

    def dispatch_map(self, *, include_audit: bool = False) -> dict[str, DispatchState | None]:
        snap = read_snapshot(self.board.db, self.swarm.id, include_audit=include_audit)
        assert snap is not None
        return {name: facts.dispatch for name, facts in snap.facts.items()}

    def rev(self) -> int:
        swarm = self.board.get_swarm(self.swarm.id)
        assert swarm is not None
        return swarm.rev

    def record(self, *items: MemberDispatch) -> int:
        return self.board.record_member_dispatches(self.swarm.id, items)

    def bind(self, member: str, sa_id: str, cs_id: str) -> MemberRunRecord:
        return self.board.bind_member_run(self.swarm.id, member, RunBinding(sa_id, cs_id))

    def checkin(self, member: str, sa_id: str, cs_id: str | None = None) -> None:
        req = CheckinRequest(conversation_id="conv-1", subagent_id=sa_id, child_session_id=cs_id)
        self.board.checkin_member(self.swarm.id, member, req)

    def checkin_err(self, member: str, sa_id: str, cs_id: str | None = None) -> str:
        with self.assertRaises(AuthorizationError) as ctx:
            self.checkin(member, sa_id, cs_id)
        return str(ctx.exception)

    def run_dels(self, member: str) -> list[str | None]:
        return [r.delegation_id for r in self.board.list_member_runs(self.swarm.id, member=member)]

    def row_fields(self, name: str) -> tuple[str, str, str | None, int | None, str | None]:
        row = self.overview()[name]
        return (row.status, row.rule, row.reason, row.evidence_seq, row.next_actor)

    def stall_fields(self) -> tuple[bool, str | None, int | None, str | None, bool]:
        snap = read_snapshot(self.board.db, self.swarm.id)
        assert snap is not None
        s = detect_stall(snap, now=int(self.clock()))
        return (s.stalled, s.reason, s.evidence_seq, s.next_actor, s.needs_you)

    def test_dispatch_states_and_overview_rules(self) -> None:
        queued = ("queued", "awaiting_start")
        init = {COORDINATOR_NAME: None, "impl-1": "reserved", "impl-2": "reserved", "impl-3": "reserved"}
        self.assertEqual((self.dispatch_map(), self.status_of("impl-1")), (init, queued))
        self.record(MemberDispatch("impl-1", "sa-1", "del-1"), MemberDispatch("impl-2", None))
        want = {COORDINATOR_NAME: None, "impl-1": "sent", "impl-2": "missing", "impl-3": "reserved"}
        self.assertEqual((self.dispatch_map(), self.dispatch_map(include_audit=True)), (want, want))
        self.assertEqual((self.status_of("impl-1"), self.status_of("impl-3")), (queued, queued))
        missing_row = ("needs_attention", "not_dispatched", "not_dispatched", None, COORDINATOR_NAME)
        self.assertEqual(self.row_fields("impl-2"), missing_row)
        self.board.kill_member(self.swarm.id, "impl-2")
        self.assertEqual(self.row_fields("impl-2"), ("done", "member_killed", None, None, None))
        self.assertEqual(self.dispatch_map()["impl-2"], "missing")
        self.bind("impl-1", "sa-1", "cs-1")
        self.board.record_lead_child(
            parent_session_id="lead-1",
            subagent_id="sa-3",
            child_session_id="cs-3",
            marker=(self.swarm.id, "impl-3"),
        )
        self.checkin("impl-3", "sa-3", "cs-3")
        self.assertEqual((self.dispatch_map()["impl-1"], self.dispatch_map()["impl-3"]), ("bound", "bound"))
        self.board.finish_member_run("cs-1")
        self.board.kill_member(self.swarm.id, "impl-3")
        self.assertEqual((self.dispatch_map()["impl-1"], self.dispatch_map()["impl-3"]), ("bound", "bound"))

    def test_not_dispatched_stall_for_missing_and_reserved(self) -> None:
        self.board.kill_member(self.swarm.id, "impl-1")
        self.record(MemberDispatch("impl-2", None))
        self.clock.advance(10 * 60)
        want = (True, "not_dispatched", None, COORDINATOR_NAME, True)
        self.assertEqual(self.stall_fields(), want)
        self.board.kill_member(self.swarm.id, "impl-3")
        self.assertEqual(self.stall_fields(), want)

    def test_not_dispatched_stall_yields_to_higher_tiers(self) -> None:
        self.record(MemberDispatch("impl-2", None))
        self.start("impl-1")
        self.post("impl-1", "@impl-3 ready?")
        self.finish("impl-1")
        self.clock.advance(10 * 60)
        self.assertEqual(self.stall_fields(), (True, "unanswered_question", 1, "impl-3", False))
        self.board.kill_member(self.swarm.id, "impl-1")
        self.start("impl-3")
        self.clock.advance(3 * 10 * 60)
        self.assertEqual(self.stall_fields(), (True, "run_unconfirmed", None, COORDINATOR_NAME, False))

    def test_record_member_dispatches_rules_and_audit(self) -> None:
        md = MemberDispatch
        rev0 = self.rev()
        self.assertEqual((self.record(), self.rev()), (0, rev0))
        self.board.kill_member(self.swarm.id, "impl-3")
        rev1 = self.rev()
        skipped = (md(COORDINATOR_NAME, "sa-c"), md("ghost", "sa-g"), md("impl-3", "sa-3"))
        self.assertEqual((self.record(*skipped), self.rev()), (0, rev1))
        batch = (md("impl-1", "sa-1a"), md("impl-1", "sa-1b"), md("impl-2", " sa-2 ", " del-2 "))
        self.assertEqual(self.record(*batch), 1)
        self.assertEqual((self.dispatch_map()["impl-1"], self.dispatch_map()["impl-2"]), ("reserved", "sent"))
        audit = self.board.list_audit_events(swarm_id=self.swarm.id, order="asc")
        events = [e for e in audit if e.action == MEMBER_DISPATCH_ACTION]
        self.assertEqual(len(events), 1)
        detail = {"member": "impl-2", "subagent_id": "sa-2", "delegation_id": "del-2"}
        self.assertEqual((events[0].actor, events[0].detail), (COORDINATOR_NAME, detail))
        rev2 = self.rev()
        self.assertEqual((self.record(md("impl-2", "sa-2", "del-2")), self.rev()), (0, rev2))
        self.assertEqual(self.record(md("impl-2", "  ", "")), 1)
        self.assertEqual(self.dispatch_map()["impl-2"], "missing")
        self.assertEqual(self.record(md("impl-2", "sa-2b", "del-2b")), 1)
        self.assertEqual(self.dispatch_map()["impl-2"], "sent")
        self.bind("impl-1", "sa-1", "cs-1")
        rev3 = self.rev()
        ignored = (md("impl-1", "sa-other"), md("impl-1", None))
        self.assertEqual((self.record(*ignored), self.rev()), (0, rev3))
        self.assertEqual((self.record(md("impl-1", "sa-1", "del-1")), self.rev()), (1, rev3 + 1))

    def test_bind_member_run_mapping_and_first_run_delegation_id(self) -> None:
        self.record(MemberDispatch("impl-1", "sa-1", "del-1"), MemberDispatch("impl-2", None))
        with self.assertRaisesRegex(AuthorizationError, "was dispatched to another subagent"):
            self.bind("impl-1", "sa-wrong", "cs-wrong")
        self.assertEqual(self.dispatch_map()["impl-1"], "sent")
        run1 = self.bind("impl-1", "sa-1", "cs-1")
        self.assertEqual((run1.delegation_id, self.dispatch_map()["impl-1"]), ("del-1", "bound"))
        starts = [e for e in self.board.list_audit_events(swarm_id=self.swarm.id) if e.action == "run_start"]
        self.assertEqual(starts[0].detail["delegation_id"], "del-1")
        self.board.finish_member_run("cs-1")
        self.assertIsNone(self.bind("impl-1", "sa-1", "cs-1b").delegation_id)
        run_missing = self.bind("impl-2", "sa-2", "cs-2")
        run_reserved = self.bind("impl-3", "sa-3", "cs-3")
        self.assertEqual((run_missing.delegation_id, run_reserved.delegation_id), (None, None))
        self.assertEqual((self.dispatch_map()["impl-2"], self.dispatch_map()["impl-3"]), ("bound", "bound"))

    def test_checkin_member_mapping_refusals_and_first_run_delegation_id(self) -> None:
        md = MemberDispatch
        self.board.enlist_members(self.swarm.id, (MemberSpec(name="impl-4", role="worker"),))
        self.record(md("impl-1", "sa-1", "del-1"), md("impl-2", "sa-2", "del-2"), md("impl-3", None))
        for sa in ("sa-1", "sa-2", "sa-free"):
            self.board.record_lead_child(parent_session_id="lead-1", subagent_id=sa)
        for sa, slot in (("sa-3", "impl-3"), ("sa-4", "impl-4")):
            self.board.record_lead_child(
                parent_session_id="lead-1", subagent_id=sa, marker=(self.swarm.id, slot)
            )
        self.assertEqual(
            self.checkin_err("impl-1", "sa-2", "cs-2"),
            f"Member 'impl-1' was dispatched to another subagent; check in to your assigned slot with "
            f'swarm_read(action="checkin", swarm_id="{self.swarm.id}", member="impl-2").',
        )
        self.assertEqual(self.checkin_err("impl-1", "sa-free", "cs-free"), UNMAPPED)
        self.board.kill_member(self.swarm.id, "impl-2")
        self.assertEqual(self.checkin_err("impl-1", "sa-2", "cs-2"), UNMAPPED)
        self.checkin("impl-1", "sa-1", "cs-1")
        self.assertEqual((self.dispatch_map()["impl-1"], self.run_dels("impl-1")), ("bound", ["del-1"]))
        self.board.finish_member_run("cs-1")
        self.checkin("impl-1", "sa-1", "cs-1b")
        self.assertEqual(self.run_dels("impl-1"), ["del-1", None])
        self.checkin("impl-3", "sa-3", "cs-3")
        self.assertEqual((self.dispatch_map()["impl-3"], self.run_dels("impl-3")), ("bound", [None]))
        self.assertIn(
            "was not started directly by this Swarm's Lead", self.checkin_err("impl-4", "sa-stranger")
        )
        self.checkin("impl-4", "sa-4", "cs-4")
        self.assertEqual(self.dispatch_map()["impl-4"], "bound")


if __name__ == "__main__":
    unittest.main()
