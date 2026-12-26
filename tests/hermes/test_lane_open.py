"""What is still open in a Lane, and since when: the producer, its sub-coordinator and the report agree."""

from __future__ import annotations

import sqlite3
import unittest
from contextlib import closing
from dataclasses import replace
from itertools import product
from typing import get_args

from swarm_board.core.lane_state import Check, CheckState, LaneState, load_lane
from swarm_board.hermes.lane_calls import lane_step
from swarm_board.hermes.lane_lead import open_line, open_scouts
from tests.hermes.fake_ctx import post_tool_call_payload
from tests.hermes.test_division import member
from tests.hermes.test_lane_ends import EndCase
from tests.hermes.test_lane_enlist import LEADER, pieces
from tests.hermes.test_lane_lead import BLOCKED

REPORT_NOW = "No call is left. Post one [done] that calls @coordinator"
REPORTED = "Your report is on the Board."
ACCEPT = "[done] Checked.\nACCEPT @coder-1"
GIVE_UP = "End your Run now and say so in your final answer. The Lead decides how it goes on."


class OpenCase(EndCase):
    """`coder-1` works and leads the verifier `rev-1` and the scout `prices`; `coder-2` is accepted."""

    def build(self) -> None:
        self.begin(*pieces(2), member("prices", "Look up prices for @coder-1.", "scout"))
        self.start(LEADER)
        self.work("coder-2", "[done] revision 2b", verdict="ACCEPT")
        self.run_of("coder-1")

    def run_of(self, name: str, by: str | None = LEADER) -> None:
        self.ctx.clock.advance(10)
        self.start(name, by)

    def check_run(self, name: str, *posts: str, status: str = "completed") -> int:
        """One whole Run of a checker of coder-1. Returns the number of its last post."""
        self.run_of(name, "coder-1")
        seq = 0
        for text in posts:
            seq = self.post(name, text)["seq"]
        self.end(name, "coder-1", status)
        return seq

    def end(self, name: str = "coder-1", by: str | None = LEADER, status: str = "completed") -> None:
        self.ctx.clock.advance(10)
        self.stop(name, by, status=status)
        self.ctx.clock.advance(10)

    def calls_of(self, name: str) -> list[str]:
        """Whom its next calls start or continue."""
        found: list[str] = []
        for call in self.lane(name).get("next_calls", []):
            found += [task["goal"].split("member:")[1].split("]")[0] for task in call.get("tasks", ())]
            found += [call["subagent_id"].removeprefix("sa-")] if "subagent_id" in call else []
        return found

    def says_next(self, name: str) -> str:
        return str(self.lane(name)["next_step"])

    def report(self, text: str = "coder-1, coder-2 and prices") -> str:
        return str(self.post(LEADER, f"[done] @coordinator {text}")["lane"]["next_step"])


