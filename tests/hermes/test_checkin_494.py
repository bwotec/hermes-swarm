"""Check-in recovers a missed binding only for the assigned task and slot."""

import sqlite3
from pathlib import Path
from unittest.mock import patch

from swarm_board.core import MemberDispatch, RunBinding, SwarmBoard
from tests.hermes.test_hooks import HookTestCase


class TestMarkerCheckin(HookTestCase):
    def test_missed_bind_allows_only_the_brief_slot(self) -> None:
        sid = self.start_swarm()
        with patch.object(SwarmBoard, "bind_member_run", side_effect=sqlite3.OperationalError("busy")):
            self.spawn("sa-a", "child-a", goal=f"[swarm:{sid} member:impl-1] Build.")
        self.assertEqual(self.core().list_member_runs(sid), ())
        refused = self.checkin("rev-1", "sa-a", "child-a", swarm_id=sid)
        self.assertEqual(refused.get("error"), "authorization_error", refused)
        self.assertIn(f'swarm_read(action="checkin", swarm_id="{sid}", member="impl-1")', refused["message"])
        self.assertEqual(self.core().list_member_runs(sid), ())
        self.assertTrue(self.checkin("impl-1", "sa-a", "child-a", swarm_id=sid)["ok"])
        runs = self.core().list_member_runs(sid, member="impl-1")
        self.assertEqual([(r.subagent_id, r.ended_at) for r in runs], [("sa-a", None)])
        self.assertEqual(self.post("Ready", "sa-a", "child-a")["author"], "impl-1")

    def test_marker_for_a_different_swarm_confers_no_slot(self) -> None:
        sid = self.start_swarm()
        self.spawn("sa-a", "child-a", goal="[swarm:sw_0123456789ab member:impl-1] Build.")
        refused = self.checkin("impl-1", "sa-a", "child-a", swarm_id=sid)
        self.assertEqual(refused.get("error"), "authorization_error", refused)

    def test_hint_names_marker_even_when_other_slot_has_a_dispatch(self) -> None:
        sid = self.start_swarm()
        self.spawn("sa-a", "", goal=f"[swarm:{sid} member:impl-1]")
        self.core().record_member_dispatches(sid, (MemberDispatch("rev-1", "sa-b"),))
        denied = self.checkin("rev-1", "sa-a", "child-a", swarm_id=sid)
        self.assertEqual(denied["error"], "authorization_error")
        self.assertIn('member="impl-1"', denied["message"])

    def test_legacy_owner_needs_neither_marker_nor_dispatch(self) -> None:
        sid = self.start_swarm()
        self.spawn("sa-a", "child-a")
        self.core().bind_member_run(sid, "impl-1", RunBinding("sa-a", "child-a"))
        self.assertTrue(self.checkin("impl-1", "sa-a", "child-a", swarm_id=sid)["ok"])
        self.core().finish_member_run("child-a")
        self.spawn("sa-a", "child-a")
        runs = self.core().list_member_runs(sid, member="impl-1")
        self.assertEqual([r.ended_at is None for r in runs], [False, True])
        self.assertEqual(self.post("Resumed", "sa-a", "child-a")["author"], "impl-1")

    def test_unbound_guidance_and_refusals_follow_language(self) -> None:
        sid = self.start_swarm()
        self.spawn("sa-a", "child-a")
        self.spawn("sa-b", "", goal=f"[swarm:{sid} member:rev-1]")
        for lang, marker, missing, assigned in (
            ("en", "your brief marker", "without a marker", "your assigned slot"),
            ("pt-BR", "marcador da sua tarefa", "sem marcador", "sua vaga"),
        ):
            self.ctx.set_setting("language", lang)
            self.assertIn(marker, self.post("Hello", "sa-a", "child-a")["message"])
            self.assertIn(missing, self.checkin("impl-1", "sa-a", "child-a", swarm_id=sid)["message"])
            result = self.checkin("impl-1", "sa-b", "child-b", swarm_id=sid)
            self.assertEqual(result["error"], "authorization_error")
            self.assertIn(assigned, result["message"])
            self.assertIn('member="rev-1"', result["message"])

    def test_skills_limit_checkin_to_assigned_slots(self) -> None:
        skills = Path(__file__).resolve().parents[2] / "skills"
        for role, heading in (("worker", "If a tool answers `not_bound`"), ("verifier", "Protocol in short")):
            text = (skills / role / "SKILL.md").read_text(encoding="utf-8")
            section = text.split(f"## {heading}\n", 1)[1].split("\n## ", 1)[0]
            self.assertIn(
                "Check in only if the Lead or your assigned manager started you, and only for the"
                " slot assigned by your marker, a dispatch record or existing ownership.",
                section,
            )
            self.assertIn(
                "If you have no marker or Check-in is refused, say so in your final answer instead of "
                "guessing a name or retrying.",
                section,
            )
