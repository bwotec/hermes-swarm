"""A `[blocked]` post asks the Lead at every depth, and until he answers every reader says that he acts."""

from __future__ import annotations

import unittest
from collections.abc import Callable
from typing import Any

from swarm_board.api.handlers import ApiContext, dispatch
from swarm_board.core.kept_reads import KeptReads
from tests.api.test_kept_division import KeptCase
from tests.hermes.fake_ctx import pre_llm_call_payload
from tests.hermes.test_division import checker, member
from tests.hermes.test_hooks import LEAD, LEAD_CONV

LEADER = "orchestrator-1"
BLOCKED = "[blocked] Which of the two formats?"
LEAD_ACTS, MANAGER = "coordinator", "manager"


class AskingCase(KeptCase):
    """`asker` is led by `boss`, which is free: it works and waits for nobody."""

    asker, boss = "rev-1", "coder"

    def setUp(self) -> None:
        super().setUp()
        self.build()

    def build(self) -> None:
        self.begin(member("coder"), checker("rev-1"), checker("rev-2"), member("docs"))
        self.start("coder")
        self.start("docs")
        self.post("coder", "[done] revision 1a")

    def run_of_asker(self, *posts: str) -> None:
        self.ctx.clock.advance(10)
        self.start(self.asker, self.boss, role="leaf" if self.boss == "coder" else "orchestrator")
        for text in posts:
            self.post(self.asker, text)
        self.ctx.clock.advance(10)
        self.stop(self.asker, self.boss)

    def says(self, text: str) -> None:
        self.ctx.clock.advance(10)
        answer = self.ctx.call_as_lead(
            "swarm_post", {"text": text}, session_id=LEAD, conversation_id=LEAD_CONV
        )
        self.assertTrue(answer["ok"], answer)

    def actor(self) -> str:
        """Who acts on the asker by the pane, kept and cold, by status, the list and a warning."""
        detail = self.poll()
        row = next(row for row in detail["overview"]["members"] if row["name"] == self.asker)
        (listed,) = self.answers(self.kept)["/swarms"]["swarms"]
        shown = next(row for row in self.admin("status")["roster"] if row["name"] == self.asker)
        names = {
            "pane": row.get("acting", LEAD_ACTS),
            "status": shown["next_actor"],
            "counted for the Lead": LEAD_ACTS if listed["needs_attention"] else self.boss,
        }
        self.assertEqual(set(names.values()), {names["pane"]}, names)
        return LEAD_ACTS if names["pane"] == LEAD_ACTS else MANAGER

    def called(self) -> None:
        """A colleague calls the asker, so its row needs attention, and the warning says who resumes it."""
        self.warning = str(self.post("docs", f"@{self.asker} look here.")["warnings"])


class TestABlockedChecker(AskingCase):
    def test_without_a_block_the_manager_acts(self) -> None:
        self.run_of_asker("half of it is there")
        self.called()
        self.assertEqual(self.actor(), MANAGER)
        self.assertIn(f"after @{self.boss} resumes it", self.warning)

    def test_the_lead_acts_until_he_answers(self) -> None:
        answers: dict[str, tuple[Callable[[], object], str]] = {
            "nothing": (lambda: None, LEAD_ACTS),
            "a post of the Lead to somebody else": (lambda: self.says("@docs thank you."), LEAD_ACTS),
            "a post of a colleague": (lambda: self.post("docs", "@all hello."), LEAD_ACTS),
            "a post of its manager": (lambda: self.post(self.boss, f"@{self.asker} wait."), LEAD_ACTS),
            "a post of the Lead to it": (lambda: self.says(f"@{self.asker} the first."), MANAGER),
            "a post of the Lead to its manager": (lambda: self.says(f"@{self.boss} the first."), MANAGER),
            "a post of the Lead to everybody": (lambda: self.says("@all the first."), MANAGER),
            "a new Run of its manager": (self.manager_again, MANAGER),
        }
        for what, (act, expected) in answers.items():
            with self.subTest(what):
                self.again()
                self.kept = KeptReads(limit=50, swarms=50)
                self.run_of_asker(BLOCKED)
                self.called()
                self.assertEqual(self.actor(), LEAD_ACTS)
                self.assertIn("after the Lead resumes it", self.warning)
                self.poll()
                act()
                self.assertEqual(self.actor(), expected)

    def manager_again(self) -> None:
        self.stop(self.boss)
        self.ctx.clock.advance(10)
        self.start(self.boss)

    def test_a_block_that_it_got_over_itself_asks_nobody(self) -> None:
        self.run_of_asker(BLOCKED, "found it")
        self.called()
        self.assertEqual(self.actor(), MANAGER)

    def test_the_alert_calls_the_lead(self) -> None:
        self.run_of_asker(BLOCKED)
        self.called()
        self.stop("docs")
        self.ctx.clock.advance(4 * 3600)
        (listed,) = self.answers(self.kept)["/swarms"]["swarms"]
        self.poll()
        self.assertEqual((listed["stalled"], listed["next_actor"]), (True, LEAD_ACTS))

    def test_a_question_that_names_the_manager_asks_the_lead_too(self) -> None:
        for text in (f"[blocked] @{self.boss} Which of the two?", f"@{self.boss} [blocked] Which one?"):
            with self.subTest(text):
                self.again()
                self.kept = KeptReads(limit=50, swarms=50)
                self.start(self.asker, self.boss)
                self.call(self.asker, "swarm_read", {})
                self.post(self.asker, text)
                self.stop(self.asker, self.boss)
                self.ctx.clock.advance(3 * 3600)
                self.post(self.boss, "I go on.")
                self.post("docs", "I go on.")
                rows = {row["name"]: row for row in self.poll()["overview"]["members"]}
                asker = rows[self.asker]
                self.assertEqual((asker["reason"], asker["waiting_on"]), ("unanswered_question", [LEAD_ACTS]))
                self.assertEqual((asker["next_actor"], self.actor()), (LEAD_ACTS, LEAD_ACTS))
                self.says(f"@{self.asker} the first.")
                self.assertEqual(self.actor(), MANAGER)

    def test_replay_has_the_same_verdicts_before_and_after_the_answer(self) -> None:
        """Replay draws posts and verdicts of the past. It has no next actor that could say something else."""
        self.run_of_asker(BLOCKED)
        self.called()
        before = self.replay()
        self.says(f"@{self.asker} the first.")
        self.assertEqual(self.replay(), before)

    def replay(self) -> Any:
        ctx = ApiContext(db_path=self.db_path, config_reader=lambda: self.ctx.config, clock=self.ctx.clock)
        response = dispatch(ctx, "GET", f"/swarms/{self.sid}", {"verdicts": "1"})
        self.assertEqual(response.status, 200, response.body)
        return response.body["verdicts"]

    def test_the_summary_of_the_lead_has_it_and_the_call(self) -> None:
        self.run_of_asker(BLOCKED)
        self.called()
        (found,) = self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD))
        self.assertIn(f"- Blocked: @{self.asker} #", str(found))
        self.assertIn(f"resume with @{self.asker}", str(found))


