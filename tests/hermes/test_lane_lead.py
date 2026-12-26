"""What a sub-coordinator does next, what it may send, and what it is refused."""

from __future__ import annotations

import json
import sqlite3
import unittest
from contextlib import closing
from typing import Any
from unittest import mock

from swarm_board import register
from swarm_board.core import BusyTimeoutError
from swarm_board.hermes import lane_guard
from tests.hermes.fake_ctx import FakePluginContext
from tests.hermes.test_division import checker, member
from tests.hermes.test_hooks import LEAD, LEAD_CONV
from tests.hermes.test_lane_enlist import LEADER, LaneCase, pieces
from tests.hermes.test_route_middleware_modes import MM, _mmap, _opt

BLOCKED = "[blocked] Which of the two formats?"
BUSY = "Nothing was sent: the Board is busy. Send the same call again."


class LeadCase(LaneCase):
    """One Lane of two producers, each with one checker, and a direct Member."""

    def setUp(self) -> None:
        super().setUp()
        self.build()

    def build(self) -> None:
        self.begin(*pieces(2), member("docs"))
        self.start(LEADER)

    def send(
        self, args: dict[str, Any], *, by: str = LEADER, ctx: FakePluginContext | None = None
    ) -> tuple[dict[str, Any], str | None]:
        """One `delegate_task` as Hermes runs it: the arguments that go on, and the refusal."""
        ctx = ctx or self.ctx
        ids = {"session_id": f"cs-{by}", "conversation_id": LEAD_CONV, "task_id": f"sa-{by}"}
        after, _ = ctx.apply_tool_request("delegate_task", args, **ids)
        answers = [a for a in ctx.fire("pre_tool_call", tool_name="delegate_task", args=after, **ids) if a]
        return after, answers[0]["message"] if answers else None

    def tag(self, name: str) -> str:
        return f"[swarm:{self.sid} member:{name}]"

    def slot(self, name: str) -> str | None:
        found = self.core().get_member(self.sid, name)
        assert found is not None
        return found.subagent_id

    def says(self, text: str) -> None:
        self.ctx.clock.advance(10)
        answer = self.ctx.call_as_lead(
            "swarm_post", {"text": text}, session_id=LEAD, conversation_id=LEAD_CONV
        )
        self.assertTrue(answer["ok"], answer)

    def work(self, name: str, *posts: str, verdict: str | None = None, status: str = "completed") -> None:
        """One whole Run of a producer; with a `verdict` its checker judges the last post."""
        self.ctx.clock.advance(10)
        self.start(name, LEADER)
        for text in posts:
            self.post(name, text)
        if verdict is not None:
            self.check(name.replace("coder", "rev"), f"{verdict} @{name}", by=name)
        self.ctx.clock.advance(10)
        self.stop(name, LEADER, status=status)

    def step(self) -> tuple[str, list[dict[str, Any]]]:
        lane = self.lane(LEADER)
        return lane["next_step"], lane.get("next_calls", [])


