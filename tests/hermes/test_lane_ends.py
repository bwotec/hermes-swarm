"""When a sub-coordinator, one of its producers or Hermes ends early, the Lead reads how to go on."""

from __future__ import annotations

import sys
import unittest
from typing import Any
from unittest import mock

from swarm_board.hermes import hooks
from tests.hermes.fake_ctx import pre_llm_call_payload
from tests.hermes.test_division import member
from tests.hermes.test_lane_enlist import LEADER, pieces
from tests.hermes.test_lane_news import NewsCase
from tests.hermes.test_restart_recovery_677 import write_lock


def go_on(name: str) -> str:
    return f'delegate_task(action="continue", subagent_id="sa-{name}", message="<next instruction>")'


def stop_of(name: str) -> str:
    return f'delegate_task(action="stop", subagent_id="sa-{name}")'


class EndCase(NewsCase):
    def both(self) -> None:
        self.ctx.clock.advance(10)
        self.start("coder-1", LEADER)
        self.start("coder-2", LEADER)

    def crash(self) -> None:
        """Another process of Hermes has the store. Nothing told the plugin that the first one ended."""
        patch = mock.patch.dict(vars(sys), {"_swarm_board_process": "the next one"})
        patch.start()
        self.addCleanup(patch.stop)
        hooks._ACTIVITY.clear()
        self.ctx.clock.advance(60)

    def first_turn(self, name: str) -> str:
        payload = pre_llm_call_payload(session_id=f"cs-{name}")
        more = {"platform": "subagent", "task_id": f"sa-{name}", "is_first_turn": True}
        return "\n".join(a["context"] for a in self.ctx.fire("pre_llm_call", **{**payload, **more}) if a)

    def continued(self) -> list[str]:
        return [call["subagent_id"] for call in self.step()[1] if call.get("action") == "continue"]


class TestTheSubCoordinatorEnds(EndCase):
    def test_after_a_failure_the_lead_continues_it_and_it_knows_who_is_left(self) -> None:
        self.work("coder-1", "[done] revision 1a", verdict="ACCEPT")
        self.stop(LEADER, status="failed")
        self.ctx.clock.advance(10)
        text = self.summary()
        self.assertIn(f"@{LEADER}", text)
        self.assertIn(f'subagent_id="sa-{LEADER}"', text)
        self.assertNotIn("sa-coder", text)
        self.start(LEADER)
        self.assertEqual(self.step()[1], [{"tasks": [{"goal": self.tag("coder-2")}]}])

    def test_a_compaction_changes_nothing(self) -> None:
        """The brief is on the Board, and `lane` comes from the store."""
        self.work("coder-1", "[done] revision 1a", verdict="ACCEPT")
        before = self.lane(LEADER)
        hooks._ACTIVITY.clear()
        self.assertEqual(self.lane(LEADER), before)

    def test_a_stop_of_it_ends_all_below_and_its_continue_goes_on_with_them(self) -> None:
        self.both()
        self.ctx.clock.advance(10)
        for name in ("coder-1", "coder-2"):
            self.stop(name, LEADER, status="interrupted")
        self.stop(LEADER, status="interrupted")
        self.ctx.clock.advance(10)
        self.start(LEADER)
        self.assertEqual(self.continued(), ["sa-coder-1", "sa-coder-2"])

    def test_a_stop_lasts_over_a_crash_while_it_waits_in_its_call(self) -> None:
        """Hermes reported the end of the stopped one only. The other one was cut, so it goes on."""
        self.both()
        self.ctx.clock.advance(10)
        self.stop("coder-1", LEADER, status="interrupted")
        self.ctx.clock.advance(3600)
        self.crash()
        self.ctx.clock.advance(20_000)
        self.start(LEADER)
        self.assertEqual(self.continued(), ["sa-coder-2"])
        self.ctx.clock.advance(10)
        self.start("coder-2", LEADER)
        text, calls = self.step()
        self.assertEqual(calls, [])
        self.assertIn("@coder-1 stopped on purpose", text)
        row = next(r for r in self.admin("status")["roster"] if r["name"] == "coder-1")
        self.assertEqual(row["continue"], go_on("coder-1"), "the Lead has his call")

    def test_a_stop_in_the_second_of_the_restart_is_no_cut_either(self) -> None:
        """Only the other one still had an open Run, which ended with the old one of its manager."""
        self.both()
        self.ctx.clock.advance(10)
        self.stop("coder-1", LEADER, status="interrupted")
        self.start(LEADER)
        self.assertEqual(self.continued(), ["sa-coder-2"])

    def test_one_that_was_stopped_alone_is_not_started_again(self) -> None:
        self.both()
        self.ctx.clock.advance(10)
        self.stop("coder-1", LEADER, status="interrupted")
        self.post("coder-2", "[done] revision 2b")
        self.check("rev-2", "ACCEPT @coder-2", by="coder-2")
        self.stop("coder-2", LEADER)
        text, calls = self.step()
        self.assertEqual(calls, [])
        self.assertIn("@coder-1 stopped on purpose; @coder-2 accepted", text)