class TestAPostToALikeName(AskingCase):
    """A direct Member has the name with which that of a blocked one, or of its manager, begins."""

    def build(self) -> None:
        super().build()
        self.enlist(member("rev"))

    def test_it_is_no_answer(self) -> None:
        self.run_of_asker(BLOCKED)
        self.called()
        self.says(f"@{self.asker.split('-')[0]} thank you.")
        self.assertEqual(self.actor(), LEAD_ACTS)
        self.assertNotIn(f"sa-{self.asker}", str(self.lane(self.boss)))
        for text in (f"@{self.asker} the first.", f"@{self.boss} the first."):
            with self.subTest(text):
                self.says(text)
                self.assertEqual(self.actor(), MANAGER)
                self.assertIn(f"sa-{self.asker}", str(self.lane(self.boss)))


class TestAPostToALikeNameOfAGroup(TestAPostToALikeName):
    """The engine numbered the checkers itself."""

    def build(self) -> None:
        self.begin(member("coder"), member("rev"), member("docs"))
        self.enlist(checker("rev", n=2))
        self.start("coder")
        self.start("docs")
        self.post("coder", "[done] revision 1a")


class TestTheDeliveryOfAChecker(AskingCase):
    def test_a_new_delivery_ends_the_block_of_a_checker(self) -> None:
        self.run_of_asker(BLOCKED)
        self.called()
        self.post("coder", "[done] revision 2b")
        self.assertEqual(self.actor(), MANAGER)


class TestABlockedProducerOfALane(TestABlockedChecker):
    division = "lanes"
    asker, boss = "coder-1", LEADER

    def configure(self, division: object, **delegation: Any) -> None:
        super().configure(division, **{"max_spawn_depth": 3, **delegation})
        self.ctx.set_setting("lane_size", 5)

    def build(self) -> None:
        self.begin(
            member("coder-1"),
            member("coder-2"),
            checker("rev-1", "Check @coder-1."),
            checker("rev-2", "Check @coder-2."),
            member("docs"),
        )
        self.start(LEADER)
        self.start("docs")

    def test_the_report_of_its_sub_coordinator_is_no_answer(self) -> None:
        self.run_of_asker(BLOCKED)
        self.called()
        self.post(LEADER, "[done] @coordinator coder-1 is blocked, coder-2 did not start")
        self.assertEqual(self.actor(), LEAD_ACTS)


class TestAPostToALikeNameOfAProducer(TestAPostToALikeName):
    division = "lanes"
    asker, boss = "coder-1", LEADER

    def configure(self, division: object, **delegation: Any) -> None:
        super().configure(division, **{"max_spawn_depth": 3, **delegation})
        self.ctx.set_setting("lane_size", 5)

    def build(self) -> None:
        self.begin(
            *(member(f"coder-{n}") for n in (1, 2)),
            *(checker(f"rev-{n}", f"Check @coder-{n}.") for n in (1, 2)),
            member("docs"),
        )
        self.start(LEADER)
        self.start("docs")
        self.enlist(member("coder"))


class TestWithoutAManager(KeptCase):
    division = None

    def test_a_blocked_member_is_as_before(self) -> None:
        self.begin(member("coder"), member("docs"))
        self.start("coder")
        self.post("coder", BLOCKED)
        self.stop("coder")
        (row,) = [r for r in self.poll()["overview"]["members"] if r["name"] == "coder"]
        self.assertNotIn("acting", row)


if __name__ == "__main__":
    unittest.main()
