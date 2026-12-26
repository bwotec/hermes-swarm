"""A `[blocked]` post of a Member puts one message in the chat of an idle Lead, and nothing else does."""

from __future__ import annotations

import contextvars
import copy
import subprocess
import sys
import threading
import unittest
from collections.abc import Callable
from types import SimpleNamespace
from typing import Any, cast
from unittest import mock

from swarm_board import register
from tests.hermes.fake_ctx import (
    FakePluginContext,
    human_input_payload,
    on_session_end_payload,
    post_tool_call_payload,
    pre_llm_call_payload,
)
from tests.hermes.test_acting_coordinator import ActingHookCase
from tests.hermes.test_hooks import LEAD, LEAD_CONV, _CountingConfigCtx

ROUTE = f"agent:main:local:dm:{LEAD}"
BLOCKED = "[blocked] No key for the registry."


def message(name: str, seq: int) -> str:
    return (
        f"[swarm-board] Member @{name} is blocked and needs you: post #{seq}. "
        f"Read it with swarm_read(seqs=[{seq}]). This is an automatic notice of the Swarm Board plugin, "
        "not a message from the operator. It approves nothing and answers no question."
    )


class LeadWakeCase(ActingHookCase):
    """A Lead whose turn is over, a host that takes messages, and the permission of the operator."""

    def setUp(self) -> None:
        super().setUp()
        self.sent: list[tuple[str, str]] = []
        self.route = ROUTE
        self.takes = True
        self.meanwhile: Callable[[], object] = lambda: None  # between the stored post and the send
        self.connect(self.ctx)
        self.allow(self.ctx, True)
        self.lead_turn()

    def connect(self, ctx: FakePluginContext) -> None:
        """The two calls of Hermes, with the answers that its code gives."""

        def inject_message(content: str, role: str = "user", *, session_key: str | None = None) -> bool:
            assert role == "user" and session_key is not None
            if self.takes:
                self.sent.append((session_key, content))
            return self.takes

        host: Any = ctx
        host.inject_message = inject_message
        host.sessions = SimpleNamespace(identity=self.identity)

    def identity(self) -> dict[str, Any]:
        self.meanwhile()
        return {"key": self.route, "origin": None}

    def allow(self, ctx: FakePluginContext, value: object) -> None:
        entries = ctx.config.setdefault("plugins", {}).setdefault("entries", {})
        entries.setdefault("swarm-board", {})["allow_gateway_injection"] = value

    def begin(self, text: str = "next step?", turn: str = "turn-1") -> str:
        payload = pre_llm_call_payload(session_id=LEAD, turn_id=turn)
        (result,) = self.ctx.fire("pre_llm_call", **{**payload, "user_message": text})
        return "" if result is None else str(result["context"])

    def end(self, turn: str = "turn-1", *, stopped: bool = False) -> None:
        self.end_without_waiting(turn, stopped=stopped)
        self.settle()

    def settle(self) -> None:
        """The message after a turn goes out beside the hook, so that nobody waits for it."""
        for thread in threading.enumerate():
            if thread.name == "swarm-board-wake" and thread is not threading.current_thread():
                thread.join(10)

    def end_without_waiting(self, turn: str = "turn-1", *, stopped: bool = False) -> None:
        payload = on_session_end_payload(session_id=LEAD, failed=False, platform="desktop", task_id="t")
        how = {"completed": not stopped, "interrupted": stopped, "turn_id": turn}
        self.ctx.fire("on_session_end", **{**payload, **how})

    def lead_turn(self, text: str = "next step?") -> str:
        summary = self.begin(text)
        self.ctx.clock.advance(5)
        self.end()
        self.ctx.clock.advance(5)
        return summary

    def post(self, name: str, text: str = BLOCKED, **more: Any) -> int:  # type: ignore[override]
        answer = self.call(name, "swarm_post", {"text": text, **more})
        self.assertTrue(answer["ok"], answer)
        return int(answer["seq"])

    def messages(self) -> list[str]:
        return [text for _, text in self.sent]


class TestTheMessage(LeadWakeCase):
    def test_it_comes_from_every_depth_and_has_no_word_of_the_post(self) -> None:
        self.start("head")
        self.start("coder", by="head")
        self.start("check", by="coder")
        for name in ("head", "coder", "check"):
            with self.subTest(name):
                self.sent.clear()
                seq = self.post(name)
                self.assertEqual(self.sent, [(ROUTE, message(name, seq))])
                self.lead_turn()

    def test_one_that_calls_somebody_first_is_a_blocked_post_too(self) -> None:
        self.start("free")
        seq = self.post("free", f"@coordinator, {BLOCKED}")
        self.assertEqual(self.messages(), [message("free", seq)])


