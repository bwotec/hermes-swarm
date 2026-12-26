"""One line in the next request of a working Member says that a post calls it."""

from __future__ import annotations

import copy
import json
import sqlite3
import threading
import time
from collections.abc import Callable
from contextlib import closing
from pathlib import Path
from typing import Any
from unittest.mock import patch

from swarm_board import register
from swarm_board.api.handlers import ApiContext, dispatch
from swarm_board.core import SwarmBoard, SwarmDB
from swarm_board.hermes import hooks
from tests.core.test_call_notice_692 import ANTHROPIC, CHAT, FORMATS, RESPONSES, items_of, request, step
from tests.hermes.fake_ctx import (
    FakePluginContext,
    post_tool_call_payload,
    pre_llm_call_payload,
    subagent_stop_payload,
)
from tests.hermes.test_hooks import LEAD, LEAD_CONV, HookTestCase

START = "[swarm-board] "
SETTING = "call_notice"


def strings(value: Any) -> list[str]:
    """Every string in a request, in order."""
    if isinstance(value, str):
        return [value]
    inner = value.values() if isinstance(value, dict) else value if isinstance(value, list) else ()
    return [text for one in inner for text in strings(one)]


class NoticeCase(HookTestCase):
    """@dev-1 works as sa-1 in session child-1. A second Member, @dev-2, is planned."""

    def setUp(self) -> None:
        super().setUp()
        for store in (hooks._ACTIVITY, hooks._ACTIVITY_RETRY_AT):
            cleaner = patch.dict(store, clear=True)
            cleaner.start()
            self.addCleanup(cleaner.stop)
        self.steps: dict[str, list[list[dict[str, Any]]]] = {mode: [] for mode in FORMATS}

    def start(self, count: int = 1) -> str:
        members = [{"name": f"dev-{i}", "role": "worker", "brief": f"Slice {i}"} for i in (1, 2)]
        self.sid = str(self.admin("start", title="Calls", members=members)["swarm_id"])
        for i in range(1, count + 1):
            self.run_member(i)
        return self.sid

    def admin(self, action: str, **args: Any) -> dict[str, Any]:
        """The Lead's tool call and the event that Hermes fires after it."""
        call = {"action": action, **args}
        result = self.ctx.call_as_lead("swarm_admin", call, session_id=LEAD, conversation_id=LEAD_CONV)
        self.assertTrue(result["ok"], result)
        self.after_tool("swarm_admin", session=LEAD, task="lead-turn", result=json.dumps(result))
        return result

    def after_tool(
        self, name: str = "terminal", *, session: str = "child-1", task: str = "sa-1", result: str = "ok"
    ) -> None:
        payload = post_tool_call_payload(
            session_id=session, tool_name=name, args={}, result=result, task_id=task
        )
        self.ctx.fire("post_tool_call", **payload)

    def run_member(self, i: int = 1) -> None:
        self.spawn(f"sa-{i}", f"child-{i}", goal=f"[swarm:{self.sid} member:dev-{i}] Work.")

    def stop(self, i: int = 1, seconds: int = 0) -> None:
        payload = subagent_stop_payload(parent_session_id=LEAD, child_session_id=f"child-{i}")
        if seconds:
            self.ctx.clock.advance(seconds)
            payload["duration_ms"] = seconds * 1000
        self.ctx.fire("subagent_stop", **payload)

    def call(self, text: str = "@dev-1 use kilograms") -> int:
        posted = self.ctx.call_as_lead(
            "swarm_post", {"text": text}, session_id=LEAD, conversation_id=LEAD_CONV
        )
        self.assertTrue(posted["ok"], posted)
        return int(posted["seq"])

    def read(self, **args: Any) -> None:
        result = self.ctx.call_as_child(
            "swarm_read", args, session_id="child-1", conversation_id=LEAD_CONV, task_id="sa-1"
        )
        self.assertTrue(result["ok"], result)

    def door(self) -> bool:
        return "llm_request" in self.ctx.middleware

    def work(self, mode: str = CHAT) -> dict[str, Any]:
        """One tool step of the Member, then the request that the host builds from its history."""
        steps = self.steps[mode]
        steps.append(step(mode, (f"call-{len(steps) + 1}", f"result {len(steps) + 1}")))
        self.after_tool()
        return request(mode, *steps)

    def send(self, req: dict[str, Any], mode: str = CHAT, **ids: Any) -> dict[str, Any]:
        runtime: dict[str, Any] = {
            "task_id": "sa-1",
            "session_id": "child-1",
            "turn_id": "turn-1",
            "api_request_id": "req-1",
            "platform": "subagent",
            "model": "m",
            "provider": "custom",
            "base_url": "https://provider.example.invalid/v1",
            "api_mode": mode,
            "api_call_count": 1,
        }
        return self.ctx.send_request(req, **{**runtime, **ids})

    def step(self, mode: str = CHAT) -> dict[str, Any]:
        return self.send(self.work(mode), mode)

    def lines(self, sent: dict[str, Any]) -> list[str]:
        found = []
        for item in items_of(sent):
            found += [text for text in strings(item) if text.startswith(START)]
        return found


