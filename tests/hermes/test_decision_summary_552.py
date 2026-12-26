"""What the Lead's pre-turn summary and the Stall surfaces say about Decisions."""

from __future__ import annotations

import sqlite3
import unittest
from contextlib import closing
from typing import Any

from swarm_board.core import MemberDispatch
from swarm_board.core.decisions import AnswerItem
from swarm_board.hermes.hooks import LEAD_SUMMARY_MAX_CHARS
from tests.hermes.fake_ctx import pre_llm_call_payload, subagent_stop_payload
from tests.hermes.test_cli import CliCase
from tests.hermes.test_decision_tool_552 import DecisionToolCase, fields
from tests.hermes.test_hooks import LEAD, LEAD_CONV

NOTES = 'read them with swarm_read, notes in swarm_admin(action="status").'


class TestAnswerLine(DecisionToolCase):
    def summary(self) -> str:
        (result,) = self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD))
        text: str = result["context"] if result else ""
        self.assertLessEqual(len(text), LEAD_SUMMARY_MAX_CHARS)
        return text

    def answer_lines(self) -> list[str]:
        return [line for line in self.summary().splitlines() if "from the operator" in line]

    def read(self, **args: Any) -> dict[str, Any]:
        return self.ctx.call_as_lead("swarm_read", args, session_id=LEAD, conversation_id=LEAD_CONV)

    def stop(self, session: str) -> None:
        self.ctx.fire(
            "subagent_stop", **subagent_stop_payload(parent_session_id=LEAD, child_session_id=session)
        )

    def test_the_line_names_answered_decisions_until_the_lead_reads_the_answer(self) -> None:
        for _ in range(3):
            self.ask()
        self.assertEqual(self.summary(), "")
        seq = self.answer(AnswerItem(1, 1, "A"), AnswerItem(3, 1, "other", "neither"))
        expected = [
            f"[swarm-board] Swarm {self.sid} needs you:",
            f"- 2 decision answer(s) from the operator: D1, D3; {NOTES}",
            "- 1 unread @coordinator mention(s); read them with swarm_read.",
        ]
        self.assertEqual(self.summary().splitlines(), expected)
        self.admin("status")
        self.assertEqual(self.summary().splitlines(), expected)

        self.assertEqual(self.read(limit=seq - 1)["cursor_after"], seq - 1)
        self.assertEqual(self.summary().splitlines(), expected)
        self.assertEqual(self.read()["cursor_after"], seq)
        self.assertEqual(self.summary(), "")

        self.answer(AnswerItem(2, 1, "B"), batch="send-2")
        self.assertEqual(self.answer_lines(), [f"- 1 decision answer(s) from the operator: D2; {NOTES}"])

    def test_an_unread_mention_alone_shows_no_answer_line(self) -> None:
        self.ask()
        self.answer(AnswerItem(1, 1, "A"))
        self.read()
        self.spawn("sa-0-impl", "child-impl", goal=f"[swarm:{self.sid} member:impl-1] Work.")
        self.post("@coordinator ping", "sa-0-impl", "child-impl")
        self.assertIn("1 unread @coordinator", self.summary())
        self.assertEqual(self.answer_lines(), [])

    def test_a_long_list_is_cut_with_a_count_and_both_lines_survive_truncation(self) -> None:
        self.ctx.set_setting("max_live_members", 60)
        lost = [f"lost-with-a-long-name-{i:02d}" for i in range(9)]
        stopped = [f"idle-with-a-long-name-{i:02d}" for i in range(9)]
        members = [{"name": name, "role": "scout"} for name in (*lost, *stopped)]
        enlisted = self.ctx.call_as_lead(
            "swarm_admin",
            {"action": "enlist", "members": members},
            session_id=LEAD,
            conversation_id=LEAD_CONV,
        )
        self.assertTrue(enlisted["ok"], enlisted)
        self.core().record_member_dispatches(self.sid, tuple(MemberDispatch(name, None) for name in lost))
        for index, name in enumerate(stopped):
            self.spawn(f"sa-{index}-x", f"s-{index}", goal=f"[swarm:{self.sid} member:{name}] Work.")
            self.stop(f"s-{index}")
        for _ in range(50):
            self.ask()
        self.ctx.call_as_lead(
            "swarm_post", {"text": "@all regroup"}, session_id=LEAD, conversation_id=LEAD_CONV
        )
        self.answer(*(AnswerItem(n, 1, "A") for n in range(1, 51)))
        self.ctx.clock.advance(3600)

        lines = self.summary().splitlines()
        shown = ", ".join(f"D{n}" for n in range(1, 11))
        self.assertEqual(
            lines[1:3],
            [
                f"- 50 decision answer(s) from the operator: {shown} (+40 more); {NOTES}",
                "- 1 unread @coordinator mention(s); read them with swarm_read.",
            ],
        )
        self.assertTrue(any(line.startswith("- Not dispatched") for line in lines), lines)
        self.assertTrue(any(line.startswith("- Why: stopped_with_handoff") for line in lines), lines)

    def test_waiting_for_the_operator_is_not_a_call_to_the_lead(self) -> None:
        self.ask()
        self.ctx.clock.advance(600)
        text = self.summary()
        self.assertEqual(
            text.splitlines(),
            [
                f"[swarm-board] Swarm {self.sid} needs attention:",
                "- Stall: unfinished work, no Member running, no Board post or Run end for 10 min.",
                "- Why: awaiting_decision; next: the operator answers in the Decisions tab; "
                "go on with work that does not depend on it, or end your turn.",
            ],
        )
        with closing(sqlite3.connect(self.db_path)) as conn:
            turns = conn.execute("SELECT COUNT(*) FROM audit_events WHERE action = 'lead_turn'").fetchone()[0]
        self.assertEqual(turns, 0)

    def test_a_retired_member_with_an_open_run_still_gets_its_warning(self) -> None:
        self.spawn("sa-0-impl", "child-impl", goal=f"[swarm:{self.sid} member:impl-1] Work.")
        self.core().kill_member(self.sid, "impl-1")
        self.ask()
        self.ctx.clock.advance(600)
        self.assertIn(
            "or end your turn; check that the retired Member's task has stopped before dispatching a writer.",
            self.summary(),
        )