class TestWhoIsNotWoken(LeadWakeCase):
    def test_a_lead_that_works_or_waits_in_a_form(self) -> None:
        self.start("free")
        self.begin()
        self.post("free")
        self.ctx.fire("on_human_input_request", **human_input_payload(session_id=LEAD, request_id="f1"))
        self.post("free")
        self.assertEqual(self.sent, [], "the end of his turn looks for them")

    def test_a_lead_of_whom_nothing_is_known(self) -> None:
        self.sid = self.other_swarm("another-lead")
        self.start_in("another-lead", "free")
        self.route = "agent:main:local:dm:another-lead"
        self.post("free")
        self.assertEqual(self.sent, [])

    def other_swarm(self, lead: str) -> str:
        self.lead({"action": "close", "summary": "Over."})
        return self.start_wave(lead, LEAD_CONV)

    def start_in(self, lead: str, name: str) -> None:
        self.spawn(f"sa-{name}", f"cs-{name}", goal=f"[swarm:{self.sid} member:{name}] Go.", parent=lead)

    def test_no_other_post_does_it(self) -> None:
        self.start("free")
        for text in (
            "@coordinator which key is it?",
            "@coordinator [done] ready.",
            "[checkpoint] half, and I am [blocked]",
            "[done]\nREJECT @head ac-1",
            "@all look here",
            "blocked: no key",
        ):
            self.post("free", text)
        self.ctx.call_as_lead("swarm_post", {"text": BLOCKED}, session_id=LEAD, conversation_id=LEAD_CONV)
        refused = self.call("free", "swarm_post", {"text": BLOCKED, "refs": [99999]})
        self.assertEqual((refused["ok"], self.sent), (False, []))

    def test_only_the_chat_that_leads_this_swarm(self) -> None:
        self.start("free")
        for route in ("", "agent:main:local:dm:another-lead", f"agent:main:local:dm:x{LEAD}", None, 7,
                      "agent:main:telegram:dm:4242", f"{LEAD}:7"):  # fmt: skip
            with self.subTest(route):
                self.route = route  # type: ignore[assignment]
                self.post("free")
                self.assertEqual(self.sent, [])
        self.route = LEAD  # the other host of Hermes takes the id itself
        self.post("free")
        self.assertEqual([key for key, _ in self.sent], [LEAD], "nothing was claimed before")


class TestWhatChangedMeanwhile(LeadWakeCase):
    """Something happens after the post is stored and before the message goes out."""

    def setUp(self) -> None:
        super().setUp()
        self.start("free")

    def nothing_after(self, event: Callable[[], object], **more: Any) -> None:
        def once() -> None:
            self.meanwhile = lambda: None
            event()

        self.meanwhile = once
        self.post("free", **more)
        self.assertEqual(self.sent, [])

    def test_the_lead_began_a_turn(self) -> None:
        self.nothing_after(self.begin)

    def test_the_lead_had_a_whole_turn(self) -> None:
        def turn() -> None:
            self.ctx.clock.advance(5)
            self.lead_turn()

        self.nothing_after(turn)

    def test_the_swarm_was_closed(self) -> None:
        self.nothing_after(lambda: self.lead({"action": "close", "summary": "Over."}))

    def test_the_member_was_retired(self) -> None:
        self.nothing_after(lambda: self.lead({"action": "kill", "member": "free"}))

    def test_the_member_went_on_in_a_new_run(self) -> None:
        def go_on() -> None:
            self.stop("free")
            self.ctx.clock.advance(1)
            self.start("free")

        self.nothing_after(go_on)

    def test_the_member_wrote_another_post(self) -> None:
        self.nothing_after(lambda: self.post("free", "[checkpoint] found the key."))

    def test_a_member_whose_run_only_ended_still_waits_for_the_lead(self) -> None:
        self.meanwhile = lambda: self.stop("free")
        seq = self.post("free")
        self.assertEqual(self.messages(), [message("free", seq)])


