"""What a producer that leads its checkers is told to do next, from its delivery to the end of its Run."""

from __future__ import annotations

import json
import re
import unittest
from typing import Any

from swarm_board.core.lane_state import load_lane
from swarm_board.hermes.lane_calls import lane_step
from tests.core.test_run_lookup_index import _traced_statements
from tests.hermes.test_division import DividedCase, checker, member

SEND = (
    "Send each entry of next_calls to delegate_task now, one after the other and exactly as it stands; the "
    "plugin writes the task text. Each returns when its Members have ended. Then call swarm_read. Do not end "
    "your Run before. If a call fails twice, end your Run and say so in your final answer."
)
LEAD_DECIDES = "The Lead decides how it goes on."


class LaneCase(DividedCase):
    def setUp(self) -> None:
        super().setUp()
        self.begin(member("coder"), checker("rev-1", option="review"), checker("rev-2"))
        self.start("coder")

    def goal(self, name: str, seq: int | None = None) -> str:
        return f"[swarm:{self.sid} member:{name}]" + (f" #{seq}" if seq else "")


class TestTheLoop(LaneCase):
    def test_from_the_brief_to_the_end(self) -> None:
        self.assertEqual(
            self.lane(),
            {
                "next_step": "Do your work and post [done] with its revision. The answer to it has the call "
                "that starts @rev-1 and @rev-2."
            },
        )
        first = self.post("coder", "[done] revision 1a")
        call = {
            "tasks": [
                {"goal": self.goal("rev-1", first["seq"]), "option": "review"},
                {"goal": self.goal("rev-2", first["seq"])},
            ]
        }
        self.assertEqual(first["lane"], {"next_step": SEND, "next_calls": [call]})

        self.check("rev-1", "ACCEPT @coder")
        self.assertEqual(self.lane()["next_calls"], [{"tasks": [{"goal": self.goal("rev-2", first["seq"])}]}])
        self.check("rev-2", "REJECT @coder tests")
        self.assertEqual(
            self.lane(),
            {
                "next_step": f"@rev-2 rejected #{first['seq']}. Read the findings with swarm_read, repair "
                "them, and post a new [done] with the new revision. Its answer has the next call."
            },
        )

        again = self.post("coder", "[done] revision 2b")
        self.assertEqual(
            again["lane"]["next_calls"],
            [
                {"action": "continue", "subagent_id": "sa-rev-1", "message": f"#{again['seq']}"},
                {"action": "continue", "subagent_id": "sa-rev-2", "message": f"#{again['seq']}"},
            ],
            "every checker judges the new delivery, also the one that accepted the last",
        )
        self.check("rev-1", "ACCEPT @coder")
        self.check("rev-2", "ACCEPT @coder")
        self.assertEqual(
            self.lane(),
            {"next_step": f"Every checker accepted #{again['seq']}. End your Run with a short result."},
        )

    def test_a_check_that_is_due_comes_before_the_repair(self) -> None:
        """A repair now would open a new delivery, and the other checker would never judge this one."""
        self.post("coder", "[done] revision 1a")
        self.check("rev-1", "REJECT @coder tests")
        self.check("rev-2", "ACCEPT @coder")
        first, second = self.post("coder", "[done] revision 2b")["lane"]["next_calls"]
        self.check("rev-1", "REJECT @coder tests")
        self.assertEqual(self.lane(), {"next_step": SEND, "next_calls": [second]})
        self.check("rev-2", "REJECT @coder texts")
        self.assertEqual(
            self.lane(),
            {
                "next_step": f"@rev-1 and @rev-2 rejected {first['message']}. Read the findings with "
                "swarm_read, repair them, and post a new [done] with the new revision. Its answer has "
                "the next call."
            },
        )

    def test_a_verdict_on_an_older_delivery_does_not_count(self) -> None:
        """A checker that was at work when the producer delivered again judged the delivery before."""
        self.post("coder", "[done] revision 1a")
        self.ctx.clock.advance(5)
        self.start("rev-1", "coder", role="leaf")
        second = self.post("coder", "[done] revision 2b")
        self.post("rev-1", "[done] checked\nACCEPT @coder")
        self.stop("rev-1", "coder")
        self.assertIn(
            {"action": "continue", "subagent_id": "sa-rev-1", "message": f"#{second['seq']}"},
            self.lane()["next_calls"],
        )

    def test_the_same_answer_after_a_compaction_and_in_a_status(self) -> None:
        told = self.post("coder", "[done] revision 1a")["lane"]
        self.assertEqual(self.lane(), told)
        for args in ({"status": True}, {"action": "status"}, {"tail": 1}):
            with self.subTest(args=args):
                self.assertEqual(self.call("coder", "swarm_read", args)["lane"], told)

    def test_only_a_done_brings_it_with_a_post(self) -> None:
        self.assertNotIn("lane", self.post("coder", "[checkpoint] half"))
        self.assertNotIn("lane", self.post("coder", "a note"))


