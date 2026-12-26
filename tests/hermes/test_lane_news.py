"""What passes between the Lead and a Lane: his instructions down, questions and news up, and the report."""

from __future__ import annotations

import json
import re
import sqlite3
import threading
import unittest
from contextlib import closing
from types import SimpleNamespace
from typing import Any
from unittest import mock

from swarm_board.core import BusyTimeoutError, SwarmBoard
from tests.core.test_call_notice_692 import CHAT, request, step
from tests.hermes.fake_ctx import on_session_end_payload, post_tool_call_payload, pre_llm_call_payload
from tests.hermes.test_call_notice_692 import START, strings
from tests.hermes.test_division import checker, member
from tests.hermes.test_hooks import LEAD, LEAD_CONV
from tests.hermes.test_lane_enlist import LEADER, pieces
from tests.hermes.test_lane_lead import BLOCKED, LeadCase

INSTRUCTION = (
    "The Lead gave `{}` a new instruction outside the Board. Its brief alone no longer says what it has to "
    "do; its [done] must."
)


class NewsCase(LeadCase):
    def posts(self) -> list[tuple[str, str, tuple[str, ...]]]:
        with closing(sqlite3.connect(self.db_path)) as conn:
            rows = conn.execute("SELECT author, text, mentions_json FROM messages ORDER BY seq").fetchall()
        return [(author, text, tuple(json.loads(mentions))) for author, text, mentions in rows]

    def control(self, action: str, name: str, result: dict[str, Any] | None = None, *, by: str = "") -> None:
        """The Lead, or the Member `by`, writes to a subagent, and Hermes answers."""
        sent = {"action": action, "subagent_id": f"sa-{name}", "message": "Use the new format."}
        queued = {"action": action, "subagent_id": f"sa-{name}", "status": "queued", "note": "Queued."}
        payload = post_tool_call_payload(
            session_id=f"cs-{by}" if by else LEAD,
            conversation_id=LEAD_CONV,
            task_id=f"sa-{by}" if by else "lead-task",
            tool_name="delegate_task",
            args=sent,
            result=json.dumps(queued if result is None else result),
        )
        self.ctx.fire("post_tool_call", **payload)

    def summary(self) -> str:
        (found,) = self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD))
        return "" if found is None else str(found["context"])