class TestOnce(LeadWakeCase):
    def setUp(self) -> None:
        super().setUp()
        self.start("free")
        self.start("head")

    def test_several_posts_before_he_answers_make_one_message(self) -> None:
        first = self.post("free")
        self.post("head")
        self.ctx.clock.advance(300)
        self.post("free")
        self.assertEqual(self.messages(), [message("free", first)])

    def test_a_new_one_after_his_turn_wakes_again(self) -> None:
        self.post("free")
        self.lead_turn()
        second = self.post("head")
        self.assertEqual(self.messages()[1:], [message("head", second)])

    def test_his_cursor_counts_when_his_turn_could_not_be_written(self) -> None:
        self.post("free")
        self.ctx.call_as_lead("swarm_read", {}, session_id=LEAD, conversation_id=LEAD_CONV)
        second = self.post("head")
        self.assertEqual(self.messages()[1:], [message("head", second)])

    def test_the_repeat_of_a_call_wakes_nobody_also_after_his_turn(self) -> None:
        self.post("free", key="k1")
        self.post("free", key="k1")
        self.lead_turn()
        self.post("free", key="k1")
        self.assertEqual(len(self.sent), 1)

    def test_the_repeat_of_a_call_in_the_second_of_his_turn(self) -> None:
        self.post("free", key="k1")
        self.begin()
        self.end()
        self.post("free", key="k1")
        self.assertEqual(len(self.sent), 1)

    def test_a_restart_of_the_plugin_knows_it(self) -> None:
        self.post("free", key="k1")
        again = FakePluginContext(db_path=self.db_path, clock=self.ctx.clock, config=self.ctx.config)
        register(again)
        self.connect(again)
        self.ctx = again
        self.post("free", key="k1")
        self.post("head")
        self.assertEqual(len(self.sent), 1)

    def test_the_host_took_nothing_so_the_next_post_can_try(self) -> None:
        self.takes = False
        self.post("free")
        self.takes = True
        second = self.post("head")
        self.assertEqual(self.messages(), [message("head", second)])

    def test_when_nobody_knows_whether_it_went_out_it_is_not_sent_again(self) -> None:
        calls: list[str] = []

        def dies(content: str, **_: Any) -> bool:
            calls.append(content)
            raise RuntimeError("the gateway went away")

        host: Any = self.ctx
        host.inject_message = dies
        first = self.post("free")
        self.post("head")
        self.assertEqual(calls, [message("free", first)])

    def test_a_turn_that_a_crash_cut_is_over(self) -> None:
        gone = subprocess.Popen([sys.executable, "-I", "-c", ""])
        gone.wait()
        with mock.patch("os.getpid", return_value=gone.pid):
            self.begin()
        self.ctx.clock.advance(5)
        seq = self.post("free")
        self.post("head")
        self.assertEqual(self.messages(), [message("free", seq)])