class TestAScout(LaneCase):
    def test_it_can_be_started_before_the_delivery(self) -> None:
        self.enlist(member("prices", "Look up prices for @coder.", "scout"))
        lane = self.lane()
        self.assertEqual(lane["next_calls"], [{"tasks": [{"goal": self.goal("prices")}]}])
        self.assertTrue(
            lane["next_step"].startswith(
                "next_calls starts @prices: send it when you need the findings. Do your"
            )
        )
        self.check("prices")
        self.assertNotIn("next_calls", self.lane())

    def test_what_it_posts_is_no_verdict(self) -> None:
        self.enlist(member("prices", "Look up prices for @coder.", "scout"))
        self.post("coder", "[done] revision 1a")
        self.check("prices", "ACCEPT @coder")
        self.check("rev-1", "ACCEPT @coder")
        (call,) = self.lane()["next_calls"]
        self.assertEqual(len(call["tasks"]), 1)
        self.assertIn("member:rev-2]", call["tasks"][0]["goal"])


class TestTheCap(LaneCase):
    def three_rejects(self) -> None:
        for revision in ("1a", "2b", "3c"):
            self.post("coder", f"[done] revision {revision}")
            self.check("rev-1", "REJECT @coder tests")

    def test_there_are_no_more_calls_and_the_run_ends(self) -> None:
        self.three_rejects()
        stop = {
            "next_step": "Reject cap on `tests`: start no further check and repair nothing more on this "
            f"approach. End your Run now, and say in your final answer what is open. {LEAD_DECIDES}"
        }
        self.assertEqual(self.lane(), stop)
        self.assertEqual(
            self.post("coder", "[done] revision 4d")["lane"], stop, "a new delivery opens nothing"
        )

    def test_the_lead_and_the_producer_are_called(self) -> None:
        self.three_rejects()
        (notice,) = [m for m in self.core().read_messages(self.sid).messages if m.kind == "system"]
        self.assertEqual(notice.mentions, ("coordinator", "coder"))

    def test_the_verdicts_of_a_checker_that_the_lead_leads_count_too(self) -> None:
        self.enlist(checker("free", "Check the site."))
        for revision in ("1a", "2b", "3c"):
            self.post("coder", f"[done] revision {revision}")
            self.ctx.clock.advance(10)
            self.start("free")
            self.post("free", "[done] checked\nREJECT @coder tests")
            self.stop("free")
        self.assertTrue(self.lane()["next_step"].startswith("Reject cap on `tests`"))

    def test_the_lead_continues_the_producer_with_another_approach(self) -> None:
        self.three_rejects()
        self.check("rev-2", "ACCEPT @coder")
        self.stop("coder")
        self.ctx.clock.advance(10)
        self.start("coder")
        self.assertIn("rejected", self.lane()["next_step"])
        self.assertEqual(len(self.post("coder", "[done] revision 4d")["lane"]["next_calls"]), 2)
        self.check("rev-1", "REJECT @coder tests")
        self.assertTrue(self.lane()["next_step"].startswith("Reject cap on `tests`"))