class TestAnInstructionOfTheLead(NewsCase):
    def test_a_post_to_a_member_of_the_lane_calls_who_leads_it(self) -> None:
        self.start("coder-1", LEADER)
        self.start("docs")
        cases = {
            "@coder-1 The new format.": ("coder-1", LEADER),
            "@coder-2 The new format.": ("coder-2", LEADER),
            "@rev-1 Look at the tests too.": ("rev-1", "coder-1", LEADER),
            f"@{LEADER} @coder-1 Both of you.": (LEADER, "coder-1"),
            "@docs The new format.": ("docs",),
            "Nobody is called.": (),
        }
        for text, called in cases.items():
            with self.subTest(text):
                self.says(text)
                self.assertEqual(self.posts()[-1], ("coordinator", text, called))

    def test_a_post_of_anybody_else_calls_nobody_more(self) -> None:
        self.start("docs")
        self.post("docs", "@coder-1 Which format?")
        self.assertEqual(self.posts()[-1][2], ("coder-1",))

    def test_who_does_not_work_is_not_called(self) -> None:
        self.stop(LEADER)
        self.says("@coder-1 The new format.")
        self.assertEqual(self.posts()[-1][2], ("coder-1",))

    def test_it_is_no_answer_to_another_blocked_member(self) -> None:
        self.work("coder-1", BLOCKED)
        self.work("coder-2", BLOCKED)
        self.says("@coder-1 The first one.")
        self.assertIn(LEADER, self.posts()[-1][2])
        (go_on,) = self.step()[1]
        self.assertEqual(go_on["subagent_id"], "sa-coder-1")
        self.says(f"@{LEADER} coder-2 takes the second.")
        self.assertEqual([call["subagent_id"] for call in self.step()[1]], ["sa-coder-1", "sa-coder-2"])

    def test_a_steer_and_a_continue_are_told_with_one_post(self) -> None:
        self.start("coder-1", LEADER)
        dispatched = {"delegation_id": "deleg-7", "subagent_ids": ["sa-coder-1"]}
        for action, result in (("steer", None), ("continue", dispatched)):
            with self.subTest(action):
                before = len(self.posts())
                self.control(action, "coder-1", result)
                (new,) = self.posts()[before:]
                self.assertEqual(new, ("system", f"@{LEADER} {INSTRUCTION.format('coder-1')}", (LEADER,)))

    def test_a_steer_to_a_checker_calls_the_sub_coordinator_and_not_the_producer(self) -> None:
        """The producer waits in its call and judges nothing; the sub-coordinator judges the result."""
        self.start("coder-1", LEADER)
        self.post("coder-1", "[done] revision 1a")
        self.start("rev-1", "coder-1", role="leaf")
        before = len(self.posts())
        self.control("steer", "rev-1")
        (new,) = self.posts()[before:]
        self.assertEqual(new, ("system", f"@{LEADER} {INSTRUCTION.format('rev-1')}", (LEADER,)))

    def test_when_it_cannot_be_told_the_records_of_the_dispatch_stay(self) -> None:
        self.start("coder-1", LEADER)
        dispatched = {
            "delegation_id": "deleg-7",
            "subagent_ids": ["sa-coder-1"],
            "results": [{"subagent_id": "sa-coder-1", "model": "m-7"}],
        }
        with (
            mock.patch.object(SwarmBoard, "record_lead_instruction", side_effect=BusyTimeoutError("busy")),
            mock.patch.object(SwarmBoard, "attach_delegation_id", autospec=True) as attached,
        ):
            self.control("continue", "coder-1", dispatched)
        self.assertEqual(attached.call_args.kwargs["delegation_id"], "deleg-7")

    def test_a_steer_that_reaches_nobody_new_is_not_told(self) -> None:
        self.start("coder-1", LEADER)
        self.start("docs")
        before = self.posts()
        self.control("steer", "coder-1", {"error": "It is no longer accepting steering."})
        self.control("steer", "coder-1", {"action": "steer", "status": "rejected"})
        self.control("stop", "coder-1")
        self.control("steer", "docs")
        self.control("steer", LEADER)
        self.control("steer", "unknown")
        self.control("steer", "coder-1", by=LEADER)
        self.assertEqual(self.posts(), before)

    def test_without_a_working_sub_coordinator_it_stands_on_the_board_and_calls_nobody(self) -> None:
        self.start("coder-1", LEADER)
        self.stop(LEADER)
        self.control("steer", "coder-1")
        self.assertEqual(self.posts()[-1], ("system", INSTRUCTION.format("coder-1"), ()))

    def test_the_line_after_the_wait_names_both_kinds(self) -> None:
        self.start("coder-1", LEADER)
        self.says("@coder-1 The new format.")
        self.control("steer", "coder-1")
        said, told = len(self.posts()) - 1, len(self.posts())
        ids = {"session_id": f"cs-{LEADER}", "task_id": f"sa-{LEADER}"}
        ended = post_tool_call_payload(tool_name="delegate_task", args={}, result="{}", **ids)
        self.ctx.fire("post_tool_call", **ended)
        sent = self.ctx.send_request(
            request(CHAT, step(CHAT, ("call-1", "all have ended"))),
            **ids,
            turn_id="turn-1",
            api_request_id="req-1",
            platform="subagent",
            model="m",
            provider="custom",
            base_url="https://provider.example.invalid/v1",
            api_mode=CHAT,
            api_call_count=1,
        )
        (line,) = [text for text in strings(sent) if text.startswith(START)]
        self.assertIn(f"#{said}", line)
        self.assertIn(f"#{told}", line)


