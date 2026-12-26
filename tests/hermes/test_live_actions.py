"""What a Member does now: from the hooks through the small file beside the store to the answer of the API."""

from __future__ import annotations

import importlib.util
import json
import os
import platform
import sqlite3
import stat
import sys
import threading
import time
from contextlib import closing
from pathlib import Path
from typing import Any
from unittest import mock

from swarm_board import live_actions, register
from swarm_board.api.handlers import ApiContext, dispatch
from swarm_board.core import live_file
from swarm_board.hermes import hooks
from swarm_board.hermes.live_actions import LiveActionListener
from tests.hermes.fake_ctx import (
    FakePluginContext,
    on_session_end_payload,
    on_tool_start_payload,
    post_tool_call_payload,
    pre_api_request_payload,
    write_live_actions,
)
from tests.hermes.test_hooks import LEAD, LEAD_CONV, HookTestCase
from tests.hermes.test_last_action import MARK, TASK, LastActionCase
from tests.hermes.test_member_manager import LaneHookCase
from tests.hermes.test_pane_news import NEWS, WAIT, finish, serve_panes


def workers() -> list[threading.Thread]:
    return [thread for thread in threading.enumerate() if thread.name == live_actions.THREAD_NAME]


class LiveCase(LastActionCase):
    def setUp(self) -> None:
        super().setUp()
        write_live_actions(self)
        self.folder = self.db_path.parent / "last-actions"
        self.file = self.folder / f"{os.getpid()}.json"

    def tearDown(self) -> None:
        finish()
        super().tearDown()

    def starts(self, name: Any = "terminal", call: str = "call-1", **changes: Any) -> None:
        payload = on_tool_start_payload(session_id="child", tool_name=name, task_id=TASK, tool_call_id=call)
        self.assertEqual(self.ctx.fire("on_tool_start", **{**payload, **changes}), [None])

    def ends(self, name: Any = "terminal", call: str = "call-1", **changes: Any) -> None:
        self.tool(name, tool_call_id=call, **changes)

    def asks_model(self) -> None:
        self.ctx.fire("pre_api_request", **{**pre_api_request_payload(session_id="child"), "task_id": TASK})

    def now(self) -> int:
        return int(self.ctx.clock())

    def live(self, name: str = "impl-1", **query: str) -> Any:
        finish()
        return self.get(**query).get("live_actions", {}).get(name)

    def rows_of_store(self) -> list[Any]:
        with closing(sqlite3.connect(self.db_path)) as conn:
            return conn.execute("SELECT * FROM member_runs").fetchall()


