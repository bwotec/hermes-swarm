"""A Member starts the Members that it leads: the parent that Hermes reports decides, never the marker."""

from __future__ import annotations

import json
import sqlite3
import sys
import unittest
from contextlib import closing
from typing import Any
from unittest import mock

from swarm_board.core.board import SwarmBoard
from swarm_board.core.db import SwarmDB
from swarm_board.core.models import AuthorizationError, MemberSpec, RunBinding
from swarm_board.hermes import hooks
from swarm_board.hermes.hooks import PROTOCOL_TEMPLATE
from swarm_board.pane_news import tell_panes
from tests.hermes.fake_ctx import (
    on_session_end_payload,
    post_tool_call_payload,
    pre_llm_call_payload,
    prompt_section_info,
    subagent_stop_payload,
)
from tests.hermes.test_hooks import LEAD, LEAD_CONV, HookTestCase
from tests.hermes.test_pane_news import NEWS, serve_panes
from tests.hermes.test_route_middleware_modes import MM


class LaneHookCase(HookTestCase):
    """`head` leads `coder` and `solo`, `coder` leads `check`, and the Lead leads `head` and `free`."""

    names = ("head", "coder", "solo", "check", "free")

    def setUp(self) -> None:
        super().setUp()
        self.sid = self.start_wave(LEAD, LEAD_CONV)
        self.lead_by(coder="head", solo="head", check="coder")

    def start_wave(self, lead: str, conv: str) -> str:
        members = [{"name": name, "role": "worker", "brief": f"Slice of {name}."} for name in self.names]
        args = {"action": "start", "title": "Lanes", "members": members}
        started = self.ctx.call_as_lead("swarm_admin", args, session_id=lead, conversation_id=conv)
        self.assertTrue(started["ok"], started)
        return str(started["swarm_id"])

    def lead_by(self, sid: str | None = None, **managers: str | None) -> None:
        """Nothing in the plugin decides who leads whom yet, so a test writes it."""
        with closing(sqlite3.connect(self.db_path)) as conn, conn:
            for name, head in managers.items():
                conn.execute(
                    "UPDATE members SET manager = ? WHERE swarm_id = ? AND name = ?",
                    (head, sid or self.sid, name),
                )

    def start(
        self, name: str, by: str | None = None, *, marker: str | None = None, task: str | None = None
    ) -> None:
        """A start as Hermes reports it: by the Lead, or by the subagent of the Member `by`."""
        goal = f"[swarm:{self.sid} member:{name}] Go." if marker is None else marker
        task = task or name
        self.spawn(
            f"sa-{task}",
            f"cs-{task}",
            goal=goal,
            parent=f"cs-{by}" if by else LEAD,
            parent_task=f"sa-{by}" if by else None,
        )

    def stop(self, name: str, by: str = "", status: str = "completed", **more: Any) -> None:
        payload = subagent_stop_payload(
            parent_session_id=f"cs-{by}" if by else LEAD, child_session_id=f"cs-{name}", child_status=status
        )
        self.ctx.fire("subagent_stop", **{**payload, **more})

    def own_end(self, name: str) -> None:
        self.ctx.fire(
            "on_session_end",
            **on_session_end_payload(session_id=f"cs-{name}", task_id=f"sa-{name}", failed=False),
        )

    def turn(self, name: str) -> list[Any]:
        payload = pre_llm_call_payload(session_id=f"cs-{name}", platform="subagent", task_id=f"sa-{name}")
        return [text for text in self.ctx.fire("pre_llm_call", **payload) if text]

    def call(self, name: str, tool: str, args: dict[str, Any]) -> dict[str, Any]:
        return self.ctx.call_as_child(
            tool, args, session_id=f"cs-{name}", conversation_id=LEAD_CONV, task_id=f"sa-{name}"
        )

    def state(self, name: str) -> tuple[str, str | None]:
        member = self.core().get_member(self.sid, name)
        assert member is not None
        return member.run_state, member.manager

    def runs(self, name: str | None = None) -> list[tuple[str, str | None]]:
        rows = sorted(self.core().list_member_runs(self.sid, member=name), key=lambda run: run.id)
        return [(run.member, run.end_status if run.ended_at is not None else "open") for run in rows]

    def history(self, *actions: str) -> list[tuple[str, dict[str, Any]]]:
        rows = self.core().list_audit_events(swarm_id=self.sid, limit=500, order="asc")
        return [(row.actor, dict(row.detail)) for row in rows if row.action in actions]


