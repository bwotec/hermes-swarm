"""#152: pre_llm_call records one lead_turn row after building the unchanged Lead summary."""

from __future__ import annotations

import sqlite3
import time
import unittest
from contextlib import closing
from typing import Any
from unittest import mock

from swarm_board.core.models import COORDINATOR_NAME, MessageDraft
from swarm_board.core.projection import StallInfo, detect_stall, read_snapshot
from swarm_board.hermes import hooks
from swarm_board.hermes.hooks import lead_summary
from tests.hermes.fake_ctx import pre_llm_call_payload
from tests.hermes.test_hooks import LEAD, HookTestCase
from tests.hermes.test_route_and_model_r4_fixes import _hold_begin_immediate, _optional_writes_skipped

STALL_SECONDS = 10 * 60


class TestLeadTurnHook(HookTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.sid = self.start_swarm()
        self.ctx.clock.advance(STALL_SECONDS)

    def lead_turn(self, **overrides: Any) -> Any:
        payload = pre_llm_call_payload(session_id=overrides.pop("session_id", LEAD), **overrides)
        (result,) = self.ctx.fire("pre_llm_call", **payload)
        return result

    def expected_summary(self) -> str:
        snapshot = read_snapshot(self.core().db, self.sid)
        assert snapshot is not None
        text = lead_summary(snapshot, now=int(self.ctx.clock()), stall_minutes=10)
        assert text is not None
        return text

    def stall(self) -> StallInfo:
        snapshot = read_snapshot(self.core().db, self.sid)
        assert snapshot is not None
        return detect_stall(snapshot, now=int(self.ctx.clock()))

    def lead_turn_rows(self) -> list[sqlite3.Row]:
        with closing(sqlite3.connect(self.db_path)) as conn:
            conn.row_factory = sqlite3.Row
            return conn.execute(
                "SELECT * FROM audit_events WHERE swarm_id = ? AND action = 'lead_turn' ORDER BY id",
                (self.sid,),
            ).fetchall()

    def test_recording_turn_returns_the_same_summary_and_inserts_one_row(self) -> None:
        before = self.core().get_swarm(self.sid)
        assert before is not None
        snapshot = read_snapshot(self.core().db, self.sid)
        assert snapshot is not None
        observed = snapshot.last_activity_at
        expected = self.expected_summary()
        now = int(self.ctx.clock())
        result = self.lead_turn()
        self.assertEqual(result, {"context": expected})
        rows = self.lead_turn_rows()
        self.assertEqual(len(rows), 1)
        self.assertEqual(
            (rows[0]["actor"], rows[0]["at"], rows[0]["detail_redacted_json"]),
            (
                COORDINATOR_NAME,
                now,
                '{"evidence_seq":null,"next_actor":"coordinator","reason":"no_activity",'
                f'"stall_since":{observed}}}',
            ),
        )
        after = self.core().get_swarm(self.sid)
        assert after is not None
        self.assertEqual((after.rev, after.updated_at), (before.rev + 1, now))
        info = self.stall()
        self.assertEqual((info.stalled, info.needs_you, info.lead_turn_at), (True, False, now))

    def test_a_second_turn_inside_the_window_keeps_the_heading_and_text(self) -> None:
        expected = self.expected_summary()
        first = self.lead_turn()
        self.assertIsInstance(first, dict, first)
        self.assertEqual(first["context"], expected)
        self.assertTrue(first["context"].splitlines()[0].endswith(" needs you:"))
        after_first = self.core().get_swarm(self.sid)
        assert after_first is not None

        second = self.lead_turn()
        self.assertEqual(second, first)
        self.assertEqual(len(self.lead_turn_rows()), 1)
        after_second = self.core().get_swarm(self.sid)
        assert after_second is not None
        self.assertEqual(
            (after_second.rev, after_second.updated_at), (after_first.rev, after_first.updated_at)
        )

    def test_a_run_unconfirmed_stall_writes_nothing(self) -> None:
        self.spawn("sa-0-impl", "child-impl", goal=f"[swarm:{self.sid} member:impl-1] Work.")
        self.ctx.clock.advance(30 * 60)
        before = self.core().get_swarm(self.sid)
        assert before is not None
        result = self.lead_turn()
        self.assertIsInstance(result, dict, result)
        self.assertEqual(len(self.lead_turn_rows()), 0)
        after = self.core().get_swarm(self.sid)
        assert after is not None
        self.assertEqual(after.rev, before.rev)
        info = self.stall()
        self.assertEqual((info.stalled, info.reason, info.needs_you), (True, "run_unconfirmed", False))

    def test_a_closed_swarm_writes_nothing(self) -> None:
        closed = self.ctx.call_as_lead(
            "swarm_admin", {"action": "close"}, session_id=LEAD, conversation_id="lead-conv-1"
        )
        self.assertTrue(closed["ok"], closed)
        self.assertIsNone(self.lead_turn())
        self.assertEqual(self.lead_turn_rows(), [])

    def test_a_non_lead_or_subagent_turn_writes_nothing(self) -> None:
        before = self.core().get_swarm(self.sid)
        assert before is not None
        self.assertIsNone(self.lead_turn(session_id="another-lead"))
        self.assertIsNone(self.lead_turn(platform="subagent", parent_session_id=LEAD))
        self.assertIsNone(self.lead_turn(parent_session_id=LEAD))
        self.assertEqual(self.lead_turn_rows(), [])
        after = self.core().get_swarm(self.sid)
        assert after is not None
        self.assertEqual(after.rev, before.rev)

    def test_activity_moving_before_the_write_refuses_without_changing_the_summary(self) -> None:
        expected = self.expected_summary()
        original = hooks.lead_summary

        def stale_then_activity(snapshot: Any, **given: Any) -> str | None:
            text = original(snapshot, **given)
            self.core().post_message(self.sid, MessageDraft(author=COORDINATOR_NAME, text="new activity"))
            return text

        with mock.patch.object(hooks, "lead_summary", side_effect=stale_then_activity):
            result = self.lead_turn()
        self.assertEqual(result, {"context": expected})
        self.assertEqual(self.lead_turn_rows(), [])
        self.ctx.clock.advance(STALL_SECONDS)
        self.assertTrue(self.stall().needs_you)

    def test_busy_store_skips_the_write_and_keeps_needs_you_until_the_next_turn(self) -> None:
        expected = self.expected_summary()
        skipped_before = _optional_writes_skipped(self)
        with _hold_begin_immediate(self.db_path, max_hold_s=0.6) as (_release, released):
            started = time.monotonic()
            result = self.lead_turn()
            elapsed_ms = (time.monotonic() - started) * 1000.0
            held = not released.is_set()
        self.assertEqual(result, {"context": expected})
        self.assertLess(elapsed_ms, 250.0)
        self.assertTrue(held, "BEGIN IMMEDIATE expired before the hook returned")
        self.assertEqual(_optional_writes_skipped(self) - skipped_before, 1)
        self.assertEqual(self.lead_turn_rows(), [])
        self.assertTrue(self.stall().needs_you)

        again = self.lead_turn()
        self.assertEqual(again, {"context": expected})
        self.assertEqual(len(self.lead_turn_rows()), 1)
        self.assertEqual(_optional_writes_skipped(self) - skipped_before, 1)
        info = self.stall()
        self.assertEqual(
            (info.stalled, info.needs_you, info.lead_turn_at), (True, False, int(self.ctx.clock()))
        )


if __name__ == "__main__":
    unittest.main()
