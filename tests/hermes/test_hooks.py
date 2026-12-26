"""Lifecycle hooks and the subagent prompt section, driven through ``register(ctx)``.

Payloads carry the exact key sets measured at runtime.
"""

from __future__ import annotations

import gc
import json
import sqlite3
import tempfile
import unittest
import warnings
from collections.abc import Callable, Mapping
from contextlib import closing
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from swarm_board import register
from swarm_board.core import MemberDispatch, SwarmBoard
from tests.hermes.fake_ctx import (
    FakePluginContext,
    api_request_error_payload,
    human_input_payload,
    on_session_end_payload,
    on_tool_start_payload,
    post_api_request_payload,
    post_tool_call_payload,
    pre_api_request_payload,
    pre_llm_call_payload,
    prompt_section_info,
    subagent_start_payload,
    subagent_stop_payload,
    transform_llm_output_payload,
)

LEAD = "lead-session-1"
LEAD_CONV = "lead-conv-1"
WAVE: list[dict[str, Any]] = [
    {"name": "impl-1", "role": "worker", "option": "code"},
    {"name": "rev-1", "role": "verifier", "option": "review"},
]


class HookTestCase(unittest.TestCase):
    """A registered plugin over a real SQLite file under /var/tmp."""

    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory(prefix="swarm-board-hooks-", dir="/var/tmp")
        self.root = Path(self._tmpdir.name)
        self.db_path = self.root / "plugin-data" / "swarm-board" / "swarm.db"
        self.ctx = FakePluginContext(db_path=self.db_path)
        register(self.ctx)

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def core(self) -> SwarmBoard:
        return SwarmBoard(self.db_path, clock=self.ctx.clock)

    def start_swarm(self, *, lead: str = LEAD, conv: str = LEAD_CONV) -> str:
        started = self.ctx.call_as_lead(
            "swarm_admin",
            {"action": "start", "title": "Hooks", "members": WAVE},
            session_id=lead,
            conversation_id=conv,
        )
        self.assertTrue(started["ok"], started)
        swarm_id: str = started["swarm_id"]
        return swarm_id

    def spawn(
        self,
        task: str,
        session: str,
        *,
        parent: str = LEAD,
        goal: str = "Do the work.",
        parent_task: str | None = None,
        ctx: FakePluginContext | None = None,
    ) -> list[Any]:
        return (ctx or self.ctx).fire(
            "subagent_start",
            **subagent_start_payload(
                parent_session_id=parent,
                child_subagent_id=task,
                child_session_id=session,
                child_goal=goal,
                parent_subagent_id=parent_task,
            ),
        )

    def checkin(self, member: str, task: str, session: str, *, swarm_id: str) -> dict[str, Any]:
        return self.ctx.call_as_child(
            "swarm_read",
            {"action": "checkin", "swarm_id": swarm_id, "member": member},
            session_id=session,
            conversation_id=LEAD_CONV,
            task_id=task,
        )

    def post(self, text: str, task: str, session: str) -> dict[str, Any]:
        return self.ctx.call_as_child(
            "swarm_post", {"text": text}, session_id=session, conversation_id=LEAD_CONV, task_id=task
        )

    def dump(self) -> list[str]:
        """Every row of the database, as SQL, read without touching the plugin."""
        with closing(sqlite3.connect(self.db_path)) as conn:
            return list(conn.iterdump())


