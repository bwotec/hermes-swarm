"""The event that wakes the panes: what it carries, who sends it, and that nobody waits for it."""

from __future__ import annotations

import ast
import json
import sys
import threading
import unittest
from pathlib import Path
from types import ModuleType
from typing import Any
from unittest import mock

from swarm_board import live_actions, pane_news, register
from swarm_board.api.handlers import ApiContext, dispatch
from tests.core.test_decision_images_556 import png
from tests.hermes.fake_ctx import (
    FakeCompletion,
    FakePluginContext,
    post_tool_call_payload,
    write_live_actions,
)
from tests.hermes.test_advice import ADVICE, AdviceCase
from tests.hermes.test_call_notice_692 import NoticeCase
from tests.hermes.test_end_of_run_738 import EndCase
from tests.hermes.test_hooks import LEAD, LEAD_CONV, HookTestCase
from tests.hermes.test_lead_activity import OTHER, LeadActivityCase
from tests.hermes.test_task_count import ONE_EACH, SCREENS, CountCase

PACKAGE = Path(__file__).resolve().parents[2] / "swarm_board"
WAIT = 10.0  # only a broken test waits this long
NEWS: tuple[Any, ...] = ("swarm-board", "changed", {})


class FakeGateway:
    """The process that serves the panes: the gateway is loaded, and the API of Hermes answers."""

    def __init__(self) -> None:
        self.sent: list[tuple[Any, ...]] = []
        self.error: Exception | None = None
        self.is_open = threading.Event()  # cleared: a client whose socket takes nothing
        self.is_open.set()
        self.is_called = threading.Event()
        events: Any = ModuleType("hermes_cli.plugin_events")
        events.broadcast_plugin_event = self.broadcast
        self.modules = {
            "tui_gateway": ModuleType("tui_gateway"),
            "tui_gateway.server": ModuleType("tui_gateway.server"),
            "hermes_cli": ModuleType("hermes_cli"),
            "hermes_cli.plugin_events": events,
        }

    def take(self) -> list[tuple[Any, ...]]:
        """What was sent since the last look."""
        finish()
        sent, self.sent = self.sent, []
        return sent

    def broadcast(self, *args: Any, **kwargs: Any) -> None:
        self.sent.append((*args, *([kwargs] if kwargs else [])))
        self.is_called.set()
        self.is_open.wait(WAIT)
        if self.error is not None:
            raise self.error


def senders() -> list[threading.Thread]:
    names = (pane_news.THREAD_NAME, live_actions.THREAD_NAME)
    return [thread for thread in threading.enumerate() if thread.name in names]


def finish() -> None:
    """Let the sender send what waits."""
    for _ in range(100):
        at_work = senders()
        if not at_work:
            return
        for thread in at_work:
            thread.join(WAIT)
    raise AssertionError("The sender does not end")


def serve_panes(case: unittest.TestCase) -> FakeGateway:
    """Make this process one that serves the panes, until the end of the test."""
    write_live_actions(case)
    case.addCleanup(finish)
    gap = mock.patch.object(pane_news, "GAP_SECONDS", 0)
    gap.start()
    case.addCleanup(gap.stop)
    gateway = FakeGateway()
    loaded = mock.patch.dict(sys.modules, gateway.modules)
    loaded.start()
    case.addCleanup(loaded.stop)
    case.addCleanup(gateway.is_open.set)
    return gateway


class Listening(HookTestCase):
    """Any plugin test, in a process that serves the panes."""

    def setUp(self) -> None:
        super().setUp()
        self.gateway = serve_panes(self)

    def tearDown(self) -> None:
        finish()
        super().tearDown()

    def sent(self) -> list[tuple[Any, ...]]:
        """What was sent since the last look."""
        return self.gateway.take()


class NewsTestCase(Listening):
    def lead_posts(self, text: str = "hello") -> dict[str, Any]:
        return self.ctx.call_as_lead("swarm_post", {"text": text}, session_id=LEAD, conversation_id=LEAD_CONV)


