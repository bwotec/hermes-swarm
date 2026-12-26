"""What the Lead does, from the hooks of its chat to the answer that the pane reads."""

from __future__ import annotations

import json
import os
import sqlite3
import subprocess
import sys
import threading
import time
from collections.abc import Iterator
from contextlib import closing, contextmanager
from pathlib import Path
from typing import Any
from unittest import mock

from swarm_board import register
from swarm_board.api.handlers import ApiContext, dispatch
from tests.hermes.fake_ctx import (
    INVENTED_QUESTION,
    FakePluginContext,
    human_input_payload,
    on_session_end_payload,
    post_tool_call_payload,
    pre_api_request_payload,
    pre_llm_call_payload,
)
from tests.hermes.test_hooks import LEAD, HookTestCase

REPO = Path(__file__).resolve().parents[2]
OTHER = "another-chat"


class LeadActivityCase(HookTestCase):
    """A clock at T and the turns of one or more chats."""

    def setUp(self) -> None:
        super().setUp()
        self.t0 = int(self.ctx.clock())

    def begin(self, session: str = LEAD, turn: str = "turn-1", **facts: Any) -> None:
        self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=session, turn_id=turn, **facts))

    def end(self, session: str = LEAD, turn: str = "turn-1", **facts: Any) -> None:
        payload = on_session_end_payload(session_id=session, failed=False, platform="desktop", task_id="t")
        self.ctx.fire("on_session_end", **{**payload, "turn_id": turn, **facts})

    def ask(self, form: str = "f1", session: str = LEAD, kind: str = "clarify") -> None:
        self.ctx.fire(
            "on_human_input_request", **human_input_payload(session_id=session, request_id=form, kind=kind)
        )

    def answer(
        self, form: str = "f1", session: str = LEAD, kind: str = "clarify", outcome: str = "submitted"
    ) -> None:
        payload = human_input_payload(session_id=session, request_id=form, kind=kind, outcome=outcome)
        self.ctx.fire("on_human_input_resolved", **payload)

    def request(self) -> None:
        self.ctx.fire("pre_api_request", **pre_api_request_payload(session_id=LEAD, platform="cli"))

    def after(self, seconds: int) -> None:
        self.ctx.clock.advance(seconds)

    def get(self, path: str, **query: str) -> dict[str, Any]:
        api = ApiContext(db_path=self.db_path, config_reader=dict, clock=self.ctx.clock)
        response = dispatch(api, "GET", path, query)
        self.assertEqual(response.status, 200, response.body)
        return response.body

    def shown(self, swarm_id: str) -> tuple[str, int | None] | None:
        """State and seconds after T, the same in the list and in the open Swarm. None without one."""
        summary = next(s for s in self.get("/swarms")["swarms"] if s["id"] == swarm_id)
        found = [body.get("lead_activity") for body in (summary, self.get(f"/swarms/{swarm_id}"))]
        self.assertEqual(found[0], found[1])
        if found[0] is None:
            return None
        self.assertEqual(set(found[0]), {"state", "since"})
        since = found[0]["since"]
        return found[0]["state"], None if since is None else since - self.t0

    @contextmanager
    def writes(self) -> Iterator[list[str]]:
        """The statements that change rows, from the changes of the file: one number for each commit."""
        seen: list[str] = []
        with closing(sqlite3.connect(self.db_path)) as conn:
            before = conn.execute("PRAGMA data_version").fetchone()[0]
            yield seen
            seen.extend(["changed"] * (conn.execute("PRAGMA data_version").fetchone()[0] != before))

    def hermes_starts(self, seconds: int, pid: int = 1) -> None:
        """A gateway takes this profile so many seconds after T."""
        lock = self.root / "gateway.lock"
        lock.write_text(json.dumps({"pid": pid}))
        os.utime(lock, (self.t0 + seconds, self.t0 + seconds))