class TestLine(NoticeCase):
    def test_a_new_call_gives_one_line_in_the_next_request_of_each_format(self) -> None:
        for mode in FORMATS:
            with self.subTest(mode):
                self.setUp()
                self.start()
                self.assertEqual(self.lines(self.step(mode)), [])
                seq = self.call("@dev-1 a private word")
                sent = self.step(mode)
                (line,) = self.lines(sent)
                self.assertIn(f"Post #{seq} calls you", line)
                self.assertIn("swarm_read", line)
                self.assertIn("not a message from the operator", line)
                self.assertNotIn("private", line)
                self.assertNotIn("coordinator", line)
                self.assertIn(START, json.dumps(items_of(sent)[-1]))
                self.tearDown()

    def test_a_call_to_the_group_or_to_everyone(self) -> None:
        self.start()
        first, second = self.call("@dev all of you"), self.call("@all stop")
        (line,) = self.lines(self.step())
        self.assertIn(f"2 posts call you: #{first}, #{second}.", line)

    def test_the_line_stays_with_the_same_bytes_and_a_retry_has_it_too(self) -> None:
        for mode in FORMATS:
            with self.subTest(mode):
                self.setUp()
                self.start()
                self.call()
                req = self.work(mode)
                before = self.send(copy.deepcopy(req), mode)
                self.assertEqual(json.dumps(self.send(copy.deepcopy(req), mode)), json.dumps(before))
                self.read()
                for _ in range(3):
                    now = self.step(mode)
                    head = items_of(now)[: len(items_of(before))]
                    self.assertEqual(json.dumps(head), json.dumps(items_of(before)))
                    self.assertEqual(len(self.lines(now)), 1)
                    before = now
                self.tearDown()

    def test_the_request_is_the_one_of_the_host_but_for_the_line(self) -> None:
        for mode in FORMATS:
            with self.subTest(mode):
                self.setUp()
                self.start()
                self.call()
                req = self.work(mode)
                sent = self.send(copy.deepcopy(req), mode)
                self.assertEqual(len(self.lines(sent)), 1)
                if mode == ANTHROPIC:
                    result = items_of(sent)[-1]["content"][-1]
                    self.assertEqual(result["content"][0], {"type": "text", "text": "result 1"})
                    result["content"] = "result 1"
                else:
                    items_of(sent).pop()
                self.assertEqual(json.dumps(sent), json.dumps(req))
                self.tearDown()

    def test_a_post_after_a_failed_attempt_waits_for_the_next_step(self) -> None:
        self.start()
        self.call()
        req = self.work()
        first = self.send(copy.deepcopy(req))
        self.call("@dev-1 one more")
        self.assertEqual(self.send(copy.deepcopy(req)), first)
        self.assertEqual(len(self.lines(self.step())), 2)

    def test_after_a_compaction_the_old_line_is_gone_and_a_new_call_has_its_line(self) -> None:
        self.start()
        self.call()
        self.assertEqual(len(self.lines(self.step())), 1)
        self.steps[CHAT] = [step(CHAT, ("later", "kept tail"))]
        self.assertEqual(self.lines(self.send(request(CHAT, *self.steps[CHAT]))), [])
        seq = self.call("@dev-1 again")
        (line,) = self.lines(self.step())
        self.assertIn(f"#{seq}", line)

    def test_a_fallback_to_another_format_stays_valid(self) -> None:
        self.start()
        self.call()
        self.step()
        self.steps[ANTHROPIC] = [step(ANTHROPIC, ("call-1", "result 1"))]
        self.steps[RESPONSES] = [step(RESPONSES, ("call-1", "result 1"))]
        for mode in (ANTHROPIC, RESPONSES):
            sent = self.step(mode)
            self.assertEqual(len(self.lines(sent)), 1, mode)
            self.assertIn(START, json.dumps(items_of(sent)[-3]))

    def test_a_claude_model_gets_it_at_the_end_of_the_result_on_every_route(self) -> None:
        self.start()
        self.call()
        sent = self.send(self.work(), model="claude-opus-5-6[1m]", provider="claude-subscription")
        self.assertEqual(items_of(sent)[-1]["role"], "tool")
        self.assertIn("not part of the tool result", items_of(sent)[-1]["content"][-1]["text"])

    def test_a_result_with_an_image_only_waits_for_the_next_step(self) -> None:
        self.start()
        self.call()
        req = self.work()
        items_of(req)[-1]["content"] = [
            {"type": "image_url", "image_url": {"url": "data:image/png;base64,AA=="}}
        ]
        self.assertEqual(self.send(copy.deepcopy(req), model="claude-opus-5-6"), req)
        self.assertEqual(len(self.lines(self.send(self.work(), model="claude-opus-5-6"))), 1)


