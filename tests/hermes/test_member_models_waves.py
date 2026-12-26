"""Wave, re-dispatch, continuation, and idempotency tests for requested_option."""

from __future__ import annotations

import json
import unittest
from typing import Any

from swarm_board.core import MEMBER_DISPATCH_ACTION, ConflictError, MemberDispatch, RunBinding
from tests.hermes.fake_ctx import post_tool_call_payload, subagent_stop_payload
from tests.hermes.test_hooks import LEAD, LEAD_CONV, HookTestCase, _background


def _sync(delegation_id: str, subagent_id: str) -> str:
    return json.dumps(
        {
            "delegation_id": delegation_id,
            "live_transcripts": [],
            "note": "ran synchronously",
            "results": [
                {"task_index": 0, "subagent_id": subagent_id, "status": "completed", "summary": "ok"}
            ],
            "total_duration_seconds": 1.0,
        }
    )


class TestMemberModelsWaves(HookTestCase):
    def mk(self, sid: str, member: str) -> str:
        return f"[swarm:{sid} member:{member}] Work."

    def task_args(self, sid: str, member: str, option: str | None = None) -> dict[str, Any]:
        task: dict[str, Any] = {"goal": self.mk(sid, member)}
        if option is not None:
            task["option"] = option
        return {"tasks": [task]}

    def fire_del(self, args: Any, result: Any) -> None:
        self.ctx.fire(
            "post_tool_call",
            **post_tool_call_payload(
                session_id=LEAD,
                conversation_id=LEAD_CONV,
                tool_name="delegate_task",
                args=args,
                result=result,
            ),
        )

    def stop_run(self, child_session_id: str) -> None:
        self.ctx.fire(
            "subagent_stop",
            **subagent_stop_payload(parent_session_id=LEAD, child_session_id=child_session_id),
        )

    def run_options(self, sid: str, member: str) -> list[str | None]:
        return [r.requested_option for r in self.core().list_member_runs(sid, member=member)]

    def test_wave_two_new_subagent_records_option_in_background_and_sync(self) -> None:
        sid = self.start_swarm()
        # Background Wave 1 ("a") -> Wave 2 new subagent ("c"), Wave 2 starts before post_tool_call.
        self.spawn("sa-bg1", "cs-bg1", goal=self.mk(sid, "impl-1"))
        self.fire_del(self.task_args(sid, "impl-1", "a"), _background("d-bg1", ["sa-bg1"]))
        self.stop_run("cs-bg1")
        self.spawn("sa-bg2", "cs-bg2", goal=self.mk(sid, "impl-1"))
        self.fire_del(self.task_args(sid, "impl-1", "c"), _background("d-bg2", ["sa-bg2"]))
        self.assertEqual(self.run_options(sid, "impl-1"), ["a", "c"])

        # Sync Wave 1 ("a") -> Wave 2 new subagent ("c"), Wave 2 starts and stops before post_tool_call.
        self.spawn("sa-sy1", "cs-sy1", goal=self.mk(sid, "rev-1"))
        self.stop_run("cs-sy1")
        self.fire_del(self.task_args(sid, "rev-1", "a"), _sync("d-sy1", "sa-sy1"))
        self.spawn("sa-sy2", "cs-sy2", goal=self.mk(sid, "rev-1"))
        self.stop_run("cs-sy2")
        self.fire_del(self.task_args(sid, "rev-1", "c"), _sync("d-sy2", "sa-sy2"))
        self.assertEqual(self.run_options(sid, "rev-1"), ["a", "c"])

    def test_update_targets_newest_run_only_for_same_and_new_subagent(self) -> None:
        sid = self.start_swarm()
        # Same subagent: Run 1 ends with None, Run 2 opens with None, then dispatch delivers "c".
        self.spawn("sa-1", "cs-1", goal=self.mk(sid, "impl-1"))
        self.stop_run("cs-1")
        self.spawn("sa-1", "cs-1", goal=self.mk(sid, "impl-1"))
        self.fire_del(self.task_args(sid, "impl-1", "c"), _background("d-same", ["sa-1"]))
        self.assertEqual(self.run_options(sid, "impl-1"), [None, "c"])

        # New subagent: Wave 1 ends with None, Wave 2 binds sa-2 before post_tool_call delivers "c".
        self.spawn("sa-r1", "cs-r1", goal=self.mk(sid, "rev-1"))
        self.fire_del(self.task_args(sid, "rev-1"), _background("d-r1", ["sa-r1"]))
        self.stop_run("cs-r1")
        self.spawn("sa-r2", "cs-r2", goal=self.mk(sid, "rev-1"))
        self.fire_del(self.task_args(sid, "rev-1", "c"), _background("d-r2", ["sa-r2"]))
        self.assertEqual(self.run_options(sid, "rev-1"), [None, "c"])

    def test_existing_run_option_is_never_overwritten(self) -> None:
        sid = self.start_swarm()
        self.spawn("sa-1", "cs-1", goal=self.mk(sid, "impl-1"))
        self.fire_del(self.task_args(sid, "impl-1", "a"), _background("d1", ["sa-1"]))
        self.assertEqual(self.run_options(sid, "impl-1"), ["a"])

        self.fire_del(self.task_args(sid, "impl-1", "b"), _background("d2", ["sa-1"]))
        self.assertEqual(self.run_options(sid, "impl-1"), ["a"])
        self.core().record_member_dispatches(sid, [MemberDispatch("impl-1", "sa-1", "d3", "z")])
        self.assertEqual(self.run_options(sid, "impl-1"), ["a"])

    def test_first_run_inherits_option_and_continue_run_stays_null(self) -> None:
        sid = self.start_swarm()
        self.fire_del(self.task_args(sid, "impl-1", "a"), _background("d1", ["sa-1"]))
        self.assertEqual(self.core().list_member_runs(sid, member="impl-1"), ())

        self.spawn("sa-1", "cs-1", goal=self.mk(sid, "impl-1"))
        self.assertEqual(self.run_options(sid, "impl-1"), ["a"])
        self.stop_run("cs-1")

        self.spawn("sa-1", "cs-1", goal=self.mk(sid, "impl-1"))
        self.assertEqual(self.run_options(sid, "impl-1"), ["a", None])

    def test_second_wave_while_first_run_open_does_not_inherit_prior_option(self) -> None:
        sid = self.start_swarm()
        self.fire_del(self.task_args(sid, "impl-1", "a"), _background("w1", ["sa-1"]))
        self.spawn("sa-1", "cs-1", goal=self.mk(sid, "impl-1"))
        self.fire_del(self.task_args(sid, "impl-1", "c"), _background("w2", ["sa-2"]))
        self.spawn("sa-2", "cs-2", goal=self.mk(sid, "impl-1"))
        with self.assertRaises(ConflictError):
            self.core().bind_member_run(
                sid, "impl-1", RunBinding("sa-2", "cs-2", parent_session_id=LEAD), supersede_open=True
            )
        self.assertEqual(self.run_options(sid, "impl-1"), ["a"])

        self.stop_run("cs-1")
        self.spawn("sa-2", "cs-2", goal=self.mk(sid, "impl-1"))
        runs = [
            (r.subagent_id, r.requested_option) for r in self.core().list_member_runs(sid, member="impl-1")
        ]
        self.assertEqual(runs, [("sa-1", "a"), ("sa-2", None)])

    def test_option_change_alone_updates_dispatch_before_first_run(self) -> None:
        sid = self.start_swarm()
        result = _background("d1", ["sa-1"])
        self.fire_del(self.task_args(sid, "impl-1", "fast"), result)
        self.fire_del(self.task_args(sid, "impl-1", "deep"), result)
        events = self.core().list_audit_events(swarm_id=sid, order="asc")
        options = [e.detail.get("option") for e in events if e.action == MEMBER_DISPATCH_ACTION]
        self.assertEqual(options, ["fast", "deep"])
        self.spawn("sa-1", "cs-1", goal=self.mk(sid, "impl-1"))
        self.assertEqual(self.run_options(sid, "impl-1"), ["deep"])

    def test_duplicate_post_tool_call_leaves_db_and_history_unchanged(self) -> None:
        sid = self.start_swarm()
        self.spawn("sa-1", "cs-1", goal=self.mk(sid, "impl-1"))
        args = self.task_args(sid, "impl-1", "a")
        result = _background("d1", ["sa-1"])
        self.fire_del(args, result)
        self.assertEqual(self.run_options(sid, "impl-1"), ["a"])

        before = self.dump()
        self.fire_del(args, result)
        self.assertEqual(self.dump(), before)
        self.assertEqual(self.run_options(sid, "impl-1"), ["a"])
        events = [
            e
            for e in self.core().list_audit_events(swarm_id=sid)
            if e.action == MEMBER_DISPATCH_ACTION and e.detail.get("member") == "impl-1"
        ]
        self.assertEqual(len(events), 1)


if __name__ == "__main__":
    unittest.main()
