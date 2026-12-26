"""Tests for Run state transitions across subagent lifecycle hooks and bind_member_run."""

from __future__ import annotations

import sqlite3
import unittest
from contextlib import closing
from typing import Any

from swarm_board.core import ConflictError, MemberDispatch, MemberRunRecord, RunBinding
from tests.hermes.fake_ctx import post_tool_call_payload, subagent_stop_payload
from tests.hermes.test_hooks import LEAD, LEAD_CONV, HookTestCase, _background


class TestRunStateHooks(HookTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.sid = self.start_swarm()

    def tick(self, seconds: int = 20) -> int:
        self.ctx.clock.advance(seconds)
        return int(self.ctx.clock())

    def marker(self, member: str) -> str:
        return f"[swarm:{self.sid} member:{member}] Do the slice."

    def spawn_pair(self) -> None:
        self.spawn("sa-0-impl", "child-impl", goal=self.marker("impl-1"))
        self.spawn("sa-1-rev", "child-rev", goal=self.marker("rev-1"))

    def stop(self, session: str, child_status: str = "completed") -> None:
        p = subagent_stop_payload(parent_session_id=LEAD, child_session_id=session, child_status=child_status)
        self.ctx.fire("subagent_stop", **p)

    def assert_stop_noop(self, *calls: tuple[str, str]) -> None:
        before = self.dump()
        for sess, status in calls:
            self.stop(sess, status)
        self.assertEqual(self.dump(), before)

    def delegated(self, result: str, *, cont: str | None = None) -> None:
        args: dict[str, Any] = {"action": "continue", "subagent_id": cont} if cont else {"tasks": [{}]}
        p = post_tool_call_payload(
            session_id=LEAD, conversation_id=LEAD_CONV, tool_name="delegate_task", args=args, result=result
        )
        self.ctx.fire("post_tool_call", **p)

    def runs(self, member: str = "impl-1") -> tuple[MemberRunRecord, ...]:
        return self.core().list_member_runs(self.sid, member=member)

    def run_deleg(self, member: str) -> list[tuple[str | None, int | None, str | None]]:
        return [(r.delegation_id, r.ended_at, r.end_status) for r in self.runs(member)]

    def member_state(self, name: str = "impl-1") -> tuple[str, str | None]:
        rec = self.core().get_member(self.sid, name)
        assert rec is not None
        return (rec.run_state, rec.child_session_id)

    def _assert_missed_stop_continue(self, *, use_marker: bool) -> None:
        goal, t0 = (self.marker("impl-1") if use_marker else "Markerless brief."), self.tick(0)
        self.spawn("sa-0-impl", "child-impl", goal=goal)
        if not use_marker:
            self.core().record_member_dispatches(self.sid, (MemberDispatch("impl-1", "sa-0-impl"),))
            self.assertTrue(self.checkin("impl-1", "sa-0-impl", "child-impl", swarm_id=self.sid)["ok"])
        t1 = self.tick()
        self.stop("child-impl")
        t2 = self.tick()
        self.spawn("sa-0-impl", "child-impl", goal=goal)
        t3 = self.tick(35)  # missed stop with 0 unread
        self.spawn("sa-0-impl", "child-impl", goal=goal)
        self.assertEqual(self.core().read_messages(self.sid).messages, ())
        post = self.ctx.call_as_lead(
            "swarm_post", {"text": "@impl-1 edge case"}, session_id=LEAD, conversation_id=LEAD_CONV
        )
        self.assertTrue(post["ok"], post)
        t4 = self.tick(35)  # missed stop with >0 unread
        self.spawn("sa-0-impl", "child-impl", goal=goal)

        runs = self.runs()
        got = tuple((r.started_at, r.ended_at, r.end_status, r.ended_with_unread) for r in runs)
        exp = ((t0, t1, "completed", False), (t2, t3, "unknown", False))
        self.assertEqual(got, (*exp, (t3, t4, "unknown", True), (t4, None, None, False)))
        self.assertEqual({(r.child_session_id, r.summary_redacted) for r in runs}, {("child-impl", None)})
        self.assertEqual(self.member_state(), ("running", "child-impl"))
        all_evs = self.core().list_audit_events(swarm_id=self.sid, limit=200, order="asc")
        evs = [e for e in all_evs if e.actor == "impl-1" and e.action in ("run_start", "run_stop")]
        self.assertEqual([e.action for e in evs[-4:]], ["run_stop", "run_start", "run_stop", "run_start"])
        exp_stops = [
            (t, {"run_id": r.id, "end_status": "unknown", "ended_with_unread": u, "superseded": True})
            for t, r, u in ((t3, runs[1], False), (t4, runs[2], True))
        ]
        self.assertEqual([(e.at, e.detail) for e in evs[-4::2]], exp_stops)
        starts = [(e.at, e.detail["run_id"]) for e in evs[-3::2]]
        self.assertEqual(starts, [(t3, runs[2].id), (t4, runs[3].id)])
        self.assertFalse(any("[done]" in m.text for m in self.core().read_messages(self.sid).messages))

    def test_continue_after_missed_stop_marker_member(self) -> None:
        self._assert_missed_stop_continue(use_marker=True)

    def test_continue_after_missed_stop_checkin_member(self) -> None:
        self._assert_missed_stop_continue(use_marker=False)

    def test_rotated_child_session_id_supersedes_and_old_stop_is_noop(self) -> None:
        goal, t0 = self.marker("impl-1"), self.tick(0)
        self.spawn("sa-0-impl", "sess-1", goal=goal)
        t1 = self.tick(40)
        self.spawn("sa-0-impl", "sess-2", goal=goal)
        got = [(r.child_session_id, r.started_at, r.ended_at, r.end_status) for r in self.runs()]
        self.assertEqual(got, [("sess-1", t0, t1, "unknown"), ("sess-2", t1, None, None)])
        self.assertEqual(self.member_state(), ("running", "sess-2"))
        self.assertTrue(self.post("[checkpoint] resumed", "sa-0-impl", "sess-2")["ok"])
        self.tick(5)
        self.assert_stop_noop(("sess-1", "completed"))
        t2 = self.tick(5)
        self.stop("sess-2")
        ended = [(r.ended_at, r.end_status) for r in self.runs()]
        self.assertEqual((ended, self.member_state()[0]), ([(t1, "unknown"), (t2, "completed")], "stopped"))

    def test_duplicate_stop_and_stop_with_no_open_run_are_noops(self) -> None:
        self.assert_stop_noop(("never-started-session", "completed"), ("", "failed"))
        self.spawn("sa-0-impl", "child-impl", goal=self.marker("impl-1"))
        self.tick(10)
        self.stop("child-impl")
        self.tick(10)
        self.assert_stop_noop(("child-impl", "completed"), ("child-impl", "failed"))

    def test_late_stop_after_continue_same_session_ends_only_superseded_run(self) -> None:
        goal, t0 = self.marker("impl-1"), self.tick(0)
        self.spawn("sa-0-impl", "child-impl", goal=goal)
        t1 = self.tick(30)
        self.spawn("sa-0-impl", "child-impl", goal=goal)
        t2 = self.tick(25)
        self.stop("child-impl")
        got = [(r.started_at, r.ended_at, r.end_status) for r in self.runs()]
        self.assertEqual(got, [(t0, t1, "completed"), (t1, None, None)])
        self.assertEqual(self.member_state()[0], "running")
        own = subagent_stop_payload(parent_session_id=LEAD, child_session_id="child-impl")
        own["duration_ms"] = (t2 - t1) * 1000
        self.ctx.fire("subagent_stop", **own)
        self.assertEqual(self.member_state()[0], "stopped")

    def test_independent_completions_true_unit_stop_and_missed_stop_continue(self) -> None:
        self.spawn_pair()
        units = [{"delegation_id": f"u{i + 1}", "group": None, "task_indexes": [i]} for i in (0, 1)]
        self.delegated(_background("root", ["sa-0-impl", "sa-1-rev"], units))
        t1 = self.tick(10)
        self.stop("child-impl")
        self.assertEqual([self.member_state(m)[0] for m in ("impl-1", "rev-1")], ["stopped", "running"])
        self.assertEqual(self.run_deleg("impl-1"), [("u1", t1, "completed")])
        self.assertEqual(self.run_deleg("rev-1"), [("u2", None, None)])
        t2 = self.tick(40)
        self.spawn("sa-1-rev", "child-rev", goal=self.marker("rev-1"))
        self.delegated(_background("u2c", ["sa-1-rev"]), cont="sa-1-rev")
        self.assertEqual(self.run_deleg("rev-1"), [("u2", t2, "unknown"), ("u2c", None, None)])
        t3 = self.tick(15)
        stop = subagent_stop_payload(parent_session_id=LEAD, child_session_id="child-rev")
        stop["duration_ms"] = 0
        self.ctx.fire("subagent_stop", **stop)
        self.assertEqual(self.run_deleg("rev-1"), [("u2", t2, "unknown"), ("u2c", t3, "completed")])

    def test_independent_completions_false_batch_stop_and_missed_stop_continue(self) -> None:
        self.spawn_pair()
        self.delegated(_background("b1", ["sa-0-impl", "sa-1-rev"]))
        t1 = self.tick(25)
        self.stop("child-impl")
        self.stop("child-rev")
        for name in ("impl-1", "rev-1"):
            self.assertEqual(self.member_state(name)[0], "stopped")
            self.assertEqual(self.run_deleg(name), [("b1", t1, "completed")])
        self.tick()
        self.spawn_pair()
        self.delegated(_background("b2", ["sa-0-impl", "sa-1-rev"]))
        self.tick()
        self.stop("child-rev")
        t2 = self.tick(30)
        self.spawn("sa-0-impl", "child-impl", goal=self.marker("impl-1"))
        self.delegated(_background("c3", ["sa-0-impl"]), cont="sa-0-impl")
        exp = [("b1", t1, "completed"), ("b2", t2, "unknown"), ("c3", None, None)]
        self.assertEqual(self.run_deleg("impl-1"), exp)

    def test_base_shape_null_session_open_run_reads_and_supersedes_on_start(self) -> None:
        t0 = self.tick(0)
        self.spawn("sa-0-base", "s-drop", goal="Markerless brief.")
        with closing(sqlite3.connect(self.db_path)) as conn, conn:
            conn.execute(
                "UPDATE members SET run_state='running', subagent_id='sa-0-base', child_session_id=NULL "
                "WHERE swarm_id=? AND name='impl-1'",
                (self.sid,),
            )
            conn.executemany(
                "INSERT INTO member_runs (swarm_id, member, subagent_id, child_session_id, started_at) "
                "VALUES (?, ?, ?, NULL, ?)",
                [(self.sid, "impl-1", "sa-0-base", t0), (self.sid, "rev-1", None, t0)],
            )
        (impl_base,), (rev_base,) = self.runs("impl-1"), self.runs("rev-1")
        got_base = [(r.child_session_id, r.ended_at, r.end_status) for r in (impl_base, rev_base)]
        self.assertEqual(got_base, [(None, None, None), (None, None, None)])
        t1 = self.tick(50)
        self.spawn("sa-0-base", "s-new", goal="Markerless brief.")
        self.spawn("sa-1-rev", "r-new", goal=self.marker("rev-1"))
        for name, base_id, sess in (("impl-1", impl_base.id, "s-new"), ("rev-1", rev_base.id, "r-new")):
            runs = self.runs(name)
            got = [(r.child_session_id, r.ended_at, r.end_status) for r in runs]
            self.assertEqual(got, [(None, t1, "unknown"), (sess, None, None)])
            self.assertEqual((runs[0].id, self.member_state(name)), (base_id, ("running", sess)))

    def test_bind_member_run_supersede_open_preserves_conflict_guards(self) -> None:
        def bind(task: str, sess: str) -> MemberRunRecord:
            rb = RunBinding(subagent_id=task, child_session_id=sess, parent_session_id=LEAD)
            return self.core().bind_member_run(self.sid, "impl-1", rb, supersede_open=True)

        run1 = bind("sa-0-impl", "sess-1")
        for task, sess, kill in (("sa-other", "sess-other", False), ("sa-0-impl", "sess-2", True)):
            if kill:
                self.core().kill_member(self.sid, "impl-1")
            with self.assertRaises(ConflictError):
                bind(task, sess)
            self.assertEqual([(r.id, r.ended_at) for r in self.runs()], [(run1.id, None)])


if __name__ == "__main__":
    unittest.main()