class TestTheTurn(LeadActivityCase):
    def test_working_begins_and_ends_with_the_turn(self) -> None:
        sid = self.start_swarm()
        self.assertIsNone(self.shown(sid))
        self.after(10)
        self.begin()
        self.assertEqual(self.shown(sid), ("working", 10))
        self.after(50)
        self.assertEqual(self.shown(sid), ("working", 10))
        self.end()
        self.after(600)
        self.assertEqual(self.shown(sid), ("idle", 60))

    def test_a_swarm_that_starts_in_the_middle_of_a_turn_begins_as_working(self) -> None:
        self.begin()
        self.after(30)
        sid = self.start_swarm()
        self.ctx.fire(
            "post_tool_call",
            **post_tool_call_payload(
                session_id=LEAD, tool_name="swarm_admin", args={"action": "start"}, result="{}"
            ),
        )
        self.assertEqual(self.shown(sid), ("working", 0))
        self.after(5)
        self.end()
        self.assertEqual(self.shown(sid), ("idle", 35))

    def test_the_end_of_an_earlier_turn_does_not_end_this_one(self) -> None:
        sid = self.start_swarm()
        self.begin(turn="turn-1")
        self.begin(turn="turn-2")
        self.end(turn="turn-1")
        self.assertEqual(self.shown(sid), ("working", 0))

    def test_a_question_in_plain_chat_is_idle(self) -> None:
        sid = self.start_swarm()
        self.begin()
        self.after(9)
        self.end()
        self.assertEqual(self.shown(sid), ("idle", 9))

    def test_a_turn_that_was_stopped_is_idle_from_then_on(self) -> None:
        sid = self.start_swarm()
        self.begin()
        self.ask()
        self.after(7)
        self.answer(outcome="cancelled")
        self.end(interrupted=True, completed=False)
        self.assertEqual(self.shown(sid), ("idle", 7))


class TestAForm(LeadActivityCase):
    def setUp(self) -> None:
        super().setUp()
        self.sid = self.start_swarm()
        self.begin()
        self.after(20)

    def test_waiting_begins_with_a_form_and_ends_with_the_answer(self) -> None:
        for kind in ("clarify", "approval", "sudo"):
            with self.subTest(kind=kind):
                self.ask(kind, kind=kind)
                self.assertEqual(self.shown(self.sid)[0], "waiting")  # type: ignore[index]
                self.answer(kind, kind=kind)
                self.assertEqual(self.shown(self.sid), ("working", 0))

    def test_the_time_is_the_one_of_the_form(self) -> None:
        self.ask()
        self.after(300)
        self.assertEqual(self.shown(self.sid), ("waiting", 20))

    def test_a_form_that_expires_leaves_no_trace(self) -> None:
        self.ask()
        self.after(90)
        self.answer(outcome="timed_out")
        self.assertEqual(self.shown(self.sid), ("working", 0))

    def test_two_forms_at_once_wait_until_the_last_answer(self) -> None:
        self.ask("f1", kind="approval")
        self.after(5)
        self.ask("f2", kind="approval")
        self.answer("f1", kind="approval")
        self.assertEqual(self.shown(self.sid), ("waiting", 20))
        self.answer("f2", kind="approval")
        self.assertEqual(self.shown(self.sid), ("working", 0))

    def test_a_form_that_ends_after_its_turn_changes_nothing(self) -> None:
        self.ask()
        self.end(interrupted=True)
        self.after(4)
        self.answer(outcome="cancelled")
        self.assertEqual(self.shown(self.sid), ("idle", 20))
        self.begin(turn="turn-2")
        self.ask("f2")
        self.answer("f1")
        self.assertEqual(self.shown(self.sid), ("waiting", 24))

    def test_no_word_of_the_form_or_the_chat_is_stored(self) -> None:
        self.ask("form-one")
        self.ask("form-two", kind="approval")
        text = "\n".join(self.dump())
        words = (INVENTED_QUESTION, "colour", "Green", "next step?", "clarify", "approval")
        for word in (*words, "form-one", "form-two"):
            self.assertNotIn(word, text)


