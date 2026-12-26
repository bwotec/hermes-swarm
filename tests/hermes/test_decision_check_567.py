"""How a Lead learns that Decisions need a check, records the result, and what the skill says."""

from __future__ import annotations

import json
import unittest
from typing import Any

from swarm_board.core.decisions import AnswerItem, CheckItem, ContextItem
from swarm_board.hermes.hooks import LEAD_SUMMARY_MAX_CHARS
from tests.hermes.fake_ctx import pre_llm_call_payload
from tests.hermes.test_decision_tool_552 import DecisionToolCase
from tests.hermes.test_hooks import LEAD, LEAD_CONV
from tests.hermes.test_skills import MAX_SKILL_LINES
from tests.hermes.test_skills_acceptance_closeout import _SkillCase

SENTENCE = "Nothing changed: @impl-1 <b>see</b>\nsrc/a.py:3. ".ljust(200, "x")
HOW = "check each with a read-only subagent, then record the result in check with ask or withdraw."


class CheckToolCase(DecisionToolCase):
    def check(self, *numbers: int, rev: int = 1, batch: str = "chk-1") -> None:
        sent = self.core().request_checks(self.sid, batch, [CheckItem(n, rev) for n in numbers])
        self.assertEqual({o.result for o in sent.outcomes}, {"requested"})

    def next_turn(self) -> None:
        """The request of the operator reaches the Lead at the start of its next turn."""
        self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD))

    def context(self, n: int, wish: Any = "today") -> None:
        self.core().request_context(self.sid, f"req-{n}", ContextItem(n, 1, (wish,)))

    def decisions(self) -> list[dict[str, Any]]:
        listed: list[dict[str, Any]] = self.admin("status")["decisions"]
        return listed


class TestRecordTheResult(CheckToolCase):
    def test_check_alone_says_that_it_still_holds(self) -> None:
        asked = self.ask()
        self.check(1)
        self.next_turn()
        head = {"ok": True, "decision": "D1", "seq": asked["seq"]}
        self.assertEqual(self.admin("ask", id="D1", check=SENTENCE), {**head, "rev": 1, "check": "holds"})
        (decision,) = self.stored()
        assert decision.check is not None
        self.assertEqual((decision.rev, decision.check.result, decision.check.note), (1, "holds", SENTENCE))

    def test_check_beside_what_changed_says_that_it_changed(self) -> None:
        asked = self.ask()
        self.check(1)
        self.next_turn()
        self.assertEqual(
            self.admin("ask", id="D1", title="Which cache?", check="There are two now."),
            {"ok": True, "decision": "D1", "seq": asked["seq"], "rev": 2, "check": "changed"},
        )
        (decision,) = self.stored()
        assert decision.check is not None
        self.assertEqual((decision.title, decision.check.result), ("Which cache?", "changed"))

    def test_check_in_a_withdrawal_is_its_reason_and_says_that_it_no_longer_holds(self) -> None:
        self.ask()
        self.check(1)
        self.next_turn()
        self.assertEqual(
            self.admin("withdraw", id="D1", check="Issue 12 removed it."),
            {"ok": True, "decision": "D1", "status": "withdrawn", "check": "withdrawn"},
        )
        (decision,) = self.stored()
        assert decision.check is not None
        self.assertEqual(
            (decision.withdraw_reason, decision.check.result), ("Issue 12 removed it.", "withdrawn")
        )

    def test_without_check_the_answers_stay_as_they_were_and_no_result_is_recorded(self) -> None:
        self.ask()
        self.ask()
        self.check(1, 2)
        self.assertNotIn("check", self.admin("ask", id="D1", title="New", check=None))
        self.assertNotIn("check", self.admin("withdraw", id="D2", reason="settled", check=None))
        revised, withdrawn = self.stored()
        assert revised.check is not None
        self.assertEqual((revised.check.result, withdrawn.check), (None, None))

    def test_a_refusal_says_what_to_do_and_writes_nothing(self) -> None:
        for _ in range(3):
            self.ask()
        self.check(1, 2)
        self.admin("ask", id="D2", check="Nothing changed.")
        for naming, code, action, decision in (
            ("No check waits on D3", "conflict", "ask", {"id": "D3", "check": "ok"}),
            ("No check waits on D2", "conflict", "ask", {"id": "D2", "check": "ok"}),
            ("No check waits on D3", "conflict", "withdraw", {"id": "D3", "check": "ok"}),
            ("check needs the id", "validation_error", "ask", {"check": "ok"}),
            ("exceeds 200", "validation_error", "ask", {"id": "D1", "check": "x" * 201}),
            ("exceeds 200", "validation_error", "withdraw", {"id": "D1", "check": "x" * 201}),
            ("check must be", "validation_error", "ask", {"id": "D1", "check": ""}),
            ("check must be", "validation_error", "ask", {"id": "D1", "check": 7}),
            ("subject and blocks", "validation_error", "ask", {"id": "D1", "check": "ok", "blocks": []}),
            (
                "cannot be given together",
                "validation_error",
                "withdraw",
                {"id": "D1", "check": "a", "reason": "b"},
            ),
        ):
            with self.subTest(naming=naming, decision=decision):
                refused = self.assert_refused(naming, lambda a=action, d=decision: self.admin(a, **d))  # type: ignore[misc]
                self.assertEqual(refused["error"], code)

    def test_a_member_cannot_record_a_result(self) -> None:
        self.ask()
        self.check(1)
        self.spawn("sa-0-impl", "child-impl", goal=f"[swarm:{self.sid} member:impl-1] Work.")
        for action in ("ask", "withdraw"):
            args = {"action": action, "decision": {"id": "D1", "check": "Nothing changed."}}
            self.assert_refused(
                "restricted to the Lead",
                lambda args=args: self.ctx.call_as_child(  # type: ignore[misc]
                    "swarm_admin",
                    args,
                    session_id="child-impl",
                    conversation_id=LEAD_CONV,
                    task_id="sa-0-impl",
                ),
            )

    def test_status_says_what_waits_and_never_calls_it_a_request_for_context(self) -> None:
        for _ in range(3):
            self.ask()
        self.context(2)
        self.check(1, 2)
        head = {"status": "open", "title": "Which store?", "rev": 1}
        context = {"wants": ["today"], "note": None}
        self.assertEqual(
            self.decisions(),
            [
                {"id": "D1", **head, "check": "waiting"},
                {"id": "D2", **head, "context": context, "check": "waiting"},
                {"id": "D3", **head},
            ],
        )
        self.admin("ask", id="D1", check=SENTENCE)
        self.admin("ask", id="D2", title="New")
        self.assertEqual(self.decisions()[0], {"id": "D1", **head})
        self.assertEqual(self.decisions()[1], {"id": "D2", **head, "title": "New", "rev": 2})

    def test_swarm_read_names_the_checks_and_never_the_sentence(self) -> None:
        self.ask()
        self.check(1)
        self.admin("ask", id="D1", check=SENTENCE)
        shown = json.dumps(
            [
                self.ctx.call_as_lead("swarm_read", args, session_id=LEAD, conversation_id=LEAD_CONV)
                for args in ({"status": True}, {"since": 0})
            ]
        )
        self.assertIn("[check] D1: does it still hold?", shown)
        self.assertIn("[decision] D1 checked: still holds", shown)
        self.assertNotIn("Nothing changed", shown)

    def test_the_schema_describes_it(self) -> None:
        parameters = self.ctx.tools["swarm_admin"].schema["parameters"]["properties"]
        described = parameters["decision"]["properties"]["check"]["description"]
        for part in ("only when status", "200 characters", "still holds", "changed", "withdraw"):
            self.assertIn(part, described)