class TestWhatRuns(LiveCase):
    def test_a_tool_runs_since_its_start_and_is_the_last_action_after_its_end(self) -> None:
        since = self.now()
        self.starts("terminal")
        self.assertEqual(self.live(), {"running": {"kind": "run", "since": since}})
        self.ctx.clock.advance(7)
        self.ends("terminal")
        self.assertEqual(self.live(), {"done": {"kind": "run", "at": since + 7}})

    def test_each_result_counts_within_the_minute_of_the_store(self) -> None:
        for tool, kind in (("read_file", "read"), ("patch", "edit"), ("terminal", "run")):
            self.ctx.clock.advance(2)
            self.ends(tool)
            self.assertEqual(self.live(), {"done": {"kind": kind, "at": self.now()}})
        self.assertEqual(self.stored(), ["read"], "the store keeps its one write a minute")

    def test_of_tools_side_by_side_the_one_that_runs_longest_is_named(self) -> None:
        first = self.now()
        self.starts("terminal", "a")
        self.ctx.clock.advance(3)
        self.starts("read_file", "b")
        self.assertEqual(self.live()["running"], {"kind": "run", "since": first})
        self.ends("terminal", "a")
        self.assertEqual(self.live()["running"], {"kind": "read", "since": first + 3})

    def test_a_call_from_a_script_leaves_the_script_running(self) -> None:
        since = self.now()
        self.starts("execute_code", "a")
        self.ctx.clock.advance(1)
        self.starts("read_file", "")
        self.ends("read_file", "")
        self.assertEqual(
            self.live(),
            {"running": {"kind": "run", "since": since}, "done": {"kind": "read", "at": since + 1}},
        )

    def test_a_call_from_a_script_whose_end_never_came_does_not_outlive_the_script(self) -> None:
        self.starts("execute_code", "a")
        self.starts("read_file", "")
        self.ends("execute_code", "a")
        self.assertEqual(set(self.live()), {"done"})

    def test_a_member_that_delivered_or_a_swarm_that_ended_has_none(self) -> None:
        self.starts("terminal")
        self.assertIsNotNone(self.live())
        self.assertTrue(self.post("@coordinator [done] ready", TASK, "child")["ok"])
        self.assertEqual(self.row()["state"], "awaiting_verdict")
        self.assertIsNone(self.live())
        kept = self.file.read_bytes()
        closed = self.ctx.call_as_lead(
            "swarm_admin", {"action": "close", "summary": "x"}, session_id=LEAD, conversation_id=LEAD_CONV
        )
        self.assertTrue(closed["ok"], closed)
        self.file.write_bytes(kept)
        self.assertNotIn("live_actions", self.get())

    def test_the_next_request_to_the_model_ends_a_tool_whose_end_never_came(self) -> None:
        self.starts("terminal")
        self.asks_model()
        self.assertIsNone(self.live())

    def test_a_host_without_the_hook_shows_the_results(self) -> None:
        self.ends("patch")
        self.assertEqual(self.live(), {"done": {"kind": "edit", "at": self.now()}})

    def test_an_unchanged_answer_carries_it_and_the_store_did_not_move(self) -> None:
        self.ends("patch")
        detail = self.get(parts="")
        held = ".".join(part["token"] for part in detail["parts"])
        self.ctx.clock.advance(5)
        self.ends("read_file")
        finish()
        again = self.get(parts=held, rev=str(detail["rev"]), since=str(detail["head_seq"]))
        self.assertTrue(again["unchanged"])
        self.assertEqual(again["live_actions"]["impl-1"]["done"], {"kind": "read", "at": self.now()})

    def test_a_session_after_a_compaction_is_still_the_member(self) -> None:
        self.starts("terminal", session_id="child-2")
        self.assertEqual(self.live()["running"]["kind"], "run")

    def test_only_a_member_is_followed(self) -> None:
        self.starts("terminal", session_id=LEAD, task_id="lead-turn-uuid")
        self.starts("terminal", session_id="other", task_id="sa-9-other")
        finish()
        self.assertFalse(self.folder.exists())


class TestInALane(LaneHookCase):
    """A Member that another Member started is followed like one of the Lead, and so is the one that waits."""

    def setUp(self) -> None:
        super().setUp()
        write_live_actions(self)

    def tearDown(self) -> None:
        finish()
        super().tearDown()

    def tool_starts(self, name: str, tool: str) -> None:
        payload = on_tool_start_payload(
            session_id=f"cs-{name}", tool_name=tool, task_id=f"sa-{name}", tool_call_id=f"call-{name}"
        )
        self.ctx.fire("on_tool_start", **payload)

    def live(self) -> dict[str, Any]:
        finish()
        ctx = ApiContext(db_path=self.db_path, clock=self.ctx.clock, config_reader=lambda: self.ctx.config)
        response = dispatch(ctx, "GET", f"/swarms/{self.sid}", {})
        self.assertEqual(response.status, 200, response.body)
        actions = dict(response.body).get("live_actions", {})
        return {name: said["running"]["kind"] for name, said in actions.items()}

    def test_each_level_shows_its_action_until_its_run_ends(self) -> None:
        self.start("head")
        self.tool_starts("head", "delegate_task")
        self.start("coder", by="head")
        self.tool_starts("coder", "delegate_task")
        self.start("check", by="coder")
        self.tool_starts("check", "terminal")
        self.assertEqual(self.live(), {"head": "delegate", "coder": "delegate", "check": "run"})
        self.stop("check", by="coder")
        self.assertEqual(self.live(), {"head": "delegate", "coder": "delegate"})

    def test_a_child_that_no_manager_started_shows_none(self) -> None:
        self.start("head")
        self.start("free")
        self.start("coder", by="free")
        self.tool_starts("coder", "terminal")
        self.assertEqual(self.live(), {})