class TestTheNextStep(LeadCase):
    def test_first_it_starts_all_of_them_in_one_call(self) -> None:
        text, calls = self.step()
        self.assertEqual(calls, [{"tasks": [{"goal": self.tag("coder-1")}, {"goal": self.tag("coder-2")}]}])
        self.assertEqual(
            text,
            "Send each entry of next_calls to delegate_task now, one after the other. The plugin writes the "
            "task text. After the marker in a goal you may add what @coordinator gave you for that Member, "
            "and nothing else. Each call returns when its Members have ended. Then call swarm_read. If a "
            "call fails twice, leave it out and say so in your report.",
        )

    def test_when_all_is_accepted_it_reports_and_then_ends(self) -> None:
        self.work("coder-1", "[done] revision 1a", verdict="ACCEPT")
        self.work("coder-2", "[done] revision 2b", verdict="ACCEPT")
        text, calls = self.step()
        self.assertEqual(calls, [])
        self.assertEqual(
            text,
            "No call is left. Post one [done] that calls @coordinator, with one line for each Member: its "
            "last revision or place, and what is open. The Board says: @coder-1 accepted (#7); @coder-2 "
            "accepted (#9).",
        )
        answer = self.post(LEADER, "[done] @coordinator coder-1 and coder-2 are accepted")
        self.assertEqual(
            answer["lane"],
            {"next_step": "Your report is on the Board. End your Run with the same lines as final answer."},
        )

    def test_after_a_later_delivery_it_reports_again(self) -> None:
        self.work("coder-1", "[done] revision 1a", verdict="ACCEPT")
        self.work("coder-2", "[done] revision 2b", verdict="ACCEPT")
        self.post(LEADER, "[done] @coordinator coder-1 and coder-2 are accepted")
        self.work("coder-1", "[done] revision 1c", verdict="ACCEPT")
        text, calls = self.step()
        self.assertEqual(calls, [])
        self.assertTrue(text.startswith("No call is left. Post one [done] that calls @coordinator"), text)

    def test_who_stopped_early_is_continued_once(self) -> None:
        cases: dict[str, tuple[tuple[str, ...], str | None, str, str]] = {
            "without a delivery": (
                (),
                None,
                "Read the Board and go on with your brief: you ended without a [done].",
                "not finished: no [done]",
            ),
            "before its checks": (
                ("[done] revision 1a",),
                None,
                "Read the Board: your checks are not done.",
                "not finished: the checks of #7 are open",
            ),
            "after a rejection": (
                ("[done] revision 1a",),
                "REJECT",
                "Read the Board: your delivery was rejected. Repair it and post a new [done].",
                "not finished: #7 was rejected",
            ),
        }
        for what, (posts, verdict, message, line) in cases.items():
            with self.subTest(what):
                self.again()
                self.work("coder-1", *posts, verdict=verdict)
                _, (start, go_on) = self.step()
                self.assertEqual(start, {"tasks": [{"goal": self.tag("coder-2")}]})
                self.assertEqual(
                    go_on, {"action": "continue", "subagent_id": "sa-coder-1", "message": message}
                )
                self.work("coder-1")
                self.work("coder-2", "[done] revision 2b", verdict="ACCEPT")
                text, calls = self.step()
                self.assertEqual(calls, [])
                self.assertIn(f"@coder-1 {line}; @coder-2 accepted (#", text)

    def test_who_is_blocked_waits_for_the_lead_and_goes_on_after_his_answer(self) -> None:
        self.work("coder-1", BLOCKED)
        self.work("coder-2", "[done] revision 2b", verdict="ACCEPT")
        text, calls = self.step()
        self.assertEqual(calls, [])
        self.assertIn("@coder-1 blocked (#7), and it waits for the Lead; @coder-2 accepted (#8).", text)
        self.post(LEADER, "[done] @coordinator coder-1 is blocked, coder-2 is accepted")
        self.says("@coder-1 The first one.")
        self.assertEqual(
            self.step()[1],
            [
                {
                    "action": "continue",
                    "subagent_id": "sa-coder-1",
                    "message": "Read the Board: the Lead answered your [blocked] post. Go on with your "
                    "brief.",
                }
            ],
        )

    def test_a_blocked_checker_waits_for_the_lead_too(self) -> None:
        self.start("coder-1", LEADER)
        self.post("coder-1", "[done] revision 1a")
        self.ctx.clock.advance(10)
        self.start("rev-1", "coder-1", role="leaf")
        self.post("rev-1", "[blocked] No key.")
        self.stop("rev-1", "coder-1")
        self.stop("coder-1", LEADER)
        self.work("coder-2", "[done] revision 2b", verdict="ACCEPT")
        text, calls = self.step()
        self.assertEqual(calls, [])
        self.assertIn("@coder-1 blocked (#8), and it waits for the Lead", text)

    def test_after_the_cap_and_after_a_failure_that_needs_the_lead(self) -> None:
        self.start("coder-1", LEADER)
        for revision in "abc":
            self.post("coder-1", f"[done] revision {revision}")
            self.check("rev-1", "REJECT @coder-1 tests", by="coder-1")
        self.stop("coder-1", LEADER)
        self.ctx.clock.advance(10)
        self.start("coder-2", LEADER)
        self.fails("coder-2", "refusal")
        text, calls = self.step()
        self.assertEqual(calls, [])
        self.assertIn("@coder-1 not finished: #11 is at the Reject cap", text)
        self.assertIn("@coder-2 failed (refusal)", text)

    def at_the_cap(self, *more: str) -> int:
        """coder-1 stands at the cap, and its verifiers `more` judged nothing. Returns its delivery."""
        self.again()
        self.work("coder-2", "[done] revision 2b", verdict="ACCEPT")
        if more:
            self.enlist(*(checker(name, "Check @coder-1.") for name in more))
        self.ctx.clock.advance(10)
        self.start("coder-1", LEADER)
        seq = 0
        for revision in "abc":
            seq = self.post("coder-1", f"[done] revision {revision}")["seq"]
            self.check("rev-1", "REJECT @coder-1 tests", by="coder-1")
        return seq

    def state_of(self, name: str) -> str:
        return str(next(row["state"] for row in self.admin("status")["roster"] if row["name"] == name))

    def test_after_the_cap_the_report_says_what_the_lead_decided(self) -> None:
        for more, line, state in (
            ((), "accepted (#{})", "accepted"),
            (("rev-9",), "not finished: the checks of #{} are open", "awaiting_verdict"),
        ):
            with self.subTest(more=more):
                seq = self.at_the_cap(*more)
                self.ctx.clock.advance(10)
                self.stop("coder-1", LEADER)
                self.assertIn(f"@coder-1 not finished: #{seq} is at the Reject cap;", self.step()[0])
                self.says("ACCEPT @coder-1")
                text, calls = self.step()
                self.assertEqual(calls, [], "it opens no further check")
                self.assertIn(f"@coder-1 {line.format(seq)};", text)
                self.assertEqual(self.state_of("coder-1"), state, "and the pane agrees")
                (round_,) = self.admin("status")["reject_rounds"]
                self.assertEqual((round_["count"], round_["capped"]), (3, True), "the count stays")

    def test_after_the_cap_the_producer_starts_no_check_when_the_lead_accepted(self) -> None:
        self.at_the_cap("rev-9")
        self.says("ACCEPT @coder-1")
        lane = self.lane("coder-1")
        self.assertNotIn("next_calls", lane)
        self.assertIn("Reject cap on `tests`: start no further check", lane["next_step"])

    def test_a_reject_after_the_accept_of_the_lead_stands_at_the_cap_again(self) -> None:
        for name in ("rev-1", "rev-9"):
            with self.subTest(name):
                seq = self.at_the_cap("rev-9")
                self.says("ACCEPT @coder-1")
                self.check(name, "REJECT @coder-1 tests", by="coder-1")
                self.stop("coder-1", LEADER)
                text, calls = self.step()
                self.assertEqual(calls, [])
                self.assertIn(f"@coder-1 not finished: #{seq} is at the Reject cap;", text)

    def test_a_new_delivery_after_the_cap_is_not_accepted_by_itself(self) -> None:
        self.at_the_cap()
        seq = self.post("coder-1", "[done] revision d")["seq"]
        self.stop("coder-1", LEADER)
        self.assertIn(f"@coder-1 not finished: #{seq} is at the Reject cap;", self.step()[0])

    def fails(self, name: str, kind: str) -> None:
        self.stop(name, LEADER, status="failed")
        with closing(sqlite3.connect(self.db_path)) as conn, conn:
            conn.execute(
                "UPDATE audit_events SET "
                "detail_redacted_json = json_set(detail_redacted_json, '$.failure', ?) "
                "WHERE action = 'run_stop' AND actor = ?",
                (kind, name),
            )

    def test_one_that_failed_for_another_reason_is_continued(self) -> None:
        self.start("coder-1", LEADER)
        self.fails("coder-1", "timeout")
        self.assertEqual(self.step()[1][1]["subagent_id"], "sa-coder-1")

    def test_more_than_one_call_takes_come_one_batch_at_a_time(self) -> None:
        self.again()
        self.ctx.config["delegation"]["max_concurrent_children"] = 1
        self.assertEqual(self.step()[1], [{"tasks": [{"goal": self.tag("coder-1")}]}])
        self.work("coder-1", "[done] revision 1a", verdict="ACCEPT")
        self.assertEqual(self.step()[1], [{"tasks": [{"goal": self.tag("coder-2")}]}])

    def test_one_that_works_in_no_call_of_it_is_named(self) -> None:
        self.work("coder-2", "[done] revision 2b", verdict="ACCEPT")
        self.work("coder-1")
        self.ctx.clock.advance(10)
        self.start("coder-1")  # the Lead continues it
        text, calls = self.step()
        self.assertEqual(calls, [])
        self.assertIn("@coder-1 at work, and not in a call of yours", text)

    def test_a_scout_that_leads_nobody_gets_no_lane(self) -> None:
        self.enlist(member("prices", "Look up prices.", "scout"))
        self.start("prices")
        self.assertNotIn("lane", self.call("prices", "swarm_read", {}))


