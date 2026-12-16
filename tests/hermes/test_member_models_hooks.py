"""Hook tests for Lead-model capture and requested_option capture."""

from __future__ import annotations

import json
import unittest
from typing import Any

from swarm_board import register
from swarm_board.api.handlers import ApiContext, dispatch
from swarm_board.core import MEMBER_DISPATCH_ACTION
from swarm_board.hermes.config import remembered_lead_model
from swarm_board.hermes.hooks import _storage_scope
from tests.hermes.fake_ctx import post_tool_call_payload, pre_llm_call_payload, subagent_stop_payload
from tests.hermes.test_hooks import LEAD, LEAD_CONV, HookTestCase, _background, _CountingConfigCtx


class TestMemberModelsHooks(HookTestCase):
    def mk(self, sid: str, member: str) -> str:
        return f"[swarm:{sid} member:{member}] Work."

    def fire_del(self, args: Any, result: Any, *, session: str = LEAD) -> None:
        self.ctx.fire(
            "post_tool_call",
            **post_tool_call_payload(
                session_id=session,
                conversation_id=LEAD_CONV,
                tool_name="delegate_task",
                args=args,
                result=result,
            ),
        )

    def run_options(self, sid: str, member: str) -> list[str | None]:
        return [r.requested_option for r in self.core().list_member_runs(sid, member=member)]

    def api_runs(self, sid: str) -> list[dict[str, Any]]:
        ctx = ApiContext(db_path=self.db_path, clock=self.ctx.clock)
        resp = dispatch(ctx, "GET", f"/swarms/{sid}", {})
        self.assertEqual(resp.status, 200, resp.body)
        runs: list[dict[str, Any]] = resp.body["runs"]
        return runs

    def test_background_dispatch_captures_requested_option_and_api_serializes_it(self) -> None:
        sid = self.start_swarm()
        self.spawn("sa-impl", "cs-impl", goal=self.mk(sid, "impl-1"))
        self.spawn("sa-rev", "cs-rev", goal=self.mk(sid, "rev-1"))
        args = {
            "tasks": [
                {"goal": self.mk(sid, "impl-1"), "option": "fast"},
                {"goal": self.mk(sid, "rev-1")},
            ]
        }
        self.fire_del(args, _background("deleg_bg", ["sa-impl", "sa-rev"]))
        self.assertEqual(self.run_options(sid, "impl-1"), ["fast"])
        self.assertEqual(self.run_options(sid, "rev-1"), [None])
        serialized = {r["member"]: r["requested_option"] for r in self.api_runs(sid)}
        self.assertEqual(serialized, {"impl-1": "fast", "rev-1": None})

    def test_synchronous_dispatch_captures_requested_option_and_drops_refused_option(self) -> None:
        started = self.ctx.call_as_lead(
            "swarm_admin",
            {
                "action": "start",
                "title": "Sync",
                "members": [
                    {"name": "impl-1", "role": "worker"},
                    {"name": "rev-1", "role": "verifier"},
                    {"name": "ref-1", "role": "worker"},
                ],
            },
            session_id=LEAD,
            conversation_id=LEAD_CONV,
        )
        self.assertTrue(started["ok"], started)
        sid = str(started["swarm_id"])
        self.spawn("sa-s0", "cs-s0", goal=self.mk(sid, "impl-1"))
        self.spawn("sa-s1", "cs-s1", goal=self.mk(sid, "rev-1"))
        for cs in ("cs-s0", "cs-s1"):
            stop = subagent_stop_payload(parent_session_id=LEAD, child_session_id=cs)
            self.ctx.fire("subagent_stop", **stop)
        args = {
            "tasks": [
                {"goal": self.mk(sid, "impl-1"), "option": "fast"},
                {"goal": self.mk(sid, "rev-1")},
                {"goal": self.mk(sid, "ref-1"), "option": "cheap"},
            ]
        }
        result = {
            "delegation_id": "deleg_sync",
            "live_transcripts": [],
            "note": "ran synchronously",
            "results": [
                {"task_index": 0, "subagent_id": "sa-s0", "status": "completed", "summary": "ok"},
                {"task_index": 1, "subagent_id": "sa-s1", "status": "completed", "summary": "ok"},
                {"task_index": 2, "status": "error", "error": "refused", "summary": None},
            ],
            "total_duration_seconds": 1.2,
        }
        self.fire_del(args, json.dumps(result))
        self.assertEqual(self.run_options(sid, "impl-1"), ["fast"])
        self.assertEqual(self.run_options(sid, "rev-1"), [None])
        self.assertEqual(self.run_options(sid, "ref-1"), [])
        ref_events = [
            e.detail
            for e in self.core().list_audit_events(swarm_id=sid)
            if e.action == MEMBER_DISPATCH_ACTION and e.detail.get("member") == "ref-1"
        ]
        self.assertEqual(len(ref_events), 1)
        self.assertIsNone(ref_events[0]["subagent_id"])
        self.assertNotIn("option", ref_events[0])

    def test_result_before_checkin_inherits_requested_option(self) -> None:
        sid = self.start_swarm()
        self.spawn("sa-ci", "cs-ci", goal="Markerless child.")
        args = {"tasks": json.dumps([{"goal": self.mk(sid, "impl-1"), "option": "fast"}])}
        self.fire_del(args, _background("deleg_ci", ["sa-ci"]))
        self.assertEqual(self.core().list_member_runs(sid, member="impl-1"), ())
        checked = self.checkin("impl-1", "sa-ci", "cs-ci", swarm_id=sid)
        self.assertTrue(checked["ok"], checked)
        self.assertEqual(self.run_options(sid, "impl-1"), ["fast"])
        serialized = {r["member"]: r["requested_option"] for r in self.api_runs(sid)}
        self.assertEqual(serialized, {"impl-1": "fast"})

    def test_noop_and_duplicate_deliveries_leave_database_unchanged(self) -> None:
        sid = self.start_swarm()
        self.spawn("sa-impl", "cs-impl", goal=self.mk(sid, "impl-1"))
        impl_args = {"tasks": [{"goal": self.mk(sid, "impl-1"), "option": "fast"}]}
        impl_result = _background("deleg_ok", ["sa-impl"])
        self.fire_del(impl_args, impl_result)
        self.assertEqual(self.run_options(sid, "impl-1"), ["fast"])
        self.spawn("sa-unm", "cs-unm", goal="Unmarked work.")

        before = self.dump()
        rev_args = {"tasks": [{"goal": self.mk(sid, "rev-1"), "option": "fast"}]}
        self.fire_del(rev_args, json.dumps({"error": "concurrency limit"}))
        self.fire_del(rev_args, json.dumps({"status": "error", "error": "refused"}))
        self.fire_del(
            {"tasks": [{"goal": "Unmarked work.", "option": "fast"}]},
            _background("deleg_unm", ["sa-unm"]),
        )
        self.fire_del(rev_args, _background("deleg_other", ["sa-other"]), session="other-lead")
        self.fire_del(impl_args, impl_result)
        self.assertEqual(self.dump(), before)

        # Legacy single top-level goal never reads an option (option exists only in tasks[i]).
        self.spawn("sa-rev", "cs-rev", goal=self.mk(sid, "rev-1"))
        self.fire_del(
            {"goal": self.mk(sid, "rev-1"), "option": "fast"},
            _background("deleg_leg", ["sa-rev"]),
        )
        self.assertEqual(self.run_options(sid, "rev-1"), [None])

    def test_pre_llm_call_without_swarm_remembers_lead_model_without_io_or_subagent_overwrite(self) -> None:
        reads: list[str] = []
        counting = _CountingConfigCtx(db_path=self.db_path, reads=reads)
        register(counting)
        lead_sid = "lead-no-swarm-model-66"
        lead_payload = {**pre_llm_call_payload(session_id=lead_sid), "model": "lead-live-m"}
        self.assertEqual(counting.fire("pre_llm_call", **lead_payload), [None])
        self.assertEqual(reads, [])
        self.assertFalse(self.db_path.exists())
        self.assertEqual(list(self.root.iterdir()), [])
        self.assertEqual(remembered_lead_model(_storage_scope(counting), lead_sid), "lead-live-m")

        sub_same = {
            **pre_llm_call_payload(session_id=lead_sid, platform="subagent"),
            "model": "sub-model-1",
        }
        sub_parent = {
            **pre_llm_call_payload(session_id=lead_sid, platform="cli", parent_session_id=lead_sid),
            "model": "sub-model-2",
        }
        sub_own = {
            **pre_llm_call_payload(
                session_id="sub-no-swarm-66", platform="subagent", parent_session_id=lead_sid
            ),
            "model": "sub-model-3",
        }
        for payload in (sub_same, sub_parent, sub_own):
            self.assertEqual(counting.fire("pre_llm_call", **payload), [None])
        self.assertEqual(reads, [])
        self.assertFalse(self.db_path.exists())
        self.assertEqual(remembered_lead_model(_storage_scope(counting), lead_sid), "lead-live-m")
        self.assertIsNone(remembered_lead_model(_storage_scope(counting), "sub-no-swarm-66"))


if __name__ == "__main__":
    unittest.main()