class TestTheEndOfARun(LiveCase):
    def test_a_late_tool_event_opens_no_run_and_moves_no_end(self) -> None:
        self.starts("terminal")
        finish()
        self.ctx.clock.advance(5)
        self.stop()
        before = self.rows_of_store()
        self.ctx.clock.advance(5)
        self.ends("terminal")
        self.starts("patch", "late")
        self.assertIsNone(self.live())
        self.assertEqual(self.rows_of_store(), before)

    def own_end(self) -> None:
        self.ctx.fire(
            "on_session_end", **on_session_end_payload(session_id="child", task_id=TASK, failed=False)
        )

    def test_the_own_end_of_a_run_takes_it_out_and_another_turn_brings_it_back(self) -> None:
        """The stop of the host can come much later: it waits for the whole dispatch."""
        self.starts("terminal")
        finish()
        self.own_end()
        self.ends("terminal")
        self.assertIsNone(self.live())
        self.assertFalse(self.file.exists(), "a late result is of no open Run")
        self.asks_model()
        self.starts("patch")
        self.assertEqual(self.live()["running"]["kind"], "edit")
        self.stop()
        finish()
        self.assertFalse(self.file.exists())

    def test_a_new_start_in_the_session_ends_the_tool_of_the_one_before(self) -> None:
        """Also when the Board refuses it, because the end of the earlier Run was lost."""
        self.starts("terminal")
        self.assertIsNotNone(self.live())
        self.spawn("sa-1-again", "child", goal=self.goal)
        self.assertIsNone(self.live())
        self.assertFalse(self.file.exists())

    def test_a_context_that_refuses_leaves_the_plugins_own_hook_alone(self) -> None:
        listener = LiveActionListener(object())
        for name in (
            "subagent_start",
            "subagent_stop",
            "on_session_end",
            "post_tool_call",
            "pre_api_request",
        ):
            with self.subTest(hook=name):
                hook = listener.beside(name, lambda **_: "its result")
                self.assertEqual(
                    hook(child_session_id="child", session_id="child", task_id=TASK), "its result"
                )

    def test_an_entry_of_an_ended_run_is_not_shown_even_when_the_file_still_has_it(self) -> None:
        self.starts("terminal")
        finish()
        kept = self.file.read_bytes()
        self.stop()
        finish()
        self.assertFalse(self.file.exists(), "nothing runs, so nothing is kept")
        self.file.write_bytes(kept)
        self.assertIsNone(self.live())


class TestStuck(LiveCase):
    def test_a_running_tool_is_no_activity_and_hides_no_stuck(self) -> None:
        since, before = self.now(), self.rows_of_store()
        self.starts("terminal")
        self.assertEqual(self.rows_of_store(), before)
        plain = self.row()
        self.ctx.clock.advance(3600)
        stuck = self.row()
        self.assertEqual((plain["state"], stuck["state_reason"]), ("working", "silent_run"))
        self.assertEqual(self.live(), {"running": {"kind": "run", "since": since}})
        with_file = self.get()
        self.file.unlink()
        without = self.get()
        self.assertEqual(with_file.pop("live_actions").keys(), {"impl-1"})
        self.assertEqual(with_file, without, "the file moves no state, no Stuck and no Stall")

    def test_a_stuck_row_does_not_name_the_last_result(self) -> None:
        self.ends("patch")
        self.ctx.clock.advance(3600)
        self.assertIsNone(self.live())