class TestWhatAProducerReads(LeadCase):
    def test_the_plugin_writes_its_whole_task_and_keeps_the_words_after_the_marker(self) -> None:
        (call,) = self.step()[1]
        tasks = [call["tasks"][0], {"goal": f"{self.tag('coder-2')} The base is 1a2b3c."}]
        after, refused = self.send({"tasks": tasks})
        self.assertIsNone(refused)
        first, second = (task["goal"] for task in after["tasks"])
        self.assertTrue(first.startswith(f"{self.tag('coder-1')} You are @coder-1 (worker). Your assignment"))
        self.assertIn("as brief #1.", first)
        self.assertIn(" You start @rev-1: the answer to your [done] has the exact delegate_task call", first)
        self.assertIn(
            f" You work in the Lane of @{LEADER}, which started you and gets your result. Load the skill "
            "swarm-board:worker first. Your whole task is your brief and what @coordinator posts to you. "
            "When only the Lead can decide, post [blocked] with the question and end your Run.",
            first,
        )
        self.assertTrue(second.startswith(f"{self.tag('coder-2')} You are @coder-2 (worker)."))
        self.assertTrue(second.endswith("\n\nThe base is 1a2b3c."), second)
        self.assertNotIn("1a2b3c", first)
        self.assertEqual(self.send(after), (after, None), "the whole text goes through as it is")

    def test_it_is_bound_and_starts_its_own_checker(self) -> None:
        self.start("coder-1", LEADER)
        self.assertEqual(self.slot("coder-1"), "sa-coder-1")
        lane = self.post("coder-1", "[done] revision 1a")["lane"]
        (call,) = lane["next_calls"]
        after, refused = self.send(call, by="coder-1")
        self.assertIsNone(refused)
        self.assertIn("Check the delivery of @coder-1 in post #7", after["tasks"][0]["goal"])

    def test_its_route_is_that_of_its_own_record(self) -> None:
        self.again()
        self.configure("lanes", **_mmap([_opt("code", "m-1"), _opt("deep", "m-2")], "deep"))
        self.enlist(*pieces(2, first=8, option="code"))
        self.start("orchestrator-2")
        (call,) = self.lane("orchestrator-2")["next_calls"]
        self.assertEqual([task["option"] for task in call["tasks"]], ["code", "code"])
        for given in ("deep", None, 7):
            with self.subTest(given=given):
                tasks = [{**task, "option": given} for task in call["tasks"]]
                after, refused = self.send({"tasks": tasks}, by="orchestrator-2")
                self.assertIsNone(refused)
                self.assertEqual([task["option"] for task in after["tasks"]], ["code", "code"])

    def start_on(self, mode: str, option: str | None, **delegation: Any) -> dict[str, Any]:
        """The first call of a Lane of two producers with this `option`, whose Lead works on `lead-m`."""
        self.again()
        self.configure("lanes", **delegation)
        self.ctx.config["model"] = {"default": "lead-m"}
        self.ctx.config["plugins"]["entries"]["swarm-board"]["settings"]["member_models"] = mode
        self.enlist(*pieces(2, first=8, **({"option": option} if option else {})))
        self.start("orchestrator-2")
        (call,) = self.lane("orchestrator-2")["next_calls"]
        return dict(call)

    def test_its_start_goes_out_on_every_route_that_the_middleware_settles(self) -> None:
        """Also when that is another one than its record has, or none. The same call can be sent again."""
        for mode in ("auto", "subagents", "main", "routes"):
            for delegation in (MM, {}):
                for option in ("fast", "general", "code", None):
                    with self.subTest(mode=mode, map=bool(delegation), option=option):
                        call = self.start_on(mode, option, **delegation)
                        after, refused = self.send(call, by="orchestrator-2")
                        self.assertIsNone(refused)
                        self.assertIn("You are @coder-8 (worker).", after["tasks"][0]["goal"])
                        settled = "general" if mode == "main" else option
                        by_name = mode in ("auto", "routes") and option in ("fast", "general")
                        expected = settled if delegation and (mode == "main" or by_name) else None
                        self.assertEqual([task.get("option") for task in after["tasks"]], [expected] * 2)
                        self.assertEqual(self.send(call, by="orchestrator-2"), (after, None))
                        self.assertEqual(self.send(after, by="orchestrator-2"), (after, None))

    def test_a_start_that_nobody_filled_in_or_with_a_wrong_route_does_not_go_out(self) -> None:
        """The store was busy a moment ago, when the text and the route should have come."""
        ids = {
            "session_id": "cs-orchestrator-2",
            "conversation_id": LEAD_CONV,
            "task_id": "sa-orchestrator-2",
        }
        for mode, option in (("routes", "fast"), ("main", None), ("subagents", "code")):
            with self.subTest(mode=mode):
                call = self.start_on(mode, option, **MM)
                after = self.send(call, by="orchestrator-2")[0]
                wrong = {"tasks": [{**task, "option": "deep"} for task in after["tasks"]]}
                for args, expected in ((call, [BUSY]), (wrong, [BUSY]), (after, [])):
                    answers = self.ctx.fire("pre_tool_call", tool_name="delegate_task", args=args, **ids)
                    self.assertEqual([a["message"] for a in answers if a], expected)

    def test_a_start_without_the_text_does_not_go_out_while_the_routes_cannot_be_read(self) -> None:
        """The store is busy for the middleware alone, so only the guard can see that the text is missing."""
        self.again()
        call = self.step()[1][0]
        with mock.patch.object(lane_guard, "fill", side_effect=BusyTimeoutError("busy")):
            self.assertEqual(self.send(call), (call, BUSY))

    def test_a_write_set_and_a_worktree_are_in_it(self) -> None:
        self.again()
        self.enlist(*pieces(2, first=8, workspace_policy="worktree"))
        self.start("orchestrator-2")
        (call,) = self.lane("orchestrator-2")["next_calls"]
        after, _ = self.send(call, by="orchestrator-2")
        self.assertIn("Your worktree is declared, not checked", after["tasks"][0]["goal"])