class TestAQuestionOfTheLane(NewsCase):
    def setUp(self) -> None:
        super().setUp()
        self.sent: list[str] = []
        host: Any = self.ctx
        host.inject_message = self.inject_message
        host.sessions = SimpleNamespace(
            identity=lambda: {"key": f"agent:main:local:dm:{LEAD}", "origin": None}
        )
        entries = self.ctx.config.setdefault("plugins", {}).setdefault("entries", {})
        entries.setdefault("swarm-board", {})["allow_gateway_injection"] = True
        self.lead_turn()

    def inject_message(self, text: str, role: str = "user", *, session_key: str | None = None) -> bool:
        self.sent.append(text)
        return True

    def lead_turn(self) -> None:
        payload = pre_llm_call_payload(session_id=LEAD, turn_id="turn-1")
        self.ctx.fire("pre_llm_call", **payload)
        self.ctx.clock.advance(5)
        end = on_session_end_payload(session_id=LEAD, failed=False, platform="desktop", task_id="t")
        self.ctx.fire(
            "on_session_end", **{**end, "completed": True, "interrupted": False, "turn_id": "turn-1"}
        )
        for thread in threading.enumerate():  # the message after a turn goes out beside the hook
            if thread.name == "swarm-board-wake":
                thread.join(10)
        self.ctx.clock.advance(5)

    def test_it_wakes_an_idle_lead_from_the_second_and_the_third_level(self) -> None:
        self.start("coder-1", LEADER)
        self.start("coder-2", LEADER)
        self.start("rev-1", "coder-1", role="leaf")
        for name in ("coder-1", "rev-1"):
            with self.subTest(name):
                self.sent.clear()
                seq = self.post(name, BLOCKED)["seq"]
                (text,) = self.sent
                self.assertIn(f"Member @{name} is blocked and needs you: post #{seq}.", text)
                self.lead_turn()

    def test_nobody_in_between_has_to_do_anything_and_the_others_go_on(self) -> None:
        self.start("coder-1", LEADER)
        self.start("coder-2", LEADER)
        seq = self.post("coder-1", BLOCKED)["seq"]
        self.stop("coder-1", LEADER)
        self.assertIn(f"Blocked: @coder-1 #{seq}", self.summary())
        states = {m.name: m.run_state for m in self.core().list_members(self.sid)}
        self.assertEqual((states[LEADER], states["coder-2"]), ("running", "running"))