class TestLimits(NoticeCase):
    def test_one_post_gives_one_line_also_when_nobody_reads(self) -> None:
        self.start()
        self.call()
        for _ in range(4):
            self.assertEqual(len(self.lines(self.step())), 1)

    def test_a_run_gets_five_lines_at_most(self) -> None:
        self.start()
        for _ in range(9):
            self.call()
            sent = self.step()
        self.assertEqual(len(self.lines(sent)), 5)

    def test_a_post_that_was_read_gives_none(self) -> None:
        self.start()
        self.call()
        self.read()
        self.assertEqual(self.lines(self.step()), [])

    def test_a_new_run_starts_again(self) -> None:
        self.start()
        self.call()
        self.step()
        self.stop()
        self.ctx.clock.advance(60)
        self.steps[CHAT] = [step(CHAT, ("fresh", "a new history"))]
        self.run_member()
        self.assertEqual(self.lines(self.step()), [])
        for _ in range(6):
            self.call()
            sent = self.step()
        self.assertEqual(len(self.lines(sent)), 5)

    def test_a_continued_member_keeps_the_lines_of_its_history(self) -> None:
        """A model that signs its thinking refuses a request in which an earlier line is gone."""
        self.start()
        self.call()
        before = self.step()
        self.stop()
        self.assertFalse(self.door())
        self.ctx.clock.advance(60)
        self.run_member()
        now = self.step()
        self.assertEqual(json.dumps(items_of(now)[: len(items_of(before))]), json.dumps(items_of(before)))