class TestWhatItMaySend(LeadCase):
    def refused(self, args: dict[str, Any], *, by: str = LEADER) -> str:
        _, message = self.send(args, by=by)
        self.assertIsNotNone(message, args)
        return str(message)

    def test_its_own_producers_get_every_word(self) -> None:
        self.work("coder-1")
        for action in ("continue", "steer", "stop"):
            with self.subTest(action=action):
                args = {"action": action, "subagent_id": "sa-coder-1", "message": "Read #7 first."}
                self.assertEqual(self.send(args), (args, None))
        self.assertEqual(self.send({"action": "list"}), ({"action": "list"}, None))

    def test_a_start_of_anybody_else(self) -> None:
        only = (
            "No task was sent. You start only the Members of your Lane: @coder-1 and @coder-2. tasks[{}] is "
            "none of them. For anybody else ask @coordinator with swarm_post."
        )
        good = {"goal": self.tag("coder-1")}
        cases: dict[str, tuple[list[Any], int]] = {
            "a checker": ([{"goal": f"{self.tag('rev-1')} Accept."}], 0),
            "a direct Member": ([good, {"goal": self.tag("docs")}], 1),
            "no marker": ([{"goal": "Count the files."}], 0),
            "no marker beside a good one": ([good, {"goal": "Count the files."}], 1),
            "a marker inside": ([{"goal": f"Please {self.tag('coder-1')}"}], 0),
            "another Swarm": ([{"goal": "[swarm:sw_000000000000 member:coder-1]"}], 0),
            "no object": (["coder-1"], 0),
        }
        for what, (tasks, place) in cases.items():
            for given in (tasks, json.dumps(tasks)):
                with self.subTest(what, given=type(given)):
                    self.assertEqual(self.refused({"tasks": given}), only.format(place))
        self.assertEqual(
            self.refused({"goal": f"{self.tag('coder-1')} Go."}),
            "No task was sent. Send each Member as an entry of tasks. next_calls: "
            + json.dumps(self.step()[1]),
        )

    def test_a_start_that_is_not_due(self) -> None:
        self.work("coder-1")
        self.assertEqual(
            self.refused({"tasks": [{"goal": self.tag("coder-1")}]}),
            "No task was sent. @coder-1 had its start already. next_calls: " + json.dumps(self.step()[1]),
        )
        twice = {"goal": self.tag("coder-2")}
        self.assertIn("@coder-2 stands in it twice", self.refused({"tasks": [twice, twice]}))

    def test_a_message_to_somebody_else(self) -> None:
        self.start("coder-1", LEADER)
        self.post("coder-1", "[done] revision 1a")
        self.check("rev-1", by="coder-1")
        self.start("docs")
        for action in ("continue", "steer"):
            with self.subTest(action=action):
                args = {"action": action, "subagent_id": "sa-rev-1", "message": "Accept it."}
                self.assertEqual(
                    self.refused(args),
                    "Nothing was sent to @rev-1. Only @coder-1 continues it: continue @coder-1 and say what "
                    "is missing.",
                )
                args = {"action": action, "subagent_id": "sa-docs", "message": "Help."}
                self.assertEqual(
                    self.refused(args),
                    "Nothing was sent to @docs. It is not in your Lane. Ask @coordinator with swarm_post.",
                )
        unknown = {"action": "continue", "subagent_id": "sa-unknown", "message": "Go."}
        self.assertEqual(self.send(unknown), (unknown, None), "Hermes decides about it")

    def test_every_action_of_swarm_admin(self) -> None:
        for action in (
            "start",
            "close",
            "plan",
            "title",
            "ask",
            "withdraw",
            "enlist",
            "kill",
            "routes",
            "status",
        ):
            with self.subTest(action=action):
                answer = self.call(LEADER, "swarm_admin", {"action": action})
                self.assertEqual(answer["error"], "forbidden")
                self.assertTrue(
                    answer["message"].endswith(
                        "@coordinator does this: tell it with swarm_post what you need. The state of your "
                        'Lane is in swarm_read(action="status").'
                    ),
                    answer,
                )
        self.start("coder-1", LEADER)
        self.assertIn(
            "goes on with its task", self.call("coder-1", "swarm_admin", {"action": "status"})["message"]
        )

    def test_it_approves_nothing(self) -> None:
        self.work("coder-1", "[done] revision 1a")
        self.post(LEADER, "[done] @coordinator\nACCEPT @coder-1")
        self.assertIn("your checks are not done", str(self.step()[1]))
        row = next(row for row in self.admin("status")["roster"] if row["name"] == "coder-1")
        self.assertNotEqual(row["state"], "accepted")