class TestTheRate(LiveCase):
    def setUp(self) -> None:
        super().setUp()
        self.writes: list[dict[str, Any]] = []
        self.gate = threading.Event()
        self.asleep = threading.Event()
        real = live_file.write_live

        def write(folder: Path, content: str) -> None:
            self.writes.append(json.loads(content))
            real(folder, content)

        def sleep(seconds: float) -> None:
            self.asleep.set()
            self.gate.wait(WAIT)

        for name, stand_in in (("write_live", write), ("sleep", sleep)):
            patched = mock.patch.object(live_actions, name, stand_in)
            patched.start()
            self.addCleanup(patched.stop)
        self.addCleanup(self.gate.set)

    def test_a_burst_is_two_writes_and_the_last_one_is_stored_without_another_event(self) -> None:
        self.ends("read_file")
        self.assertTrue(self.asleep.wait(WAIT))
        for _ in range(40):
            self.starts("terminal")
            self.ends("terminal")
        self.ends("patch")
        self.assertEqual(len(self.writes), 1, "nothing more within the second")
        self.assertEqual(len(workers()), 1)
        self.gate.set()
        finish()
        self.assertEqual(len(self.writes), 2)
        self.assertEqual(self.live()["done"]["kind"], "edit")

    def test_two_members_share_the_rate(self) -> None:
        self.spawn("sa-1-rev", "rev", goal=f"[swarm:{self.sid} member:rev-1] Work")
        self.ends("read_file")
        self.assertTrue(self.asleep.wait(WAIT))
        self.starts("terminal")
        self.starts("patch", session_id="rev", task_id="sa-1-rev")
        self.gate.set()
        finish()
        self.assertEqual(len(self.writes), 2)
        self.assertEqual(
            {self.live(name)["running"]["kind"] for name in ("impl-1", "rev-1")}, {"run", "edit"}
        )

    def test_a_write_that_fails_is_tried_again_at_the_next_event(self) -> None:
        self.gate.set()
        with mock.patch.object(live_actions, "write_live", side_effect=OSError("no space")) as refused:
            self.ends("patch")
            finish()
        self.assertEqual(refused.call_count, 1, "no loop")
        self.assertIsNone(self.live())
        self.asks_model()  # no news of its own
        self.starts("terminal")
        self.assertEqual(set(self.live()), {"done", "running"})


class TestTheWake(LiveCase):
    def setUp(self) -> None:
        super().setUp()
        self.gateway = serve_panes(self)

    def test_a_result_wakes_the_panes_once_also_in_the_minute_of_the_store(self) -> None:
        for seconds in (0, 5, 60):
            self.ctx.clock.advance(seconds)
            self.ends("patch")
            finish()
            self.assertEqual(self.gateway.take(), [NEWS])

    def test_the_end_of_a_run_wakes_them_no_second_time_for_the_file(self) -> None:
        self.starts("terminal")
        finish()
        self.gateway.take()
        with mock.patch.object(live_actions, "tell_panes") as sent:
            self.stop()
            finish()
        self.assertEqual(sent.call_count, 0)
        self.assertIn(NEWS, self.gateway.take())

    def test_a_client_that_takes_nothing_holds_no_write(self) -> None:
        self.gateway.is_open.clear()
        self.gateway.is_called.clear()
        self.starts("terminal")
        self.assertTrue(self.gateway.is_called.wait(WAIT))
        for tool, kind in (("patch", "edit"), ("read_file", "read")):
            self.ends(tool)
            for thread in workers():
                thread.join(WAIT / 4)  # it ends, although the call of Hermes is still held
            self.assertEqual(self.get()["live_actions"]["impl-1"], {"done": {"kind": kind, "at": self.now()}})
        self.assertEqual(self.gateway.sent, [NEWS])
        self.gateway.is_open.set()
        self.assertEqual(self.gateway.take(), [NEWS, NEWS], "one more for all that waited")

    def test_without_a_thread_for_the_event_what_came_meanwhile_is_still_written(self) -> None:
        def fail() -> None:
            if not sent.call_args_list[1:]:
                self.ends("terminal")
            raise RuntimeError("can't start new thread")

        with mock.patch.object(live_actions, "tell_panes", side_effect=fail) as sent:
            self.starts("terminal")
            self.assertEqual(set(self.live()), {"done"})

    def test_the_minute_write_of_a_run_that_nobody_can_name_wakes_them(self) -> None:
        self.ends("patch")
        self.ctx.clock.advance(60)
        finish()
        self.gateway.take()
        for entry in hooks._ACTIVITY.values():
            entry.run_id = None
        self.ends("patch")
        self.assertEqual(self.gateway.take(), [NEWS])

    def test_with_the_setting_off_the_minute_write_still_wakes_them(self) -> None:
        self.turn(False)
        self.ends("patch")
        finish()
        self.assertEqual(self.gateway.take(), [NEWS])