class TestWho(NoticeCase):
    def test_nobody_else_gets_a_line(self) -> None:
        self.start(2)
        self.call("@all look")
        req = self.work()
        text = f"[swarm:{self.sid} member:dev-1] I am @dev-1, sa-1, child-1"
        for ids in (
            {"task_id": "lead-turn", "session_id": LEAD, "platform": "cli"},
            {"task_id": "sa-9", "session_id": "child-9"},
            {"task_id": "sa-9", "session_id": "child-1"},
            {"task_id": "", "session_id": ""},
            {"task_id": None, "session_id": None},
        ):
            one = copy.deepcopy(req)
            items_of(one)[-1]["content"] = text
            self.assertEqual(json.dumps(self.send(copy.deepcopy(one), **ids)), json.dumps(one), ids)

    def test_the_line_follows_the_task_when_a_compaction_gives_a_new_session(self) -> None:
        self.start()
        self.call()
        self.assertEqual(len(self.lines(self.send(self.work(), session_id="child-1b"))), 1)
        self.ctx.fire(
            "subagent_stop", **subagent_stop_payload(parent_session_id=LEAD, child_session_id="child-1b")
        )
        self.assertFalse(self.door())

    def test_a_member_that_checks_in_late_gets_it_too(self) -> None:
        self.start(0)
        self.spawn("sa-1", "", goal=f"[swarm:{self.sid} member:dev-1] Work.")
        self.assertFalse(self.door())
        entered = self.checkin("dev-1", "sa-1", "child-1", swarm_id=self.sid)
        self.assertTrue(entered["ok"], entered)
        self.after_tool("swarm_read")
        self.call()
        self.assertEqual(len(self.lines(self.step())), 1)


class TestDoor(NoticeCase):
    def test_register_leaves_no_callback_at_the_door(self) -> None:
        self.assertEqual(set(self.ctx.middleware), {"tool_request"})

    def test_it_is_open_only_while_a_member_works(self) -> None:
        self.start(0)
        self.assertFalse(self.door())
        self.run_member(1)
        self.assertTrue(self.door())
        self.run_member(2)
        self.stop(1)
        self.assertTrue(self.door())
        self.stop(2)
        self.assertFalse(self.door())
        self.run_member(1)
        self.assertEqual(len(self.ctx.middleware["llm_request"]), 1)

    def test_without_a_callback_the_host_sends_the_request_itself(self) -> None:
        self.start()
        self.stop()
        req = self.work()
        self.assertIs(self.send(req), req)

    def test_a_subagent_outside_the_swarm_does_not_open_it(self) -> None:
        self.start(0)
        self.spawn("sa-9", "child-9", goal="[swarm:outside] Something else.")
        self.after_tool(session="child-9", task="sa-9")
        self.assertFalse(self.door())

    def test_a_closed_swarm_ends_it(self) -> None:
        self.start(2)
        self.call()
        self.admin("close")
        self.assertFalse(self.door())
        self.assertEqual(self.lines(self.step()), [])
        self.assertFalse(self.door())

    def test_a_line_that_was_sent_stays_after_a_close_until_the_member_stops(self) -> None:
        self.start(2)
        self.call()
        before = self.step()
        self.call("@dev-1 one more")
        self.admin("close")
        now = self.step()
        self.assertEqual(items_of(now)[: len(items_of(before))], items_of(before))
        self.assertEqual(len(self.lines(now)), 1)
        self.stop(1)
        self.assertFalse(self.door())

    def test_a_swarm_closed_by_another_process_ends_it_at_the_next_request(self) -> None:
        self.start()
        self.call()
        self.core().close_swarm(self.sid)
        req = self.work()
        self.assertEqual(self.send(copy.deepcopy(req)), req)
        self.assertFalse(self.door())

    def test_a_killed_member_gets_no_line(self) -> None:
        self.start()
        self.call()
        self.admin("kill", member="dev-1")
        self.assertFalse(self.door())
        self.assertEqual(self.lines(self.step()), [])

    def test_a_late_stop_of_an_earlier_run_does_not_end_the_new_one(self) -> None:
        self.start()
        self.run_member()
        self.call()
        with patch.object(SwarmBoard, "finish_member_run", return_value=None):
            self.stop()
        self.assertTrue(self.door())
        self.assertEqual(len(self.lines(self.step())), 1)