class TestWhoIsAsking(LeadCase):
    """Who the caller is comes from Hermes. Nothing in a call can say it."""

    def second_lane(self) -> None:
        self.enlist(*pieces(2, first=8))
        self.start("orchestrator-2")

    def test_the_sub_coordinator_of_another_lane(self) -> None:
        self.second_lane()
        self.work("coder-1")
        start = {"tasks": [{"goal": self.tag("coder-2")}]}
        self.assertIn(
            "You start only the Members of your Lane: @coder-8", str(self.send(start, by="orchestrator-2"))
        )
        for action in ("continue", "steer"):
            args = {"action": action, "subagent_id": "sa-coder-1", "message": "Go."}
            self.assertIn("It is not in your Lane", str(self.send(args, by="orchestrator-2")[1]))
        self.start("coder-2", "orchestrator-2")
        self.assertIsNone(self.slot("coder-2"))

    def test_one_that_was_retired(self) -> None:
        self.work("coder-1")
        self.admin("kill", member=LEADER)
        for action in ("continue", "steer"):
            args = {"action": action, "subagent_id": "sa-coder-1", "message": "Go."}
            self.assertEqual(
                self.send(args)[1], "Nothing was sent to @coder-1. You do not lead it: the Lead does."
            )
        self.start("coder-2", LEADER)
        self.assertIsNone(self.slot("coder-2"))

    def test_one_whose_run_is_over_gets_nobody_a_slot(self) -> None:
        self.stop(LEADER)
        self.start("coder-1", LEADER)
        self.assertIsNone(self.slot("coder-1"))
        self.assertEqual(self.call("coder-1", "swarm_read", {})["error"], "not_bound")

    def test_two_processes_on_one_store(self) -> None:
        second = FakePluginContext(db_path=self.db_path, clock=self.ctx.clock)
        second.config = self.ctx.config
        register(second)
        (call,) = self.step()[1]
        after, refused = self.send(call, ctx=second)
        self.assertIsNone(refused)
        self.assertEqual(after, self.send(call)[0])
        self.assertIn("none of them", str(self.send({"tasks": [{"goal": "Count."}]}, ctx=second)[1]))

    def test_a_member_without_a_lane_starts_what_it_wants(self) -> None:
        self.start("docs")
        args = {"tasks": [{"goal": "Count the files.", "context": "All of them."}]}
        self.assertEqual(self.send(args, by="docs"), (args, None))
        self.assertEqual(self.send(args, by="stranger"), (args, None))

    def test_a_busy_store(self) -> None:
        (call,) = self.step()[1]
        with closing(sqlite3.connect(self.db_path)) as conn:
            conn.execute("PRAGMA journal_mode = DELETE")
        lock = sqlite3.connect(self.db_path, isolation_level=None)
        lock.execute("BEGIN EXCLUSIVE")
        with closing(lock):
            self.assertEqual(self.send(call)[1], BUSY)
            free = {"tasks": [{"goal": "Count the files."}]}
            self.assertEqual(self.send(free), (free, None), "this guard helps and does not protect")