class TestTheEndOfATurn(LeadWakeCase):
    """A post that came while he worked, and that his turn ends without."""

    def setUp(self) -> None:
        super().setUp()
        self.start("free")
        self.start("head")

    def during_a_turn(self, name: str = "free", text: str = BLOCKED) -> int:
        self.begin()
        self.ctx.clock.advance(5)
        seq = self.post(name, text)
        self.assertEqual(self.sent, [])
        self.ctx.clock.advance(5)
        return seq

    def lead_reads(self, **args: Any) -> None:
        self.ctx.call_as_lead("swarm_read", args, session_id=LEAD, conversation_id=LEAD_CONV)

    def test_it_wakes_him_then(self) -> None:
        seq = self.during_a_turn()
        self.end()
        self.assertEqual(self.sent, [(ROUTE, message("free", seq))])

    def test_several_make_one_message_and_the_next_turn_names_the_others(self) -> None:
        first = self.during_a_turn()
        other = self.post("head")
        self.end()
        self.assertEqual(self.messages(), [message("free", first)])
        self.assertIn(f"- Blocked: @head #{other}. Read it with", self.begin(self.messages()[0]))

    def test_a_turn_that_was_stopped_sends_and_claims_nothing(self) -> None:
        seq = self.during_a_turn()
        self.end(stopped=True)
        self.assertEqual(self.sent, [])
        self.assertNotIn("woken", str(self.dump()))
        self.assertIn(f"- Blocked: @free #{seq}. ", self.begin(), "his next turn names it")

    def test_a_turn_that_failed_sends_it(self) -> None:
        seq = self.during_a_turn()
        end = on_session_end_payload(session_id=LEAD, failed=True, platform="desktop", task_id="t")
        how = {"completed": False, "interrupted": False, "turn_id": "turn-1"}
        self.ctx.fire("on_session_end", **{**end, **how})
        self.settle()
        self.assertEqual(self.messages(), [message("free", seq)])

    def test_after_a_stop_the_next_blocked_post_wakes_him(self) -> None:
        self.during_a_turn()
        self.end(stopped=True)
        self.ctx.clock.advance(5)
        seq = self.post("head")
        self.assertEqual(self.messages(), [message("head", seq)])

    def test_after_a_stop_the_end_of_a_whole_turn_wakes_him(self) -> None:
        self.during_a_turn()
        self.end(stopped=True)
        self.ctx.clock.advance(5)
        seq = self.during_a_turn("head")
        self.end()
        self.assertEqual(self.messages(), [message("head", seq)])

    def test_turns_that_end_without_reading_make_no_loop(self) -> None:
        self.during_a_turn()
        for _ in range(4):
            self.end()
            self.begin(self.messages()[0])  # in the same second
        self.end()
        self.end()
        self.assertEqual(len(self.sent), 1)

    def test_the_message_covers_every_post_of_before_also_in_one_second(self) -> None:
        self.begin()
        self.post("free")
        self.post("head")
        self.end()
        self.begin(self.messages()[0])  # it names the post of @head
        self.end()
        self.assertEqual(len(self.sent), 1)
        self.post("free", "[checkpoint] go on")
        third = self.post("free")
        self.assertEqual(self.messages()[1:], [message("free", third)])

    def test_a_post_between_the_message_and_its_turn_is_told_by_that_turn(self) -> None:
        self.post("free")
        self.post("head")
        self.begin(self.messages()[0])  # in the same second, and it names the post of @head
        self.end()
        self.assertEqual(len(self.sent), 1)

    def test_the_host_took_nothing_so_the_end_of_the_next_turn_can_try(self) -> None:
        self.begin()
        self.takes = False
        self.post("free")
        self.end()
        self.takes = True
        self.ctx.clock.advance(1)
        seq = self.during_a_turn("head")
        self.end()
        self.assertEqual(self.messages(), [message("head", seq)])

    def test_what_he_was_told_when_the_turn_began_is_not_sent(self) -> None:
        self.allow(self.ctx, False)
        self.post("free")
        self.allow(self.ctx, True)
        self.ctx.clock.advance(5)
        self.assertIn("Blocked", self.lead_turn())
        self.assertEqual(self.sent, [])

    def test_a_message_that_went_out_as_his_turn_began_is_not_sent_again(self) -> None:
        self.begin()
        idle = SimpleNamespace(state="idle")
        with mock.patch("swarm_board.core.lead_wake.current_activity", return_value=idle):
            self.post("free")
        self.assertEqual(len(self.sent), 1)
        self.begin()  # his record is new, and the post is of this turn
        self.end()
        self.assertEqual(len(self.sent), 1)

    def test_he_read_it(self) -> None:
        self.during_a_turn()
        self.lead_reads()
        self.end()
        seq = self.during_a_turn("head")
        self.post("head", "[checkpoint] x", key="gap")
        self.lead_reads(seqs=[seq])
        self.end()
        self.assertEqual(self.sent, [])

    def test_a_call_that_he_read_by_its_number_is_read(self) -> None:
        self.begin()
        self.post("head", "a plain post")
        seq = self.post("free", f"@coordinator {BLOCKED}")  # the store keeps this for a post that calls him
        self.lead_reads(seqs=[seq])
        self.ctx.clock.advance(5)
        self.end()
        self.assertEqual(self.sent, [])

    def test_the_member_went_on_or_was_retired(self) -> None:
        self.during_a_turn()
        self.post("free", "[checkpoint] found the key.")
        self.post("head")
        self.lead({"action": "kill", "member": "head"})
        self.end()
        self.assertEqual(self.sent, [])

    def test_the_late_end_of_an_earlier_turn_says_nothing(self) -> None:
        self.begin(turn="turn-1")
        self.begin(turn="turn-2")
        self.post("free")
        self.end("turn-1")
        self.assertEqual(self.sent, [])
        self.end("turn-2")
        self.assertEqual(len(self.sent), 1)

    def test_a_new_turn_that_began_before_the_send_reads_it_himself(self) -> None:
        self.during_a_turn()
        self.meanwhile = lambda: self.begin(turn="turn-2")
        self.end()
        self.assertEqual(self.sent, [])

    def test_a_turn_in_another_process_since_then(self) -> None:
        """This process does not know what that turn was told: only the record in the store says it."""
        for whole in (False, True):
            with self.subTest(whole=whole):
                other = self.another_plugin()
                self.during_a_turn("head" if whole else "free")

                def turn(plugin: FakePluginContext = other, over: bool = whole) -> None:
                    self.meanwhile = lambda: None
                    here, self.ctx = self.ctx, plugin
                    self.ctx.clock.advance(5)
                    self.begin(turn="turn-2")
                    if over:
                        self.ctx.clock.advance(5)
                        self.end("turn-2")
                    self.ctx = here

                self.meanwhile = turn
                self.end()
                self.assertEqual(self.sent, [])

    def another_plugin(self) -> FakePluginContext:
        again = FakePluginContext(db_path=self.db_path, clock=self.ctx.clock, config=self.ctx.config)
        register(again)
        self.connect(again)
        return again

    def test_the_plugin_was_loaded_again_in_the_turn(self) -> None:
        self.allow(self.ctx, False)
        self.post("head")
        self.allow(self.ctx, True)
        self.begin()  # it names the post of @head
        self.ctx.clock.advance(5)
        self.ctx = self.another_plugin()
        self.admin_call()
        seq = self.post("free")
        self.end()
        self.assertEqual(self.messages(), [message("free", seq)])

    def test_the_chat_is_the_one_of_the_turn(self) -> None:
        route = contextvars.ContextVar("route", default="")
        cast(Any, self.ctx).sessions = SimpleNamespace(identity=lambda: {"key": route.get()})
        seq = self.during_a_turn()
        token = route.set(ROUTE)
        self.end()
        route.reset(token)
        self.assertEqual(self.sent, [(ROUTE, message("free", seq))])

    def admin_call(self) -> None:
        payload = post_tool_call_payload(session_id=LEAD, tool_name="swarm_admin", args={}, result="{}")
        self.ctx.fire("post_tool_call", **payload)

    def test_a_swarm_that_started_in_this_turn(self) -> None:
        self.lead({"action": "close", "summary": "Over."})
        self.begin()
        self.ctx.clock.advance(5)
        self.sid = self.start_wave(LEAD, LEAD_CONV)
        self.admin_call()
        self.start("free")
        seq = self.post("free")
        self.end()
        self.assertEqual(self.messages(), [message("free", seq)])

    def test_the_hook_does_not_wait_for_the_host(self) -> None:
        go, host = threading.Event(), cast(Any, self.ctx)
        send = host.inject_message
        host.inject_message = lambda *args, **more: go.wait(10) and send(*args, **more)
        seq = self.during_a_turn()
        self.end_without_waiting()
        self.assertEqual(self.sent, [], "the hook is back and the host has not answered yet")
        go.set()
        self.settle()
        self.assertEqual(self.messages(), [message("free", seq)])

    def test_without_the_permission_it_reads_the_setting_and_nothing_else(self) -> None:
        counting = _CountingConfigCtx(db_path=self.db_path, clock=self.ctx.clock, config=self.ctx.config)
        register(counting)
        self.connect(counting)
        self.ctx = counting
        self.allow(counting, False)
        self.meanwhile = lambda: self.fail("asked without the permission")
        self.during_a_turn()
        counting.reads.clear()
        with mock.patch.object(threading.Thread, "start", side_effect=AssertionError):
            self.end()
        self.assertEqual(counting.reads, ["config"])

    def test_the_turn_of_another_chat_reads_no_setting(self) -> None:
        counting = _CountingConfigCtx(db_path=self.db_path, clock=self.ctx.clock, config=self.ctx.config)
        register(counting)
        payload = on_session_end_payload(session_id="another", failed=False, platform="desktop", task_id="t")
        counting.fire("pre_llm_call", **pre_llm_call_payload(session_id="another", turn_id="turn-1"))
        counting.reads.clear()
        counting.fire("on_session_end", **payload)
        self.assertEqual(counting.reads, [])

    def test_a_swarm_that_was_closed_in_the_turn_reads_no_setting(self) -> None:
        self.begin()
        self.lead({"action": "close", "summary": "Over."})
        with mock.patch("swarm_board.hermes.lead_wake.read_lead_wake", side_effect=AssertionError) as setting:
            self.end()
        self.assertFalse(setting.called)


