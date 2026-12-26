"""A continued producer that only has its delivery checked delivers nothing new: the verdicts are about it."""

from __future__ import annotations

import unittest
from typing import Any

from tests.api.test_kept_division import KeptCase
from tests.hermes.fake_ctx import pre_llm_call_payload, subagent_start_payload
from tests.hermes.test_division import checker, member
from tests.hermes.test_hooks import LEAD, LEAD_CONV

ACCEPT = "ACCEPT @coder"


class TestAContinuedProducer(KeptCase):
    def setUp(self) -> None:
        super().setUp()
        self.begin(member("coder"), checker("rev-1"), checker("free-1", "Look at all."))
        self.start("coder")
        self.post("coder", "[done] revision 1a")

    def go_on(self) -> None:
        """The Lead continues the producer, which reads the Board."""
        self.ctx.clock.advance(10)
        self.start("coder")
        self.call("coder", "swarm_read", {})

    def end(self, *, reads: bool = True) -> None:
        self.ctx.clock.advance(10)
        if reads:
            self.call("coder", "swarm_read", {})
        self.stop("coder")
        self.ctx.clock.advance(20 * 60)

    def seen(self) -> tuple[Any, ...]:
        """The state of the producer in the pane and in `status`, whom it waits for, what calls the Lead."""
        body = self.poll()  # a kept Swarm and a cold read
        pane = next(row for row in body["overview"]["members"] if row["name"] == "coder")
        status = next(row for row in self.admin("status")["roster"] if row["name"] == "coder")
        self.assertEqual(status["state"], pane["state"])
        payload = pre_llm_call_payload(session_id=LEAD)
        summary = "".join(a["context"] for a in self.ctx.fire("pre_llm_call", **payload) if a)
        return pane["state"], tuple(pane["waiting_on"]), "continue" in summary

    def test_that_ended_before_its_checks_is_accepted_after_them(self) -> None:
        for reads in (True, False):  # it can also end on the result of the checker, without a last read
            with self.subTest(reads=reads):
                self.again()
                self.end()
                self.go_on()
                self.check("rev-1", ACCEPT)
                self.end(reads=reads)
                self.assertEqual(self.seen(), ("accepted", (), False))
                self.assertTrue(self.lane()["next_step"].startswith("Every checker accepted #4. "))

    def test_a_request_of_the_lead_in_that_run_is_still_open(self) -> None:
        self.end()
        self.go_on()
        self.check("rev-1", ACCEPT)
        self.ctx.call_as_lead(
            "swarm_post", {"text": "@coder add the small test"}, session_id=LEAD, conversation_id=LEAD_CONV
        )
        self.end(reads=False)
        self.assertEqual(self.seen(), ("accepted", (), True))

    def test_an_earlier_verdict_still_counts_beside_that_of_a_later_checker(self) -> None:
        self.check("rev-1", ACCEPT)
        self.end()
        self.enlist(checker("rev-2"))
        self.go_on()
        self.assertEqual(len(self.lane()["next_calls"]), 1, "only the later one is due")
        self.check("rev-2", ACCEPT)
        self.end()
        self.assertEqual(self.seen(), ("accepted", (), False))

    def test_a_checker_that_said_nothing_is_still_waited_for(self) -> None:
        self.end()
        self.go_on()
        self.check("rev-1")
        self.end()
        self.assertEqual(self.seen()[:2], ("awaiting_verdict", ("rev-1",)))

    def test_a_rejection_in_that_run_stands(self) -> None:
        self.end()
        self.go_on()
        self.check("rev-1", "REJECT @coder tests")
        self.end()
        self.assertEqual(self.seen()[0], "must_act")

    def test_a_run_without_a_check_is_a_new_delivery(self) -> None:
        """It may have changed the work, and nobody looked at it since."""
        self.check("rev-1", ACCEPT)
        self.end()
        self.go_on()
        self.assertEqual(
            self.lane(),
            {
                "next_step": "Every checker accepted #4. If you change the work in this Run, post a "
                "new [done] with its revision: its answer has the next call. Otherwise end your Run with a "
                "short result."
            },
        )
        self.end()
        self.assertEqual(self.seen(), ("awaiting_verdict", ("rev-1",), True))
        self.go_on()
        lane = self.lane()
        self.assertTrue(
            lane["next_step"].startswith(
                "You worked again after #4 without a new [done], so its checks are open again. If the work "
                "changed, post a new [done] with its revision, and use the calls in its answer. Otherwise: "
            ),
            lane,
        )
        self.assertEqual(
            lane["next_calls"], [{"action": "continue", "subagent_id": "sa-rev-1", "message": "#4"}]
        )
        self.check("rev-1", ACCEPT)
        self.assertEqual(
            self.lane()["next_step"], "Every checker accepted #4. End your Run with a short result."
        )
        self.end()
        self.assertEqual(self.seen(), ("accepted", (), False))

    def test_a_silent_run_stays_open_until_each_checker_looked_again(self) -> None:
        self.enlist(checker("rev-2"))
        self.check("rev-1", ACCEPT)
        self.check("rev-2", ACCEPT)
        self.end()
        self.go_on()
        self.end()
        self.go_on()
        self.assertEqual(len(self.lane()["next_calls"]), 2)
        self.check("rev-1", ACCEPT)
        (left,) = self.lane()["next_calls"]
        self.assertEqual(left["subagent_id"], "sa-rev-2")
        self.end()
        self.assertEqual(self.seen(), ("awaiting_verdict", ("rev-2",), True))

    def test_a_rejection_outlives_a_silent_run(self) -> None:
        self.check("rev-1", "REJECT @coder tests")
        self.end()
        self.go_on()
        self.end()
        self.assertEqual(self.seen()[0], "must_act")
        self.go_on()
        self.assertTrue(self.lane()["next_step"].startswith("@rev-1 rejected #4. "))

    def test_a_check_that_the_lead_started_meanwhile_is_not_one_of_that_run(self) -> None:
        self.check("rev-1", ACCEPT)
        self.end()
        self.go_on()
        self.ctx.clock.advance(10)
        self.start("free-1", role="leaf")
        self.post("free-1", f"[done] checked\n{ACCEPT}")
        self.stop("free-1")
        self.end()
        self.assertEqual(self.seen()[0], "awaiting_verdict")

    def test_a_checker_that_the_lead_continues_meanwhile_is_not_one_of_that_run_either(self) -> None:
        """The producer had nothing checked, and it may have changed the work."""
        self.check("rev-1", ACCEPT)
        self.end()
        self.go_on()
        self.ctx.clock.advance(10)
        self.start("rev-1", role="leaf")
        self.stop("rev-1")
        self.assertEqual(self.managers()["rev-1"], "coder")
        self.end()
        self.assertEqual(self.seen()[:2], ("awaiting_verdict", ("rev-1",)))

    def test_a_verdict_keeps_counting_when_the_lead_starts_the_other_checker_anew(self) -> None:
        """The first is led by the producer, or by the Lead: then nobody has a manager any more."""
        for first, last in (("rev-1", "rev-2"), ("free-1", "rev-1")):
            with self.subTest(first=first):
                self.again()
                if last == "rev-2":
                    self.enlist(checker("rev-2"))
                self.check(first, ACCEPT, by="coder" if first == "rev-1" else None)
                self.end()
                self.go_on()
                self.check(last)
                self.end()
                self.start_anew(last)
                self.assertEqual(set(self.managers()), {first} - {"free-1"})
                self.assertEqual(self.seen()[:2], ("awaiting_verdict", (last,)))
                self.call("anew", "swarm_post", {"text": f"[done] checked\n{ACCEPT}"})
                self.stop("anew")
                self.assertEqual(self.seen(), ("accepted", (), False))

    def start_anew(self, name: str) -> None:
        """The Lead sends a new task for a Member that a producer led."""
        self.ctx.clock.advance(10)
        payload = subagent_start_payload(
            parent_session_id=LEAD,
            child_subagent_id="sa-anew",
            child_session_id="cs-anew",
            child_goal=f"[swarm:{self.sid} member:{name}] Check it.",
            child_role="leaf",
        )
        self.ctx.fire("subagent_start", **payload)

    def test_a_check_that_began_in_the_second_of_the_delivery_is_asked_for_again(self) -> None:
        """The store keeps whole seconds, so its ACCEPT can be about the work before."""
        self.start("rev-1", by="coder", role="leaf")
        self.post("rev-1", f"[done] checked\n{ACCEPT}")
        self.stop("rev-1", by="coder")
        self.assertEqual(len(self.lane()["next_calls"]), 1)
        self.check("rev-1", ACCEPT)
        self.end()
        self.assertEqual(self.seen(), ("accepted", (), False))

    def test_a_rejection_that_the_lead_settled_needs_no_repair(self) -> None:
        self.check("rev-1", "REJECT @coder tests")
        self.ctx.clock.advance(10)
        self.ctx.call_as_lead("swarm_post", {"text": ACCEPT}, session_id=LEAD, conversation_id=LEAD_CONV)
        self.assertEqual(self.lane()["next_step"], "The Lead accepted #4. End your Run with a short result.")
        self.end()
        self.assertEqual(self.seen(), ("accepted", (), False))

    def test_an_older_accept_of_the_lead_does_not_settle_a_later_rejection(self) -> None:
        self.ctx.clock.advance(10)
        self.ctx.call_as_lead("swarm_post", {"text": ACCEPT}, session_id=LEAD, conversation_id=LEAD_CONV)
        self.check("rev-1", "REJECT @coder tests")
        self.assertTrue(self.lane()["next_step"].startswith("@rev-1 rejected #4. "))
        self.end()
        self.assertEqual(self.seen()[0], "must_act")

    def test_a_checker_cannot_take_its_rejection_back(self) -> None:
        self.ctx.clock.advance(10)
        self.start("rev-1", by="coder", role="leaf")
        self.post("rev-1", "[done] checked\nREJECT @coder tests")
        self.post("rev-1", f"[done] on second thought\n{ACCEPT}")
        self.stop("rev-1", by="coder")
        self.assertTrue(self.lane()["next_step"].startswith("@rev-1 rejected #4. "))
        self.end()
        self.assertEqual(self.seen()[0], "must_act")

    def test_a_verifier_of_the_lead_does_not_speak_in_the_lane(self) -> None:
        """Its REJECT reaches the Lead, who decides about the repair."""
        self.check("rev-1", ACCEPT)
        self.ctx.clock.advance(10)
        self.start("free-1", role="leaf")
        self.post("free-1", "[done] checked\nREJECT @coder tests")
        self.stop("free-1")
        self.ctx.call_as_lead("swarm_post", {"text": ACCEPT}, session_id=LEAD, conversation_id=LEAD_CONV)
        accepted = "Every checker accepted #4. End your Run with a short result."
        self.assertEqual(self.lane()["next_step"], accepted)

    def test_a_scout_checks_nothing(self) -> None:
        self.check("rev-1", ACCEPT)
        self.end()
        self.enlist(member("prices", "Look up prices for @coder.", "scout"))
        self.go_on()
        self.check("prices")
        self.end()
        self.assertEqual(self.seen()[:2], ("awaiting_verdict", ("rev-1",)))

    def test_a_run_after_the_checks_is_a_new_delivery_again(self) -> None:
        self.end()
        self.go_on()
        self.check("rev-1", ACCEPT)
        self.end()
        self.go_on()
        self.end()
        self.assertEqual(self.seen()[:2], ("awaiting_verdict", ("rev-1",)))


if __name__ == "__main__":
    unittest.main()