class TestTheBusyStore(LiveCase):
    def test_nobody_waits_and_the_next_event_tries_again(self) -> None:
        self.ctx.clock.advance(60)
        with closing(sqlite3.connect(self.db_path, isolation_level=None)) as other:
            other.execute("BEGIN IMMEDIATE")
            began = time.monotonic()
            with mock.patch("time.sleep") as slept:
                self.ends("patch")
                self.ends("read_file")
            self.assertLess(time.monotonic() - began, 5)
            self.assertEqual([call for call in slept.mock_calls if call.args != (0,)], [])
            self.assertEqual(self.stored(), [None])
            other.execute("ROLLBACK")
        self.ends("terminal")
        self.assertEqual(self.stored(), ["run"], "within the same minute")

    def test_the_store_is_asked_with_no_wait(self) -> None:
        with mock.patch.object(hooks, "_optional_board", wraps=hooks._optional_board) as opened:
            self.ends("patch")
        self.assertEqual({call.args[1] for call in opened.call_args_list}, {0})


class TestTheSetting(LiveCase):
    def test_off_keeps_and_shows_nothing(self) -> None:
        self.turn(False)
        self.starts("terminal")
        self.ends("patch", "other")
        finish()
        self.assertNotIn("live_actions", self.get())
        self.assertFalse(self.folder.exists())

    def test_turned_off_later_the_next_event_takes_it_away(self) -> None:
        self.starts("terminal")
        self.assertIsNotNone(self.live())
        self.turn(False)
        self.assertNotIn("live_actions", self.get())
        self.ends("terminal")
        finish()
        self.assertFalse(self.file.exists())