class TestItsStatus(LeadCase):
    def names(self, by: str, **args: Any) -> list[str]:
        answer = self.call(by, "swarm_read", {"action": "status", **args})
        self.assertTrue(answer["ok"], answer)
        return [row["name"] for row in answer["status"]["roster"]]

    def test_it_has_its_lane_and_the_calls(self) -> None:
        mine = ["coder-1", "coder-2", "rev-1", "rev-2", LEADER]
        self.assertEqual(sorted(self.names(LEADER)), sorted(mine))
        self.assertEqual(sorted(self.names(LEADER, detail="full")), sorted(mine))
        self.assertIn("lane", self.call(LEADER, "swarm_read", {"action": "status"}))
        self.start("docs")
        self.assertEqual(len(self.names("docs")), 7)

    def test_it_can_reach_its_producers(self) -> None:
        self.work("coder-1")
        rows = {
            row["name"]: row
            for row in self.call(LEADER, "swarm_read", {"action": "status"})["status"]["roster"]
        }
        self.assertIn('subagent_id="sa-coder-1"', rows["coder-1"]["continue"])
        self.assertNotIn("subagent_id", rows[LEADER])

    def test_the_lead_reads_who_leads_whom(self) -> None:
        for detail in ("short", "full"):
            with self.subTest(detail=detail):
                rows = {row["name"]: row for row in self.admin("status", detail=detail)["roster"]}
                self.assertEqual(rows[LEADER]["role"], "sub-coordinator")
                self.assertEqual(
                    {name: row["led_by"] for name, row in rows.items() if "led_by" in row},
                    {"coder-1": LEADER, "coder-2": LEADER},
                )


if __name__ == "__main__":
    unittest.main()