class TestTheNewsOfALane(NewsCase):
    def build(self) -> None:
        tasks = [{"title": "Login", "owner": "coder-1"}, {"title": "Search", "owner": "coder-2"}]
        tasks.append({"title": "docs", "owner": "docs"})
        self.admin(
            "start",
            title="Garden shop",
            members=[*pieces(2), member("docs"), checker("rev-docs", "Check @docs.")],
            plan={"threads": [{"title": "Build", "tasks": tasks}]},
        )
        self.start(LEADER)

    def test_a_working_lane_says_once_for_each_new_post_where_its_groups_are(self) -> None:
        self.says("Go.")
        self.call_lead_read()
        self.assertEqual(self.summary(), "")
        self.start("coder-1", LEADER)
        self.start("coder-2", LEADER)
        seq = self.post("coder-1", "half of it is there")["seq"]
        head = f"[swarm-board] Swarm {self.sid}, work in progress:"
        line = f'- Group "Login" (@coder-1, led by @{LEADER}): 1 running, 1 waiting; newest post #{{}}.'
        self.assertEqual(self.summary(), f"{head}\n{line.format(seq)}")
        self.assertEqual(self.summary(), "", "the same news again")
        self.says("@docs Wait for them.")
        self.assertEqual(self.summary(), "", "and after a post of somebody else")
        seq = self.post("coder-1", "more of it is there")["seq"]
        self.assertEqual(self.summary(), f"{head}\n{line.format(seq)}")
        self.call_lead_read()
        self.assertEqual(self.summary(), "")

    def test_more_groups_than_fit_come_one_turn_later_and_none_is_lost(self) -> None:
        self.again_with(7)
        told: list[str] = []
        for _ in range(4):
            text = self.summary()
            self.assertLessEqual(len(text), 800)
            told.append(text)
        named = [re.findall(r"@(coder-\d)", text) for text in told]
        self.assertEqual(sorted(name for names in named for name in names), sorted(self.names))
        self.assertEqual(named[0][0], self.names[0], "the oldest news first")
        hidden = 7 - len(named[0])
        self.assertIn(f"- {hidden} more Group{'s' if hidden > 1 else ''} with a new post.", told[0])
        self.assertEqual(told[-1], "")

    def again_with(self, count: int) -> None:
        """So many Groups with long titles, each with one new post."""
        self.again()
        self.ctx.set_setting("lane_size", 10)
        self.admin("close")
        self.names = [f"coder-{n}" for n in range(1, count + 1)]
        tasks = [{"title": f"{name} {'x' * 50}", "owner": name} for name in self.names]
        plan = {"threads": [{"title": "Build", "tasks": tasks}]}
        self.sid = self.admin("start", title="Large", members=pieces(count), plan=plan)["swarm_id"]
        self.says("Go.")
        self.call_lead_read()
        self.assertEqual(self.summary(), "")
        led = {m.name: m.manager for m in self.core().list_members(self.sid)}
        for leader in sorted({str(led[name]) for name in self.names}):
            self.start(leader)
        for name in self.names:
            self.start(name, led[name])
            self.post(name, "half of it is there")

    def call_lead_read(self) -> None:
        self.ctx.call_as_lead("swarm_read", {}, session_id=LEAD, conversation_id=LEAD_CONV)

    def test_a_group_without_a_sub_coordinator_has_a_line_only_beside_a_reason(self) -> None:
        self.call_lead_read()
        self.start("docs")
        self.post("docs", "half of it is there")
        self.assertEqual(self.summary(), "")
        self.post("docs", "@coordinator look at this")
        text = self.summary()
        self.assertIn("- Group @docs: ", text)
        self.assertNotIn("led by", text)

    def test_a_lane_that_is_over_has_no_news_of_its_own(self) -> None:
        self.call_lead_read()
        self.start("coder-1", LEADER)
        self.post("coder-1", "half of it is there")
        self.stop("coder-1", LEADER)
        self.post(LEADER, "[done] coder-1 is not finished, coder-2 did not start")
        self.stop(LEADER)
        self.assertNotIn("work in progress", self.summary())
        self.call_lead_read()
        self.start("coder-1")  # the Lead goes on with it himself
        self.post("coder-1", "more of it is there")
        self.assertNotIn("work in progress", self.summary())


class TestTheReport(NewsCase):
    def test_one_that_leaves_somebody_out_is_asked_for_again(self) -> None:
        self.work("coder-1", "[done] revision 1a", verdict="ACCEPT")
        self.work("coder-2", "[done] revision 2b", verdict="ACCEPT")
        answer = self.post(LEADER, "[done] @coordinator coder-1 is accepted, coder-22 too")
        self.assertEqual(
            answer["lane"]["next_step"],
            f"Your report #{answer['seq']} says nothing of @coder-2. Post a new [done] that calls "
            "@coordinator, with one line for each Member: its last revision or place, and what is open. The "
            "Board says: @coder-1 accepted (#7); @coder-2 accepted (#9).",
        )
        answer = self.post(LEADER, "[done] @coordinator Coder-1 and @coder-2 are accepted")
        self.assertIn("Your report is on the Board.", answer["lane"]["next_step"])


if __name__ == "__main__":
    unittest.main()