class TestHermesEnds(EndCase):
    def test_the_lead_continues_only_the_sub_coordinator(self) -> None:
        self.both()
        self.post("coder-1", "[done] revision 1a")
        self.start("rev-1", "coder-1", role="leaf")
        self.crash()
        self.start(LEADER)
        self.assertIn(
            "[swarm-board] Hermes ended while Members of your Lane were at work, and their Runs are over: "
            "@coder-1, @coder-2. Call swarm_read: lane has the calls that go on with them.",
            self.first_turn(LEADER),
        )
        self.assertEqual(self.continued(), ["sa-coder-1", "sa-coder-2"])
        self.ctx.clock.advance(10)
        self.start("coder-1", LEADER)
        self.assertIn(
            "your checkers were at work, and their Runs are over: @rev-1.", self.first_turn("coder-1")
        )
        (call,) = self.lane("coder-1")["next_calls"]
        self.assertEqual((call["action"], call["subagent_id"]), ("continue", "sa-rev-1"))

    def test_one_that_had_delivered_hides_nobody_below_it(self) -> None:
        """A producer that waits for its checks is not cut in the rows, because its [done] stands. Its checker
        is still below the sub-coordinator, which brings all of them back."""
        self.both()
        self.post("coder-1", "[done] revision 1a")
        self.start("rev-1", "coder-1", role="leaf")
        self.ctx.clock.advance(60)
        write_lock(self.root, self.ctx.clock())
        self.ctx.clock.advance(60)
        self.assertIn(f"No sign of life since Hermes started again: @{LEADER};", self.summary())

    def test_a_cut_run_is_no_try(self) -> None:
        for again in range(3):
            with self.subTest(again=again):
                self.ctx.clock.advance(10)
                self.start("coder-1", LEADER)
                self.crash()
                self.start(LEADER)
                self.assertIn("sa-coder-1", self.continued())


class TestTheLeadEndsIt(EndCase):
    def test_after_kill_he_reads_what_each_of_its_members_needs(self) -> None:
        self.again()
        self.ctx.set_setting("lane_size", 8)
        self.enlist(*pieces(4, first=5))
        lead = "orchestrator-2"
        self.start(lead)
        self.ctx.clock.advance(10)
        self.start("coder-5", lead)
        self.post("coder-5", "[done] revision 5a")
        self.check("rev-5", "ACCEPT @coder-5", by="coder-5")
        self.stop("coder-5", lead)
        self.start("coder-6", lead)
        self.stop("coder-6", lead)
        self.ctx.clock.advance(10)
        self.start("coder-7", lead)
        answer = self.admin("kill", member=lead)
        self.assertEqual(
            answer["members_now_yours"],
            [
                {"member": "coder-5", "state": "accepted"},
                {"member": "coder-6", "state": "must_act", "continue": go_on("coder-6")},
                {"member": "coder-7", "state": "working", "stop": stop_of("coder-7")},
                {
                    "member": "coder-8",
                    "state": "queued",
                    "start": "Send it with its header in brief_envelopes.",
                },
            ],
        )
        (envelope,) = answer["brief_envelopes"]
        self.assertEqual(envelope["member"], "coder-8")
        self.assertIn(" You start @rev-8", envelope["header"])
        self.assertNotIn("Lane of", envelope["header"])
        self.assertTrue(
            answer["note"].endswith(
                " That also stops who works below it. The result of a Member that works on goes to the "
                f"retired @{lead}: read its posts."
            ),
            answer["note"],
        )
        self.assertNotIn("coder-5", {name for name, by in self.managers().items() if by == lead})

    def test_kill_of_anybody_else_says_nothing_new(self) -> None:
        self.start("coder-1", LEADER)
        self.enlist(member("prices", role="scout"))
        for name in ("docs", "coder-1", "rev-2", "prices"):
            with self.subTest(name):
                answer = self.admin("kill", member=name)
                self.assertEqual({"members_now_yours", "brief_envelopes"} & answer.keys(), set())

    def test_after_close_one_stop_ends_a_whole_lane(self) -> None:
        self.start("docs")
        self.both()
        self.post("coder-1", "[done] revision 1a")
        self.start("rev-1", "coder-1", role="leaf")
        self.stop("coder-2", LEADER)
        self.ctx.clock.advance(10)
        self.start("coder-2")  # the Lead continued it, so it is below nobody
        answer = self.admin("close")
        self.assertEqual(
            {row["member"]: (row["stop_call"], row.get("stops_too")) for row in answer["still_running"]},
            {
                LEADER: (stop_of(LEADER), ["coder-1", "rev-1"]),
                "docs": (stop_of("docs"), None),
                "coder-2": (stop_of("coder-2"), None),
            },
        )

    def test_started_anew_it_leads_the_same_lane(self) -> None:
        """Hermes lets a new conversation continue no older subagent, so the Lead does that himself."""
        self.work("coder-1")
        self.stop(LEADER)
        self.ctx.clock.advance(10)
        self.start("coder-1")
        self.assertEqual(self.managers()["coder-1"], LEADER)
        self.post("coder-1", "[done] revision 1a")
        row: Any = next(row for row in self.admin("status")["roster"] if row["name"] == "coder-1")
        self.assertEqual((row["run_state"], row["led_by"]), ("running", LEADER))


if __name__ == "__main__":
    unittest.main()
