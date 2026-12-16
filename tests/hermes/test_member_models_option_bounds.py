"""Hook, board, and API bounds tests for Item A: storable route-name validation."""

from __future__ import annotations

import json
import unittest
from typing import Any

from swarm_board import register
from swarm_board.api.handlers import ApiContext, dispatch
from swarm_board.core import MEMBER_DISPATCH_ACTION, MemberDispatch
from tests.hermes.fake_ctx import FakePluginContext, post_tool_call_payload
from tests.hermes.test_hooks import LEAD, LEAD_CONV, HookTestCase, _background

REJECTED_OPTIONS: tuple[tuple[str, str], ...] = (
    ("len65", "a" * 65),
    ("len5000", "x" * 5000),
    ("newline", "fast\nnext"),
    ("control", "fast\x00\x1b[31m"),
)


class TestMemberModelsOptionBounds(HookTestCase):
    def _reset(self, name: str) -> str:
        self.db_path = self.root / name / "swarm.db"
        self.ctx = FakePluginContext(db_path=self.db_path)
        register(self.ctx)
        return self.start_swarm()

    def _mk(self, sid: str, member: str) -> str:
        return f"[swarm:{sid} member:{member}] Work."

    def _fire_del(self, args: Any, result: Any) -> None:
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

    def _dispatch_events(self, sid: str) -> list[dict[str, Any]]:
        return [
            e.detail
            for e in self.core().list_audit_events(swarm_id=sid, order="asc")
            if e.action == MEMBER_DISPATCH_ACTION
        ]

    def _run_options(self, sid: str, member: str) -> list[str | None]:
        return [r.requested_option for r in self.core().list_member_runs(sid, member=member)]

    def _swarm_detail(self, sid: str) -> dict[str, Any]:
        ctx = ApiContext(db_path=self.db_path, clock=self.ctx.clock)
        resp = dispatch(ctx, "GET", f"/swarms/{sid}", {})
        self.assertEqual(resp.status, 200, resp.body)
        return resp.body

    def test_rejected_options_stay_untruncated_preserve_refusal_and_drop_option(self) -> None:
        ctrl_sid = self._reset("control-short")
        self.spawn("sa-impl", "cs-impl", goal="Markerless child.")
        self.spawn("sa-other", "cs-other", goal="Other direct child.")
        self._fire_del(
            {"tasks": [{"goal": self._mk(ctrl_sid, "impl-1"), "option": "fast"}]},
            _background("deleg_ctrl", ["sa-impl"]),
        )
        control_refusal = self.checkin("impl-1", "sa-other", "cs-other", swarm_id=ctrl_sid)
        self.assertFalse(control_refusal["ok"], control_refusal)
        self.assertIn("was dispatched to another subagent", control_refusal["message"])

        for label, bad_opt in REJECTED_OPTIONS:
            with self.subTest(case=label):
                sid = self._reset(label)
                self.spawn("sa-impl", "cs-impl", goal="Markerless child.")
                self.spawn("sa-rev", "cs-rev", goal=self._mk(sid, "rev-1"))
                self.spawn("sa-other", "cs-other", goal="Other direct child.")
                self._fire_del(
                    {
                        "tasks": [
                            {"goal": self._mk(sid, "impl-1"), "option": bad_opt},
                            {"goal": self._mk(sid, "rev-1"), "option": bad_opt},
                        ]
                    },
                    _background("deleg_bg", ["sa-impl", "sa-rev"]),
                )
                events = self._dispatch_events(sid)
                self.assertEqual(len(events), 2, events)
                for detail in events:
                    self.assertNotIn("_truncated", detail)
                    self.assertEqual(set(detail), {"member", "subagent_id", "delegation_id"})

                refused = self.checkin("impl-1", "sa-other", "cs-other", swarm_id=sid)
                self.assertEqual(refused, control_refusal)

                checked = self.checkin("impl-1", "sa-impl", "cs-impl", swarm_id=sid)
                self.assertTrue(checked["ok"], checked)
                self.assertEqual(self._run_options(sid, "impl-1"), [None])
                self.assertEqual(self._run_options(sid, "rev-1"), [None])
                if label == "len5000":
                    body_json = json.dumps(self._swarm_detail(sid))
                    self.assertNotIn("x" * 5000, body_json)
                    self.assertNotIn("x" * 65, body_json)

    def test_64_char_option_is_stored_and_exposed_and_board_validates_directly(self) -> None:
        sid = self._reset("len64")
        opt64 = "r" * 64
        self.spawn("sa-impl", "cs-impl", goal=self._mk(sid, "impl-1"))
        self._fire_del(
            {"tasks": [{"goal": self._mk(sid, "impl-1"), "option": opt64}]},
            _background("deleg_64", ["sa-impl"]),
        )
        events = self._dispatch_events(sid)
        self.assertEqual(len(events), 1, events)
        self.assertEqual(events[0]["option"], opt64)
        self.assertEqual(self._run_options(sid, "impl-1"), [opt64])
        runs = {r["member"]: r["requested_option"] for r in self._swarm_detail(sid)["runs"]}
        self.assertEqual(runs, {"impl-1": opt64})

        self.spawn("sa-rev", "cs-rev", goal=self._mk(sid, "rev-1"))
        bad = MemberDispatch(
            member="rev-1", subagent_id="sa-rev", delegation_id="deleg_direct", option="x" * 5000
        )
        self.core().record_member_dispatches(sid, [bad])
        rev_ev = [d for d in self._dispatch_events(sid) if d.get("member") == "rev-1" or "_truncated" in d]
        self.assertEqual(
            rev_ev, [{"member": "rev-1", "subagent_id": "sa-rev", "delegation_id": "deleg_direct"}]
        )
        self.assertEqual(self._run_options(sid, "rev-1"), [None])


if __name__ == "__main__":
    unittest.main()