class TestWhatIsSent(NewsTestCase):
    def test_the_event_of_the_first_swarm_has_no_name_id_text_or_profile(self) -> None:
        self.start_swarm()
        sent = self.sent()
        self.assertEqual(set(map(json.dumps, sent)), {json.dumps(NEWS)})
        self.assertLessEqual(len(sent), 2)

    def test_a_post_a_start_a_tool_and_a_stop_each_wake_the_panes(self) -> None:
        swarm_id = self.start_swarm()
        self.sent()
        self.assertTrue(self.lead_posts()["ok"])
        self.assertIn(NEWS, self.sent())
        self.spawn("sa-1", "cs-1", goal=f"[swarm:{swarm_id} member:impl-1] Work.")
        self.assertIn(NEWS, self.sent())
        payload = post_tool_call_payload(
            tool_name="terminal", args={}, result="{}", session_id="cs-1", task_id="sa-1"
        )
        self.ctx.fire("post_tool_call", **payload)
        self.assertEqual(self.sent(), [NEWS])
        self.ctx.fire(
            "subagent_stop", child_session_id="cs-1", child_subagent_id="sa-1", child_status="completed"
        )
        self.assertIn(NEWS, self.sent())

    def test_a_read_and_a_refused_call_wake_nobody(self) -> None:
        self.start_swarm()
        self.lead_posts("[checkpoint] ready for @impl-1")
        self.sent()
        for args in ({}, {"action": "status"}, {"tail": 1}, {"seqs": [1]}):
            read = self.ctx.call_as_lead("swarm_read", args, session_id=LEAD, conversation_id=LEAD_CONV)
            self.assertTrue(read["ok"], read)
        self.assertFalse(self.lead_posts("x" * 5000)["ok"])
        self.assertFalse(self.lead_posts("for @nobody-7")["ok"])
        self.assertEqual(self.sent(), [])

    def test_an_answer_sent_in_a_pane_wakes_the_others_and_a_poll_wakes_nobody(self) -> None:
        swarm_id = self.start_swarm()
        options = [{"key": key, "label": key, "consequence": "It works."} for key in "AB"]
        self.core().ask_decision(
            swarm_id,
            {
                "title": "Which?",
                "summary": "Pick one.",
                "options": options,
                "recommendation": {"option": "A", "why": "It is small."},
            },
        )
        self.sent()
        api = ApiContext(db_path=self.db_path, config_reader=lambda: {}, clock=self.ctx.clock)
        root = f"/swarms/{swarm_id}"
        for path in ("/health", "/swarms", root, f"{root}/decisions", f"{root}/raw"):
            self.assertEqual(dispatch(api, "GET", path, {}).status, 200, path)
        self.assertEqual(self.sent(), [])
        body = {"batch": "b-1", "items": [{"n": 1, "rev": 1, "choice": "A"}]}
        sent = dispatch(api, "POST", f"{root}/decisions/answers", {}, json.dumps(body).encode())
        self.assertEqual(sent.status, 200, sent.body)
        self.assertIn(NEWS, self.sent())


class TestNoticeIsQuiet(Listening, NoticeCase):
    def test_the_record_of_a_call_notice_wakes_nobody(self) -> None:
        self.start()
        self.step()  # the first request of a Run also stores its model, which a pane shows
        self.call()
        request = self.work()
        self.sent()
        before = self.dump()
        self.assertEqual(len(self.lines(self.send(request))), 1)
        self.assertNotEqual(self.dump(), before, "the line is on record")
        self.assertEqual(self.sent(), [])


class TestWhatAPostAndAPlanCarry(Listening, CountCase):
    def test_a_count_a_picture_and_a_stage_each_wake_the_panes_and_a_wrong_one_does_not(self) -> None:
        self.sent()
        self.counted()
        self.assertEqual(self.sent(), [NEWS])
        self.ctx.attachment_host(self, self.root)
        shot = self.root / "shot.png"
        shot.write_bytes(png())
        shown = self.say("qa-1", "Look.", picture={"path": str(shot), "caption": "The form"})
        self.assertTrue(shown["ok"], shown)
        self.assertEqual(self.sent(), [NEWS])
        self.revise({**ONE_EACH, "stage": {"name": "Review", "position": 2, "total": 3}})
        self.assertEqual(self.sent(), [NEWS])
        self.refused("qa-1", {**SCREENS, "done": 81})
        self.assertEqual(self.sent(), [])


class TestWhatTheLeadDoes(Listening, LeadActivityCase):
    def test_each_change_of_the_lead_wakes_the_panes_and_another_chat_does_not(self) -> None:
        self.start_swarm()
        self.end()
        self.sent()
        for change in (self.begin, self.ask, self.answer, self.end):
            change()
            self.assertEqual(self.sent(), [NEWS], change.__name__)
            change()
            self.assertEqual(self.sent(), [], f"{change.__name__} again")
        self.begin(session=OTHER)
        self.end(session=OTHER)
        self.assertEqual(self.sent(), [])