class TestOnlyTheLead(LeadActivityCase):
    def test_a_branch_another_chat_and_a_member_change_nothing(self) -> None:
        sid = self.start_swarm()
        self.begin()
        self.end()
        self.spawn("sa-0-impl", "child-impl", goal=f"[swarm:{sid} member:impl-1] Work.")
        before = self.shown(sid)
        self.after(30)
        for session, facts in (
            ("branch-of-the-lead", {}),
            (OTHER, {}),
            ("child-impl", {"platform": "subagent", "parent_session_id": LEAD, "task_id": "sa-0-impl"}),
        ):
            with self.subTest(session=session), self.writes() as changed:
                self.begin(session, **facts)
                self.ask("x", session, kind="approval")
                self.assertEqual(self.shown(sid), before)
                self.answer("x", session, kind="approval")
                self.end(session, platform=facts.get("platform", "desktop"))
                self.assertEqual(self.shown(sid), before)
            if not facts:  # the first turn of a Member stores its model
                self.assertEqual(changed, [])

    def test_two_leads_do_not_touch_each_other(self) -> None:
        one, two = self.start_swarm(), self.start_swarm(lead=OTHER, conv="conv-2")
        self.begin()
        self.begin(OTHER)
        self.ask(session=OTHER)
        self.end()
        self.assertEqual((self.shown(one), self.shown(two)), (("idle", 0), ("waiting", 0)))

    def test_a_closed_swarm_says_nothing_and_takes_no_write(self) -> None:
        sid = self.start_swarm()
        self.begin()
        self.core().close_swarm(sid)
        self.assertIsNone(self.shown(sid))
        with self.writes() as changed:
            self.end()
            self.begin(turn="turn-2")
            self.end(turn="turn-2")
        self.assertEqual(changed, [])


class TestTheCost(LeadActivityCase):
    def test_a_turn_costs_two_writes_and_moves_neither_the_revision_nor_the_order(self) -> None:
        sid = self.start_swarm()
        before = self.core().get_swarm(sid)
        assert before is not None
        commits = []
        for step in (
            self.begin,
            lambda: self.ctx.fire(
                "pre_api_request", **pre_api_request_payload(session_id=LEAD, platform="cli")
            ),
            lambda: self.ctx.fire(
                "post_tool_call",
                **post_tool_call_payload(session_id=LEAD, tool_name="swarm_admin", args={}, result="{}"),
            ),
            self.end,
        ):
            self.after(1)
            with self.writes() as changed:
                step()
            commits.append(len(changed))
        self.assertEqual(commits, [1, 0, 0, 1])
        after = self.core().get_swarm(sid)
        assert after is not None
        self.assertEqual((after.rev, after.updated_at), (before.rev, before.updated_at))

    def test_the_history_and_the_export_do_not_have_it(self) -> None:
        sid = self.start_swarm()
        self.begin()
        for path in ("/activity", f"/swarms/{sid}/raw"):
            self.assertNotIn("lead_activity", json.dumps(self.get(path)))

    def test_a_poll_of_an_unchanged_swarm_brings_it(self) -> None:
        sid = self.start_swarm()
        known = self.get(f"/swarms/{sid}")
        listed = self.get("/swarms")
        self.begin()
        polled = self.get(f"/swarms/{sid}", rev=str(known["rev"]), since=str(known["head_seq"]))
        self.assertTrue(polled["unchanged"])
        self.assertEqual(polled["lead_activity"], {"state": "working", "since": self.t0})
        self.assertFalse(self.get("/swarms", rev=listed["rev"])["unchanged"])


