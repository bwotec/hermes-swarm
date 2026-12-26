"""A Member whose commands hit the time limit of the host twice gets one hint in its next request."""

from __future__ import annotations

import copy
import json
import sqlite3
from contextlib import closing
from typing import Any
from unittest.mock import patch

from swarm_board import register
from swarm_board.core.time_limit import hint_text
from swarm_board.hermes import hooks
from tests.core.test_call_notice_692 import CHAT, FORMATS, items_of, request, step
from tests.hermes.fake_ctx import FakePluginContext, post_tool_call_payload, pre_llm_call_payload
from tests.hermes.test_call_notice_692 import SETTING, NoticeCase
from tests.hermes.test_hooks import LEAD

LIMIT = json.dumps(
    {"output": "secret-output\n[Command timed out after 180s]", "exit_code": 124, "error": None}
)
TALK = json.dumps({"output": "TimeoutError: timed out", "exit_code": 1, "error": None})


class HintCase(NoticeCase):
    def result(self, text: str, *, session: str = "child-1", task: str = "sa-1", **fields: Any) -> None:
        payload = post_tool_call_payload(
            session_id=session,
            tool_name="terminal",
            args={"command": "secret-command /secret/path"},
            result=text,
            task_id=task,
        )
        self.ctx.fire("post_tool_call", **{**payload, **fields})

    def limits(self, count: int, **ids: str) -> None:
        for _ in range(count):
            self.result(LIMIT, **ids)

    def hints(self, sent: dict[str, Any]) -> int:
        return sum(line.count("time limit of the host") for line in self.lines(sent))

    def restart(self) -> None:
        for callback in reversed(self.ctx.unload_callbacks):
            callback()
        hooks._ACTIVITY.clear()
        hooks._ACTIVITY_RETRY_AT.clear()
        clock = self.ctx.clock
        self.ctx = FakePluginContext(db_path=self.db_path)
        self.ctx.clock = clock
        register(self.ctx)


class TestWhen(HintCase):
    def test_the_second_limit_gives_the_hint_once_in_each_format(self) -> None:
        for mode in FORMATS:
            with self.subTest(mode):
                self.setUp()
                self.start()
                self.limits(1)
                self.assertEqual(self.hints(self.step(mode)), 0)
                self.limits(1)
                sent = self.step(mode)
                self.assertEqual(self.hints(sent), 1)
                self.assertIn("time limit of the host", json.dumps(items_of(sent)[-1]))
                self.limits(1)
                self.assertEqual(self.hints(self.step(mode)), 1)
                self.tearDown()

    def test_three_limits_in_one_step_give_one_hint(self) -> None:
        self.start()
        self.limits(3)
        self.step()
        self.assertEqual(self.hints(self.step()), 1)

    def test_a_result_that_speaks_of_a_timeout_does_not_count(self) -> None:
        self.start()
        self.limits(1)
        for _ in range(4):
            self.result(TALK)
        self.assertEqual(self.hints(self.step()), 0)

    def test_a_call_that_the_host_gave_up_counts(self) -> None:
        self.start()
        self.limits(1)
        self.result("Error executing tool", status="timeout", error_type="tool_timeout")
        self.assertEqual(self.hints(self.step()), 1)

    def test_the_next_run_counts_from_zero_and_can_get_its_own(self) -> None:
        self.start()
        self.limits(2)
        self.assertEqual(self.hints(self.step()), 1)
        self.stop()
        self.ctx.clock.advance(60)
        self.run_member()
        self.limits(1)
        self.assertEqual(self.hints(self.step()), 1)
        self.limits(1)
        self.assertEqual(self.hints(self.step()), 2)

    def test_a_limit_of_the_run_before_does_not_count(self) -> None:
        self.start()
        self.limits(1)
        self.stop()
        self.ctx.clock.advance(60)
        self.run_member()
        self.limits(1)
        self.assertEqual(self.hints(self.step()), 0)

    def test_it_says_what_to_do_and_that_it_is_automatic(self) -> None:
        for words in ("quick checks", "to a file", "still runs", "automatic line of the plugin"):
            self.assertIn(words, hint_text())
        self.assertTrue(hint_text().startswith("[swarm-board] "))
        self.assertIn("not part of the tool result", hint_text(in_result=True))