class TestStartByItsManager(LaneHookCase):
    def test_three_levels_work_from_their_first_call(self) -> None:
        self.start("head")
        self.start("coder", by="head")
        self.start("check", by="coder")
        self.assertEqual(self.runs(), [("head", "open"), ("coder", "open"), ("check", "open")])

        read = self.call("check", "swarm_read", {})
        self.assertEqual((read["ok"], read["member"]), (True, "check"))
        self.assertIn("Slice of check.", [post["text"] for post in read["messages"]])
        posted = self.call("check", "swarm_post", {"text": "@coder [checkpoint] looks right."})
        self.assertEqual((posted["author"], posted["mentions"]), ("check", ["coder"]))
        checked_in = self.call(
            "check", "swarm_read", {"action": "checkin", "swarm_id": self.sid, "member": "check"}
        )
        self.assertTrue(checked_in["ok"], checked_in)
        self.assertEqual(self.runs("check"), [("check", "open")])

        self.assertEqual(self.state("check"), ("running", "coder"))
        self.assertEqual(
            self.history("managed_child"),
            [
                (
                    "head",
                    {
                        "child_session_id": "cs-coder",
                        "manager": "head",
                        "member": "coder",
                        "subagent_id": "sa-coder",
                    },
                ),
                (
                    "coder",
                    {
                        "child_session_id": "cs-check",
                        "manager": "coder",
                        "member": "check",
                        "subagent_id": "sa-check",
                    },
                ),
            ],
        )
        self.assertEqual(self.history("member_child"), [])

    def test_the_own_end_and_the_stop_close_the_run_at_each_level(self) -> None:
        self.start("head")
        self.start("coder", by="head")
        self.start("check", by="coder")
        self.own_end("check")
        self.assertEqual(self.runs("check"), [("check", "completed")])
        self.stop("check", by="coder")
        self.stop("coder", by="head", status="failed")
        self.stop("head")
        self.assertEqual(self.runs(), [("head", "completed"), ("coder", "failed"), ("check", "completed")])
        self.assertEqual([self.state(name)[0] for name in ("head", "coder", "check")], ["stopped"] * 3)

    def test_the_manager_continues_its_member_and_the_member_stays_in_the_lane(self) -> None:
        self.start("head")
        self.start("coder", by="head")
        self.stop("coder", by="head")
        self.start("coder", by="head")
        self.assertEqual(self.runs("coder"), [("coder", "completed"), ("coder", "open")])
        self.assertEqual(self.state("coder"), ("running", "head"))
        self.assertEqual(len(self.history("managed_child")), 1)

    def test_a_helper_of_a_managed_member_is_no_member(self) -> None:
        self.start("head")
        self.start("coder", by="head")
        self.start("helper", by="coder", marker="Look it up.")
        self.assertEqual(self.history("member_child")[0][1]["subagent_id"], "sa-helper")
        self.assertEqual(self.call("helper", "swarm_read", {})["error"], "not_bound")


class TestWakesThePanes(LaneHookCase):
    def test_a_start_and_an_end_by_the_manager_and_a_member_that_becomes_direct(self) -> None:
        self.start("head")
        gateway = serve_panes(self)
        for act in (
            lambda: self.start("coder", by="head"),
            lambda: self.own_end("coder"),
            lambda: self.stop("coder", by="head"),
            lambda: self.start("solo"),
            lambda: self.core_that_tells().kill_member(self.sid, "head"),
        ):
            gateway.take()
            act()
            self.assertIn(NEWS, gateway.take())

    def core_that_tells(self) -> SwarmBoard:
        return SwarmBoard(SwarmDB(self.db_path, on_commit=tell_panes), clock=self.ctx.clock)