class TestReload(NoticeCase):
    def test_a_reload_takes_the_callback_away_and_the_old_plugin_never_comes_back(self) -> None:
        self.start()
        self.assertTrue(self.door())
        for callback in reversed(self.ctx.unload_callbacks):
            callback()
        self.assertFalse(self.door())
        self.after_tool()
        self.run_member()
        self.assertFalse(self.door())

    def restart(self) -> None:
        """A new process, or a plugin that was loaded again: nothing in memory is left."""
        for callback in reversed(self.ctx.unload_callbacks):
            callback()
        hooks._ACTIVITY.clear()
        hooks._ACTIVITY_RETRY_AT.clear()
        setting = self.ctx.get_config(SETTING, True)
        clock = self.ctx.clock
        self.ctx = FakePluginContext(db_path=self.db_path)
        self.ctx.clock = clock
        self.ctx.set_setting(SETTING, setting)
        register(self.ctx)

    def assert_same_start(self, before: dict[str, Any], now: dict[str, Any]) -> None:
        self.assertEqual(json.dumps(items_of(now)[: len(items_of(before))]), json.dumps(items_of(before)))

    def test_a_reload_in_the_middle_of_a_run_keeps_the_line_and_never_repeats_it(self) -> None:
        for mode in FORMATS:
            with self.subTest(mode):
                self.setUp()
                self.start()
                self.call()
                before = self.step(mode)
                self.restart()
                now = self.step(mode)
                self.assert_same_start(before, now)
                self.assertEqual(len(self.lines(now)), 1)
                self.call()
                self.assertEqual(len(self.lines(self.step(mode))), 2)
                self.tearDown()

    def test_a_member_continued_after_a_restart_keeps_its_line(self) -> None:
        self.start()
        self.call()
        before = self.step()
        self.restart()
        self.ctx.clock.advance(60)
        self.run_member()
        self.assertTrue(self.door())
        now = self.step()
        self.assert_same_start(before, now)
        self.assertEqual(len(self.lines(now)), 1)

    def test_the_setting_turned_off_in_between_keeps_the_line_and_adds_none(self) -> None:
        self.start()
        self.call()
        before = self.step()
        self.ctx.set_setting(SETTING, False)
        self.restart()
        self.ctx.clock.advance(60)
        self.run_member()
        self.call()
        now = self.step()
        self.assert_same_start(before, now)
        self.assertEqual(len(self.lines(now)), 1)
        self.stop(seconds=90)
        self.assertFalse(self.door())

    def test_the_limit_of_a_run_counts_across_a_reload(self) -> None:
        self.start()
        for n in range(8):
            if n == 3:
                self.restart()
            self.call()
            sent = self.step()
        self.assertEqual(len(self.lines(sent)), 5)

    def test_a_session_changed_by_a_compaction_is_found_after_a_reload(self) -> None:
        self.start()
        self.call()
        before = self.send(self.work(), session_id="child-1b")
        self.restart()
        self.steps[CHAT].append(step(CHAT, ("call-2", "result 2")))
        self.after_tool(session="child-1b")
        self.assert_same_start(before, self.send(request(CHAT, *self.steps[CHAT]), session_id="child-1b"))

    def test_another_member_never_gets_the_lines_of_this_one(self) -> None:
        self.start(2)
        self.call()
        self.step()
        self.restart()
        self.after_tool(session="child-2", task="sa-2")
        self.assertEqual(self.lines(self.send(self.work(), task_id="sa-2", session_id="child-2")), [])

    def test_the_door_never_closes_while_the_host_walks_its_callbacks(self) -> None:
        """Hermes skips the next callback of a list that loses one in the middle."""
        self.start()
        self.core().close_swarm(self.sid)
        later: list[str] = []
        self.ctx.register_middleware("llm_request", lambda **_: later.append("ran"))
        callbacks = self.ctx.middleware["llm_request"]
        for callback in callbacks:
            callback(request=self.work(), task_id="sa-1", session_id="child-1", api_mode=CHAT)
        self.assertEqual(later, ["ran"])

    def test_two_profiles_have_a_door_each(self) -> None:
        self.start()
        other = FakePluginContext(db_path=self.root / "other" / "swarm.db")
        register(other)
        self.assertTrue(self.door())
        self.assertNotIn("llm_request", other.middleware)