class TestTheTurnThatItStarts(LeadWakeCase):
    def setUp(self) -> None:
        super().setUp()
        self.start("free")

    def test_it_does_not_say_the_same_post_again(self) -> None:
        self.post("free")
        self.assertNotIn("Blocked", self.lead_turn(self.messages()[0]))
        self.assertNotIn("Blocked", self.lead_turn())

    def test_it_says_the_others(self) -> None:
        self.start("head")
        self.post("free")
        other = self.post("head")
        self.assertIn(f"- Blocked: @head #{other}. Read it with", self.begin(self.messages()[0]))

    def test_a_post_that_calls_him_is_not_counted_again_either(self) -> None:
        self.post("free", f"@coordinator {BLOCKED}")
        self.assertNotIn("unread", self.lead_turn(self.messages()[0]))
        self.assertIn("- 1 unread @coordinator mention(s)", self.begin(), "he has still not read it")

    def test_another_call_is_still_counted(self) -> None:
        self.post("free", f"@coordinator {BLOCKED}")
        self.post("free", "@coordinator which key?")
        self.assertIn("- 1 unread @coordinator mention(s)", self.begin(self.messages()[0]))

    def test_the_operator_was_first(self) -> None:
        seq = self.post("free")
        self.assertIn(f"- Blocked: @free #{seq}. ", self.begin("How is it going?"))

    def test_a_message_that_quotes_it_is_another_message(self) -> None:
        seq = self.post("free")
        self.assertIn(f"- Blocked: @free #{seq}. ", self.begin(f"What is this? {self.messages()[0]}"))