class TestAMemberEnds(Listening, EndCase):
    def test_its_end_the_end_taken_back_and_the_stop_of_the_host_each_wake_the_panes(self) -> None:
        self.sent()
        self.end(20)
        self.assertIn(NEWS, self.sent(), "its end")
        self.turn(25)
        self.assertIn(NEWS, self.sent(), "the end is taken back")
        self.end(30)
        self.sent()
        self.stop(400, 30, "failed")
        self.assertIn(NEWS, self.sent(), "the host says another outcome")


class TestAdviceIsNews(AdviceCase):
    def test_a_call_for_advice_wakes_the_panes_at_its_start_and_at_its_end_and_a_refused_one_does_not(
        self,
    ) -> None:
        gateway = serve_panes(self)
        self.ready()
        gateway.take()
        at_start: list[tuple[Any, ...]] = []

        def reply() -> FakeCompletion:
            at_start.extend(gateway.take())
            return FakeCompletion(ADVICE)

        self.ctx.llm.reply = reply
        with mock.patch("swarm_board.core.advice.RUN_LIMIT", 1):
            self.assertTrue(self.ask()["ok"])
            self.assertEqual((at_start, gateway.take()), ([NEWS], [NEWS]))
            self.assertEqual(self.ask()["error"], "rate_limited")
        self.assertEqual(gateway.take(), [])


class TestNobodyWaits(NewsTestCase):
    def test_ten_posts_return_while_a_client_blocks_and_cost_one_more_event(self) -> None:
        self.start_swarm()
        self.sent()
        self.gateway.is_open.clear()
        self.gateway.is_called.clear()
        self.assertTrue(self.lead_posts()["ok"])
        self.assertTrue(self.gateway.is_called.wait(WAIT))
        for _ in range(10):
            self.assertTrue(self.lead_posts()["ok"])
        self.assertEqual((self.gateway.sent, len(senders())), ([NEWS], 1))
        self.gateway.is_open.set()
        self.assertEqual(self.sent(), [NEWS, NEWS])
        self.assertEqual(senders(), [], "no thread stays")

    def test_a_write_right_before_the_sender_ends_is_not_lost(self) -> None:
        for _ in range(300):
            pane_news.tell_panes()
        finish()
        count = len(self.gateway.sent)
        self.assertGreater(count, 0)
        pane_news.tell_panes()
        finish()
        self.assertEqual(len(self.gateway.sent), count + 1)

    def test_a_call_that_fails_changes_nothing_and_the_next_one_is_sent(self) -> None:
        self.gateway.error = RuntimeError("refused")
        self.start_swarm()
        self.assertIn(NEWS, self.sent())
        self.assertTrue(self.lead_posts()["ok"])
        self.assertIn(NEWS, self.sent())

    def test_a_host_without_the_api_or_without_threads_changes_nothing(self) -> None:
        self.start_swarm()
        self.sent()
        with mock.patch.dict(sys.modules, {"hermes_cli.plugin_events": None}):
            self.assertTrue(self.lead_posts()["ok"])
            finish()
        with mock.patch.object(threading.Thread, "start", side_effect=RuntimeError("can't start new thread")):
            self.assertTrue(self.lead_posts()["ok"])
        self.assertEqual(self.sent(), [])
        self.assertTrue(self.lead_posts()["ok"])
        self.assertIn(NEWS, self.sent(), "the failure is over")

    def test_a_process_without_the_gateway_starts_nothing_and_loads_nothing(self) -> None:
        del sys.modules["tui_gateway.server"]
        with mock.patch.object(threading.Thread, "start", side_effect=AssertionError("a thread")) as start:
            self.start_swarm()
        self.assertEqual((start.call_count, self.gateway.sent), (0, []))
        self.assertNotIn("tui_gateway.server", sys.modules)

    def test_register_sends_nothing(self) -> None:
        register(FakePluginContext(db_path=self.root / "other.db"))
        self.assertEqual((senders(), self.gateway.sent), ([], []))


class TestEachStoreIsHeard(unittest.TestCase):
    def test_each_place_that_opens_a_store_says_who_hears_its_writes(self) -> None:
        """Outside core/ a store is opened with `on_commit`, or only to look at it."""
        silent = []
        for path in sorted((*PACKAGE.glob("hermes/*.py"), *PACKAGE.glob("api/*.py"))):
            source = path.read_text(encoding="utf-8")
            for call in ast.walk(ast.parse(source)):
                if not isinstance(call, ast.Call) or ast.unparse(call.func).split(".")[-1] != "SwarmDB":
                    continue
                line = source.splitlines()[call.lineno - 1]
                is_look = ").read_existing(" in line or ").inspect_health(" in line
                if not is_look and "on_commit" not in {word.arg for word in call.keywords}:
                    silent.append(line)
        self.assertEqual(silent, [])


if __name__ == "__main__":
    unittest.main()