class TestAReportThatIsOld(OpenCase):
    def build(self) -> None:
        super().build()
        self.check_run("prices", "[done] three prices")

    def test_after_an_answer_and_a_verdict_it_reports_again(self) -> None:
        self.post("coder-1", "[done] revision 1a")
        self.check_run("rev-1", "[blocked] Which version?")
        self.end()
        self.assertIn("@coder-1 blocked (#", self.says_next(LEADER))
        self.assertIn(REPORTED, self.report())
        self.stop(LEADER)
        self.says("@rev-1 Version A.")
        self.run_of(LEADER, None)
        self.assertEqual(self.calls_of(LEADER), ["coder-1"])
        self.run_of("coder-1")
        self.assertEqual(self.calls_of("coder-1"), ["rev-1"])
        self.check_run("rev-1", ACCEPT)
        self.assertIn("Every checker accepted", self.says_next("coder-1"))
        self.end()
        text = self.says_next(LEADER)
        self.assertTrue(text.startswith(REPORT_NOW), text)
        self.assertIn("@coder-1 accepted (#", text)
        self.assertIn(REPORTED, self.report())
        for _ in range(2):
            self.ctx.clock.advance(60)
            self.assertIn(REPORTED, self.says_next(LEADER), "a read asks for nothing")

    def test_a_verdict_alone_makes_it_old_and_the_same_one_again_does_not(self) -> None:
        self.post("coder-1", "[done] revision 1a")
        for _ in range(2):
            self.check_run("rev-1", "I looked.")
        self.end()
        self.assertIn("no verdict on #", self.says_next(LEADER))
        self.assertIn(REPORTED, self.report())
        self.run_of("rev-1", None)  # the Lead continues the checker himself
        self.post("rev-1", ACCEPT)
        self.assertTrue(self.says_next(LEADER).startswith(REPORT_NOW))
        self.assertIn(REPORTED, self.report())
        self.post("rev-1", ACCEPT)
        self.assertIn(REPORTED, self.says_next(LEADER))

    def test_an_accept_of_the_lead_over_a_rejection_makes_it_old(self) -> None:
        cases = {
            "at once": ("accepted", "accepted (#"),
            "after a Run without a word": ("awaiting_verdict", "are open"),
        }
        for what, (state, line) in cases.items():
            with self.subTest(what):
                self.again()
                self.post("coder-1", "[done] revision 1a")
                self.check_run("rev-1", "[done] Checked.\nREJECT @coder-1 tests")
                self.end()
                if what != "at once":
                    self.run_of("coder-1")
                    self.end()
                    self.assertIn("was rejected", self.says_next(LEADER))
                self.report()
                self.says("ACCEPT @coder-1")
                text = self.says_next(LEADER)
                self.assertTrue(text.startswith(REPORT_NOW), text)
                self.assertIn(line, text)
                row = next(r for r in self.admin("status")["roster"] if r["name"] == "coder-1")
                self.assertEqual(row["state"], state, "and the pane agrees")

    def test_a_run_that_the_lead_gave_a_producer_makes_it_old_when_it_ends(self) -> None:
        self.end()
        self.run_of("coder-1", None)
        self.assertIn("at work, and not in a call of yours", self.says_next(LEADER))
        self.assertIn(REPORTED, self.report())
        self.ctx.clock.advance(10)
        self.assertIn(REPORTED, self.says_next(LEADER))
        self.end(by=None)
        self.run_of("coder-1", None)
        self.end(by=None)
        self.assertTrue(self.says_next(LEADER).startswith(REPORT_NOW))
        self.assertIn(REPORTED, self.report())