class TestACheckerThatSaysNothing(LaneCase):
    def test_it_gets_a_second_run_and_no_third(self) -> None:
        seq = self.post("coder", "[done] revision 1a")["seq"]
        self.check("rev-2", "ACCEPT @coder")
        self.check("rev-1")
        self.assertEqual(
            self.lane()["next_calls"],
            [{"action": "continue", "subagent_id": "sa-rev-1", "message": f"#{seq}"}],
        )
        self.check("rev-1")
        self.assertEqual(
            self.lane(),
            {
                "next_step": f"@rev-1 gave no verdict on #{seq} in 2 Runs. End your Run now and say so in "
                f"your final answer. {LEAD_DECIDES}"
            },
        )

    def test_the_count_begins_again_with_each_delivery(self) -> None:
        self.post("coder", "[done] revision 1a")
        self.check("rev-1")
        self.check("rev-2", "REJECT @coder tests")
        self.post("coder", "[done] revision 2b")
        self.check("rev-1")
        self.assertEqual(len(self.lane()["next_calls"]), 2)

    def test_a_rejection_beside_it_is_repaired(self) -> None:
        """The new delivery gives the silent one its two Runs again."""
        self.post("coder", "[done] revision 1a")
        self.check("rev-1")
        self.check("rev-1")
        self.assertIn("member:rev-2]", self.lane()["next_calls"][0]["tasks"][0]["goal"], "it is still due")
        self.check("rev-2", "REJECT @coder tests")
        self.assertTrue(self.lane()["next_step"].startswith("@rev-2 rejected #"), self.lane())
        calls = self.post("coder", "[done] revision 2b")["lane"]["next_calls"]
        self.assertEqual([call["subagent_id"] for call in calls], ["sa-rev-1", "sa-rev-2"])

    def test_one_that_is_at_work_outside_a_call_of_the_producer(self) -> None:
        self.post("coder", "[done] revision 1a")
        self.check("rev-2", "ACCEPT @coder")
        self.start("rev-1", "coder", role="leaf")
        self.assertEqual(
            self.lane(),
            {
                "next_step": "@rev-1 is at work, and not in a call of yours. End your Run now and say so in "
                f"your final answer. {LEAD_DECIDES}"
            },
        )


class TestWhoIsInTheGroup(LaneCase):
    def test_a_checker_that_joins_and_one_that_is_retired(self) -> None:
        self.enlist(checker("rev-3"))
        self.admin("kill", member="rev-1")
        seq = self.post("coder", "[done] revision 1a")["seq"]
        self.assertEqual(
            self.lane()["next_calls"],
            [{"tasks": [{"goal": self.goal("rev-2", seq)}, {"goal": self.goal("rev-3", seq)}]}],
        )

    def test_nobody_else_reads_a_lane(self) -> None:
        self.enlist(member("docs"), checker("free", "Check the site."))
        for name in ("docs", "free"):
            self.start(name)
            self.assertNotIn("lane", self.call(name, "swarm_read", {}))
        self.assertNotIn("lane", self.post("docs", "[done] revision 9z"))
        self.assertNotIn(
            "lane", self.ctx.call_as_lead("swarm_read", {}, session_id="lead", conversation_id="c")
        )

    def test_a_large_group_is_cut_into_calls_that_hermes_takes(self) -> None:
        self.configure("checkers", max_concurrent_children=3)
        self.enlist(*(checker(f"more-{i}", f"Check @coder, part {i}.") for i in range(5)))
        calls = self.post("coder", "[done] revision 1a")["lane"]["next_calls"]
        self.assertEqual([len(call["tasks"]) for call in calls], [3, 3, 1])
        self.configure("checkers")
        self.assertEqual([len(call["tasks"]) for call in self.lane()["next_calls"]], [7], "Hermes takes 10")