class TestPrivacy(LiveCase):
    def test_no_argument_path_name_or_output_goes_anywhere(self) -> None:
        gateway = serve_panes(self)
        for name in (f"mcp__{MARK}__read", MARK, "terminal"):
            self.starts(name, MARK, args={"command": MARK, "path": f"/srv/{MARK}"})
            finish()
            self.ends(name, "other", args={"path": MARK}, result=MARK, error_message=MARK)
            finish()
        found = self.file.read_text()
        answers = [json.dumps(self.get(path)) for path in ("", "/raw", "/messages")]
        self.assertIn("live_actions", answers[0])
        for text in (found, *answers, json.dumps(gateway.take()), "\n".join(self.dump())):
            self.assertNotIn(MARK, text)
        for text in answers[1:]:
            self.assertNotIn("live_actions", text, "the export has it nowhere")
        kept = json.loads(found)
        self.assertEqual(set(kept), {"process", "runs"})
        (entry,) = kept["runs"].values()
        self.assertEqual(set(entry), {"swarm", "seen", "done", "running"})

    def test_only_the_owner_can_read_it(self) -> None:
        self.starts()
        finish()
        self.assertEqual(stat.S_IMODE(self.file.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(self.folder.stat().st_mode), 0o700)
        self.assertEqual([path.name for path in self.folder.iterdir()], [self.file.name])


def second_copy(name: str) -> Any:
    """The module as another loader, or a reload of the plugin, brings it into this process."""
    spec = importlib.util.spec_from_file_location(
        name, live_actions.__file__, submodule_search_locations=None
    )
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    with mock.patch.dict(sys.modules, {name: module}):
        spec.loader.exec_module(module)
    return module


class TestOneProcess(LiveCase):
    def reload(self) -> FakePluginContext:
        """The plugin again in the same process: its modules forget all, the interpreter does not."""
        ctx = FakePluginContext(db_path=self.db_path, config=self.ctx.config, clock=self.ctx.clock)
        register(ctx)
        hooks._ACTIVITY.clear()
        hooks._ACTIVITY_RETRY_AT.clear()
        return ctx

    def test_two_copies_of_the_plugin_keep_one_file_with_the_runs_of_both(self) -> None:
        self.starts("terminal")
        finish()
        other = second_copy("swarm_board.live_actions_again")
        self.assertIsNot(other.note, live_actions.note)
        with mock.patch.object(other, "GAP_SECONDS", 0):
            other.note(self.db_path, 999, self.sid, 5, done="read")
            finish()
        self.assertEqual(set(json.loads(self.file.read_text())["runs"]), {"1", "999"})

    def test_a_reload_in_the_middle_of_a_tool_keeps_it_and_its_end_ends_it(self) -> None:
        since = self.now()
        self.starts("terminal")
        self.ctx = self.reload()
        self.ctx.clock.advance(4)
        self.starts("read_file", "after")
        self.assertEqual(self.live()["running"], {"kind": "run", "since": since})
        self.ends("terminal")
        self.assertEqual(self.live()["running"], {"kind": "read", "since": since + 4})
        self.ends("read_file", "after")
        self.assertEqual(set(self.live()), {"done"})

    def test_each_home_gets_only_its_own_runs(self) -> None:
        other = HookTestCase()
        other.setUp()
        self.addCleanup(other.tearDown)
        sid = other.start_swarm()
        other.spawn("sa-0-two", "child", goal=f"[swarm:{sid} member:impl-1] Work")
        self.starts("terminal")
        self.spawn("sa-1-rev", "rev", goal=f"[swarm:{self.sid} member:rev-1] Work")
        self.starts("patch", session_id="rev", task_id="sa-1-rev")
        payload = post_tool_call_payload(
            session_id="child", tool_name="patch", args={}, result="", task_id="sa-0-two"
        )
        other.ctx.fire("post_tool_call", **payload)
        finish()
        theirs = json.loads((other.db_path.parent / "last-actions" / self.file.name).read_text())["runs"]
        ours = json.loads(self.file.read_text())["runs"]
        self.assertEqual([run["swarm"] for run in theirs.values()], [sid])
        self.assertEqual([run["swarm"] for run in ours.values()], [self.sid, self.sid])

    def test_what_is_kept_has_a_limit(self) -> None:
        for run in range(100, 100 + live_actions.MAX_RUNS + 20):
            live_actions.note(self.db_path, run, self.sid, self.now(), done="read")
        for call in range(100):
            self.starts("terminal", f"c{call}")
        finish()
        runs = json.loads(self.file.read_text())["runs"]
        self.assertEqual(len(runs), live_actions.MAX_RUNS)
        self.assertNotIn("100", runs)
        self.assertLessEqual(self.file.stat().st_size, live_file.MAX_BYTES)

    def test_register_starts_no_thread_and_writes_nothing(self) -> None:
        self.reload()
        self.assertEqual(workers(), [])
        self.assertFalse(self.folder.exists())


class TestTheProcess(LiveCase):
    """A file can outlive its process, so what it says to run is only true while that one lives."""

    def setUp(self) -> None:
        super().setUp()
        self.ends("patch")
        self.ctx.clock.advance(1)
        self.starts("terminal")
        self.assertEqual(set(self.live()), {"done", "running"})

    def process(self, **changes: Any) -> None:
        kept = json.loads(self.file.read_text())
        kept["process"].update(changes)
        self.file.write_text(json.dumps(kept))

    def test_a_process_that_is_gone_runs_nothing(self) -> None:
        with mock.patch("os.kill", side_effect=ProcessLookupError):
            self.assertEqual(set(self.live()), {"done"})

    def test_one_that_cannot_be_judged_runs_nothing(self) -> None:
        self.process(machine=platform.node() + "-other")
        self.assertEqual(set(self.live()), {"done"})

    def test_after_a_restart_of_the_machine_nothing_runs(self) -> None:
        self.process(uptime=int(time.monotonic()) + 1000)
        self.assertEqual(set(self.live()), {"done"})

    def test_a_gateway_that_started_again_with_the_same_number_runs_nothing_of_before(self) -> None:
        lock = self.root / "gateway.lock"
        lock.write_text(json.dumps({"pid": os.getpid()}))
        self.process(is_gateway=True)
        os.utime(lock, (self.now() - 100, self.now() - 100))
        self.assertEqual(set(self.live()), {"done", "running"})
        os.utime(lock, (self.now() + 1, self.now() + 1))
        self.ctx.clock.advance(2)
        self.assertNotIn("running", self.live() or {})
