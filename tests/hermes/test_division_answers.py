"""What the Lead reads when a call is divided: whom it dispatches, who starts the rest, and who stays."""

from __future__ import annotations

import json
import re
import unittest
from typing import Any

from swarm_board.core.models import MAX_POST_BYTES
from tests.hermes.test_division import DividedCase, checker, member
from tests.hermes.test_hooks import LEAD, LEAD_CONV
from tests.hermes.test_route_middleware_modes import _mmap, _opt

DISPATCH = (
    "Nothing was started yet. Enlisted, in order: {}. Send {}, with its header at the start of the goal, and "
    "with its option when it has one."
)
ONE = "it with delegate_task"
ALL = "all of them in one delegate_task call: one task for each"
ONE_RESULT = "You get one result for each group, when all is checked."


class AnswerCase(DividedCase):
    def configure(self, division: object, **delegation: Any) -> None:
        super().configure(
            division, **{"independent_completions": True, "worktree_isolation": True, **delegation}
        )

    def envelopes(self, answer: dict[str, Any]) -> list[str]:
        return [envelope["member"] for envelope in answer["brief_envelopes"]]

    def of_briefs(self, answer: dict[str, Any]) -> list[str]:
        return [warning for warning in answer["warnings"] if warning.startswith("Brief of")]


class TestTheGroups(AnswerCase):
    def test_the_lead_dispatches_the_producers_and_nobody_else(self) -> None:
        answer = self.begin(
            member("coder"),
            member("docs"),
            checker("rev-1", "Check @coder: the tests."),
            checker("rev-2", "Check @coder: the texts."),
            checker("rev-3", "Check @docs."),
        )
        self.assertEqual(
            answer["groups"],
            [{"lead": "coder", "members": ["rev-1", "rev-2"]}, {"lead": "docs", "members": ["rev-3"]}],
        )
        self.assertEqual(self.envelopes(answer), ["coder", "docs"])
        self.assertEqual(
            answer["next_step"],
            DISPATCH.format("coder (brief #1), docs (brief #2)", ALL)
            + " Send no task for these: @coder starts @rev-1 and @rev-2; @docs starts @rev-3. "
            + ONE_RESULT,
        )
        self.assertEqual([m["name"] for m in answer["members"]], ["coder", "docs", "rev-1", "rev-2", "rev-3"])
        self.assertEqual(answer["warnings"], [])

    def test_the_header_of_a_producer_says_whom_it_starts_and_how(self) -> None:
        answer = self.begin(member("coder"), member("docs"), checker("rev-1"), checker("rev-2"))
        coder, docs = (envelope["header"] for envelope in answer["brief_envelopes"])
        self.assertIn(
            " You start @rev-1 and @rev-2: the answer to your [done] has the exact delegate_task call in "
            "lane. Send it as it stands, repair what they reject, and end your Run when lane says so.",
            coder,
        )
        self.assertNotIn("lane", docs)

    def test_only_those_that_the_lead_dispatches_are_warned_about(self) -> None:
        """Without independent completions a mixed call is held; these checkers are not in that call."""
        self.configure("checkers", independent_completions=False)
        self.assertEqual(self.begin(member("coder"), checker("rev-1"))["warnings"], [])

    def test_the_status_of_the_lead_names_only_whom_it_dispatches(self) -> None:
        self.begin(member("coder"), checker("rev-1"), checker("rev-2", "Check the site."))
        self.assertEqual(self.admin("status")["not_dispatched"], ["coder", "rev-2"])


class TestALaterChecker(AnswerCase):
    def test_a_running_producer_starts_it_by_itself(self) -> None:
        self.begin(member("coder"))
        self.start("coder")
        answer = self.enlist(checker("rev-1"))
        self.assertEqual(self.envelopes(answer), [])
        self.assertEqual(
            answer["next_step"],
            f"Nothing was started yet. Send no task for these: @coder starts @rev-1. {ONE_RESULT}",
        )

    def test_a_stopped_producer_is_continued_with_the_call_in_the_answer(self) -> None:
        self.begin(member("coder"))
        self.start("coder")
        self.stop("coder")
        answer = self.enlist(checker("rev-1"))
        self.assertEqual(
            answer["next_step"],
            f"Nothing was started yet. Send no task for these: @coder starts @rev-1. {ONE_RESULT} "
            '@coder has ended: continue it now with delegate_task(action="continue", subagent_id="sa-coder", '
            'message="Read the Board: you have a new checker.").',
        )
        self.assertEqual(self.of_briefs(answer), [], "next_step already says that it must be continued")

    def test_the_warning_stays_for_everybody_else_that_a_brief_calls(self) -> None:
        self.begin(member("coder"), member("notes", "Take notes.", "scout"))
        for name in ("coder", "notes"):
            self.start(name)
            self.stop(name)
        (warning,) = self.of_briefs(self.enlist(checker("rev-1", "Check @coder with @notes.")))
        self.assertTrue(warning.startswith("Brief of @rev-1: @notes is stopped and reads this only"), warning)

    def test_a_retired_producer_starts_nobody(self) -> None:
        self.begin(member("coder"))
        self.admin("kill", member="coder")
        answer = self.enlist(checker("rev-1"))
        self.assertNotIn("groups", answer)
        self.assertEqual(self.envelopes(answer), ["rev-1"])
        self.assertTrue(
            answer["next_step"].endswith("@rev-1 stays with you, because its producer is retired."),
            answer["next_step"],
        )