class TestAnyOtherStart(LaneHookCase):
    """What a start without a marker is today: no Run, no slot, and each call to the Board is refused."""

    def assert_foreign(self, task: str, member: str) -> None:
        self.assertEqual(self.runs(member), [])
        self.assertEqual(self.state(member)[0], "planned")
        self.assertEqual(self.call(task, "swarm_read", {})["error"], "not_bound")
        self.assertEqual(self.call(task, "swarm_post", {"text": "Hello."})["error"], "not_bound")
        refused = self.call(task, "swarm_read", {"action": "checkin", "swarm_id": self.sid, "member": member})
        self.assertEqual(refused["error"], "authorization_error", refused)
        self.assertIn("so it cannot check in", refused["message"])
        self.assertEqual(self.runs(member), [])

    def test_by_another_member(self) -> None:
        self.start("head")
        self.start("free")
        self.start("coder", by="free")
        self.assert_foreign("coder", "coder")

    def test_by_the_manager_of_its_manager(self) -> None:
        self.start("head")
        self.start("coder", by="head")
        self.start("check", by="head")
        self.assert_foreign("check", "check")

    def test_by_its_manager_with_the_marker_of_another_member(self) -> None:
        self.start("head")
        self.start("free", by="head")
        self.assert_foreign("free", "free")

    def test_by_its_manager_without_a_marker(self) -> None:
        self.start("head")
        self.start("coder", by="head", marker="Do the slice of coder.")
        self.assert_foreign("coder", "coder")

    def test_by_a_member_of_another_swarm(self) -> None:
        other = self.start_wave("lead-2", "conv-2")
        self.lead_by(other, coder="head")
        self.spawn("sa-far", "cs-far", parent="lead-2", goal=f"[swarm:{other} member:head] Go.")
        self.start("coder", by="far")
        self.assert_foreign("coder", "coder")
        self.assertEqual([run.member for run in self.core().list_member_runs(other)], ["head"])

    def test_by_its_manager_with_the_marker_of_another_swarm(self) -> None:
        other = self.start_wave("lead-2", "conv-2")
        self.lead_by(other, coder="head")
        self.start("head")
        self.start("coder", by="head", marker=f"[swarm:{other} member:coder] Go.")
        self.assert_foreign("coder", "coder")
        self.assertEqual(self.core().list_member_runs(other), ())

    def test_by_a_manager_whose_run_is_over(self) -> None:
        self.start("head")
        self.stop("head")
        self.start("coder", by="head")
        self.assert_foreign("coder", "coder")

    def test_by_a_manager_that_was_retired_a_moment_ago(self) -> None:
        self.start("head")
        self.core().kill_member(self.sid, "head")
        self.start("coder", by="head")
        self.assert_foreign("coder", "coder")

    def test_retired_between_the_record_of_the_start_and_the_run(self) -> None:
        self.start("head")
        board = self.core()
        self.assertTrue(board.record_managed_child(self.sid, "coder", "sa-coder", "cs-coder", "sa-head"))
        board.kill_member(self.sid, "head")
        with self.assertRaisesRegex(AuthorizationError, "'coder' is not led by the Member that started it"):
            board.bind_member_run(
                self.sid, "coder", RunBinding("sa-coder", "cs-coder", manager_task="sa-head")
            )
        self.assertEqual(self.runs("coder"), [])

    def test_a_later_continue_by_the_manager_does_not_make_a_foreign_child_a_member(self) -> None:
        self.start("head")
        self.start("free")
        self.start("coder", by="free")
        self.start("coder", by="head")
        self.assert_foreign("coder", "coder")

    def test_a_parent_without_an_id_binds_nothing(self) -> None:
        self.start("head")
        self.spawn("sa-coder", "cs-coder", parent="cs-head", goal=f"[swarm:{self.sid} member:coder] Go.")
        self.assert_foreign("coder", "coder")


class TestProtocol(LaneHookCase):
    def section(self) -> str:
        info = prompt_section_info(platform="subagent", conversation_id=LEAD_CONV, session_id="cs-coder")
        return self.ctx.render_prompt_sections(info)["swarm-board.protocol"]

    def test_only_a_swarm_with_a_manager_says_who_else_may_start_a_member(self) -> None:
        with_lanes = self.section().splitlines()
        self.lead_by(coder=None, solo=None, check=None)
        without = self.section()
        self.assertEqual(without, PROTOCOL_TEMPLATE.format(swarm_id=self.sid))
        changed = [line for line in with_lanes if line not in without.splitlines()]
        self.assertEqual(len(changed), 2)
        self.assertTrue(
            changed[0].endswith(
                "Only subagents that the Lead or the leader of that Member started can check in."
            ),
            changed[0],
        )
        self.assertEqual(
            changed[1],
            "- A Member that needs help asks @coordinator for a named colleague. The only subagents that it "
            f"starts are Members that it leads, each with [swarm:{self.sid} member:<name>] in its goal.",
        )