class TestWho(HintCase):
    def test_every_role_gets_it_and_nobody_else(self) -> None:
        roles = ("worker", "verifier", "scout")
        members = [{"name": f"dev-{i}", "role": r, "brief": "Work"} for i, r in enumerate(roles, 1)]
        self.sid = str(self.admin("start", title="Roles", members=members)["swarm_id"])
        for i in (1, 2, 3):
            self.run_member(i)
        req = self.work()
        for i in (1, 2, 3):
            ids = {"session_id": f"child-{i}", "task_id": f"sa-{i}"}
            self.assertEqual(self.hints(self.send(copy.deepcopy(req), **ids)), 0)
            self.limits(2, session=f"child-{i}", task=f"sa-{i}")
            self.assertEqual(self.hints(self.send(copy.deepcopy(req), **ids)), 1)
        self.limits(2, session=LEAD, task="lead-turn")
        lead = self.send(copy.deepcopy(req), session_id=LEAD, task_id="lead-turn", platform="cli")
        self.assertEqual(lead, req)

    def test_a_retired_member_gets_none(self) -> None:
        self.start()
        self.limits(2)
        self.admin("kill", member="dev-1")
        self.assertEqual(self.hints(self.step()), 0)


class TestStays(HintCase):
    def test_later_requests_keep_it_with_the_same_bytes(self) -> None:
        for mode in FORMATS:
            with self.subTest(mode):
                self.setUp()
                self.start()
                self.limits(2)
                before = self.step(mode)
                self.restart()
                now = self.step(mode)
                head = items_of(now)[: len(items_of(before))]
                self.assertEqual(json.dumps(head), json.dumps(items_of(before)))
                self.limits(2)
                self.assertEqual(self.hints(self.step(mode)), 1)
                self.tearDown()

    def test_a_call_and_the_hint_go_out_together(self) -> None:
        self.start()
        self.limits(2)
        seq = self.call()
        sent = self.step()
        (line,) = self.lines(sent)
        self.assertIn(f"Post #{seq} calls you", line)
        self.assertEqual(self.hints(sent), 1)
        self.assertEqual(self.lines(self.step()), [line])

    def test_it_takes_none_of_the_five_lines_and_comes_after_them(self) -> None:
        self.start()
        self.limits(2)
        self.step()
        for _ in range(7):
            self.call()
            sent = self.step()
        self.assertEqual(len(self.lines(sent)), 6)
        self.assertEqual(self.hints(sent), 1)

    def test_a_run_with_five_lines_still_gets_it(self) -> None:
        self.start()
        for _ in range(6):
            self.call()
            self.step()
        self.limits(2)
        self.assertEqual(self.hints(self.step()), 1)


class TestNothingElse(HintCase):
    def rows(self) -> list[str]:
        with closing(sqlite3.connect(self.db_path)) as conn:
            sql = "SELECT detail_redacted_json FROM audit_events WHERE action = 'call_notice'"
            return [row[0] for row in conn.execute(sql)]

    def test_the_record_comes_first_and_holds_no_command_path_or_output(self) -> None:
        self.start()
        self.limits(2)
        with patch("swarm_board.hermes.call_notice.record_line", side_effect=RuntimeError("busy")):
            self.assertEqual(self.hints(self.step()), 0)
        self.assertEqual(self.rows(), [])
        self.assertEqual(self.hints(self.step()), 1)
        (row,) = self.rows()
        self.assertEqual(json.loads(row)["text"], hint_text())
        with closing(sqlite3.connect(self.db_path)) as conn:
            self.assertNotIn("secret", "\n".join(conn.iterdump()))

    def test_no_post_no_result_and_no_word_to_the_lead(self) -> None:
        self.start()
        before = self.posts()
        self.assertEqual(self.ctx.fire("post_tool_call", **self.limit_payload()), [None])
        self.limits(1)
        self.assertEqual(self.hints(self.step()), 1)
        self.assertEqual(self.posts(), before)
        turn = pre_llm_call_payload(session_id=LEAD)
        self.assertEqual(self.ctx.fire("pre_llm_call", **turn), [None])

    def posts(self) -> list[tuple[Any, ...]]:
        with closing(sqlite3.connect(self.db_path)) as conn:
            return conn.execute("SELECT seq, author, text FROM messages").fetchall()

    def limit_payload(self) -> dict[str, Any]:
        return post_tool_call_payload(
            session_id="child-1", tool_name="terminal", args={}, result=LIMIT, task_id="sa-1"
        )

    def test_with_the_setting_off_nothing_happens(self) -> None:
        self.ctx.set_setting(SETTING, False)
        self.start()
        self.limits(3)
        req = self.work()
        self.assertFalse(self.door())
        self.assertIs(self.send(req), req)
        self.assertEqual(self.rows(), [])

    def test_on_a_host_without_the_door_nothing_fails(self) -> None:
        with patch.object(self.ctx, "register_middleware", None, create=True):
            self.ctx.hooks.clear()
            self.ctx.tools.clear()
            with patch("swarm_board.register_route_middleware"):
                register(self.ctx)
            self.start()
            self.limits(3)
        req = request(CHAT, step(CHAT, ("c1", "x")))
        self.assertIs(self.send(req), req)
        self.assertEqual(self.rows(), [])