class TestAQuestionToTheLead(OpenCase):
    def test_before_the_delivery_the_producer_reads_who_waits_and_may_go_on(self) -> None:
        for name in ("prices", "rev-1"):
            with self.subTest(name):
                self.again()
                self.check_run(name, BLOCKED)
                self.assertIn(
                    f"@{name} is blocked and waits for the Lead. Go on with what does not need his answer. "
                    "When nothing is left without it, end your Run and say so in your final answer.",
                    self.says_next("coder-1"),
                )

    def test_nobody_continues_the_producer_before_he_answers(self) -> None:
        for name in ("prices", "rev-1"):
            with self.subTest(name):
                self.again()
                seq = self.check_run(name, BLOCKED)
                self.end()
                self.assertEqual(self.calls_of(LEADER), [])
                line = f"@coder-1 blocked (#{seq}), and it waits for the Lead"
                self.assertIn(line, self.says_next(LEADER))
                row = next(r for r in self.admin("status")["roster"] if r["name"] == name)
                self.assertEqual(row["next_actor"], "coordinator")
                self.says(f"@{name} The first one.")
                self.assertEqual(self.calls_of(LEADER), ["coder-1"])

    def test_the_answer_brings_the_scout_back_until_its_findings_are_there(self) -> None:
        self.check_run("prices", BLOCKED)
        self.assertEqual(self.calls_of("coder-1"), [])
        self.says("@prices The first one.")
        self.assertEqual(self.calls_of("coder-1"), ["prices"])
        self.check_run("prices", "[done] three prices")
        self.assertEqual(self.calls_of("coder-1"), [])

    def test_a_delivery_does_not_answer_a_scout(self) -> None:
        seq = self.check_run("prices", BLOCKED)
        self.post("coder-1", "[done] revision 1a")
        self.assertEqual(self.calls_of("coder-1"), ["rev-1"])
        self.check_run("rev-1", ACCEPT)
        self.assertEqual(
            self.lane("coder-1"), {"next_step": f"@prices is blocked and waits for the Lead. {GIVE_UP}"}
        )
        self.end()
        self.assertIn(f"@coder-1 blocked (#{seq})", self.says_next(LEADER))
        row = next(r for r in self.admin("status")["roster"] if r["name"] == "prices")
        self.assertEqual(row["next_actor"], "coordinator")

    def test_a_delivery_gives_a_verifier_a_new_check(self) -> None:
        self.check_run("rev-1", BLOCKED)
        self.assertEqual(self.calls_of("coder-1"), ["prices"])
        self.post("coder-1", "[done] revision 1a")
        self.assertEqual(sorted(self.calls_of("coder-1")), ["prices", "rev-1"])

    def test_of_two_questions_the_open_one_counts(self) -> None:
        first = self.check_run("prices", BLOCKED)
        self.post("coder-1", "[done] revision 1a")
        second = self.check_run("rev-1", BLOCKED)
        self.end()
        self.assertIn(f"@coder-1 blocked (#{first})", self.says_next(LEADER))
        self.assertIn(REPORTED, self.report())
        self.says("@prices The first one.")
        self.assertEqual(self.calls_of(LEADER), [])
        text = self.says_next(LEADER)
        self.assertTrue(text.startswith(REPORT_NOW), text)
        self.assertIn(f"@coder-1 blocked (#{second})", text)
        self.says("@rev-1 The second one.")
        self.assertEqual(self.calls_of(LEADER), ["coder-1"])
        self.run_of("coder-1")
        self.assertEqual(sorted(self.calls_of("coder-1")), ["prices", "rev-1"])

    def test_an_answer_gives_new_tries_to_all_who_need_them(self) -> None:
        """It comes while the sub-coordinator works, after the checker and its producer used theirs."""
        self.check_run("prices", "[done] three prices")
        self.post("coder-1", "[done] revision 1a")
        self.check_run("rev-1", "I looked.")
        self.end()
        self.assertEqual(self.calls_of(LEADER), ["coder-1"])
        self.run_of("coder-1")
        self.check_run("rev-1", BLOCKED)
        self.end()
        self.assertEqual(self.calls_of(LEADER), [])
        self.says("@rev-1 The first one.")
        self.assertEqual(self.calls_of(LEADER), ["coder-1"])
        self.run_of("coder-1")
        self.assertEqual(self.calls_of("coder-1"), ["rev-1"])
        for _ in range(2):
            self.check_run("rev-1", "I looked.")
        self.assertEqual(self.calls_of("coder-1"), [], "two more, and then it ends")
        self.end()
        self.assertEqual(self.calls_of(LEADER), [])

    def test_a_second_post_of_the_lead_is_an_answer_too(self) -> None:
        """The first one may only have said that he looks into it."""
        self.check_run("rev-1", BLOCKED)
        self.check_run("prices", "[done] three prices")
        self.post("coder-1", BLOCKED)
        self.end()
        self.says("@coder-1 I look into it.")
        self.run_of("coder-1")
        self.end()
        self.assertEqual(self.calls_of(LEADER), [])
        self.assertIn(REPORTED, self.report())
        self.says("@coder-1 The first one.")
        self.assertEqual(self.calls_of(LEADER), ["coder-1"])

    def test_after_a_restart_it_does_not_say_that_he_answered(self) -> None:
        self.post("coder-1", BLOCKED)
        self.crash()
        self.start(LEADER)
        (call,) = self.lane(LEADER)["next_calls"]
        self.assertEqual(
            call["message"],
            "Read the Board for the answer of the Lead to your [blocked] post, and go on with your brief. "
            "When there is none and you cannot go on without it, post [blocked] again and end your Run.",
        )