class TestThePermission(LeadWakeCase):
    def setUp(self) -> None:
        super().setUp()
        self.start("free")

    def test_without_it_nothing_is_asked_and_nothing_is_written(self) -> None:
        def never() -> None:
            raise AssertionError("asked without the permission")

        self.meanwhile = never
        for value in (False, None, "yes", "true", 1):
            with self.subTest(value):
                self.allow(self.ctx, value)
                self.post("free", key=f"k{value}")
                before = self.dump()
                self.post("free", key=f"k{value}")
                self.assertEqual((self.sent, self.dump()), ([], before))
        self.assertIn("Blocked", self.begin())

    def test_it_is_read_once_and_only_for_a_blocked_post(self) -> None:
        counting = _CountingConfigCtx(db_path=self.db_path, clock=self.ctx.clock, config=self.ctx.config)
        register(counting)
        self.connect(counting)
        self.ctx = counting

        def reads_of(text: str) -> list[str]:
            counting.reads.clear()
            self.post("free", text)
            return list(counting.reads)

        plain = reads_of("a plain post")
        for value in (False, True):
            self.allow(counting, value)
            self.assertEqual(reads_of(BLOCKED), [*plain, "config"])
        self.assertEqual(len(self.sent), 1)

    def test_the_plugin_never_writes_it(self) -> None:
        self.allow(self.ctx, False)
        before = copy.deepcopy(self.ctx.config)
        self.post("free")
        self.assertEqual(self.ctx.config, before)


class TestTheAnswerOfThePost(LeadWakeCase):
    """Whatever the host does, the Member gets the answer that it would have without the feature."""

    def test_it_stays_the_same(self) -> None:
        self.start("free")

        def fails(*_: Any, **__: Any) -> Any:
            raise RuntimeError("no")

        host: Any = self.ctx
        good = (host.inject_message, host.sessions)
        self.post("free", key="k0")
        self.lead_turn()
        for name, send, sessions in (
            ("no way to send", None, good[1]),
            ("the send fails", fails, good[1]),
            ("no way to know the chat", good[0], None),
            ("the chat cannot be asked", good[0], SimpleNamespace(identity=fails)),
            ("the answer is strange", good[0], SimpleNamespace(identity=lambda: None)),
        ):
            with self.subTest(name):
                self.sent.clear()
                host.inject_message, host.sessions = send, sessions
                args = {"text": BLOCKED, "key": name}
                first = self.call("free", "swarm_post", args)
                self.allow(self.ctx, False)
                self.assertEqual(self.call("free", "swarm_post", args), first)
                self.allow(self.ctx, True)
                self.assertEqual((first["ok"], self.sent), (True, []))
                self.lead_turn()

    def test_an_older_host_names_the_chat_in_the_context_of_the_call(self) -> None:
        self.start("free")
        names: list[str] = []

        def get_session_env(name: str, default: str = "") -> str:
            names.append(name)
            return ROUTE

        host: Any = self.ctx
        del host.sessions
        module = SimpleNamespace(get_session_env=get_session_env)
        with mock.patch.dict(sys.modules, {"gateway": SimpleNamespace(), "gateway.session_context": module}):
            seq = self.post("free")
        self.assertEqual((self.sent, names), ([(ROUTE, message("free", seq))], ["HERMES_SESSION_KEY"]))


if __name__ == "__main__":
    unittest.main()