class TestABusyStore(LeadActivityCase):
    @contextmanager
    def locked(self) -> Iterator[None]:
        with closing(sqlite3.connect(self.db_path, isolation_level=None)) as conn:
            conn.execute("BEGIN IMMEDIATE")
            yield
            conn.execute("ROLLBACK")

    def test_a_start_that_met_a_lock_is_written_at_the_next_request(self) -> None:
        sid = self.start_swarm()
        with self.locked():
            started = time.monotonic()
            self.begin()
            self.assertLess(time.monotonic() - started, 0.5)
        self.assertIsNone(self.shown(sid))
        self.request()
        self.assertEqual(self.shown(sid), ("working", 0))

    def test_a_turn_whose_start_was_never_written_still_ends(self) -> None:
        sid = self.start_swarm()
        self.begin()
        self.end()
        self.after(50)
        with self.locked():
            self.begin(turn="turn-2")
        self.after(5)
        self.end(turn="turn-2")
        self.assertEqual(self.shown(sid), ("idle", 55))

    def test_the_end_waits_for_a_short_lock(self) -> None:
        sid = self.start_swarm()
        self.begin()
        self.after(3)
        held = threading.Event()

        def hold() -> None:
            with self.locked():
                held.set()
                time.sleep(0.3)

        other = threading.Thread(target=hold)
        other.start()
        self.assertTrue(held.wait(5))
        self.end()
        other.join()
        self.assertEqual(self.shown(sid), ("idle", 3))

    def test_an_end_that_met_a_long_lock_is_written_at_the_next_request_of_anybody(self) -> None:
        sid = self.start_swarm()
        self.begin()
        self.after(3)
        with self.locked():
            self.end()
            started = time.monotonic()
            self.request()
            self.assertLess(time.monotonic() - started, 0.5, "another turn does not wait for it")
        self.assertEqual(self.shown(sid), ("working", 0))
        self.after(60)
        self.ctx.fire("pre_api_request", **pre_api_request_payload(session_id="child-impl"))
        self.assertEqual(self.shown(sid), ("idle", 3))

    def test_an_old_end_that_is_written_late_leaves_a_newer_turn_alone(self) -> None:
        sid = self.start_swarm()
        self.begin()
        with self.locked():
            self.end()
        first, self.ctx = self.ctx, FakePluginContext(db_path=self.db_path, clock=self.ctx.clock)
        register(self.ctx)
        self.after(5)
        self.begin(turn="turn-2")
        first.fire("pre_api_request", **pre_api_request_payload(session_id="child-impl"))
        self.assertEqual(self.shown(sid), ("working", 5))
        self.after(5)
        self.end(turn="turn-2")
        self.assertEqual(self.shown(sid), ("idle", 10))


class TestAfterACrash(LeadActivityCase):
    def die_at_work(self, *, form: bool = False) -> str:
        """Another process begins the turn of the Lead, or opens a form in it, and is gone."""
        sid = self.start_swarm()
        code = (
            "import sys; sys.path.insert(0, sys.argv[1])\n"
            "from pathlib import Path\n"
            "from tests.hermes import test_lead_activity as t\n"
            "ctx = t.FakePluginContext(db_path=Path(sys.argv[2])); t.register(ctx)\n"
            "ctx.fire('pre_llm_call', **t.pre_llm_call_payload(session_id=t.LEAD))\n"
            "form = t.human_input_payload(session_id=t.LEAD, request_id='f1')\n"
            "if sys.argv[3]: ctx.fire('on_human_input_request', **form)\n"
        )
        words = [sys.executable, "-I", "-B", "-c", code, str(REPO), str(self.db_path), "yes" if form else ""]
        subprocess.run(words, check=True, timeout=60)
        return sid

    def test_no_lead_stays_at_work_when_its_process_is_gone(self) -> None:
        for form in (False, True):
            with self.subTest(form=form):
                sid = self.die_at_work(form=form)
                self.after(100)
                self.assertEqual(self.shown(sid), ("idle", None))
                self.core().close_swarm(sid)

    def test_it_is_idle_since_hermes_started_again(self) -> None:
        sid = self.die_at_work()
        self.after(100)
        self.hermes_starts(40)
        self.assertEqual(self.shown(sid), ("idle", 40))

    def test_a_lead_on_the_command_line_works_on_when_the_gateway_starts_again(self) -> None:
        sid = self.start_swarm()
        self.begin()
        self.after(100)
        self.hermes_starts(40)
        self.assertEqual(self.shown(sid), ("working", 0))

    def test_a_turn_of_the_gateway_ends_with_its_next_start_whatever_has_its_number(self) -> None:
        sid = self.start_swarm()
        self.hermes_starts(-50, pid=os.getpid())
        self.begin()
        self.assertEqual(self.shown(sid), ("working", 0))
        self.after(100)
        self.hermes_starts(40, pid=os.getpid())
        self.assertEqual(self.shown(sid), ("idle", 40))

    def test_in_the_plugin_host_the_process_that_started_it_runs_the_turn(self) -> None:
        with mock.patch.dict(os.environ, {"HERMES_PLUGIN_HOST_PROCESS": "1"}):
            sid = self.die_at_work()
        self.hermes_starts(40)
        self.after(100)
        self.assertEqual(self.shown(sid), ("working", 0), "the host is gone, this process is not")

    def test_after_a_restart_of_the_machine_the_number_means_nothing(self) -> None:
        sid = self.start_swarm()
        self.begin()
        with mock.patch("swarm_board.core.lead_activity.time.monotonic", return_value=1.0):
            self.assertEqual(self.shown(sid), ("idle", None))

    def test_a_process_that_cannot_be_judged_works_until_hermes_starts_again(self) -> None:
        sid = self.start_swarm()
        module = "swarm_board.core.lead_activity"
        for where, value in (
            (f"{module}.platform.node", lambda: "a-container"),
            (f"{module}._CAN_ASK", False),
        ):
            with self.subTest(where=where):
                self.begin()
                (self.root / "gateway.lock").unlink(missing_ok=True)
                with mock.patch(where, value):
                    self.assertEqual(self.shown(sid), ("working", 0))
                    self.hermes_starts(40)
                    self.assertEqual(self.shown(sid), ("idle", 40))

    def test_a_plugin_that_was_loaded_again_in_a_turn_still_sees_its_end(self) -> None:
        sid = self.start_swarm()
        self.begin()
        self.ask()
        self.ctx = FakePluginContext(db_path=self.db_path, clock=self.ctx.clock)
        register(self.ctx)
        self.after(12)
        self.answer()
        self.assertEqual(self.shown(sid)[0], "working")  # type: ignore[index]
        self.end()
        self.assertEqual(self.shown(sid), ("idle", 12))
        self.ask("late")
        self.assertEqual(self.shown(sid), ("idle", 12))