class TestAwaitingDecisionSurfaces(CliCase):
    def test_every_stall_surface_names_the_reason_and_the_operator(self) -> None:
        sid = self.seed_swarm("Waiting", ("impl-1",))
        self.board().ask_decision(sid, fields())
        self.ctx.clock.advance(600)
        want = {
            "reason": "awaiting_decision",
            "evidence_seq": None,
            "next_actor": "operator",
            "needs_you": False,
        }
        lead = {"session_id": "lead-Waiting", "conversation_id": "conv-Waiting"}
        admin = self.ctx.call_as_lead("swarm_admin", {"action": "status"}, **lead)
        self.assertEqual(admin["stall"], want)
        self.assertEqual(
            self.ctx.call_as_lead("swarm_read", {"status": True}, **lead)["status"]["stall"], want
        )
        stall = self.api(f"/swarms/{sid}")["stall"]
        self.assertEqual({key: stall[key] for key in want}, want)
        shown = self.cli("show", sid).out.splitlines()
        self.assertIn("Stall: STALLED (awaiting_decision): idle 600s, threshold 600s", shown)
        self.assertIn("  next: operator  evidence: -  needs you: no", shown)
        slash = str(self.ctx.run_command("swarm-board", "status", session_id="lead-Waiting"))
        self.assertIn(
            "Stall: STALLED (idle 600s, threshold 10 min)"
            "  reason awaiting_decision  evidence -  next operator  needs you no",
            slash.splitlines(),
        )


if __name__ == "__main__":
    unittest.main()