class TestSubagentStart(HookTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.sid = self.start_swarm()

    def test_marker_binds_the_member_and_opens_a_run(self) -> None:
        self.spawn("sa-0-impl", "child-impl", goal=f"[swarm:{self.sid} member:impl-1] Build the parser.")
        member = self.core().get_member(self.sid, "impl-1")
        assert member is not None
        self.assertEqual(
            (member.run_state, member.subagent_id, member.child_session_id),
            ("running", "sa-0-impl", "child-impl"),
        )
        runs = self.core().list_member_runs(self.sid, member="impl-1")
        self.assertEqual(
            [(r.subagent_id, r.child_session_id, r.ended_at) for r in runs],
            [("sa-0-impl", "child-impl", None)],
        )
        posted = self.post("[checkpoint] parser ready", "sa-0-impl", "child-impl")
        self.assertEqual(posted["author"], "impl-1")

    def test_goal_without_marker_binds_nothing(self) -> None:
        before = self.core().list_members(self.sid)
        self.spawn("sa-0-free", "child-free", goal="Summarize the README.")
        self.assertEqual(self.core().list_members(self.sid), before)
        self.assertEqual(self.core().list_member_runs(self.sid), ())

    def test_marker_for_a_child_of_a_member_binds_nothing(self) -> None:
        self.spawn("sa-0-impl", "child-impl", goal=f"[swarm:{self.sid} member:impl-1] Build.")
        self.spawn("sa-0-gc", "gc-1", parent="child-impl", goal=f"[swarm:{self.sid} member:rev-1] Review.")
        rev = self.core().get_member(self.sid, "rev-1")
        assert rev is not None
        self.assertEqual((rev.run_state, rev.subagent_id), ("planned", None))

    def test_continue_creates_a_second_run_on_the_same_member_slot(self) -> None:
        goal = f"[swarm:{self.sid} member:impl-1] Build the parser."
        self.spawn("sa-0-impl", "child-impl", goal=goal)
        self.core().finish_member_run("child-impl")
        self.ctx.clock.advance(30)
        self.spawn("sa-0-impl", "child-impl", goal=goal)  # continue re-fires with the same ids
        runs = self.core().list_member_runs(self.sid, member="impl-1")
        self.assertEqual(len(runs), 2)
        self.assertNotEqual(runs[0].id, runs[1].id)
        self.assertEqual({(r.subagent_id, r.child_session_id) for r in runs}, {("sa-0-impl", "child-impl")})
        self.assertIsNotNone(runs[0].ended_at)
        self.assertIsNone(runs[1].ended_at)
        roster = [m.name for m in self.core().list_members(self.sid)]
        self.assertEqual(roster, ["coordinator", "impl-1", "rev-1"])
        member = self.core().get_member(self.sid, "impl-1")
        assert member is not None
        self.assertEqual(member.run_state, "running")


class TestContinueOfACheckedInMember(HookTestCase):
    """A markerless direct child that claimed its slot by Check-in, then is resumed by continue."""

    GOAL = "Paraphrased brief without any marker."

    def setUp(self) -> None:
        super().setUp()
        self.sid = self.start_swarm()
        self.spawn("sa-0-a", "child-a", goal=self.GOAL)
        self.core().record_member_dispatches(self.sid, (MemberDispatch("impl-1", "sa-0-a"),))

    def stop(self) -> None:
        self.ctx.fire(
            "subagent_stop", **subagent_stop_payload(parent_session_id=LEAD, child_session_id="child-a")
        )

    def runs(self) -> list[Any]:
        return list(self.core().list_member_runs(self.sid, member="impl-1"))

    def state(self) -> str:
        member = self.core().get_member(self.sid, "impl-1")
        assert member is not None
        return member.run_state

    def test_continue_opens_a_second_run_on_the_owned_slot(self) -> None:
        self.assertTrue(self.checkin("impl-1", "sa-0-a", "child-a", swarm_id=self.sid)["ok"])
        self.stop()
        self.assertEqual(self.state(), "stopped")
        self.ctx.clock.advance(30)
        self.spawn("sa-0-a", "child-a", goal=self.GOAL)  # continue: same ids, same markerless goal
        self.assertEqual(self.state(), "running")
        runs = self.runs()
        self.assertEqual(len(runs), 2)
        self.assertEqual({(r.subagent_id, r.child_session_id) for r in runs}, {("sa-0-a", "child-a")})
        self.assertIsNotNone(runs[0].ended_at)
        self.assertIsNone(runs[1].ended_at)
        self.stop()
        runs = self.runs()
        self.assertIsNotNone(runs[1].ended_at)
        self.assertEqual(self.state(), "stopped")

    def test_open_run_is_not_given_a_second_open_run(self) -> None:
        self.assertTrue(self.checkin("impl-1", "sa-0-a", "child-a", swarm_id=self.sid)["ok"])
        self.spawn("sa-0-a", "child-a", goal=self.GOAL)
        self.assertEqual(
            [(r.end_status, r.ended_at is None) for r in self.runs()],
            [("unknown", False), (None, True)],
        )
        self.assertEqual(self.state(), "running")

    def test_killed_slot_stays_killed_and_gets_no_new_run(self) -> None:
        self.assertTrue(self.checkin("impl-1", "sa-0-a", "child-a", swarm_id=self.sid)["ok"])
        self.stop()
        killed = self.ctx.call_as_lead(
            "swarm_admin", {"action": "kill", "member": "impl-1"}, session_id=LEAD, conversation_id=LEAD_CONV
        )
        self.assertTrue(killed["ok"], killed)
        self.spawn("sa-0-a", "child-a", goal=self.GOAL)
        self.assertEqual(self.state(), "killed")
        self.assertEqual(len(self.runs()), 1)

    def test_direct_child_that_never_checked_in_gets_no_run(self) -> None:
        before = self.core().list_members(self.sid)
        self.spawn("sa-0-a", "child-a", goal=self.GOAL)  # continue of a child that owns no slot
        self.assertEqual(self.core().list_members(self.sid), before)
        self.assertEqual(self.core().list_member_runs(self.sid), ())


class TestFirstParentDecides(HookTestCase):
    """A subagent first started by a Member never becomes the Lead's direct child, even after the
    Lead continues it (the continue re-fires subagent_start with the Lead as parent)."""

    def setUp(self) -> None:
        super().setUp()
        started = self.ctx.call_as_lead(
            "swarm_admin",
            {
                "action": "start",
                "title": "First parent",
                "members": [{"name": n, "role": "scout"} for n in ("aa", "bb", "cc")],
            },
            session_id=LEAD,
            conversation_id=LEAD_CONV,
        )
        self.assertTrue(started["ok"], started)
        self.sid: str = started["swarm_id"]
        self.spawn("sa-0-a", "sess-a", goal=self.marker("aa"))
        self.spawn("sa-1-b", "sess-b", goal=self.marker("bb"))
        self.ctx.fire(
            "subagent_stop", **subagent_stop_payload(parent_session_id=LEAD, child_session_id="sess-b")
        )

    def marker(self, member: str) -> str:
        return f"[swarm:{self.sid} member:{member}] Do it."

    def member_started(
        self, task: str, session: str, goal: str, *, by: tuple[str, str] = ("sess-a", "sa-0-a")
    ) -> None:
        """First start of a nested subagent: its parent is a Member (or a Member's subagent)."""
        self.spawn(task, session, parent=by[0], parent_task=by[1], goal=goal)

    def lead_continues(
        self, task: str, session: str, goal: str, ctx: FakePluginContext | None = None
    ) -> None:
        """delegate_task(action="continue") by the Lead: Lead as parent, no parent_subagent_id, same goal."""
        self.spawn(task, session, parent=LEAD, goal=goal, ctx=ctx)

    def slot(self, name: str) -> tuple[str, str | None]:
        member = self.core().get_member(self.sid, name)
        assert member is not None
        return member.run_state, member.subagent_id

    def assert_refused(
        self, task: str, session: str, *slots: str, ctx: FakePluginContext | None = None
    ) -> None:
        for name in slots:
            result = (ctx or self.ctx).call_as_child(
                "swarm_read",
                {"action": "checkin", "swarm_id": self.sid, "member": name},
                session_id=session,
                conversation_id=LEAD_CONV,
                task_id=task,
            )
            self.assertFalse(result["ok"], (name, result))

    def test_continued_member_subagent_with_a_marker_for_a_stopped_slot(self) -> None:
        self.member_started("sa-0-g", "sess-g", self.marker("bb"))
        self.lead_continues("sa-0-g", "sess-g", self.marker("bb"))
        self.assertEqual(self.slot("bb"), ("stopped", "sa-1-b"))
        self.assertEqual(self.post("I am b now", "sa-0-g", "sess-g")["error"], "not_bound")
        self.assertEqual(
            self.ctx.call_as_child(
                "swarm_read", {}, session_id="sess-g", conversation_id=LEAD_CONV, task_id="sa-0-g"
            )["error"],
            "not_bound",
        )
        self.assert_refused("sa-0-g", "sess-g", "bb", "cc")
        self.assertTrue(self.checkin("bb", "sa-1-b", "sess-b", swarm_id=self.sid)["ok"])

    def test_continued_member_subagent_with_a_marker_for_a_planned_slot(self) -> None:
        self.member_started("sa-0-g", "sess-g", self.marker("cc"))
        self.lead_continues("sa-0-g", "sess-g", self.marker("cc"))
        self.assertEqual(self.slot("cc"), ("planned", None))
        self.assert_refused("sa-0-g", "sess-g", "cc")

    def test_continued_member_subagent_without_a_marker(self) -> None:
        self.member_started("sa-0-g", "sess-g", "Help me with the parser.")
        self.lead_continues("sa-0-g", "sess-g", "Help me with the parser.")
        self.assert_refused("sa-0-g", "sess-g", "cc")
        self.assertEqual(self.slot("cc"), ("planned", None))

    def test_continued_subagent_of_a_killed_member(self) -> None:
        self.member_started("sa-0-g", "sess-g", self.marker("cc"))
        killed = self.ctx.call_as_lead(
            "swarm_admin", {"action": "kill", "member": "aa"}, session_id=LEAD, conversation_id=LEAD_CONV
        )
        self.assertTrue(killed["ok"], killed)
        self.lead_continues("sa-0-g", "sess-g", self.marker("cc"))
        self.assertEqual(self.slot("cc"), ("planned", None))
        self.assert_refused("sa-0-g", "sess-g", "bb", "cc")

    def test_continued_great_grandchild(self) -> None:
        self.member_started("sa-0-g", "sess-g", "Split the work.")
        self.member_started("sa-0-h", "sess-h", self.marker("cc"), by=("sess-g", "sa-0-g"))
        self.lead_continues("sa-0-h", "sess-h", self.marker("cc"))
        self.assertEqual(self.slot("cc"), ("planned", None))
        self.assert_refused("sa-0-h", "sess-h", "bb", "cc")

    def test_the_record_survives_a_new_process_on_the_same_database(self) -> None:
        self.member_started("sa-0-g", "sess-g", self.marker("cc"))
        reloaded = FakePluginContext(db_path=self.db_path, clock=self.ctx.clock)
        register(reloaded)
        self.lead_continues("sa-0-g", "sess-g", self.marker("cc"), ctx=reloaded)
        self.assertEqual(self.slot("cc"), ("planned", None))
        self.assert_refused("sa-0-g", "sess-g", "cc", ctx=reloaded)
        self.spawn("sa-3-d", "", goal=self.marker("cc"), ctx=reloaded)
        result = reloaded.call_as_child(
            "swarm_read",
            {"action": "checkin", "swarm_id": self.sid, "member": "cc"},
            session_id="sess-d",
            conversation_id=LEAD_CONV,
            task_id="sa-3-d",
        )
        self.assertTrue(result["ok"], result)

    def test_unchanged_paths_for_direct_children_and_unrelated_sessions(self) -> None:
        self.ctx.fire(
            "subagent_stop", **subagent_stop_payload(parent_session_id=LEAD, child_session_id="sess-a")
        )
        self.lead_continues("sa-0-a", "sess-a", self.marker("aa"))  # the Lead's own direct child
        self.assertEqual(self.slot("aa"), ("running", "sa-0-a"))
        self.assertEqual(len(self.core().list_member_runs(self.sid, member="aa")), 2)
        self.spawn("sa-3-d", "", goal=self.marker("cc"))
        self.assertTrue(self.checkin("cc", "sa-3-d", "sess-d", swarm_id=self.sid)["ok"])
        before = self.dump()
        self.spawn(
            "sa-9-x", "sess-x", parent="unrelated-session", parent_task="sa-8-y", goal=self.marker("cc")
        )
        self.spawn("sa-9-z", "sess-z", parent="unrelated-session", goal="anything")
        self.assertEqual(self.dump(), before)


class TestSubagentStop(HookTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.sid = self.start_swarm()
        self.goal = f"[swarm:{self.sid} member:impl-1] Build the parser."
        self.spawn("sa-0-impl", "child-impl", goal=self.goal)

    def stop(self, session: str = "child-impl", **kw: Any) -> list[Any]:
        return self.ctx.fire(
            "subagent_stop", **subagent_stop_payload(parent_session_id=LEAD, child_session_id=session, **kw)
        )

    def lead_post(self, text: str) -> None:
        posted = self.ctx.call_as_lead(
            "swarm_post", {"text": text}, session_id=LEAD, conversation_id=LEAD_CONV
        )
        self.assertTrue(posted["ok"], posted)

    def test_stop_closes_the_run_by_child_session_and_stores_no_summary(self) -> None:
        self.stop(child_summary="token sk-live-123 and a private prompt")
        member = self.core().get_member(self.sid, "impl-1")
        assert member is not None
        self.assertEqual(member.run_state, "stopped")
        (run,) = self.core().list_member_runs(self.sid, member="impl-1")
        self.assertEqual(
            (run.end_status, run.ended_with_unread, run.summary_redacted), ("completed", False, None)
        )
        self.assertIsNotNone(run.ended_at)
        self.assertNotIn("sk-live-123", "\n".join(self.dump()))

    def test_stop_with_unread_mentions_sets_ended_with_unread(self) -> None:
        self.lead_post("@impl-1 also handle empty input")
        self.stop()
        (run,) = self.core().list_member_runs(self.sid, member="impl-1")
        self.assertTrue(run.ended_with_unread)

    def test_mentions_read_before_stopping_leave_ended_with_unread_false(self) -> None:
        self.lead_post("@impl-1 also handle empty input")
        read = self.ctx.call_as_child(
            "swarm_read", {}, session_id="child-impl", conversation_id=LEAD_CONV, task_id="sa-0-impl"
        )
        self.assertEqual([m["seq"] for m in read["messages"]], [1])
        self.stop()
        (run,) = self.core().list_member_runs(self.sid, member="impl-1")
        self.assertFalse(run.ended_with_unread)

    def test_child_status_maps_onto_end_status(self) -> None:
        expected = {
            "completed": "completed",
            "failed": "failed",
            "error": "failed",
            "interrupted": "interrupted",
            "timeout": "stale",
            "something-new": "unknown",
        }
        for status, end_status in expected.items():
            self.spawn("sa-0-impl", "child-impl", goal=self.goal)
            stop = subagent_stop_payload(
                parent_session_id=LEAD, child_session_id="child-impl", child_status=status
            )
            stop["duration_ms"] = 0
            self.ctx.fire("subagent_stop", **stop)
            run = self.core().list_member_runs(self.sid, member="impl-1")[-1]
            self.assertEqual(run.end_status, end_status, status)

    def test_stop_never_downgrades_a_killed_member(self) -> None:
        killed = self.ctx.call_as_lead(
            "swarm_admin", {"action": "kill", "member": "impl-1"}, session_id=LEAD, conversation_id=LEAD_CONV
        )
        self.assertTrue(killed["ok"], killed)
        self.stop(child_status="interrupted")
        member = self.core().get_member(self.sid, "impl-1")
        assert member is not None
        self.assertEqual(member.run_state, "killed")
        (run,) = self.core().list_member_runs(self.sid, member="impl-1")
        self.assertEqual(run.end_status, "interrupted")

    def test_continue_then_stop_closes_each_run_in_turn(self) -> None:
        self.stop()
        self.spawn("sa-0-impl", "child-impl", goal=self.goal)
        self.stop()
        runs = self.core().list_member_runs(self.sid, member="impl-1")
        self.assertEqual(len(runs), 2)
        self.assertTrue(all(r.ended_at is not None for r in runs))

    def test_stop_after_the_swarm_closed_still_closes_the_run(self) -> None:
        closed = self.ctx.call_as_lead(
            "swarm_admin", {"action": "close"}, session_id=LEAD, conversation_id=LEAD_CONV
        )
        self.assertTrue(closed["ok"], closed)
        swarm_before = self.core().get_swarm(self.sid)
        assert swarm_before is not None
        self.stop(child_status="interrupted")
        (run,) = self.core().list_member_runs(self.sid, member="impl-1")
        self.assertIsNotNone(run.ended_at)
        self.assertEqual(run.end_status, "interrupted")
        member = self.core().get_member(self.sid, "impl-1")
        assert member is not None
        self.assertEqual(member.run_state, "stopped")
        swarm_after = self.core().get_swarm(self.sid)
        assert swarm_after is not None
        self.assertEqual((swarm_after.state, swarm_after.closed_at), ("closed", swarm_before.closed_at))
        self.assertEqual(self.post("late words", "sa-0-impl", "child-impl")["error"], "not_bound")

    def test_stop_of_an_unrelated_child_with_a_closed_swarm_writes_nothing(self) -> None:
        self.ctx.call_as_lead("swarm_admin", {"action": "close"}, session_id=LEAD, conversation_id=LEAD_CONV)
        self.stop()  # the Member's own stop: closes its Run
        before = self.dump()
        self.stop(session="someone-elses-child")
        self.stop()  # a repeated stop finds no open Run
        self.assertEqual(self.dump(), before)

    def test_stop_of_an_unrelated_child_writes_nothing(self) -> None:
        before = self.dump()
        self.stop(session="someone-elses-child")
        self.assertEqual(self.dump(), before)


def _background(
    delegation_id: str, subagent_ids: list[str], units: list[dict[str, Any]] | None = None
) -> str:
    """delegate_task background dispatch JSON (agent/subagents/batch.py _dispatched_payload)."""
    payload: dict[str, Any] = {
        "status": "dispatched",
        "mode": "background",
        "count": len(subagent_ids),
        "delegation_id": delegation_id,
        "goals": ["..."] * len(subagent_ids),
        "note": "Running in the background.",
        "subagent_ids": subagent_ids,
        "control_hint": "Use delegate_task(action=...) to steer.",
        "live_transcripts": [f"/var/tmp/live/{delegation_id}/task-0.log"],
        "live_transcripts_hint": "tail -f",
    }
    if units is not None:
        payload["units"] = units
    return json.dumps(payload)


class TestPostToolCall(HookTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.sid = self.start_swarm()
        self.spawn("sa-0-impl", "child-impl", goal=f"[swarm:{self.sid} member:impl-1] Build.")
        self.spawn("sa-1-rev", "child-rev", goal=f"[swarm:{self.sid} member:rev-1] Review.")

    def delegated(
        self, result: Any, *, args: Any = None, session: str = LEAD, tool: str = "delegate_task"
    ) -> None:
        self.ctx.fire(
            "post_tool_call",
            **post_tool_call_payload(
                session_id=session,
                conversation_id=LEAD_CONV,
                tool_name=tool,
                args=args if args is not None else {"tasks": [{"goal": "..."}]},
                result=result,
            ),
        )

    def delegation_ids(self, member: str) -> list[str | None]:
        return [r.delegation_id for r in self.core().list_member_runs(self.sid, member=member)]

    def test_single_unit_background_dispatch(self) -> None:
        self.delegated(_background("deleg_a1", ["sa-0-impl", "sa-1-rev"]))
        self.assertEqual(self.delegation_ids("impl-1"), ["deleg_a1"])
        self.assertEqual(self.delegation_ids("rev-1"), ["deleg_a1"])

    def test_multi_unit_background_dispatch_attaches_each_unit_id(self) -> None:
        units = [
            {"delegation_id": "deleg_b2-1", "group": None, "task_indexes": [0]},
            {"delegation_id": "deleg_b2-2", "group": None, "task_indexes": [1]},
        ]
        self.delegated(_background("deleg_b2", ["sa-0-impl", "sa-1-rev"], units))
        self.assertEqual(self.delegation_ids("impl-1"), ["deleg_b2-1"])
        self.assertEqual(self.delegation_ids("rev-1"), ["deleg_b2-2"])

    def test_continue_attaches_the_new_delegation_id_to_the_new_run(self) -> None:
        self.delegated(_background("deleg_c1", ["sa-0-impl", "sa-1-rev"]))
        self.ctx.fire(
            "subagent_stop", **subagent_stop_payload(parent_session_id=LEAD, child_session_id="child-impl")
        )
        self.spawn("sa-0-impl", "child-impl", goal=f"[swarm:{self.sid} member:impl-1] Build.")
        self.delegated(
            _background("deleg_c2", ["sa-0-impl"]),
            args={"action": "continue", "subagent_id": "sa-0-impl", "message": "fix #3"},
        )
        self.assertEqual(self.delegation_ids("impl-1"), ["deleg_c1", "deleg_c2"])

    def test_synchronous_fallback_results(self) -> None:
        result = {
            "delegation_id": "deleg_d1",
            "live_transcripts": [],
            "note": "ran synchronously",
            "results": [
                {"task_index": 0, "subagent_id": "sa-0-impl", "status": "completed", "summary": "done"},
                {"task_index": 1, "subagent_id": "sa-1-rev", "status": "failed", "summary": None},
            ],
            "total_duration_seconds": 3.2,
        }
        self.delegated(json.dumps(result))
        self.assertEqual(self.delegation_ids("impl-1"), ["deleg_d1"])
        self.assertEqual(self.delegation_ids("rev-1"), ["deleg_d1"])

    def test_other_tools_other_sessions_and_malformed_results_write_nothing(self) -> None:
        before = self.dump()
        self.delegated(_background("deleg_x", ["sa-0-impl"]), tool="terminal")
        self.delegated(_background("deleg_x", ["sa-0-impl"]), session="child-impl")  # a Member delegating
        for junk in (
            "not json",
            "[1, 2]",
            "{}",
            None,
            42,
            json.dumps({"delegation_id": 7, "subagent_ids": "x"}),
        ):
            self.delegated(junk)
        self.assertEqual(self.dump(), before)


class TestPreLlmCall(HookTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.sid = self.start_swarm()
        self.goal = f"[swarm:{self.sid} member:impl-1] Build."
        self.spawn("sa-0-impl", "child-impl", goal=self.goal)

    def lead_turn(self, **kw: Any) -> Any:
        payload = pre_llm_call_payload(session_id=kw.pop("session_id", LEAD), **kw)
        (result,) = self.ctx.fire("pre_llm_call", **payload)
        return result

    def context(self) -> str:
        result = self.lead_turn()
        self.assertIsInstance(result, dict, result)
        text: str = result["context"]
        self.assertLessEqual(len(text), 800)
        self.assertIn(self.sid, text)
        return text

    def lead_cursor(self) -> int:
        cursor = self.core().get_cursor(self.sid, "coordinator")
        assert cursor is not None
        return cursor.last_read_seq

    def stop(self, session: str = "child-impl") -> None:
        self.ctx.fire(
            "subagent_stop", **subagent_stop_payload(parent_session_id=LEAD, child_session_id=session)
        )

    def test_quiet_swarm_injects_nothing(self) -> None:
        self.post("[checkpoint] parser half done", "sa-0-impl", "child-impl")
        self.assertIsNone(self.lead_turn())

    def test_unread_coordinator_mention_is_summarized_without_moving_the_cursor(self) -> None:
        self.lead_turn()  # the begin of a turn is written once; the summary itself writes nothing
        self.post("@coordinator which grammar should I target?", "sa-0-impl", "child-impl")
        before = self.dump()
        text = self.context()
        self.assertIn("1 unread @coordinator mention", text)
        self.assertIn("swarm_read", text)
        self.assertEqual(self.lead_cursor(), 0)
        self.assertEqual(self.dump(), before)
        read = self.ctx.call_as_lead("swarm_read", {}, session_id=LEAD, conversation_id=LEAD_CONV)
        self.assertEqual([m["seq"] for m in read["messages"]], [1], "the Lead still gets the post")
        self.assertIsNone(self.lead_turn(), "quiet again once the Lead read it")

    def test_stopped_member_with_unread_mentions_needs_continue(self) -> None:
        self.ctx.call_as_lead(
            "swarm_post",
            {"text": "@impl-1 also handle empty input"},
            session_id=LEAD,
            conversation_id=LEAD_CONV,
        )
        self.stop()
        (run,) = self.core().list_member_runs(self.sid, member="impl-1")
        self.assertTrue(run.ended_with_unread)
        text = self.context()
        self.assertIn("@impl-1", text)
        self.assertIn(
            'delegate_task(action="continue", subagent_id="sa-0-impl", message="<next instruction>")', text
        )

    def test_stall_from_the_projection_is_reported(self) -> None:
        self.ctx.set_setting("stall_minutes", 2)
        self.stop()
        self.ctx.clock.advance(60)
        self.assertIsNone(self.lead_turn(), "below the threshold")
        self.ctx.clock.advance(60)
        text = self.context()
        self.assertIn("Stall", text)

    def test_summary_stays_within_800_characters(self) -> None:
        self.ctx.set_setting("max_live_members", 60)
        names = [f"member-with-a-long-nm{i:02d}" for i in range(40)]
        enlisted = self.ctx.call_as_lead(
            "swarm_admin",
            {"action": "enlist", "members": [{"name": n, "role": "scout"} for n in names]},
            session_id=LEAD,
            conversation_id=LEAD_CONV,
        )
        self.assertTrue(enlisted["ok"], enlisted)
        for i, name in enumerate(names):
            self.spawn(f"sa-{i}-x", f"s-{i}", goal=f"[swarm:{self.sid} member:{name}] Scout.")
            self.stop(f"s-{i}")
        self.ctx.call_as_lead(
            "swarm_post", {"text": "@all regroup"}, session_id=LEAD, conversation_id=LEAD_CONV
        )
        self.post("@coordinator done?", "sa-0-impl", "child-impl")
        self.stop()
        self.ctx.clock.advance(3600)
        text = self.context()
        self.assertIn("more", text)
        self.assertIn("Stall", text)

    def test_subagent_sessions_and_leads_without_a_swarm_get_nothing(self) -> None:
        self.post("@coordinator ping", "sa-0-impl", "child-impl")
        before = self.dump()
        self.assertIsNone(
            self.lead_turn(session_id="child-impl", platform="subagent", parent_session_id=LEAD)
        )
        self.assertIsNone(self.lead_turn(session_id="another-lead"))
        self.assertEqual(self.dump(), before)


class TestSubagentPromptSection(HookTestCase):
    def render(self, *, platform: str = "subagent", conv: str = LEAD_CONV, session: str = "child-1") -> str:
        sections = self.ctx.render_prompt_sections(
            prompt_section_info(platform=platform, conversation_id=conv, session_id=session)
        )
        self.assertEqual(list(sections), ["swarm-board.protocol"])
        return sections["swarm-board.protocol"]

    def test_no_database_means_an_empty_section_and_no_file(self) -> None:
        self.assertEqual(self.render(), "")
        self.assertFalse(self.db_path.parent.exists())

    def test_subagent_of_an_active_swarm_gets_the_protocol_block(self) -> None:
        sid = self.start_swarm()
        block = self.render()
        self.assertIn(sid, block)
        for needle in (
            "tool_describe",
            "tool_call",
            f'swarm_read(action="checkin", swarm_id="{sid}"',
            "[checkpoint]",
            "[done]",
            "#seq",
            "poll",
        ):
            self.assertIn(needle, block)
        self.assertLessEqual(len(block), 1500)

    def test_block_is_stable_for_a_given_swarm(self) -> None:
        self.start_swarm()
        first = self.render(session="child-1")
        self.spawn("sa-0-a", "child-a")
        self.ctx.call_as_lead("swarm_post", {"text": "@all go"}, session_id=LEAD, conversation_id=LEAD_CONV)
        self.ctx.clock.advance(3600)
        self.assertEqual(self.render(session="child-2"), first)

    def test_lead_and_unrelated_subagents_get_nothing(self) -> None:
        self.start_swarm()
        lead = self.render(platform="cli", session=LEAD)
        self.assertTrue(lead)
        self.assertNotIn("\n", lead)
        self.assertIn("Swarm Board:", lead)
        self.assertIn("English", lead)
        self.assertNotIn("tool_describe", lead)
        self.assertNotIn("checkin", lead)
        self.assertEqual(self.render(conv="other-conv"), "")

    def test_closed_swarm_gets_nothing(self) -> None:
        self.start_swarm()
        closed = self.ctx.call_as_lead(
            "swarm_admin", {"action": "close"}, session_id=LEAD, conversation_id=LEAD_CONV
        )
        self.assertTrue(closed["ok"], closed)
        self.assertEqual(self.render(), "")


ALL_HOOKS = {
    "pre_tool_call",
    "subagent_start",
    "subagent_stop",
    "post_tool_call",
    "pre_llm_call",
    "pre_api_request",
    "post_api_request",
    "api_request_error",
    "on_session_end",
    "on_tool_start",
    "on_human_input_request",
    "on_human_input_resolved",
    "transform_llm_output",
}
ID_KEYS = ("parent_session_id", "child_session_id", "child_subagent_id", "session_id")
MALFORMED: tuple[dict[str, Any], ...] = (
    {},
    {"telemetry_schema_version": "hermes.observer.v1"},
    dict.fromkeys((*ID_KEYS, "result")),
    dict.fromkeys((*ID_KEYS, "child_goal"), 7),
    {"parent_session_id": LEAD, "child_subagent_id": ["x"], "child_session_id": {"a": 1}, "child_goal": 3},
    {"tool_name": "delegate_task", "session_id": LEAD, "result": "{" * 5000},
    {"tool_name": "delegate_task", "session_id": LEAD, "result": {"units": "x", "subagent_ids": [None, 1]}},
    {
        "tool_name": "delegate_task",
        "session_id": LEAD,
        "result": {"delegation_id": "d", "subagent_ids": ["a"], "units": [{"task_indexes": ["0", None]}]},
    },
    {"session_id": LEAD, "platform": None, "parent_session_id": None},
    {"child_session_id": "child-impl", "child_status": ["completed"]},
    {"session_id": "r-1", "model": 123, "provider": ["x"], "request": "not-a-dict"},
    {"session_id": "r-1", "model": "ok", "request": {"method": "POST", "body": ["bad"]}},
)


@dataclass
class _CountingConfigCtx(FakePluginContext):
    reads: list[str] = field(default_factory=list)

    @property
    def swarm_board_config_reader(self) -> Callable[[], Mapping[str, Any]]:
        def read() -> Mapping[str, Any]:
            self.reads.append("config")
            return self.config

        return read

    def get_config(self, key: str, default: Any = None) -> Any:
        self.reads.append(key)
        return super().get_config(key, default)


class TestRegistrationAndFailOpen(HookTestCase):
    def test_manifest_declares_exactly_the_hooks(self) -> None:
        manifest = (Path(__file__).resolve().parents[2] / "plugin.yaml").read_text(encoding="utf-8")
        declared = next(line for line in manifest.splitlines() if line.startswith("provides_hooks:"))
        names = {n.strip() for n in declared.split("[", 1)[1].rstrip("]").split(",") if n.strip()}
        self.assertEqual(names, ALL_HOOKS)
        self.assertEqual(set(self.ctx.hooks), ALL_HOOKS)
        self.assertEqual({len(callbacks) for callbacks in self.ctx.hooks.values()}, {1})
        self.assertNotIn("transform_tool_result", manifest)

    def test_no_database_no_file_and_no_folder_for_any_hook(self) -> None:
        for hook in ALL_HOOKS:
            for payload in (*MALFORMED, self._realistic(hook)):
                self.assertIn(self.ctx.fire(hook, **payload), ([None],), (hook, payload))
        self.assertEqual(list(self.root.iterdir()), [])

    def test_pre_llm_call_without_a_swarm_returns_before_reading_any_config(self) -> None:
        reads: list[str] = []
        counting = _CountingConfigCtx(db_path=self.db_path, reads=reads)
        register(counting)
        self.assertEqual(counting.fire("pre_llm_call", **pre_llm_call_payload(session_id="a-lead")), [None])
        child = pre_llm_call_payload(session_id="c", platform="subagent", parent_session_id="a-lead")
        self.assertEqual(counting.fire("pre_llm_call", **child), [None])
        self.assertEqual(reads, [])

    def test_sessions_unrelated_to_any_swarm_write_nothing(self) -> None:
        self.start_swarm()
        before = self.dump()
        outsider = {
            "subagent_start": subagent_start_payload(
                parent_session_id="other-lead",
                child_subagent_id="sa-0-o",
                child_session_id="o-1",
                child_goal="[swarm:sw_000000000000 member:impl-1] nope",
            ),
            "subagent_stop": subagent_stop_payload(parent_session_id="other-lead", child_session_id="o-1"),
            "post_tool_call": post_tool_call_payload(
                session_id="other-lead",
                tool_name="delegate_task",
                args={},
                result=_background("deleg_o", ["sa-0-o"]),
            ),
            "pre_llm_call": pre_llm_call_payload(session_id="other-lead"),
            "pre_api_request": pre_api_request_payload(session_id="o-1"),
            "post_api_request": post_api_request_payload(session_id="o-1"),
            "api_request_error": api_request_error_payload(session_id="o-1", reason="auth"),
            "on_session_end": on_session_end_payload(session_id="o-1", failure_class="auth"),
            "on_human_input_request": human_input_payload(session_id="other-lead", request_id="r"),
            "on_human_input_resolved": human_input_payload(
                session_id="other-lead", request_id="r", outcome="submitted"
            ),
            "transform_llm_output": transform_llm_output_payload(
                response_text="Other reply.", session_id="other-lead"
            ),
        }
        for hook, payload in outsider.items():
            self.assertEqual(self.ctx.fire(hook, **payload), [None], hook)
        self.assertEqual(self.dump(), before)

    def test_hooks_never_raise_on_malformed_payloads_or_a_broken_database(self) -> None:
        self.start_swarm()
        broken = FakePluginContext(db_path=self.root)  # a directory, not a database file
        register(broken)
        for ctx in (self.ctx, broken):
            for hook in ALL_HOOKS:
                for payload in (*MALFORMED, self._realistic(hook)):
                    ctx.fire(hook, **payload)  # raising here fails the test
            for info in ({}, {"platform": "subagent", "conversation_id": 5}, {"platform": "subagent"}):
                self.assertIsInstance(ctx.render_prompt_sections(info)["swarm-board.protocol"], str)
        info = prompt_section_info(platform="subagent", conversation_id=LEAD_CONV, session_id="c")
        self.assertEqual(broken.render_prompt_sections(info)["swarm-board.protocol"], "")

    def test_dump_closes_its_connection(self) -> None:
        self.start_swarm()
        gc.collect()
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always", ResourceWarning)
            self.dump()
            gc.collect()
        leaked = [str(w.message) for w in caught if issubclass(w.category, ResourceWarning)]
        self.assertEqual(leaked, [])

    def _realistic(self, hook: str) -> dict[str, Any]:
        return {
            "subagent_start": subagent_start_payload(
                parent_session_id=LEAD, child_subagent_id="sa-0-r", child_session_id="r-1"
            ),
            "subagent_stop": subagent_stop_payload(parent_session_id=LEAD, child_session_id="r-1"),
            "post_tool_call": post_tool_call_payload(
                session_id=LEAD, tool_name="delegate_task", args={}, result=_background("deleg_r", ["sa-0-r"])
            ),
            "pre_tool_call": {"tool_name": "delegate_task", "session_id": LEAD, "args": {"tasks": []}},
            "on_tool_start": on_tool_start_payload(session_id="r-1", tool_name="patch", task_id="sa-0-r"),
            "pre_llm_call": pre_llm_call_payload(session_id=LEAD),
            "pre_api_request": pre_api_request_payload(session_id="r-1"),
            "post_api_request": post_api_request_payload(session_id="r-1"),
            "api_request_error": api_request_error_payload(session_id="r-1", reason="auth"),
            "on_session_end": on_session_end_payload(session_id="r-1", failure_class="auth"),
            "on_human_input_request": human_input_payload(session_id=LEAD, request_id="r"),
            "on_human_input_resolved": human_input_payload(
                session_id=LEAD, request_id="r", outcome="submitted"
            ),
            "transform_llm_output": transform_llm_output_payload(
                response_text="Lead reply.", session_id=LEAD
            ),
        }[hook]


class TestCheckinRestrictedToLeadChildren(HookTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.sid = self.start_swarm()

    def test_recorded_direct_child_without_marker_cannot_check_in_to_a_planned_slot(self) -> None:
        self.spawn("sa-0-a", "child-a", goal="Paraphrased brief without the marker.")
        result = self.checkin("impl-1", "sa-0-a", "child-a", swarm_id=self.sid)
        self.assertEqual(result.get("error"), "authorization_error", result)
        self.assertIn("dispatched without a marker", result["message"])
        self.assertIn("no slot", result["message"])
        self.assertIn("final answer", result["message"])
        slot = self.core().get_member(self.sid, "impl-1")
        assert slot is not None
        self.assertEqual((slot.run_state, slot.subagent_id), ("planned", None))
        self.assertEqual(self.core().list_member_runs(self.sid), ())
        self.assertEqual(self.post("Still here", "sa-0-a", "child-a")["error"], "not_bound")

    def test_child_of_a_member_is_refused(self) -> None:
        self.spawn("sa-0-a", "child-a", goal=f"[swarm:{self.sid} member:impl-1] Build.")
        self.spawn("sa-0-gc", "gc-1", parent="child-a")
        result = self.checkin("rev-1", "sa-0-gc", "gc-1", swarm_id=self.sid)
        self.assertEqual(result["error"], "authorization_error")
        self.assertIn("not started directly by this Swarm's Lead", result["message"])

    def test_child_of_a_killed_member_is_refused(self) -> None:
        self.spawn("sa-0-a", "child-a", goal=f"[swarm:{self.sid} member:impl-1] Build.")
        killed = self.ctx.call_as_lead(
            "swarm_admin", {"action": "kill", "member": "impl-1"}, session_id=LEAD, conversation_id=LEAD_CONV
        )
        self.assertTrue(killed["ok"], killed)
        self.spawn("sa-0-gc", "gc-1", parent="child-a")
        for slot in ("impl-1", "rev-1"):
            result = self.checkin(slot, "sa-0-gc", "gc-1", swarm_id=self.sid)
            self.assertFalse(result["ok"], slot)
        self.assertEqual(self.post("I am rev-1 now", "sa-0-gc", "gc-1")["error"], "not_bound")

    def test_task_the_hook_never_recorded_is_refused(self) -> None:
        result = self.checkin("impl-1", "sa-9-unseen", "child-unseen", swarm_id=self.sid)
        self.assertEqual(result["error"], "authorization_error")
        self.assertIn("delegate_task", result["message"])

    def test_stopped_slot_is_reclaimed_only_by_its_owner(self) -> None:
        self.spawn("sa-0-a", "", goal=f"[swarm:{self.sid} member:impl-1]")
        self.spawn("sa-1-b", "child-b")
        self.assertTrue(self.checkin("impl-1", "sa-0-a", "child-a", swarm_id=self.sid)["ok"])
        self.core().finish_member_run("child-a")
        other = self.checkin("impl-1", "sa-1-b", "child-b", swarm_id=self.sid)
        self.assertEqual(other["error"], "conflict")
        self.assertIn(
            'delegate_task(action="continue", subagent_id="sa-0-a", message="<next instruction>")',
            other["message"],
        )
        self.assertTrue(self.checkin("impl-1", "sa-0-a", "child-a", swarm_id=self.sid)["ok"])
        self.assertEqual(self.post("still me", "sa-0-a", "child-a")["author"], "impl-1")

    def test_record_survives_a_plugin_reload_and_adds_no_extra_table(self) -> None:
        self.spawn("sa-0-a", "", goal=f"[swarm:{self.sid} member:rev-1]")
        reloaded = FakePluginContext(db_path=self.db_path, clock=self.ctx.clock)
        register(reloaded)
        result = reloaded.call_as_child(
            "swarm_read",
            {"action": "checkin", "swarm_id": self.sid, "member": "rev-1"},
            session_id="child-a",
            conversation_id=LEAD_CONV,
            task_id="sa-0-a",
        )
        self.assertTrue(result["ok"], result)
        with closing(sqlite3.connect(self.db_path)) as conn:
            tables = {
                str(r[0])
                for r in conn.execute(
                    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
                )
            }
        self.assertEqual(
            tables,
            {
                "swarms",
                "members",
                "member_runs",
                "messages",
                "cursors",
                "audit_events",
                "thread_events",
                "plan_keys",
                "decisions",
                "decision_images",
                "read_receipts",
                "post_keys",
                "post_pictures",
            },
        )


class _ExplodingStr(str):
    def splitlines(self, keepends: bool = False) -> list[str]:
        raise RuntimeError("boom")


class TestTransformLlmOutput(HookTestCase):
    def _start_result(
        self,
        *,
        lead: str = LEAD,
        conv: str = LEAD_CONV,
        title: str = "Hooks",
        ctx: FakePluginContext | None = None,
    ) -> dict[str, Any]:
        target = ctx or self.ctx
        started = target.call_as_lead(
            "swarm_admin",
            {"action": "start", "title": title, "members": WAVE},
            session_id=lead,
            conversation_id=conv,
        )
        self.assertTrue(started["ok"], started)
        return started

    def _transform(
        self,
        response_text: Any,
        *,
        session_id: str = LEAD,
        turn_id: str = "turn-1",
        platform: str = "cli",
        model: str = "test-model",
        ctx: FakePluginContext | None = None,
    ) -> Any:
        target = ctx or self.ctx
        callbacks = target.hooks.get("transform_llm_output", [])
        self.assertEqual(len(callbacks), 1, "transform_llm_output hook not registered")
        return target.fire(
            "transform_llm_output",
            **transform_llm_output_payload(
                response_text=response_text,
                session_id=session_id,
                model=model,
                platform=platform,
                turn_id=turn_id,
            ),
        )[0]

    def test_registers_transform_llm_output_without_holding_stream(self) -> None:
        self.assertIn("transform_llm_output", self.ctx.hooks)
        self.assertEqual(len(self.ctx.hooks["transform_llm_output"]), 1)
        self.assertEqual(self.ctx.hook_hold_stream.get("transform_llm_output"), [False])

    def test_appends_directive_on_its_own_line_after_successful_start(self) -> None:
        cases = (
            ("Wave 1 dispatched.", "\n\n"),
            ("Wave 1 dispatched.\n", "\n"),
            ("Wave 1 dispatched.\n\n", ""),
        )
        for index, (reply, sep) in enumerate(cases, start=1):
            session = f"lead-append-{index}"
            turn_id = f"turn-{index}"
            with self.subTest(reply=reply):
                self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=session, turn_id=turn_id))
                started = self._start_result(lead=session, conv=session, title=f"Append {index}")
                rewritten = self._transform(reply, session_id=session, turn_id=turn_id)
                directive_line = started["directive"]
                self.assertIsInstance(rewritten, str)
                assert isinstance(rewritten, str)
                self.assertTrue(rewritten.startswith(reply))
                self.assertEqual(rewritten, f"{reply}{sep}{directive_line}")
                self.assertIn(directive_line, rewritten.splitlines())

    def test_returns_none_when_directive_already_present_and_clears_state(self) -> None:
        self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD, turn_id="turn-1"))
        started = self._start_result()
        reply = f"Started the Swarm.\n\n{started['directive']}\n\nWave 1 is running."
        self.assertIsNone(self._transform(reply, session_id=LEAD, turn_id="turn-1"))
        self.assertIsNone(self._transform("Follow-up without directive.", session_id=LEAD, turn_id="turn-1"))

    def test_appends_directive_when_reply_only_quotes_it_inline(self) -> None:
        self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD, turn_id="turn-1"))
        started = self._start_result()
        directive_line = started["directive"]
        reply = f"The board link is `{directive_line}` once it renders."
        rewritten = self._transform(reply, session_id=LEAD, turn_id="turn-1")
        self.assertEqual(rewritten, f"{reply}\n\n{directive_line}")

    def test_directive_line_with_surrounding_whitespace_counts_as_present(self) -> None:
        self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD, turn_id="turn-1"))
        started = self._start_result()
        reply = f"Started.\n  {started['directive']}\t\nWave 1 is running."
        self.assertIsNone(self._transform(reply, session_id=LEAD, turn_id="turn-1"))

    def test_returns_none_for_turn_without_start_and_touches_no_disk(self) -> None:
        self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD, turn_id="turn-1"))
        self.assertIsNone(self._transform("Just chatting.", session_id=LEAD, turn_id="turn-1"))
        self.assertEqual(list(self.root.iterdir()), [])

    def test_returns_none_for_failed_start_and_non_start_actions(self) -> None:
        self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD, turn_id="turn-1"))
        invalid = self.ctx.call_as_lead(
            "swarm_admin",
            {"action": "start", "title": ""},
            session_id=LEAD,
            conversation_id=LEAD_CONV,
        )
        self.assertFalse(invalid["ok"], invalid)
        self.assertIsNone(self._transform("Could not start.", session_id=LEAD, turn_id="turn-1"))

        self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD, turn_id="turn-2"))
        self._start_result()
        self.assertIsNotNone(self._transform("First started.", session_id=LEAD, turn_id="turn-2"))

        self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD, turn_id="turn-3"))
        conflict = self.ctx.call_as_lead(
            "swarm_admin",
            {"action": "start", "title": "Duplicate", "members": WAVE},
            session_id=LEAD,
            conversation_id=LEAD_CONV,
        )
        self.assertFalse(conflict["ok"], conflict)
        self.assertIsNone(self._transform("Conflict.", session_id=LEAD, turn_id="turn-3"))

        self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD, turn_id="turn-4"))
        self.ctx.call_as_lead("swarm_admin", {"action": "status"}, session_id=LEAD, conversation_id=LEAD_CONV)
        self.ctx.call_as_lead("swarm_admin", {"action": "close"}, session_id=LEAD, conversation_id=LEAD_CONV)
        self.assertIsNone(self._transform("Closed.", session_id=LEAD, turn_id="turn-4"))

    def test_two_swarms_started_in_one_turn_append_both_in_start_order(self) -> None:
        self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD, turn_id="turn-1"))
        first = self._start_result(title="First")
        closed = self.ctx.call_as_lead(
            "swarm_admin", {"action": "close"}, session_id=LEAD, conversation_id=LEAD_CONV
        )
        self.assertTrue(closed["ok"], closed)
        second = self._start_result(title="Second")
        rewritten = self._transform("Ran two swarms.", session_id=LEAD, turn_id="turn-1")
        d1, d2 = first["directive"], second["directive"]
        self.assertEqual(rewritten, f"Ran two swarms.\n\n{d1}\n{d2}")
        self.assertEqual(rewritten.count(d1), 1)
        self.assertEqual(rewritten.count(d2), 1)
        self.assertLess(rewritten.index(d1), rewritten.index(d2))

    def test_two_swarms_started_in_one_turn_appends_only_missing_directive(self) -> None:
        self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD, turn_id="turn-1"))
        first = self._start_result(title="First")
        self.ctx.call_as_lead("swarm_admin", {"action": "close"}, session_id=LEAD, conversation_id=LEAD_CONV)
        second = self._start_result(title="Second")
        d1, d2 = first["directive"], second["directive"]
        reply = f"{d1}\n\nRan two swarms."
        rewritten = self._transform(reply, session_id=LEAD, turn_id="turn-1")
        self.assertEqual(rewritten, f"{reply}\n\n{d2}")
        self.assertEqual(rewritten.count(d1), 1)
        self.assertEqual(rewritten.count(d2), 1)

    def test_state_isolated_across_sessions_subagents_and_registrations(self) -> None:
        self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id="lead-a", turn_id="turn-1"))
        started = self._start_result(lead="lead-a", conv="lead-a", title="Session A")
        d_a = started["directive"]

        self.assertIsNone(
            self._transform("Subagent reply.", session_id="lead-a", turn_id="turn-1", platform="subagent")
        )
        self.assertIsNone(self._transform("Other session reply.", session_id="lead-b", turn_id="turn-1"))

        other_ctx = FakePluginContext(db_path=self.db_path)
        register(other_ctx)
        self.assertIsNone(
            self._transform("Other registration.", session_id="lead-a", turn_id="turn-1", ctx=other_ctx)
        )

        rewritten = self._transform("Lead A reply.", session_id="lead-a", turn_id="turn-1")
        self.assertEqual(rewritten, f"Lead A reply.\n\n{d_a}")

    def test_state_cleared_after_transform_and_stale_turn_entries_dropped(self) -> None:
        self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD, turn_id="turn-1"))
        started = self._start_result()
        self.assertEqual(
            self._transform("Done.", session_id=LEAD, turn_id="turn-1"),
            f"Done.\n\n{started['directive']}",
        )
        self.assertIsNone(self._transform("Repeated.", session_id=LEAD, turn_id="turn-1"))
        self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD, turn_id="turn-2"))
        self.assertIsNone(self._transform("Next turn.", session_id=LEAD, turn_id="turn-2"))

        stale_a = "lead-stale-pre-llm"
        self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=stale_a, turn_id="turn-1"))
        self._start_result(lead=stale_a, conv=stale_a, title="Aborted 1")
        self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=stale_a, turn_id="turn-2"))
        self.assertIsNone(self._transform("Turn 2 without start.", session_id=stale_a, turn_id="turn-2"))

        stale_b = "lead-stale-mismatch"
        self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=stale_b, turn_id="turn-1"))
        self._start_result(lead=stale_b, conv=stale_b, title="Aborted 2")
        self.assertIsNone(self._transform("Mismatched turn.", session_id=stale_b, turn_id="turn-2"))
        self.assertIsNone(self._transform("Cleared after mismatch.", session_id=stale_b, turn_id="turn-1"))

        empty_turn = "lead-empty-turn-id"
        s3 = self._start_result(lead=empty_turn, conv=empty_turn, title="Empty turn id")
        self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=empty_turn, turn_id=""))
        self.assertEqual(
            self._transform("Kept.", session_id=empty_turn, turn_id=""),
            f"Kept.\n\n{s3['directive']}",
        )

    def test_deferred_tool_call_wrapper_path_appends_directive(self) -> None:
        self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id="lead-wrap-1", turn_id="turn-1"))
        started = self._start_result(lead="lead-wrap-1", conv="lead-wrap-1", title="Wrapped")
        self.ctx.fire(
            "post_tool_call",
            **post_tool_call_payload(
                session_id="lead-wrap-1",
                tool_name="tool_call",
                args={
                    "calls": [
                        {
                            "name": "swarm_admin",
                            "arguments": {"action": "start", "title": "Wrapped", "members": WAVE},
                        }
                    ]
                },
                result=json.dumps(started),
            ),
        )
        rewritten = self._transform("Dispatched.", session_id="lead-wrap-1", turn_id="turn-1")
        self.assertEqual(rewritten, f"Dispatched.\n\n{started['directive']}")
        self.assertEqual(rewritten.count(started["directive"]), 1)

    def test_transform_llm_output_fails_open_on_malformed_payloads_and_internal_error(self) -> None:
        self.assertEqual(len(self.ctx.hooks.get("transform_llm_output", [])), 1)
        malformed: tuple[dict[str, Any], ...] = (
            {},
            {"response_text": None, "session_id": LEAD, "turn_id": "turn-1"},
            {"response_text": "", "session_id": LEAD, "turn_id": "turn-1"},
            {"response_text": 123, "session_id": LEAD, "turn_id": "turn-1"},
            {"response_text": "hello", "session_id": None, "turn_id": "turn-1"},
            {"response_text": "hello", "session_id": "", "turn_id": "turn-1"},
            {"response_text": "hello", "session_id": 123, "turn_id": "turn-1"},
            {"response_text": "hello", "session_id": LEAD, "turn_id": None},
            {"response_text": "hello", "session_id": LEAD, "turn_id": ["bad"]},
        )
        for payload in malformed:
            self.assertEqual(self.ctx.fire("transform_llm_output", **payload), [None], payload)

        self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD, turn_id="turn-1"))
        self._start_result()
        self.assertIsNone(
            self._transform(_ExplodingStr("Wave 1 dispatched."), session_id=LEAD, turn_id="turn-1")
        )


if __name__ == "__main__":
    unittest.main()