class TestAScoutWithoutFindings(OpenCase):
    def accepted(self, status: str | None = None) -> None:
        """coder-1 is accepted. With `status`, `prices` had one Run that ended so, without a word."""
        self.post("coder-1", "[done] revision 1a")
        self.check_run("rev-1", ACCEPT)
        if status is not None:
            self.check_run("prices", status=status)

    def cut(self) -> None:
        self.accepted()
        self.run_of("prices", "coder-1")
        self.crash()
        self.start(LEADER)

    def test_after_a_restart_its_producer_comes_back_and_then_it(self) -> None:
        self.cut()
        self.assertEqual(
            self.lane(LEADER)["next_calls"],
            [
                {
                    "action": "continue",
                    "subagent_id": "sa-coder-1",
                    "message": "Read the Board: @prices did not post its findings yet.",
                }
            ],
        )
        self.run_of("coder-1")
        self.assertEqual(self.calls_of("coder-1"), ["prices"])
        self.check_run("prices", "[done] three prices")
        self.assertTrue(
            self.says_next("coder-1").startswith(
                "You worked again after #9 without a new [done], so its checks are open again. If the work "
                "changed, post a new [done] with its revision, and use the calls in its answer. Otherwise: "
            )
        )
        self.assertEqual(self.calls_of("coder-1"), ["rev-1"], "the findings can have changed the work")
        self.check_run("rev-1", ACCEPT)
        self.assertEqual(self.calls_of("coder-1"), [])
        self.end()
        self.assertIn("@coder-1 accepted (#9);", self.says_next(LEADER))

    def test_one_that_restarts_cut_off_again_and_again_still_goes_on(self) -> None:
        for _ in range(3):
            self.run_of("prices", "coder-1")
            self.crash()
            self.start(LEADER)
            self.start("coder-1", LEADER)
            self.assertEqual(self.calls_of("coder-1"), ["prices"])

    def test_one_whose_producer_ended_first_goes_on_too(self) -> None:
        """Hermes never said that it stopped, so it was cut off when the next Run of its producer began."""
        self.accepted()
        self.run_of("prices", "coder-1")
        self.end()
        self.run_of("coder-1")
        self.assertEqual(self.calls_of("coder-1"), ["prices"])

    def test_a_check_before_the_scout_in_the_same_later_run_counts(self) -> None:
        self.post("coder-1", "[done] revision 1a")
        self.end()
        self.run_of("coder-1")
        self.check_run("rev-1", ACCEPT)
        self.check_run("prices", "[done] three prices")
        self.assertEqual(self.calls_of("coder-1"), [])

    def test_when_the_tries_are_used_up_the_report_says_that_it_is_open(self) -> None:
        self.cut()
        self.run_of("coder-1")
        self.end()  # it did not send the call
        self.assertEqual(self.calls_of(LEADER), [])
        text = self.says_next(LEADER)
        self.assertIn(
            "@coder-1 not finished: the checks of #9 are open, open: @prices has no findings;", text
        )
        self.assertIn("says nothing of @prices.", self.report("coder-1 and coder-2 are accepted"))
        self.assertIn(REPORTED, self.report())

    def test_a_report_with_what_the_board_says_is_always_enough(self) -> None:
        """Whatever else holds the piece up: who has to be named stands in the line of the Board."""
        self.post("coder-1", "[done] revision 1a")
        self.check_run("prices", status="interrupted")
        self.check_run("rev-1", BLOCKED)
        self.end()
        line = self.says_next(LEADER).split("The Board says: ")[1]
        self.assertIn("and it waits for the Lead, open: @prices was stopped on purpose; @coder-2", line)
        self.assertIn(REPORTED, self.report(line))

    def test_one_that_failed_gets_a_second_run_and_no_third(self) -> None:
        self.accepted("failed")
        self.assertEqual(self.calls_of("coder-1"), ["prices"])
        self.check_run("prices", status="failed")
        self.assertEqual(
            self.lane("coder-1"), {"next_step": f"@prices posted no findings in 2 Runs. {GIVE_UP}"}
        )
        self.end()
        self.assertEqual(self.calls_of(LEADER), [])
        self.assertIn("open: @prices has no findings", self.says_next(LEADER))

    def test_before_the_delivery_a_failed_one_stops_nobody(self) -> None:
        for _ in range(2):
            self.check_run("prices", status="failed")
        self.assertEqual(self.calls_of("coder-1"), [])
        self.assertTrue(self.says_next("coder-1").startswith("Do your work and post [done]"))

    def test_one_that_was_stopped_on_purpose_stays_stopped_and_is_named(self) -> None:
        self.accepted("interrupted")
        self.assertEqual(self.calls_of("coder-1"), [])
        self.assertIn("Every checker accepted", self.says_next("coder-1"))
        self.end()
        self.assertEqual(self.calls_of(LEADER), [])
        self.assertIn("open: @prices was stopped on purpose", self.says_next(LEADER))

    def test_one_that_ended_with_a_stop_of_the_whole_lane_goes_on(self) -> None:
        self.accepted()
        self.run_of("prices", "coder-1")
        self.ctx.clock.advance(10)
        self.stop("prices", "coder-1", status="interrupted")
        self.stop("coder-1", LEADER, status="interrupted")
        self.stop(LEADER, status="interrupted")
        self.run_of(LEADER, None)
        self.assertEqual(self.calls_of(LEADER), ["coder-1"])
        self.run_of("coder-1")
        self.assertEqual(self.calls_of("coder-1"), ["prices"])

    def test_one_that_was_retired_is_not_open(self) -> None:
        self.check_run("prices", BLOCKED)
        self.assertIn("@prices is blocked", self.says_next("coder-1"))
        self.admin("kill", member="prices")
        self.assertNotIn("prices", self.says_next("coder-1"))
        self.accepted()
        self.end()
        self.assertEqual(self.calls_of(LEADER), [])
        self.assertIn("@coder-1 accepted (#", self.says_next(LEADER))
        self.assertNotIn("prices", self.says_next(LEADER))

    def test_one_that_ended_by_itself_is_named_and_not_sent_again(self) -> None:
        """Its last words went to its producer, which could still ask it."""
        self.accepted("completed")
        self.assertEqual(self.calls_of("coder-1"), [])
        self.end()
        self.assertEqual(self.calls_of(LEADER), [])
        self.assertIn("open: @prices ended without a [done]", self.says_next(LEADER))

    def test_one_that_never_started_is_open_too(self) -> None:
        self.accepted()
        self.end()
        self.assertEqual(self.calls_of(LEADER), ["coder-1"])