class TestEndsWithItsManager(LaneHookCase):
    def in_process(self, name: str) -> None:
        """What follows happens in this Hermes process, which knows nothing of the others."""
        patch = mock.patch.dict(vars(sys), {"_swarm_board_process": name})
        patch.start()
        self.addCleanup(patch.stop)
        hooks._ACTIVITY.clear()

    def cut(self) -> list[tuple[str, dict[str, Any]]]:
        return [(actor, detail) for actor, detail in self.history("run_stop") if "cut_with" in detail]

    def start_three_levels(self) -> None:
        self.in_process("gateway")
        self.start("head")
        self.start("coder", by="head")
        self.start("solo", by="head")
        self.start("check", by="coder")

    def test_a_stopped_manager_leaves_no_open_run(self) -> None:
        self.start_three_levels()
        # Hermes reports the children of a stopped parent first; their own ends come last or never.
        for name, by in (("check", "coder"), ("coder", "head"), ("solo", "head"), ("head", "")):
            self.stop(name, by=by, status="interrupted", duration_ms=0)
        self.own_end("solo")
        self.assertEqual({status for _, status in self.runs()}, {"interrupted"})
        self.assertEqual(len(self.history("run_stop")), 4)

    def test_the_time_limit_of_a_member_ends_only_its_own_run(self) -> None:
        self.start_three_levels()
        self.stop("solo", by="head", status="timeout")
        self.assertEqual(self.runs("solo"), [("solo", "stale")])
        self.assertEqual([self.state(name)[0] for name in ("head", "coder", "check")], ["running"] * 3)

    def test_after_a_crash_the_next_start_of_the_manager_ends_what_was_cut_at_each_level(self) -> None:
        self.start_three_levels()
        self.start("free")
        self.in_process("gateway-2")
        self.assertEqual({status for _, status in self.runs()}, {"open"})
        self.start("head")
        self.assertEqual(
            self.runs(),
            [
                ("head", "unknown"),
                ("coder", "interrupted"),
                ("solo", "interrupted"),
                ("check", "interrupted"),
                ("free", "open"),
                ("head", "open"),
            ],
        )
        self.assertEqual(
            [(who, row["cut_with"]) for who, row in self.cut()],
            [("coder", "head"), ("check", "coder"), ("solo", "head")],
        )
        self.assertEqual(
            [self.state(name)[0] for name in ("coder", "solo", "check", "free")],
            ["stopped"] * 3 + ["running"],
        )
        self.start("coder", by="head")
        self.assertEqual(self.runs("coder"), [("coder", "interrupted"), ("coder", "open")])

    def test_a_middle_manager_that_the_lead_continues_ends_only_its_own(self) -> None:
        self.start_three_levels()
        self.in_process("gateway-2")
        self.start("coder")
        self.assertEqual([who for who, _ in self.cut()], ["check"])
        self.assertEqual(self.runs("solo"), [("solo", "open")])

    def test_work_that_the_lead_started_in_another_process_goes_on(self) -> None:
        self.in_process("gateway")
        self.start("head")
        self.start("coder", by="head")
        self.stop("coder", by="head")
        self.stop("head")
        self.in_process("command-line")
        self.start("coder")
        self.in_process("gateway")
        self.start("head")
        self.assertEqual((self.runs("coder")[-1], self.cut()), (("coder", "open"), []))

    def test_another_turn_of_the_manager_in_the_same_run_ends_nothing(self) -> None:
        self.start_three_levels()
        self.own_end("head")
        self.turn("head")
        self.assertEqual({status for _, status in self.runs()}, {"open"})

    def test_a_late_binding_of_the_same_run_of_the_manager_ends_nothing(self) -> None:
        self.start_three_levels()
        self.core().bind_member_run(self.sid, "head", RunBinding("sa-head", "cs-head"))
        self.assertEqual({status for _, status in self.runs()}, {"open"})

    def test_a_retired_member_stays_retired_when_its_run_is_cut(self) -> None:
        self.start_three_levels()
        self.core().kill_member(self.sid, "solo")
        self.in_process("gateway-2")
        self.start("head")
        self.assertEqual((self.state("solo")[0], self.runs("solo")), ("killed", [("solo", "interrupted")]))

    def test_the_run_knows_which_run_started_it_and_a_run_of_the_lead_says_nothing(self) -> None:
        self.start("head")
        self.start("coder", by="head")
        head, coder = (detail for _, detail in self.history("run_start"))
        self.assertNotIn("manager_run", head)
        self.assertEqual(coder["manager_run"], head["run_id"])