class TestASecondWriterInTheCheckout(AnswerCase):
    """It joins later, so the checkers of the first would test files that somebody still writes."""

    GOES_BACK = (
        "because another writer now works in the same checkout as the producer. Send it with "
        "delegate_task when that producer has delivered, with its header from brief_envelopes."
    )

    def writer(self, name: str) -> dict[str, Any]:
        return member(name, workspace_policy="paths", owned_paths=[name])

    def test_a_checker_that_never_ran_goes_back_and_is_in_the_calls_of_the_lead(self) -> None:
        self.configure("checkers", **_mmap([_opt("review", "m-1"), _opt("deep", "m-2")], default="deep"))
        self.begin(
            self.writer("coder"),
            checker("rev-1", option="review"),
            member("ui"),
            checker("rev-2", "Check @ui."),
        )
        self.start("coder")
        self.assertIn("rev-1", str(self.lane()))
        answer = self.enlist(self.writer("docs"))
        self.assertEqual(self.managers(), {"rev-2": "ui"})
        self.assertEqual(
            self.history("manager"),
            [{"member": "rev-1", "from": "coder", "to": "coordinator", "why": "shared_checkout"}],
        )
        self.assertEqual(self.envelopes(answer), ["docs", "rev-1"])
        self.assertEqual([e.get("option") for e in answer["brief_envelopes"]], [None, "review"])
        self.assertEqual([m["name"] for m in answer["members"]], ["docs"])
        step = answer["next_step"]
        self.assertIn("Enlisted, in order: docs (brief #5). ", step)
        self.assertTrue(step.endswith(f" @rev-1 goes back to you, {self.GOES_BACK}"), step)
        self.assertNotIn("groups", answer)
        self.assertEqual(self.admin("status")["not_dispatched"], ["docs", "rev-1", "ui"])
        done = self.post("coder", "[done] revision 1a")
        self.assertNotIn("lane", done, "its producer gets no call for it any more")
        self.start("rev-1")
        self.assertEqual(self.call("rev-1", "swarm_read", {})["member"], "rev-1")

    def test_one_that_already_ran_stays_with_its_producer(self) -> None:
        self.begin(self.writer("coder"), checker("rev-1"), checker("rev-2"))
        self.start("coder")
        self.post("coder", "[done] revision 1a")
        self.check("rev-1", "REJECT @coder tests")
        answer = self.enlist(self.writer("docs"))
        self.assertEqual(self.managers(), {"rev-1": "coder"})
        self.assertEqual(self.envelopes(answer), ["docs", "rev-2"])
        lane = self.post("coder", "[done] revision 2b")["lane"]
        self.assertEqual([call["subagent_id"] for call in lane["next_calls"]], ["sa-rev-1"])

    def test_a_writer_in_its_own_worktree_and_a_checker_change_nothing(self) -> None:
        self.begin(self.writer("coder"), checker("rev-1"))
        self.enlist(member("docs", workspace_policy="worktree"), checker("rev-2"))
        self.assertEqual(self.managers(), {"rev-1": "coder", "rev-2": "coder"})

    def test_a_scout_goes_back_too_and_a_retired_writer_does_not_count(self) -> None:
        self.begin(self.writer("coder"), self.writer("old"), member("ui"))
        self.admin("kill", member="old")
        self.enlist(member("prices", "Look up prices for @coder.", "scout"), checker("rev-1"))
        self.assertEqual(self.managers(), {"prices": "coder", "rev-1": "coder"})
        answer = self.enlist(self.writer("docs"))
        self.assertEqual(self.managers(), {})
        plural = self.GOES_BACK.replace("Send it", "Send them").replace("its header", "their headers")
        self.assertTrue(answer["next_step"].endswith(f"@prices and @rev-1 go back to you, {plural}"))

    def test_also_after_the_setting_went_off(self) -> None:
        self.begin(self.writer("coder"), checker("rev-1"))
        self.configure("off")
        answer = self.enlist(self.writer("docs"))
        self.assertEqual(self.managers(), {})
        self.assertEqual(self.envelopes(answer), ["docs", "rev-1"])
        self.assertIn("@rev-1 goes back to you", answer["next_step"])

    def test_a_call_that_is_refused_hands_nobody_back(self) -> None:
        self.begin(self.writer("coder"), checker("rev-1"))
        self.ctx.config["plugins"]["entries"]["swarm-board"]["settings"]["max_live_members"] = 2
        call = {"action": "enlist", "members": [self.writer("docs")]}
        refused = self.ctx.call_as_lead("swarm_admin", call, session_id=LEAD, conversation_id=LEAD_CONV)
        self.assertFalse(refused["ok"])
        self.assertEqual(self.managers(), {"rev-1": "coder"})


