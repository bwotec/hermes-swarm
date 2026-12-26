"""Hook tests ensuring the dispatch record keeps its ids whatever the task option holds."""

from __future__ import annotations

import json
import unittest
from typing import Any

from swarm_board import register
from swarm_board.api.handlers import ApiContext, dispatch
from swarm_board.core import MEMBER_DISPATCH_ACTION
from tests.hermes.fake_ctx import FakePluginContext, post_tool_call_payload
from tests.hermes.test_hooks import LEAD, LEAD_CONV, HookTestCase, _background

# JSON escapes as they appear in the raw tool-call text; json.loads turns each into lone surrogates.
SURROGATE_ESCAPES: tuple[tuple[str, str], ...] = (
    ("lone_high", "\\ud800"),
    ("lone_low", "\\udc00"),
    ("reversed_pair", "\\udc00\\ud800"),
)
FOUR_BYTE_OPTION = "\U0001f600" * 64


class TestMemberModelsRecordFirst(HookTestCase):
    def _reset(self, name: str) -> str:
        self.db_path = self.root / name / "swarm.db"
        self.ctx = FakePluginContext(db_path=self.db_path)
        register(self.ctx)
        return self.start_swarm()

    def _mk(self, sid: str, member: str) -> str:
        return f"[swarm:{sid} member:{member}] Work."

    def _fire_raw(self, raw_args: str, result: Any) -> None:
        self.ctx.fire(
            "post_tool_call",
            **post_tool_call_payload(
                session_id=LEAD,
                conversation_id=LEAD_CONV,
                tool_name="delegate_task",
                args=json.loads(raw_args),
                result=result,
            ),
        )

    def _dispatch_events(self, sid: str) -> dict[str, dict[str, Any]]:
        events = [
            e.detail
            for e in self.core().list_audit_events(swarm_id=sid, order="asc")
            if e.action == MEMBER_DISPATCH_ACTION
        ]
        by_member = {str(d.get("member")): d for d in events}
        self.assertEqual(len(by_member), len(events), events)
        return by_member

    def _run_options(self, sid: str, member: str) -> list[str | None]:
        return [r.requested_option for r in self.core().list_member_runs(sid, member=member)]

    def _api_options(self, sid: str) -> dict[str, Any]:
        ctx = ApiContext(db_path=self.db_path, clock=self.ctx.clock)
        resp = dispatch(ctx, "GET", f"/swarms/{sid}", {})
        self.assertEqual(resp.status, 200, resp.body)
        return {r["member"]: r["requested_option"] for r in resp.body["runs"]}

    def _assert_refused(self, member: str, sid: str) -> None:
        refused = self.checkin(member, "sa-other", "cs-other", swarm_id=sid)
        self.assertFalse(refused["ok"], refused)
        self.assertIn("was dispatched to another subagent", refused["message"])

    def _assert_surrogate_batch_keeps_both_records(self, label: str, escape: str) -> None:
        sid = self._reset(label)
        self.spawn("sa-other", "cs-other", goal="Other direct child.")
        raw = (
            '{"tasks": ['
            f'{{"goal": {json.dumps(self._mk(sid, "impl-1"))}, "option": "fast{escape}"}}, '
            f'{{"goal": {json.dumps(self._mk(sid, "rev-1"))}, "option": "review"}}'
            "]}"
        )
        self._fire_raw(raw, _background("deleg_bg", ["sa-impl", "sa-rev"]))

        events = self._dispatch_events(sid)
        self.assertEqual(
            events,
            {
                "impl-1": {"member": "impl-1", "subagent_id": "sa-impl", "delegation_id": "deleg_bg"},
                "rev-1": {
                    "member": "rev-1",
                    "subagent_id": "sa-rev",
                    "delegation_id": "deleg_bg",
                    "option": "review",
                },
            },
        )
        self._assert_refused("impl-1", sid)
        self._assert_refused("rev-1", sid)

        self.spawn("sa-impl", "cs-impl", goal="Paraphrased brief.")
        self.spawn("sa-rev", "cs-rev", goal="Paraphrased brief.")
        checked_impl = self.checkin("impl-1", "sa-impl", "cs-impl", swarm_id=sid)
        self.assertTrue(checked_impl["ok"], checked_impl)
        checked_rev = self.checkin("rev-1", "sa-rev", "cs-rev", swarm_id=sid)
        self.assertTrue(checked_rev["ok"], checked_rev)
        self.assertEqual(self._run_options(sid, "impl-1"), [None])
        self.assertEqual(self._run_options(sid, "rev-1"), ["review"])

    def test_lone_high_surrogate_option_keeps_both_dispatch_records(self) -> None:
        self._assert_surrogate_batch_keeps_both_records("lone_high", "\\ud800")

    def test_other_surrogate_options_keep_both_dispatch_records(self) -> None:
        for label, escape in SURROGATE_ESCAPES[1:]:
            with self.subTest(case=label):
                self._assert_surrogate_batch_keeps_both_records(label, escape)

    def test_option_over_audit_budget_is_dropped_and_ids_kept(self) -> None:
        sid = self._reset("long-id")
        long_id = "s" * 4000
        self.spawn("sa-other", "cs-other", goal="Other direct child.")
        self._fire_raw(
            json.dumps({"tasks": [{"goal": self._mk(sid, "impl-1"), "option": FOUR_BYTE_OPTION}]}),
            _background("deleg_long", [long_id]),
        )

        events = self._dispatch_events(sid)
        self.assertEqual(
            events,
            {"impl-1": {"member": "impl-1", "subagent_id": long_id, "delegation_id": "deleg_long"}},
        )
        self._assert_refused("impl-1", sid)
        self.spawn(long_id, "cs-long", goal="Paraphrased brief.")
        checked = self.checkin("impl-1", long_id, "cs-long", swarm_id=sid)
        self.assertTrue(checked["ok"], checked)
        self.assertEqual(self._run_options(sid, "impl-1"), [None])

    def test_four_byte_option_with_short_subagent_id_is_stored(self) -> None:
        sid = self._reset("short-id")
        self._fire_raw(
            json.dumps({"tasks": [{"goal": self._mk(sid, "impl-1"), "option": FOUR_BYTE_OPTION}]}),
            _background("deleg_short", ["sa-impl"]),
        )
        events = self._dispatch_events(sid)
        self.assertEqual(events["impl-1"]["option"], FOUR_BYTE_OPTION)
        self.assertEqual(events["impl-1"]["subagent_id"], "sa-impl")
        self.assertEqual(events["impl-1"]["delegation_id"], "deleg_short")
        self.spawn("sa-impl", "cs-impl", goal="Paraphrased brief.")
        checked = self.checkin("impl-1", "sa-impl", "cs-impl", swarm_id=sid)
        self.assertTrue(checked["ok"], checked)
        self.assertEqual(self._run_options(sid, "impl-1"), [FOUR_BYTE_OPTION])

    def test_ordinary_option_reaches_record_and_run(self) -> None:
        sid = self._reset("ordinary")
        self.spawn("sa-impl", "cs-impl", goal=self._mk(sid, "impl-1"))
        self._fire_raw(
            json.dumps({"tasks": [{"goal": self._mk(sid, "impl-1"), "option": "fast"}]}),
            _background("deleg_fast", ["sa-impl"]),
        )
        self.assertEqual(
            self._dispatch_events(sid),
            {
                "impl-1": {
                    "member": "impl-1",
                    "subagent_id": "sa-impl",
                    "delegation_id": "deleg_fast",
                    "option": "fast",
                }
            },
        )
        self.assertEqual(self._run_options(sid, "impl-1"), ["fast"])
        self.assertEqual(self._api_options(sid), {"impl-1": "fast"})


if __name__ == "__main__":
    unittest.main()