class TestNeedsYou(LeadActivityCase):
    def needs_you(self, sid: str) -> tuple[bool, bool, bool]:
        summary = next(s for s in self.get("/swarms")["swarms"] if s["id"] == sid)
        stall = self.get(f"/swarms/{sid}")["stall"]
        self.assertEqual(summary["stalled"], stall["stalled"])
        return summary["stalled"], summary["needs_you"], stall["needs_you"]

    def test_a_stall_is_silent_while_the_lead_works_or_waits(self) -> None:
        sid = self.start_swarm()
        self.begin()
        self.end()
        self.after(700)
        self.assertEqual(self.needs_you(sid), (True, True, True))
        self.ctx.fire("on_human_input_request", **human_input_payload(session_id=OTHER, request_id="x"))
        self.assertEqual(self.needs_you(sid), (True, True, True))
        # The Lead's own summary would also silence it, so this turn begins in a chat that reads none.
        self.begin_quietly()
        self.assertEqual(self.needs_you(sid), (True, False, False))
        self.ask()
        self.assertEqual(self.needs_you(sid), (True, False, False))
        self.answer()
        self.end(turn="turn-9")
        self.assertEqual(self.needs_you(sid), (True, True, True))

    def begin_quietly(self) -> None:
        self.ctx.fire(
            "post_tool_call",
            **{
                **post_tool_call_payload(session_id=LEAD, tool_name="swarm_admin", args={}, result="{}"),
                "turn_id": "turn-9",
            },
        )


class TestTheHooksThemselves(LeadActivityCase):
    def test_a_form_hook_never_raises(self) -> None:
        self.start_swarm()
        broken: tuple[dict[str, Any], ...] = (
            {},
            {"session_id": LEAD},
            {"session_id": 7, "request_id": ["x"]},
            {"session_id": LEAD, "request_id": None, "outcome": {}},
        )
        for payload in broken:
            for hook in ("on_human_input_request", "on_human_input_resolved"):
                self.assertEqual(self.ctx.fire(hook, **payload), [None], (hook, payload))

    def test_a_chat_without_a_store_creates_none(self) -> None:
        self.begin()
        self.ask()
        self.answer()
        self.end()
        self.assertEqual(list(self.root.iterdir()), [])