class TestCheckLine(CheckToolCase):
    def summary(self) -> str:
        (result,) = self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD))
        text: str = result["context"] if result else ""
        self.assertLessEqual(len(text), LEAD_SUMMARY_MAX_CHARS)
        return text

    def line(self) -> str | None:
        found = [line for line in self.summary().splitlines() if "still hold" in line]
        self.assertLessEqual(len(found), 1)
        return found[0] if found else None

    def test_the_line_names_the_decisions_until_the_lead_reads_or_ends_the_check(self) -> None:
        for _ in range(3):
            self.ask()
        self.check(3, 1)
        self.assertEqual(self.line(), f"- The operator asks whether D1, D3 still hold: {HOW}")
        self.assertNotIn("context", self.summary())
        self.admin("ask", id="D1", check="Nothing changed.")
        self.assertEqual(self.line(), f"- The operator asks whether D3 still holds: {HOW}")
        self.ctx.call_as_lead("swarm_read", {}, session_id=LEAD, conversation_id=LEAD_CONV)
        self.assertIsNone(self.line())
        self.check(2, batch="chk-2")
        self.assertEqual(self.line(), f"- The operator asks whether D2 still holds: {HOW}")

    def test_a_stalled_lead_is_not_told_to_wait_for_the_operator(self) -> None:
        self.ask()
        self.check(1)
        self.ctx.clock.advance(600)
        self.assertNotIn("awaiting_decision", self.summary())
        self.assertIsNotNone(self.line())

    def test_everything_at_its_longest_still_fits_with_the_check_whole(self) -> None:
        for _ in range(50):
            self.ask()
        self.answer(*(AnswerItem(n, 1, "A") for n in range(11, 21)))
        for n in range(1, 11):
            self.answer(AnswerItem(n, 1, "discard"), batch=f"drop-{n}")
        for _ in range(20):
            self.ask()
        for n in range(21, 31):
            self.context(n)
            self.context(n + 10, "options")
        self.check(*range(21, 71))
        text = self.summary()
        line = self.line()
        assert line is not None
        self.assertTrue(line.endswith(HOW), text)
        for part in (
            "20 decision answer(s) from the operator: D1 (discarded), ",
            "for more context on D21, ",
            "for other options on D31, ",
            "for other options, write new ones.",
            "whether D21, ",
        ):
            self.assertIn(part, text)
        self.assertRegex(line, r"D21, .*\(\+\d+ more\) still hold")


class TestCoordinatorCheck(_SkillCase):
    skill = "coordinator"

    def test_the_lead_checks_through_read_only_subagents_with_proof(self) -> None:
        self.has_sentences(
            self.section("## Decisions for the operator"),
            "A `[check]` post asks whether open Decisions still hold today: have read-only subagents compare "
            "each one with the code, the issues and the pull requests, several Decisions in parallel, and "
            "never answer from memory.",
            "Each result needs its proof: a file and line, an issue or a pull request.",
            "Record it as one sentence in `check` (at most 200 characters): `ask` with the `id` and `check` "
            "alone when it still holds, `ask` with the corrected fields too when it changed, `withdraw` with "
            "`check` in place of `reason` when it no longer holds.",
        )

    def test_the_skill_stays_within_its_line_limit(self) -> None:
        self.assertLessEqual(len(self.text.splitlines()), MAX_SKILL_LINES)


if __name__ == "__main__":
    unittest.main()