class TestWhatWasCut(LaneHookCase):
    """After a crash, the first turn of a manager names the Members that were cut off."""

    def crash(self) -> None:
        patch = mock.patch.dict(vars(sys), {"_swarm_board_process": "the next one"})
        patch.start()
        self.addCleanup(patch.stop)
        hooks._ACTIVITY.clear()

    def text(self, name: str) -> str:
        return "\n".join(str(answer["context"]) for answer in self.turn(name))

    def setUp(self) -> None:
        super().setUp()
        self.start("head")
        self.start("coder", by="head")
        self.start("solo", by="head")
        self.start("check", by="coder")

    def test_each_level_reads_once_how_to_continue_its_own_members(self) -> None:
        self.crash()
        self.start("head")
        self.assertEqual(
            self.text("head"),
            "[swarm-board] Hermes ended while Members that you lead were at work, and their Runs are over. "
            "Look at what each one left, then continue it; do not start it again. "
            '@coder: delegate_task(action="continue", subagent_id="sa-coder", message="<next instruction>"); '
            '@solo: delegate_task(action="continue", subagent_id="sa-solo", message="<next instruction>").',
        )
        self.assertEqual(self.text("head"), "")
        self.ctx.clock.advance(60)
        self.start("coder", by="head")
        text = self.text("coder")
        self.assertIn('@check: delegate_task(action="continue", subagent_id="sa-check"', text)
        self.assertNotIn("solo", text)

    def test_nobody_was_cut(self) -> None:
        self.stop("check", by="coder")
        self.stop("coder", by="head")
        self.stop("solo", by="head")
        self.stop("head")
        self.start("head")
        self.assertEqual(self.text("head"), "")

    def test_a_member_that_the_lead_continued_since_then_is_not_named(self) -> None:
        self.crash()
        self.start("head")
        self.start("solo")
        text = self.text("head")
        self.assertIn("@coder", text)
        self.assertNotIn("@solo", text)

    def test_a_later_run_of_the_manager_does_not_say_it_again(self) -> None:
        self.crash()
        self.start("head")
        self.stop("head")
        self.start("head")
        self.assertEqual(self.text("head"), "")

    def test_a_long_list_ends_with_a_count(self) -> None:
        names = [f"m-{n}" for n in range(8)]
        self.core().enlist_members(self.sid, [MemberSpec(name=name, role="worker") for name in names])
        self.lead_by(**dict.fromkeys(names, "solo"))
        for name in names:
            self.start(name, by="solo")
        self.crash()
        self.start("solo")
        text = self.text("solo")
        self.assertEqual((text.count("action="), text.endswith("(+2 more: @m-6, @m-7).")), (6, True), text)


class TestDispatchByAManager(LaneHookCase):
    """The route and the result of delegate_task are those of a dispatch by the Lead."""

    def setUp(self) -> None:
        super().setUp()
        self.ctx.config = {"model": {"default": "lead-m"}, "delegation": MM}
        self.ctx.set_setting("member_models", "main")
        self.start("head")

    def dispatch(self, by: str, *names: str) -> Any:
        args = {
            "tasks": [{"goal": f"[swarm:{self.sid} member:{name}] Go.", "option": "fast"} for name in names]
        }
        ids = {"session_id": f"cs-{by}", "conversation_id": LEAD_CONV, "task_id": f"sa-{by}"}
        sent, _ = self.ctx.apply_tool_request("delegate_task", args, **ids)
        return sent

    def report(self, by: str, sent: Any, *names: str) -> None:
        results = [
            {"task_index": i, "status": "completed", "subagent_id": f"sa-{name}", "model": "answered-m"}
            for i, name in enumerate(names)
        ]
        payload = post_tool_call_payload(
            session_id=f"cs-{by}",
            conversation_id=LEAD_CONV,
            task_id=f"sa-{by}",
            tool_name="delegate_task",
            args=sent,
            result=json.dumps({"results": results, "delegation_id": "deleg-9"}),
        )
        self.ctx.fire("post_tool_call", **payload)

    def test_the_route_of_the_setting_wins_and_the_run_has_it(self) -> None:
        sent = self.dispatch("head", "coder")
        self.assertEqual(sent["tasks"][0]["option"], "general")
        self.start("coder", by="head")
        (run,) = self.core().list_member_runs(self.sid, member="coder")
        self.assertEqual(run.requested_option, "general")
        self.assertEqual(self.history("run_start")[-1][1]["planned_model"], "lead-m")

    def test_the_result_names_the_dispatch_and_the_model(self) -> None:
        sent = self.dispatch("head", "coder")
        self.start("coder", by="head")
        self.stop("coder", by="head")
        self.report("head", sent, "coder")
        self.assertEqual(
            [detail for _, detail in self.history("member_dispatch")],
            [{"member": "coder", "subagent_id": "sa-coder", "delegation_id": "deleg-9", "option": "general"}],
        )
        self.assertEqual(self.history("run_model")[0][1]["model"], "answered-m")
        (run,) = self.core().list_member_runs(self.sid, member="coder")
        self.assertEqual(run.delegation_id, "deleg-9")

    def test_a_member_changes_no_route_and_no_dispatch_of_one_that_it_does_not_lead(self) -> None:
        self.start("free")
        for by, name in (("free", "coder"), ("head", "check"), ("head", "free")):
            with self.subTest(by=by, name=name):
                sent = self.dispatch(by, name)
                self.assertEqual(sent["tasks"][0]["option"], "fast")
                self.report(by, sent, name)
        self.assertEqual(self.history("member_dispatch"), [])


