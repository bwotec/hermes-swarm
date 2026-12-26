"""A producer that ends before its checks: the Lead reads who did not check, and the call that goes on."""

from __future__ import annotations

import unittest

from swarm_board.hermes.hooks import LEAD_SUMMARY_MAX_CHARS
from tests.core.test_run_lookup_index import _traced_statements
from tests.hermes.fake_ctx import pre_llm_call_payload
from tests.hermes.test_division import DividedCase, checker, member
from tests.hermes.test_hooks import LEAD, LEAD_CONV


class NoticeCase(DividedCase):
    def setUp(self) -> None:
        super().setUp()
        self.begin(member("coder"), checker("rev-1"), checker("rev-2"))
        self.start("coder")

    def turn(self) -> str:
        """What the Lead reads at the start of its next turn."""
        self.ctx.clock.advance(60)
        payload = {**pre_llm_call_payload(session_id=LEAD), "conversation_id": LEAD_CONV}
        return "\n".join(answer["context"] for answer in self.ctx.fire("pre_llm_call", **payload) if answer)

    def line(self, delivery: int, names: str = "@rev-1 and @rev-2") -> str:
        return (
            f"- @coder ended, and {names} did not check #{delivery}: continue @coder with "
            'delegate_task(action="continue", subagent_id="sa-coder", message="Read the Board: your checks '
            'are not done.").'
        )


class TestAProducerThatEndsTooEarly(NoticeCase):
    def test_the_lead_reads_who_is_left_and_the_call(self) -> None:
        seq = self.post("coder", "[done] revision 1a")["seq"]
        self.assertNotIn("did not check", self.turn(), "it is still at work")
        self.stop("coder")
        summary = self.turn()
        self.assertIn(self.line(seq), summary)
        self.assertIn("needs you", summary)
        self.assertNotIn("Not dispatched", summary)

    def test_after_one_check_only_the_other_is_named(self) -> None:
        seq = self.post("coder", "[done] revision 1a")["seq"]
        self.check("rev-1", "ACCEPT @coder")
        self.stop("coder")
        self.assertIn(self.line(seq, "@rev-2"), self.turn())

    def test_also_when_it_read_a_rejection_and_ended_before_the_other_check(self) -> None:
        self.post("coder", "[done] revision 1a")
        for name in ("rev-1", "rev-2"):
            self.check(name, "REJECT @coder tests")
        seq = self.post("coder", "[done] revision 2b")["seq"]
        self.check("rev-1", "REJECT @coder tests")
        self.lane()
        self.stop("coder")
        self.assertIn(self.line(seq, "@rev-2"), self.turn())

    def test_the_continued_producer_finds_its_calls_and_the_line_ends(self) -> None:
        self.post("coder", "[done] revision 1a")
        self.stop("coder")
        self.turn()
        self.start("coder")
        self.assertEqual(len(self.lane()["next_calls"][0]["tasks"]), 2)
        self.assertNotIn("did not check", self.turn())

    def test_no_word_about_one_that_ended_as_lane_said(self) -> None:
        self.post("coder", "[done] revision 1a")
        for name in ("rev-1", "rev-2"):
            self.check(name, "ACCEPT @coder")
        self.stop("coder")
        self.assertNotIn("did not check", self.turn())

    def test_nor_after_the_cap_or_two_silent_runs(self) -> None:
        for verdict in ("REJECT @coder tests", ""):
            with self.subTest(verdict=verdict):
                self.again()
                for revision in ("1a", "2b", "3c") if verdict else ("1a",):
                    self.post("coder", f"[done] revision {revision}")
                    self.check("rev-1", *([verdict] if verdict else []))
                if not verdict:
                    self.check("rev-1")
                    self.check("rev-2", "ACCEPT @coder")
                self.stop("coder")
                self.assertNotIn("did not check", self.turn())

    def test_nor_about_a_retired_producer_or_one_without_checkers(self) -> None:
        self.enlist(member("docs"))
        self.start("docs")
        self.post("docs", "[done] revision 9z")
        self.stop("docs")
        self.post("coder", "[done] revision 1a")
        self.stop("coder")
        self.admin("kill", member="coder")
        self.assertNotIn("did not check", self.turn())

    def test_a_later_checker_that_the_lead_did_not_follow_up(self) -> None:
        seq = self.post("coder", "[done] revision 1a")["seq"]
        for name in ("rev-1", "rev-2"):
            self.check(name, "ACCEPT @coder")
        self.stop("coder")
        self.enlist(checker("rev-3"))
        self.assertIn(self.line(seq, "@rev-3"), self.turn())