class TestWhoStaysWithTheLead(AnswerCase):
    def test_each_reason_word_for_word(self) -> None:
        paths = {"workspace_policy": "paths"}
        both = [member("coder"), member("docs")]
        cases: dict[str, tuple[list[dict[str, Any]], dict[str, Any]]] = {
            "@rev-1 stays with you, because no producer is named in the brief. To change that, retire it and "
            "enlist it again with @ and the producer's name in its brief.": (
                [*both, checker("rev-1", "Check the tests.")],
                {},
            ),
            "@rev-1 stays with you, because more than one producer is named in the brief.": (
                [*both, checker("rev-1", "Check @coder and @docs.")],
                {},
            ),
            "@rev-1 and @rev-2 stay with you, because Hermes lets that producer start no Member.": (
                [*both, checker("rev-1"), checker("rev-2")],
                {"max_spawn_depth": 1},
            ),
            "@rev-1 stays with you, because another writer works in the same checkout.": (
                [
                    member("coder", owned_paths=["a"], **paths),
                    member("docs", owned_paths=["b"], **paths),
                    checker("rev-1"),
                ],
                {},
            ),
        }
        for sentence, (members, delegation) in cases.items():
            with self.subTest(sentence=sentence):
                self.again()
                self.configure("checkers", **delegation)
                answer = self.begin(*members)
                self.assertTrue(
                    answer["next_step"].endswith(f"when it has one. {sentence}"), answer["next_step"]
                )
                self.assertEqual(self.envelopes(answer), [m["name"] for m in members])
                self.assertNotIn("groups", answer)

    def test_some_are_led_and_some_are_not(self) -> None:
        answer = self.begin(member("coder"), checker("rev-1"), checker("rev-2", "Check the site."))
        self.assertEqual(self.envelopes(answer), ["coder", "rev-2"])
        self.assertIn(
            f"@coder starts @rev-1. {ONE_RESULT} @rev-2 stays with you, because", answer["next_step"]
        )


class TestNothingToDivide(AnswerCase):
    def plain(self, answer: dict[str, Any]) -> str:
        return re.sub(r"sw_[0-9a-f]+", "sw_1", json.dumps(answer))

    def test_a_small_swarm_reads_the_same_with_the_setting_on_and_off(self) -> None:
        """Without a checker that names a producer no word of any answer changes."""
        found = []
        for division in ("off", "checkers"):
            self.again()
            self.configure(division)
            found.append(
                [
                    self.plain(self.begin(member("coder"), member("notes", "Take notes.", "scout"))),
                    self.plain(self.enlist(member("docs"))),
                    self.plain(self.admin("status")),
                ]
            )
        self.assertEqual(found[0], found[1])

    def test_off_a_swarm_with_checkers_reads_as_before(self) -> None:
        self.configure("off")
        answer = self.begin(member("coder"), checker("rev-1"))
        self.assertNotIn("groups", answer)
        self.assertEqual(self.envelopes(answer), ["coder", "rev-1"])
        self.assertEqual(answer["next_step"], DISPATCH.format("coder (brief #1), rev-1 (brief #2)", ALL))
        self.assertNotIn("lane", json.dumps(answer["brief_envelopes"]))
        self.assertEqual(self.admin("status")["not_dispatched"], ["coder", "rev-1"])


class TestTheSizeOfTheHeader(AnswerCase):
    def test_a_producer_with_many_checkers_gets_a_short_line(self) -> None:
        many = [checker(f"a-very-long-verifier-{i}", f"Check @coder, part {i}.") for i in range(9)]
        header = self.begin(member("coder"), *many)["brief_envelopes"][0]["header"]
        self.assertIn(" You start 9 Members (@a-very-long-verifier-0, @a-very-long-verifier-1, ", header)

    def test_a_header_that_would_be_too_long_with_that_line_is_refused_before_anything_is_stored(
        self,
    ) -> None:
        """The longest write set that still fits without checkers."""
        self.configure("off")
        longest = 0
        for size in range(2900, 3600, 10):
            writer = member("coder", workspace_policy="paths", owned_paths=self.write_set(size))
            if not self.try_start(writer, checker("rev-1"))["ok"]:
                break
            longest = size
            self.admin("close")
        self.assertGreater(longest, 2900)
        writer = member("coder", workspace_policy="paths", owned_paths=self.write_set(longest))
        self.configure("checkers")
        refused = self.try_start(writer, checker("rev-1"))
        self.assertIn(f"would pass the {MAX_POST_BYTES}-byte post limit", refused["message"])
        self.assertTrue(self.try_start(writer)["ok"], "without a checker nothing changes")

    def write_set(self, size: int) -> list[str]:
        return [f"src/{i:03}{'x' * 90}" for i in range(size // 100)] + ["y" * (size % 100 + 1)]

    def try_start(self, *members: dict[str, Any]) -> dict[str, Any]:
        call = {"action": "start", "title": "Garden shop", "members": list(members)}
        return self.ctx.call_as_lead("swarm_admin", call, session_id=LEAD, conversation_id=LEAD_CONV)


if __name__ == "__main__":
    unittest.main()