class TestSetting(NoticeCase):
    def test_the_switch_is_on_by_default_and_explains_itself(self) -> None:
        manifest = (Path(__file__).resolve().parents[2] / "plugin.yaml").read_text(encoding="utf-8")
        switch = manifest.split(f"  {SETTING}:\n", 1)[1]
        self.assertIn("    type: bool\n    default: true\n    label: ", switch)
        for words in ("next request", "Other conversations are not changed.", "costs"):
            self.assertIn(words, switch)

    def test_off_means_no_callback(self) -> None:
        self.ctx.set_setting(SETTING, False)
        self.start()
        self.call()
        req = self.work()
        self.assertFalse(self.door())
        self.assertIs(self.send(req), req)

    def test_only_true_or_nothing_is_on(self) -> None:
        for value, on in (
            (True, True),
            (None, False),
            ("false", False),
            ("yes", False),
            (0, False),
            (1, False),
        ):
            with self.subTest(value=value):
                self.setUp()
                self.ctx.set_setting(SETTING, value)
                self.start()
                self.assertEqual(self.door(), on)
                self.tearDown()

    def test_turning_it_off_works_at_the_next_request_of_a_member(self) -> None:
        self.start()
        self.call()
        self.ctx.set_setting(SETTING, False)
        req = self.work()
        self.assertEqual(self.send(copy.deepcopy(req)), req)
        self.assertFalse(self.door())
        self.assertIs(self.send(req), req)

    def test_turning_it_off_keeps_a_sent_line_until_its_run_ends_and_adds_none(self) -> None:
        self.start(2)
        self.call()
        before = self.step()
        self.ctx.set_setting(SETTING, False)
        self.call("@dev-1 one more")
        now = self.step()
        self.assertEqual(items_of(now)[: len(items_of(before))], items_of(before))
        self.assertEqual(len(self.lines(now)), 1)
        self.stop(1)
        self.assertFalse(self.door())

    def test_turning_it_on_works_after_the_next_tool_step(self) -> None:
        self.ctx.set_setting(SETTING, False)
        self.start()
        self.call()
        self.assertEqual(self.lines(self.step()), [])
        self.ctx.set_setting(SETTING, True)
        self.assertEqual(len(self.lines(self.step())), 1)