class TestTheRoom(NoticeCase):
    def end_early(self, count: int, name: str = "producer") -> list[str]:
        """So many producers more, each with one checker, that all end after their delivery."""
        names = [f"{name}-{i}" for i in range(count)]
        self.enlist(*(member(name) for name in names))
        self.enlist(*(checker(f"check-{i}", f"Check @{name}.") for i, name in enumerate(names)))
        for each in names:
            self.start(each)
            self.post(each, "[done] revision 1a")
            self.stop(each)
        return names

    def test_three_are_named_with_their_checkers_and_the_call_once(self) -> None:
        self.end_early(3)
        summary = self.turn()
        lines = summary.split("\n")
        at = lines.index(
            '- Ended before their checks. Continue each with delegate_task(action="continue", '
            'message="Read the Board: your checks are not done.") and its subagent_id:'
        )
        self.assertEqual(
            lines[at + 1 : at + 4],
            [
                '  @producer-0, "sa-producer-0": @check-0 did not check #10',
                '  @producer-1, "sa-producer-1": @check-1 did not check #11',
                '  @producer-2, "sa-producer-2": @check-2 did not check #12',
            ],
        )
        self.assertIn(summary.split("\n", 1)[1], self.turn(), "it stays until they go on")

    def test_eight_are_all_named_with_their_subagents(self) -> None:
        names = self.end_early(8)
        summary = self.turn()
        self.assertLessEqual(len(summary), LEAD_SUMMARY_MAX_CHARS)
        for name in names:
            self.assertIn(f'@{name}, "sa-{name}"', summary)
        self.assertEqual(summary.count("Read the Board: your checks are not done."), 1)
        self.assertNotIn("more", summary.split("Ended before")[1])

    def test_only_when_the_text_does_not_fit_a_count_stands_for_the_rest(self) -> None:
        self.ctx.config["plugins"]["entries"]["swarm-board"]["settings"]["max_live_members"] = 60
        names = sorted(self.end_early(18, "producer-long-name"))
        summary = self.turn()
        self.assertLessEqual(len(summary), LEAD_SUMMARY_MAX_CHARS)
        shown = [name for name in names if f'"sa-{name}"' in summary]
        self.assertGreaterEqual(len(shown), 5)
        self.assertEqual(shown, names[: len(shown)])
        self.assertIn(f"and {len(names) - len(shown)} more producers", summary)

    def test_a_stall_says_the_same(self) -> None:
        self.post("coder", "[done] revision 1a")
        self.stop("coder")
        self.ctx.clock.advance(3600)
        summary = self.turn()
        self.assertIn("next: follow the line about the checks.", summary)
        self.assertNotIn("dispatch the queued Wave", summary)


class TestWithoutADivision(DividedCase):
    division = "off"

    def test_the_turn_of_the_lead_asks_the_store_nothing_more(self) -> None:
        self.begin(member("coder"), checker("rev-1"))
        self.start("coder")
        self.post("coder", "[done] revision 1a")
        self.stop("coder")
        with _traced_statements() as statements:
            self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD))
        self.assertFalse([text for text in statements if "manager = " in text])


if __name__ == "__main__":
    unittest.main()