GOES_ON, STOPPED, ENDED = "goes on", "stopped on purpose", "ended by itself"
# How the Run of the manager ended that started an interrupted one: the answer when that was at most 150
# seconds after the interrupted one, and when it was later.
STARTERS = {
    "open": (STOPPED, STOPPED),  # the manager went on without it, so somebody wanted its end
    "completed": (STOPPED, STOPPED),
    "nobody": (STOPPED, STOPPED),  # nothing says that it was cut, so the Lead reads its name
    "interrupted": (GOES_ON, STOPPED),  # one stop or one crash ended both, unless the manager went on
    "failed": (GOES_ON, STOPPED),
    "stale": (GOES_ON, STOPPED),
    "unknown": (STOPPED, STOPPED),  # Hermes never reported the end of these two, so nothing proves a cut
    "cut": (STOPPED, STOPPED),
}
# The other ends are nobody's stop, whatever happened to the manager.
BY_ITSELF = {
    "coder-1": {"completed": GOES_ON, "failed": GOES_ON, "stale": GOES_ON},
    "prices": {"completed": ENDED, "failed": GOES_ON, "stale": GOES_ON},
}


class TestWhoWasStoppedOnPurpose(OpenCase):
    """One rule for a producer and a scout: whether its last Run was cut together with its manager."""

    def write(self, *statements: tuple[str, dict[str, object]]) -> None:
        with closing(sqlite3.connect(self.db_path)) as conn, conn:
            for sql, values in statements:
                conn.execute(sql, values)

    def end_of(self, run: int, status: str | None, at: int, *, cut: bool = False, seen: int = 0) -> None:
        """Write the end of a Run as the Board stores it."""
        detail = "json_set(json_remove(detail_redacted_json, '$.cut_with'), '$.end_status', :status" + (
            ", '$.cut_with', 'its-manager')" if cut else ")"
        )
        self.write(
            (
                "UPDATE member_runs SET end_status = :status, last_activity_at = :seen, "
                "ended_at = CASE WHEN :status IS NOT NULL THEN :at END WHERE id = :run",
                {"status": status, "at": at, "run": run, "seen": seen or None},
            ),
            (
                f"UPDATE audit_events SET at = :at, detail_redacted_json = {detail} "
                "WHERE action = 'run_stop' AND json_extract(detail_redacted_json, '$.run_id') = :run",
                {"status": status, "at": at, "run": run},
            ),
        )

    def started_by(self, run: int, manager_run: int | None) -> None:
        self.write(
            (
                "UPDATE audit_events SET detail_redacted_json = CASE WHEN :by IS NULL "
                "THEN json_remove(detail_redacted_json, '$.manager_run') "
                "ELSE json_set(detail_redacted_json, '$.manager_run', :by) END "
                "WHERE action = 'run_start' AND json_extract(detail_redacted_json, '$.run_id') = :run",
                {"by": manager_run, "run": run},
            )
        )

    def new_run_of(self, manager: str, at: int, *, begins: bool) -> None:
        self.write(
            ("DELETE FROM member_runs WHERE subagent_id = 'later'", {}),
            (
                "INSERT INTO member_runs (swarm_id, member, subagent_id, started_at) "
                "SELECT :sid, :name, 'later', :at WHERE :begins",
                {"sid": self.sid, "name": manager, "at": at, "begins": begins},
            ),
        )

    def answer(self, child: str) -> str:
        if child == "prices":
            lane = self.core().db.read(lambda conn: load_lane(conn, self.sid, "coder-1"))
            assert lane is not None
            (scout,) = lane.scouts()
            return {"due": GOES_ON, "stopped": STOPPED, "ended": ENDED}[scout.state]
        step = lane_step(self.core(), self.sid, LEADER)
        assert step is not None
        if [call.get("subagent_id") for call in step.next_calls] == ["sa-coder-1"]:
            return GOES_ON
        return STOPPED if "@coder-1 stopped on purpose" in step.next_step else step.next_step

    def test_every_combination(self) -> None:
        self.run_of("prices", "coder-1")
        self.end("prices", "coder-1", "interrupted")
        self.end(status="interrupted")
        self.end(LEADER, None)
        runs = {run.member: run.id for run in self.core().list_member_runs(self.sid)}
        ended = int(self.ctx.clock()) + 1000
        hours_later = ended + 20_000
        for child, manager in (("coder-1", LEADER), ("prices", "coder-1")):
            for end, starter, gap, cut, newer in product(
                ("interrupted", "completed", "failed", "stale"),
                STARTERS,
                (-600, 150, 151),
                (False, True),
                (False, True),
            ):
                with self.subTest(child, end=end, starter=starter, gap=gap, cut=cut, newer=newer):
                    self.end_of(runs[child], end, ended, cut=cut)
                    self.started_by(runs[child], None if starter == "nobody" else runs[manager])
                    if starter in ("unknown", "cut"):
                        written = "unknown" if starter == "unknown" else "interrupted"
                        self.end_of(
                            runs[manager], written, hours_later, cut=starter == "cut", seen=ended + gap
                        )
                    else:
                        status = {"open": None, "nobody": "failed"}.get(starter, starter)
                        self.end_of(runs[manager], status, ended + gap)
                    self.new_run_of(manager, hours_later, begins=newer)
                    wanted = STARTERS[starter][gap > 150] if not cut else GOES_ON
                    if end != "interrupted":
                        wanted = BY_ITSELF[child][end]
                    self.assertEqual(self.answer(child), wanted)

    def test_a_stop_lasts_over_every_new_run_of_the_manager(self) -> None:
        """The Lead stops one producer, and later goes on with the other one."""
        self.end(status="interrupted")
        self.assertIn("@coder-1 stopped on purpose", self.says_next(LEADER))
        for status in ("completed", "failed"):
            self.ctx.clock.advance(600)
            self.end(LEADER, None, status)
            self.run_of(LEADER, None)
            self.assertEqual(self.calls_of(LEADER), [])
            self.assertIn("@coder-1 stopped on purpose", self.says_next(LEADER))
        self.run_of("coder-1", None)  # only the Lead ends it
        self.end(by=None)
        self.assertEqual(self.calls_of(LEADER), ["coder-1"])

    def test_a_scout_that_was_cut_with_its_producer_at_the_time_limit_goes_on(self) -> None:
        """Hermes reports the two in either order."""
        for names in (("prices", "coder-1"), ("coder-1", "prices")):
            with self.subTest(names):
                self.again()
                self.run_of("prices", "coder-1")
                for name in names:
                    by, status = (LEADER, "timeout") if name == "coder-1" else ("coder-1", "interrupted")
                    self.end(name, by, status)
                self.run_of("coder-1")
                self.assertEqual(self.calls_of("coder-1"), ["prices"])

    def test_no_answer_of_the_lead_and_no_run_of_its_producer_brings_a_stopped_scout_back(self) -> None:
        """It had asked him something before somebody stopped it."""
        for answers in (False, True):
            with self.subTest(answers=answers):
                self.again()
                self.check_run("prices", BLOCKED, status="interrupted")
                self.end()
                if answers:
                    self.says("@coder-1 Go on without the prices.")
                self.run_of("coder-1")
                self.assertEqual(self.calls_of("coder-1"), [])
                self.run_of("prices", None)
                self.end("prices", None, "failed")
                self.assertEqual(self.calls_of("coder-1"), ["prices"], "the Lead continued it")

    def test_the_lead_gets_the_call_for_a_stopped_scout_that_had_asked(self) -> None:
        """Nobody below him continues it, so nobody may wait for it without a word."""
        call = 'delegate_task(action="continue", subagent_id="sa-prices", message="<next instruction>")'
        named = f"@prices was stopped on purpose, and only the Lead continues it: {call}."
        self.check_run("prices", BLOCKED, status="interrupted")
        self.end()
        self.says("@prices The first one.")
        self.run_of("coder-1")
        self.assertIn(named, self.says_next("coder-1"))
        self.post("coder-1", "[done] revision 1a")
        self.check_run("rev-1", ACCEPT)
        self.assertIn(named, self.says_next("coder-1"))
        self.end()
        self.assertIn(named, self.says_next(LEADER))
        self.assertIn(named, self.report("coder-1 and coder-2 are accepted"))
        self.assertIn(REPORTED, self.report())
        self.run_of("prices", None)
        self.post("prices", "[done] three prices")
        self.end("prices", None)
        self.assertNotIn(named, self.says_next(LEADER))

    def works(self, name: str) -> None:
        """A tool call of its own, which is a sign of life."""
        call = post_tool_call_payload(
            session_id=f"cs-{name}", task_id=f"sa-{name}", tool_name="terminal", args={}, result="ok"
        )
        self.ctx.fire("post_tool_call", **call)

    def test_after_a_restart_the_last_sign_of_life_of_the_manager_proves_no_cut(self) -> None:
        """Hermes still reported the scout, but not its producer: that end is written hours later."""
        for signs in ("none", "before", "after"):
            with self.subTest(signs=signs):
                self.again()
                self.run_of("prices", "coder-1")
                if signs != "none":
                    self.works("coder-1")
                self.end("prices", "coder-1", "interrupted")
                if signs == "after":
                    self.ctx.clock.advance(600)
                    self.works("coder-1")
                self.crash()
                self.ctx.clock.advance(20_000)
                self.start(LEADER)
                self.ctx.clock.advance(10)
                self.start("coder-1", LEADER)
                self.assertEqual(self.calls_of("coder-1"), [])
                self.assertIn("@prices was stopped on purpose, and only the Lead", self.says_next("coder-1"))

    def test_two_that_began_in_the_same_second_each_have_their_own_manager(self) -> None:
        self.start("prices", "coder-1")
        self.ctx.clock.advance(10)
        self.stop("prices", "coder-1", status="interrupted")
        self.end(status="interrupted")
        self.assertIn("@coder-1 stopped on purpose", self.says_next(LEADER))

    def test_the_findings_count_when_the_stop_came_after_them(self) -> None:
        self.check_run("prices", "[done] three prices", status="interrupted")
        self.assertNotIn("prices", str(self.lane("coder-1")))

    def test_an_answer_to_a_question_after_the_findings_brings_the_scout_back(self) -> None:
        self.check_run("prices", "[done] three prices", BLOCKED)
        self.says("@prices The first one.")
        self.assertEqual(self.calls_of("coder-1"), ["prices"])