class TestTheLeadActsInALane(LaneHookCase):
    def test_its_continue_keeps_the_manager(self) -> None:
        self.start("head")
        self.start("coder", by="head")
        self.stop("coder", by="head")
        self.start("coder")
        self.assertEqual(self.state("coder"), ("running", "head"))
        self.assertEqual(self.runs("coder"), [("coder", "completed"), ("coder", "open")])
        self.stop("coder")
        self.start("coder", by="head")
        self.assertEqual(self.runs("coder")[2:], [("coder", "open")])
        self.assertEqual(self.history("manager"), [])

    def test_its_own_start_makes_the_member_direct_and_history_says_so(self) -> None:
        self.start("head")
        self.start("coder")
        self.assertEqual(self.state("coder"), ("running", None))
        self.assertEqual(
            self.history("manager"),
            [("coordinator", {"member": "coder", "from": "head", "to": "coordinator", "why": "lead_start"})],
        )
        self.start("coder", by="head", task="second")
        self.assertEqual(self.runs("coder"), [("coder", "open")])
        self.assertEqual(self.call("second", "swarm_read", {})["error"], "not_bound")

    def test_so_does_a_new_start_after_an_earlier_run(self) -> None:
        self.start("head")
        self.start("coder", by="head")
        self.stop("coder", by="head")
        self.start("coder", task="fresh")
        self.assertEqual(self.state("coder"), ("running", None))
        self.assertEqual(len(self.history("manager")), 1)

    def test_and_so_does_a_check_in_of_a_child_that_the_lead_started(self) -> None:
        self.start("head")
        board = self.core()
        board.record_lead_child(
            parent_session_id=LEAD,
            subagent_id="sa-coder",
            child_session_id="cs-coder",
            marker=(self.sid, "coder"),
        )
        self.assertTrue(
            self.call("coder", "swarm_read", {"action": "checkin", "swarm_id": self.sid, "member": "coder"})[
                "ok"
            ]
        )
        self.assertEqual(self.state("coder"), ("running", None))
        self.assertEqual(self.history("manager")[0][1]["why"], "lead_start")

    def test_a_member_of_the_lane_whose_start_failed_to_bind_checks_in_and_stays_in_the_lane(self) -> None:
        self.start("head")
        self.assertTrue(
            self.core().record_managed_child(self.sid, "coder", "sa-coder", "cs-coder", "sa-head")
        )
        self.assertTrue(
            self.call("coder", "swarm_read", {"action": "checkin", "swarm_id": self.sid, "member": "coder"})[
                "ok"
            ]
        )
        self.assertEqual(
            (self.state("coder"), self.runs("coder")), (("running", "head"), [("coder", "open")])
        )

    def test_a_retired_manager_leaves_its_members_to_the_lead(self) -> None:
        self.start("head")
        self.start("coder", by="head")
        self.core().kill_member(self.sid, "head")
        self.assertEqual((self.state("coder"), self.runs("coder")), (("running", None), [("coder", "open")]))
        self.stop("coder", by="head")
        self.start("coder")
        self.assertEqual(self.runs("coder"), [("coder", "completed"), ("coder", "open")])


if __name__ == "__main__":
    unittest.main()