class TestTheTexts(LaneCase):
    def test_the_whole_text_of_a_first_check(self) -> None:
        seq = self.post("coder", "[done] revision 1a")["seq"]
        step = lane_step(self.core(), self.sid, "coder")
        assert step is not None
        self.assertEqual(
            step.texts[self.goal("rev-1")],
            f"[swarm:{self.sid} member:rev-1] You are @rev-1 (verifier). Your assignment is brief #2 on the "
            f"Board. Check the delivery of @coder in post #{seq}, which names the revision. Load the skill "
            "swarm-board:verifier first. Judge the work against your brief, not against what @coder says "
            "about it, and call @coder for each finding. End with one [done] that has ACCEPT @coder, or "
            "REJECT @coder and the key of the criterion, on a line of its own. What you "
            "cannot check, tell @coordinator.",
        )

    def test_the_text_that_continues_a_checker(self) -> None:
        self.post("coder", "[done] revision 1a")
        self.check("rev-1")
        self.check("rev-2", "REJECT @coder tests")
        seq = self.post("coder", "[done] revision 2b")["seq"]
        rest = (
            f" #{seq}, which names the revision. Read the Board, then check it against your brief #2 and "
            "your earlier findings. End with one [done] that has ACCEPT @coder, or REJECT @coder and the key "
            "of the criterion, on a line of its own."
        )
        step = lane_step(self.core(), self.sid, "coder")
        assert step is not None
        self.assertEqual(step.texts["sa-rev-1"], f"@coder delivered again: post{rest}")
        self.check("rev-1")
        step = lane_step(self.core(), self.sid, "coder")
        assert step is not None
        self.assertEqual(step.texts["sa-rev-1"], f"Go on with your check of @coder: post{rest}")

    def test_no_text_has_a_placeholder(self) -> None:
        """Hermes refuses a goal with a word in angle brackets, and the producer then goes round in a loop."""
        self.enlist(member("prices", "Look up prices for @coder.", "scout"))
        seen: list[Any] = [lane_step(self.core(), self.sid, "coder")]
        self.post("coder", "[done] revision 1a")
        seen.append(lane_step(self.core(), self.sid, "coder"))
        self.check("rev-1")
        self.check("rev-2")
        self.check("prices")
        seen.append(lane_step(self.core(), self.sid, "coder"))
        texts = [text for step in seen for text in (step.next_step, *step.texts.values())]
        self.assertGreater(len(texts), 7)
        for text in texts:
            self.assertIsNone(re.search(r"[<>{}]", text), text)


class TestTheCost(LaneCase):
    def test_a_member_without_checkers_pays_one_statement(self) -> None:
        self.enlist(member("docs"))
        with _traced_statements() as statements:
            self.assertIsNone(self.core().db.read(lambda conn: load_lane(conn, self.sid, "docs")))
        reads = [text for text in statements if text.lstrip().upper().startswith(("SELECT", "WITH"))]
        self.assertEqual(len([text for text in reads if "manager" in text]), 1, reads)

    def test_the_read_of_a_member_without_checkers_grows_by_one(self) -> None:
        self.enlist(member("docs"), checker("free", "Check the site."))
        for args in ({}, {"action": "status"}):
            counts = {}
            for name in ("docs", "free"):  # a verifier never leads, so it is asked nothing
                self.start(name)
                self.call(name, "swarm_read", args)
                with _traced_statements() as statements:
                    self.call(name, "swarm_read", args)
                counts[name] = len(statements)
            with self.subTest(args=args):
                self.assertEqual(counts["docs"] - counts["free"], 1, counts)

    def test_the_answer_stays_small(self) -> None:
        lane = self.post("coder", "[done] revision 1a")["lane"]
        self.assertLess(len(json.dumps(lane)), 700)


if __name__ == "__main__":
    unittest.main()