class TestWhoTakesOverALane(OpenCase):
    """`kill` of the sub-coordinator tells the Lead what `lane` told it a moment before."""

    CONTINUE = 'delegate_task(action="continue", subagent_id="sa-{}", message="<next instruction>")'

    def handed_over(self) -> dict[str, str]:
        rows = self.admin("kill", member=LEADER)["members_now_yours"]
        self.assertEqual(rows[1], {"member": "coder-2", "state": "accepted"})
        return dict(rows[0])

    def test_a_scout_without_findings_is_named_with_the_call(self) -> None:
        def never_started() -> None:
            self.end()

        def cut_by_a_restart() -> None:
            self.run_of("prices", "coder-1")
            self.crash()
            self.start(LEADER)

        def failed_once() -> None:
            self.check_run("prices", status="failed")
            self.end()

        for happens in (never_started, cut_by_a_restart, failed_once):
            with self.subTest(happens.__name__):
                self.again()
                self.post("coder-1", "[done] revision 1a")
                self.check_run("rev-1", ACCEPT)
                happens()
                self.assertEqual(self.calls_of(LEADER), ["coder-1"])
                self.assertEqual(
                    self.handed_over(),
                    {
                        "member": "coder-1",
                        "state": "accepted",
                        "open": "@prices has no findings",
                        "continue": self.CONTINUE.format("coder-1"),
                    },
                )
                self.run_of("coder-1", None)
                self.assertEqual(self.calls_of("coder-1"), ["prices"])

    def test_one_that_no_run_of_the_producer_brings_back_is_named_only(self) -> None:
        stopped = f"@prices was stopped on purpose: {self.CONTINUE.format('prices')}"
        for status, line in (
            ("interrupted", stopped),
            ("completed", "@prices ended without a [done]"),
        ):
            with self.subTest(status):
                self.again()
                self.post("coder-1", "[done] revision 1a")
                self.check_run("rev-1", ACCEPT)
                self.check_run("prices", status=status)
                self.end()
                self.assertEqual(self.handed_over(), {"member": "coder-1", "state": "accepted", "open": line})

    def test_one_that_asked_the_lead_is_named_with_its_question_until_he_answers(self) -> None:
        for answers in (False, True):
            with self.subTest(answers=answers):
                self.again()
                self.post("coder-1", "[done] revision 1a")
                self.check_run("rev-1", ACCEPT)
                seq = self.check_run("prices", BLOCKED)
                self.end()
                row = {"member": "coder-1", "state": "accepted"}
                if answers:
                    self.says("@prices The first one.")
                    row |= {"open": "@prices has no findings", "continue": self.CONTINUE.format("coder-1")}
                else:
                    row |= {"open": f"@prices is blocked (#{seq}) and waits for the Lead"}
                self.assertEqual(self.handed_over(), row)

    def test_the_report_names_one_that_asked_the_lead(self) -> None:
        self.post("coder-1", "[done] revision 1a")
        self.check_run("rev-1", ACCEPT)
        seq = self.check_run("prices", BLOCKED)
        self.end()
        line = (
            f"@coder-1 blocked (#{seq}), and it waits for the Lead, "
            f"open: @prices is blocked (#{seq}) and waits for the Lead; @coder-2 accepted"
        )
        self.assertIn(line, self.says_next(LEADER))
        left_out = self.report("coder-1 waits for you, coder-2 is accepted")
        self.assertIn("says nothing of @prices.", left_out)
        self.assertIn(line, left_out)
        self.assertIn(REPORTED, self.report())

    def test_every_state_but_the_findings_is_open(self) -> None:
        """Also one that somebody adds later."""
        lines = {
            "blocked": "is blocked (#7) and waits for the Lead",
            "stopped": "was stopped on purpose",
            "ended": "ended without a [done]",
            "at_work": "is at work",
        }
        scout = next(m for m in self.core().list_members(self.sid) if m.name == "prices")
        for state in get_args(CheckState):
            with self.subTest(state):
                check = Check(scout, state, 7)
                lane = LaneState(self.sid, "coder-1", (scout,), (check,), delivery=9)
                self.assertEqual(open_scouts(lane), [] if state == "found" else [check])
                self.assertEqual(open_scouts(replace(lane, delivery=None)), [], "it is not what is missing")
                self.assertEqual(open_line(check), f"@prices {lines.get(state, 'has no findings')}")

    def test_with_the_findings_there_it_reads_as_before(self) -> None:
        self.post("coder-1", "[done] revision 1a")
        self.check_run("rev-1", ACCEPT)
        self.check_run("prices", "[done] three prices")
        self.end()
        self.assertEqual(self.handed_over(), {"member": "coder-1", "state": "accepted"})

    def test_before_the_delivery_a_scout_is_not_what_is_missing(self) -> None:
        self.end()
        self.assertEqual(
            self.handed_over(),
            {"member": "coder-1", "state": "must_act", "continue": self.CONTINUE.format("coder-1")},
        )


if __name__ == "__main__":
    unittest.main()