class TestNothingBreaks(NoticeCase):
    def assert_unchanged(self) -> None:
        req = self.work()
        started = time.monotonic()
        self.assertEqual(json.dumps(self.send(copy.deepcopy(req))), json.dumps(req))
        self.assertLess(time.monotonic() - started, 1.0)

    def ready(self) -> None:
        self.start()
        self.call()

    def test_a_store_that_cannot_be_read(self) -> None:
        self.ready()
        for name, harm in (
            ("not a database", lambda: self.db_path.write_bytes(b"x" * 8192)),
            ("gone", self.db_path.unlink),
        ):
            with self.subTest(name):
                for side in ("-wal", "-shm"):
                    self.db_path.with_name(self.db_path.name + side).unlink(missing_ok=True)
                harm()
                self.assert_unchanged()
        self.assertFalse(self.db_path.exists())

    def test_a_store_of_a_newer_schema(self) -> None:
        self.ready()
        with sqlite3.connect(self.db_path) as conn:
            conn.execute("PRAGMA user_version = 99")
        conn.close()
        self.assert_unchanged()

    def test_a_store_that_is_locked(self) -> None:
        self.ready()
        with sqlite3.connect(self.db_path) as conn:
            conn.execute("PRAGMA journal_mode = DELETE")
        conn.close()
        lock = sqlite3.connect(self.db_path, isolation_level=None)
        self.addCleanup(lock.close)
        lock.execute("BEGIN EXCLUSIVE")
        self.assert_unchanged()

    def test_a_query_that_takes_too_long(self) -> None:
        self.ready()
        slow = (
            "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 900000000) "
            "SELECT max(i) FROM n"
        )
        with patch(
            "swarm_board.core.call_notice.load_unread",
            side_effect=lambda conn, *_: conn.execute(slow).fetchone(),
        ):
            self.assert_unchanged()

    def test_a_failure_keeps_the_line_that_stands(self) -> None:
        self.ready()
        before = self.step()
        with patch.object(SwarmDB, "read_existing", side_effect=RuntimeError("boom")):
            now = self.step()
        self.assertEqual(items_of(now)[: len(items_of(before))], items_of(before))

    def test_a_setting_that_cannot_be_read(self) -> None:
        self.ready()
        with patch.object(FakePluginContext, "get_config", side_effect=RuntimeError("boom")):
            self.assert_unchanged()

    def test_a_request_of_an_unknown_shape(self) -> None:
        self.ready()
        shapes: tuple[Any, ...] = ({}, {"messages": 3}, {"messages": [3]}, {"messages": [{"role": "tool"}]})
        for shape in shapes:
            self.assertEqual(self.send(copy.deepcopy(shape)), shape)
        req = self.work()
        self.assertEqual(self.send(copy.deepcopy(req), mode="bedrock_converse"), req)
        self.assertEqual(self.send(copy.deepcopy(req), api_mode=None), req)

    def test_a_route_that_drops_the_line_gets_none(self) -> None:
        self.ready()
        req = self.work()
        self.assertEqual(self.send(copy.deepcopy(req), provider="moa"), req)
        self.assertEqual(len(self.lines(self.send(copy.deepcopy(req)))), 1)

    def test_a_host_that_refuses_the_late_callback(self) -> None:
        def refuse(*_: Any) -> None:
            raise RuntimeError("no")

        for late in (refuse, lambda *_: None):
            with self.subTest(late=late), patch.object(self.ctx, "register_middleware", late, create=True):
                self.start(0) if not hasattr(self, "sid") else None
                self.run_member()
                self.assertFalse(self.door())
                self.stop()

    def callback(self) -> Callable[..., Any]:
        (found,) = self.ctx.middleware["llm_request"]
        return lambda req: found(request=req, task_id="sa-1", session_id="child-1", api_mode=CHAT)

    def rows(self) -> list[tuple[Any, ...]]:
        with closing(sqlite3.connect(self.db_path)) as conn:
            sql = (
                "SELECT swarm_id, actor, detail_redacted_json FROM audit_events WHERE action = 'call_notice'"
            )
            return conn.execute(sql).fetchall()

    def test_a_new_line_is_recorded_once_and_any_other_request_writes_nothing(self) -> None:
        self.start()
        self.step()
        before = self.dump()
        ask = self.callback()
        ask(self.work())
        self.assertEqual(self.dump(), before)
        self.call("@dev-1 a private word")
        ask(self.work())
        ((swarm, actor, detail),) = self.rows()
        self.assertEqual((swarm, actor), (self.sid, "dev-1"))
        self.assertNotIn("private", detail)
        self.assertNotIn("result 2", detail)
        before = self.dump()
        ask(self.work())
        self.assertEqual(self.dump(), before)

    def test_no_line_without_its_record(self) -> None:
        self.ready()
        with patch.object(SwarmDB, "write_transaction", side_effect=RuntimeError("boom")):
            self.assert_unchanged()
        self.assertEqual(self.rows(), [])
        self.assertEqual(len(self.lines(self.step())), 1)

    def test_no_line_while_another_process_writes(self) -> None:
        self.ready()
        req = self.work()
        lock = sqlite3.connect(self.db_path, isolation_level=None)
        self.addCleanup(lock.close)
        lock.execute("BEGIN IMMEDIATE")
        started = time.monotonic()
        self.assertIsNone(self.callback()(req))
        self.assertLess(time.monotonic() - started, 1.0)

    def test_no_line_when_its_record_would_be_cut(self) -> None:
        self.ready()
        req = request(CHAT, step(CHAT, ("c" * 5000, "x")))
        self.assertIsNone(self.callback()(req))
        self.assertEqual(self.rows(), [])

    def test_history_the_export_and_the_activity_list_do_not_show_it(self) -> None:
        self.ready()
        self.step()
        self.assertEqual(len(self.rows()), 1)
        api = ApiContext(db_path=self.db_path, config_reader=dict, clock=self.ctx.clock)
        for path in (f"/swarms/{self.sid}/raw", "/activity"):
            shown = json.dumps(dispatch(api, "GET", path, {}).body)
            self.assertIn("swarm_start", shown)
            self.assertNotIn("call_notice", shown)

    def test_the_record_goes_with_its_swarm(self) -> None:
        self.ready()
        self.step()
        self.stop()
        self.admin("close")
        self.ctx.clock.advance(400 * 86400)
        self.core().prune_closed_swarms(retention_days=1, apply=True)
        self.assertEqual(self.rows(), [])

    def test_another_conversation_costs_no_read(self) -> None:
        self.ready()
        req = self.work()
        with patch.object(FakePluginContext, "get_config") as setting:
            self.send(req, task_id="lead-turn", session_id=LEAD)
        setting.assert_not_called()
        reads: list[str] = []
        real: Callable[..., Any] = SwarmDB.read_existing

        def count(db: SwarmDB, fn: Any) -> Any:
            reads.append("read")
            return real(db, fn)

        req = self.work()
        with patch.object(SwarmDB, "read_existing", count):
            self.send(req, task_id="lead-turn", session_id=LEAD)
            self.assertEqual(reads, [])
            self.send(req)
        self.assertEqual(reads, ["read"])

    def test_another_conversation_never_waits_for_the_lookup_of_a_member(self) -> None:
        self.ready()
        inside, leave = threading.Event(), threading.Event()

        def slow(*_: Any) -> None:
            inside.set()
            leave.wait(5)

        req = self.work()
        with patch.object(SwarmDB, "read_existing", slow):
            member = threading.Thread(target=self.send, args=(copy.deepcopy(req),))
            member.start()
            self.assertTrue(inside.wait(5))
            other = threading.Thread(
                target=self.send, args=(req,), kwargs={"task_id": "x", "session_id": LEAD}
            )
            other.start()
            other.join(2)
            waited = other.is_alive()
            leave.set()
            member.join()
            other.join()
        self.assertFalse(waited)

    def test_many_threads_leave_one_callback_or_none(self) -> None:
        self.start(2)
        self.call("@all go")
        errors: list[BaseException] = []

        def busy(i: int) -> None:
            try:
                for n in range(15):
                    self.after_tool(session=f"child-{i}", task=f"sa-{i}")
                    self.send(
                        request(CHAT, step(CHAT, (f"c{n}", "x"))), task_id=f"sa-{i}", session_id=f"child-{i}"
                    )
            except BaseException as exc:
                errors.append(exc)

        threads = [threading.Thread(target=busy, args=(i,)) for i in (1, 2, 1, 2)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(errors, [])
        self.assertEqual(len(self.ctx.middleware["llm_request"]), 1)
        self.stop(1)
        self.stop(2)
        self.assertFalse(self.door())


class TestOnePostIsNamedOnce(NoticeCase):
    """The start of a turn, the answer to a delivery and the line in the middle of the turn."""

    def say(self, text: str) -> list[str]:
        keys = {"session_id": "child-1", "conversation_id": LEAD_CONV, "task_id": "sa-1"}
        return list(self.ctx.call_as_child("swarm_post", {"text": text}, **keys)["warnings"])

    def test_no_line_names_what_another_text_of_the_turn_named(self) -> None:
        self.start()
        self.say("[checkpoint] half")
        self.stop()
        before = self.call("@dev-1 before the turn")
        self.ctx.clock.advance(5)
        self.run_member()
        turn = pre_llm_call_payload(session_id="child-1", task_id="sa-1", platform="subagent")
        (context,) = self.ctx.fire("pre_llm_call", **turn)
        self.assertIn(f"#{before}", context["context"])
        self.assertEqual(self.lines(self.step()), [])
        during = self.call("@dev-1 in the turn")
        (warning,) = self.say("[checkpoint] three quarters")
        self.assertIn(f"#{during}", warning)
        self.assertEqual(self.lines(self.step()), [])
        last = self.call("@dev-1 after the answer")
        (line,) = self.lines(self.step())
        self.assertIn(f"#{last}", line)
        self.assertNotIn(f"#{during}", line)
