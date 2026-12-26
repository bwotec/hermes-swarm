"""A Member's own end marks its Run at once; the host's stop, which waits for the dispatch, confirms it."""

from __future__ import annotations

import json
import sqlite3
from contextlib import closing, nullcontext
from typing import Any
from unittest import mock

from swarm_board.api.handlers import ApiContext, dispatch
from swarm_board.core import BusyTimeoutError, MemberDispatch, SwarmBoard
from swarm_board.core.models import MessageDraft
from swarm_board.hermes.config import SwarmSettings
from swarm_board.hermes.status import finished_members
from tests.hermes.fake_ctx import (
    FakeCompletion,
    api_request_error_payload,
    on_session_end_payload,
    post_tool_call_payload,
    pre_api_request_payload,
    pre_llm_call_payload,
    subagent_start_payload,
    subagent_stop_payload,
)
from tests.hermes.test_advice import AdviceCase
from tests.hermes.test_hooks import LEAD, LEAD_CONV, HookTestCase
from tests.hermes.test_restart_recovery_677 import write_lock
from tests.hermes.test_stop_after_crash_716 import HermesProcess, StopCase

Row = tuple[str | None, int | None]


def turn_payload(session: str, task: str) -> dict[str, Any]:
    return pre_llm_call_payload(session_id=session, platform="subagent", parent_session_id=LEAD, task_id=task)


class EndCase(HookTestCase):
    """impl-1 and rev-1 start together at second 0."""

    def setUp(self) -> None:
        super().setUp()
        self.sid = self.start_swarm()
        self.zero = int(self.ctx.clock())
        self.start(0)
        self.spawn("rev", "review", goal=f"[swarm:{self.sid} member:rev-1] Review.")

    def at(self, second: float) -> None:
        self.ctx.clock.now = self.zero + second

    def start(self, second: float) -> None:
        self.at(second)
        self.spawn("impl", "build", goal=f"[swarm:{self.sid} member:impl-1] Build.")

    def end(self, second: float, outcome: str = "completed", **more: Any) -> None:
        self.at(second)
        payload = on_session_end_payload(
            session_id="build", task_id="impl", failed=outcome == "failed", **more
        )
        interrupted = outcome == "interrupted"
        payload |= {"interrupted": interrupted, "completed": outcome == "completed"}
        self.ctx.fire("on_session_end", **payload)

    def turn(self, second: float) -> None:
        self.at(second)
        self.ctx.fire("pre_llm_call", **turn_payload("build", "impl"))

    def stop(self, second: float, seconds: float, status: str = "completed", session: str = "build") -> None:
        self.at(second)
        payload = subagent_stop_payload(parent_session_id=LEAD, child_session_id=session, child_status=status)
        self.ctx.fire("subagent_stop", **{**payload, "duration_ms": int(seconds * 1000)})

    def check(self, state: str, *rows: Row) -> None:
        member = self.core().get_member(self.sid, "impl-1")
        assert member is not None
        runs = self.core().list_member_runs(self.sid, member="impl-1")
        ends = [(r.end_status, None if r.ended_at is None else r.ended_at - self.zero) for r in runs]
        self.assertEqual((member.run_state, ends), (state, list(rows)))

    def again(self) -> None:
        self.tearDown()
        self.setUp()

    def reject(self) -> None:
        core = self.core()
        core.post_message(self.sid, MessageDraft(author="coordinator", text="REJECT @impl-1 tests"))

    def waiting(self) -> list[int]:
        return [r.id for r in self.core().list_member_runs(self.sid, member="impl-1") if r.awaits_stop]

    def refused_start(self, how: str, second: float) -> None:
        """The host starts the Member again, and the Board makes no Run of it."""
        if how == "kill":
            self.core().kill_member(self.sid, "impl-1")
        elif how == "close":
            self.core().close_swarm(self.sid)
        busy = BusyTimeoutError("busy") if how == "busy" else None
        with mock.patch.object(SwarmBoard, "bind_member_run", side_effect=busy) if busy else nullcontext():
            self.start(second)

    def ends_in_history(self) -> list[tuple[int, dict[str, Any]]]:
        events = self.core().list_audit_events(swarm_id=self.sid, limit=200)
        ends = [
            (e.at - self.zero, dict(e.detail))
            for e in events
            if e.action == "run_stop" and e.actor == "impl-1"
        ]
        return ends[::-1]  # oldest first


class TestOwnEnd(EndCase):
    def test_a_member_that_ended_looks_ended_while_its_sibling_works(self) -> None:
        self.end(20)
        self.check("stopped", ("completed", 20))
        sibling = self.core().get_member(self.sid, "rev-1")
        assert sibling is not None
        self.assertEqual(sibling.run_state, "running")
        ended = {"run_id": 1, "end_status": "completed", "ended_with_unread": False}
        self.assertEqual(self.ends_in_history(), [(20, ended)])

    def test_the_stop_of_the_host_confirms_the_run_and_writes_no_second_end(self) -> None:
        self.end(20)
        once = self.ends_in_history()
        self.stop(400, 20)
        self.check("stopped", ("completed", 20))
        self.assertEqual(self.ends_in_history(), once)

    def test_the_outcome_of_the_host_wins(self) -> None:
        run = {"run_id": 1, "ended_with_unread": False}
        cases: tuple[tuple[str, str, str, dict[str, Any]], ...] = (
            ("completed", "failed", "failed", {}),
            ("interrupted", "timeout", "stale", {"failure": "timeout"}),
            ("failed", "completed", "completed", {}),
        )
        for i, (own, host, stored, more) in enumerate(cases):
            with self.subTest(own=own, host=host):
                if i:
                    self.tearDown()
                    self.setUp()
                if own == "failed":
                    self.ctx.fire(
                        "api_request_error",
                        **api_request_error_payload(session_id="build", task_id="impl", reason="auth"),
                    )
                self.end(20, own)
                self.stop(400, 20, host)
                self.check("stopped", (stored, 20))
                self.assertEqual(self.ends_in_history(), [(20, {**run, "end_status": stored, **more})])

    def test_another_turn_of_the_same_run_takes_the_mark_back(self) -> None:
        self.end(20)
        self.turn(21)
        self.check("running", (None, None))
        self.assertEqual(self.ends_in_history(), [])
        self.end(25)
        self.check("stopped", ("completed", 25))
        self.stop(400, 25)
        self.check("stopped", ("completed", 25))
        self.assertEqual([at for at, _ in self.ends_in_history()], [25])

    def test_the_times_of_the_plan_keep_no_end_that_was_taken_back(self) -> None:
        """A Member that ends with an unread REJECT opens its task again. Here its next turn reads it."""

        def rows() -> list[tuple[str, int]]:
            with closing(sqlite3.connect(self.db_path)) as conn:
                found = conn.execute("SELECT kind, at FROM thread_events WHERE task_key != '' ORDER BY id")
                return [(kind, at - self.zero) for kind, at in found]

        plan = {"threads": [{"title": "Parser", "tasks": [{"title": "Build", "owner": "impl-1"}]}]}
        self.core().update_plan(self.sid, plan)
        self.at(10)
        self.post("[done] The parser is ready.", "impl", "build")
        self.at(15)
        self.reject()
        done = [("start", 0), ("end", 10)]
        self.assertEqual(rows(), done)
        self.end(20)
        self.assertEqual(rows(), [*done, ("reopen", 20)])
        self.turn(21)
        self.assertEqual(rows(), done)
        self.end(25)
        self.stop(400, 25)
        self.assertEqual(rows(), [*done, ("reopen", 25)])

    def test_a_task_of_several_owners_follows_the_end_the_taken_back_end_and_the_stop(self) -> None:
        def rows() -> list[tuple[str, int]]:
            with closing(sqlite3.connect(self.db_path)) as conn:
                found = conn.execute("SELECT kind, at FROM thread_events WHERE task_key != '' ORDER BY id")
                return [(kind, at - self.zero) for kind, at in found]

        task = {"title": "Build", "owner": ["impl-1", "rev-1"]}
        self.core().update_plan(self.sid, {"threads": [{"title": "Parser", "tasks": [task]}]})
        self.at(10)
        self.post("[done] The parser is ready.", "impl", "build")
        self.assertEqual(rows(), [("start", 0)])
        self.at(15)
        self.reject()
        self.post("[done] Looked.", "rev", "review")
        done = [("start", 0), ("end", 15)]
        self.assertEqual(rows(), done)
        self.end(20)
        self.assertEqual(rows(), [*done, ("reopen", 20)])
        self.turn(21)
        self.assertEqual(rows(), done)
        self.end(25)
        self.stop(400, 25)
        self.assertEqual(rows(), [*done, ("reopen", 25)])

    def test_a_busy_store_takes_the_mark_back_with_the_next_request(self) -> None:
        self.end(20)
        with mock.patch.object(SwarmBoard, "reopen_member_run", side_effect=BusyTimeoutError("busy")):
            self.turn(21)
        self.check("stopped", ("completed", 20))
        self.ctx.fire("pre_api_request", **pre_api_request_payload(session_id="build", task_id="impl"))
        self.check("running", (None, None))

    def test_a_second_event_of_the_same_end_can_still_be_taken_back(self) -> None:
        self.end(20)
        self.end(20)
        self.turn(21)
        self.check("running", (None, None))

    def test_a_request_of_another_task_takes_nothing_back(self) -> None:
        self.end(20)
        self.ctx.fire("pre_api_request", **pre_api_request_payload(session_id="build", task_id="other"))
        self.check("stopped", ("completed", 20))

    def test_a_turn_after_the_stop_opens_nothing(self) -> None:
        self.end(20)
        self.stop(30, 20)
        self.turn(31)
        self.check("stopped", ("completed", 20))

    def test_an_end_after_the_stop_changes_nothing(self) -> None:
        """At a time limit the host gives up first, and the thread of the child returns later."""
        self.stop(35, 35, "timeout")
        before = self.dump()
        self.end(38, "interrupted")
        self.assertEqual(self.dump(), before)

    def test_a_person_who_stops_the_member(self) -> None:
        self.end(20, "interrupted")
        self.check("stopped", ("interrupted", 20))

    def test_the_end_of_any_other_session_writes_nothing(self) -> None:
        """The end of a turn of the Lead writes what the Lead does, and nothing else."""
        self.spawn("deep", "nested", parent="build", parent_task="impl")
        before = self.dump()
        self.ctx.fire(
            "on_session_end", **on_session_end_payload(session_id="nested", task_id="deep", failed=False)
        )
        self.assertEqual(self.dump(), before)
        payload = on_session_end_payload(session_id=LEAD, task_id="lead-turn-uuid", failed=False)
        self.ctx.fire("on_session_end", **{**payload, "platform": "cli"})
        written = [line for line in self.dump() if line not in before and "sqlite_sequence" not in line]
        self.assertEqual(len(written), 1, written)
        self.assertIn("'lead_activity'", written[0])

    def test_a_retired_member_stays_retired(self) -> None:
        self.core().kill_member(self.sid, "impl-1")
        self.end(20)
        self.check("killed", ("completed", 20))
        self.turn(21)
        self.check("killed", (None, None))
        self.end(25)
        self.stop(400, 25)
        self.check("killed", ("completed", 25))

    def test_a_closed_swarm_gets_the_end_too(self) -> None:
        self.core().close_swarm(self.sid)
        self.end(20)
        self.stop(400, 20)
        self.check("stopped", ("completed", 20))

    def test_a_run_from_before_this_version(self) -> None:
        """It has no name of its process, and its end came with the stop."""
        with closing(sqlite3.connect(self.db_path)) as conn, conn:
            column = "detail_redacted_json"
            conn.execute(f"UPDATE audit_events SET {column} = json_remove({column}, '$.process')")
        self.end(20)
        self.stop(400, 20)
        self.check("stopped", ("completed", 20))

    def test_a_broken_store_never_reaches_the_host(self) -> None:
        with mock.patch.object(SwarmBoard, "end_member_run", side_effect=sqlite3.DatabaseError("broken")):
            self.end(20)
        self.stop(30, 20)
        self.check("stopped", ("completed", 30))


class TestTheLeadIsNoMember(EndCase):
    """Both listen to the same two events. Each event is of one of them."""

    def lead_turn(self, hook: str, second: float) -> None:
        self.at(second)
        ids: dict[str, Any] = {"session_id": LEAD, "task_id": "lead-turn", "platform": "desktop"}
        if hook == "on_session_end":
            payload = {**on_session_end_payload(**ids, failed=False), "turn_id": "turn-1"}
        else:
            payload = pre_llm_call_payload(**ids, turn_id="turn-1")
        self.ctx.fire(hook, **payload)

    def lead(self) -> tuple[str, int]:
        context = ApiContext(db_path=self.db_path, clock=self.ctx.clock)
        found = dispatch(context, "GET", f"/swarms/{self.sid}", {}).body["lead_activity"]
        return found["state"], found["since"] - self.zero

    def test_the_end_and_the_next_turn_of_a_member_are_not_those_of_the_lead(self) -> None:
        self.lead_turn("pre_llm_call", 5)
        for second in (20, 30):
            self.end(second)
            self.check("stopped", ("completed", second))
            self.assertEqual(self.lead(), ("working", 5))
            self.turn(second + 1)
            self.check("running", (None, None))
            self.assertEqual(self.lead(), ("working", 5))
        self.end(40)
        self.stop(400, 40)
        self.assertEqual(self.lead(), ("working", 5))

    def test_the_end_and_the_next_turn_of_the_lead_move_no_run(self) -> None:
        self.end(20)
        self.lead_turn("pre_llm_call", 25)
        self.check("stopped", ("completed", 20))
        self.lead_turn("on_session_end", 30)
        self.assertEqual(self.lead(), ("idle", 30))
        rev = self.core().get_member(self.sid, "rev-1")
        assert rev is not None
        self.assertEqual(rev.run_state, "running")
        self.check("stopped", ("completed", 20))
        self.assertEqual(self.waiting(), [1])


class TestAdvice(AdviceCase):
    """A worker that waits for the advisor is at work. The advisor is no Member."""

    def end(self, session: str = "child-1", task: str = "sa-1") -> None:
        self.ctx.fire(
            "on_session_end", **on_session_end_payload(session_id=session, task_id=task, failed=False)
        )

    def turn(self) -> None:
        self.ctx.fire("pre_llm_call", **turn_payload("child-1", "sa-1"))

    def is_open(self) -> bool:
        return self.core().list_member_runs(self.sid, member="dev-1")[-1].ended_at is None

    def test_the_end_of_the_advisor_is_not_the_end_of_the_run(self) -> None:
        self.ready()
        seen = []

        def reply() -> FakeCompletion:
            for session, task in (
                ("advisor-1", "swarm_advisor_1"),
                ("advisor-1", "sa-1"),
                ("child-1", "other"),
            ):
                self.end(session, task)
                seen.append(self.is_open())
            return FakeCompletion("Read the test.")

        self.ctx.llm.reply = reply
        self.assertTrue(self.ask()["ok"])
        self.assertEqual(seen, [True] * 3)
        self.assertTrue(self.is_open())

    def test_a_taken_back_end_keeps_the_history_and_the_count_of_the_run(self) -> None:
        self.ready()
        self.assertEqual(self.ask()["calls_left"], 2)
        self.end()
        self.assertEqual(self.ask()["error"], "no_history")  # nobody asks after its own end
        self.turn()
        self.request()
        self.assertEqual(self.ask()["calls_left"], 1)

    def test_a_late_stop_leaves_the_history_of_the_next_run(self) -> None:
        self.ready()
        self.ctx.clock.advance(20)
        self.end()
        self.ctx.clock.advance(10)
        self.run_member()
        self.request()
        self.ctx.clock.advance(60)
        payload = subagent_stop_payload(parent_session_id=LEAD, child_session_id="child-1")
        self.ctx.fire("subagent_stop", **{**payload, "duration_ms": 20_000})
        self.assertTrue(self.is_open())
        self.assertEqual(self.ask()["calls_left"], 2)

    def test_a_call_after_a_taken_back_end_is_still_told(self) -> None:
        """The Lead can use its tool in the moment between the end and the next turn."""
        self.start()
        self.send(self.work())
        self.end()
        self.after_tool("swarm_admin", session=LEAD, task="lead-turn", result="{}")
        self.turn()
        seq = self.call()
        self.assertIn(f"#{seq}", json.dumps(self.send(self.work())))


class TestFailure(EndCase):
    def test_the_reason_of_a_failure_is_there_at_the_end(self) -> None:
        cases: tuple[dict[str, Any], ...] = ({"failure_class": "rate_limit"}, {"hermes_1_0_0": True})
        for i, more in enumerate(cases):
            with self.subTest(**more):
                if i:
                    self.tearDown()
                    self.setUp()
                error = api_request_error_payload(session_id="build", task_id="impl", reason="rate_limit")
                self.ctx.fire("api_request_error", **error)
                self.end(20, "failed", **more)
                ((at, detail),) = self.ends_in_history()
                self.assertEqual((at, detail["end_status"], detail["failure"]), (20, "failed", "limit"))
                self.stop(400, 20, "failed")
                self.assertEqual(self.ends_in_history(), [(20, detail)])


class TestContinueBeforeTheStop(EndCase):
    """The host takes a continue as soon as the child is cleaned up, so also before the stop of its Run."""

    def test_the_late_stop_finds_its_own_run(self) -> None:
        self.end(20, "interrupted")
        self.start(30)
        self.check("running", ("interrupted", 20), (None, None))
        self.stop(100, 20, "failed")
        self.check("running", ("failed", 20), (None, None))
        self.end(150)
        self.stop(150, 120)
        self.check("stopped", ("failed", 20), ("completed", 150))
        self.assertEqual([at for at, _ in self.ends_in_history()], [20, 150])

    def test_a_start_that_the_board_refuses_takes_no_end_back(self) -> None:
        """A retired Member, or one of a closed Swarm, can go on in Hermes. It has no Run for that."""
        for refuse in ("kill", "close"):
            with self.subTest(refuse=refuse):
                self.tearDown()
                self.setUp()
                self.end(20, "interrupted")
                if refuse == "kill":
                    self.core().kill_member(self.sid, "impl-1")
                else:
                    self.core().close_swarm(self.sid)
                state = "killed" if refuse == "kill" else "stopped"
                self.start(30)
                self.turn(31)
                self.check(state, ("interrupted", 20))
                self.end(150)
                self.stop(150, 120)
                self.stop(400, 20, "interrupted")
                self.check(state, ("interrupted", 20))
                self.assertEqual([at for at, _ in self.ends_in_history()], [20])

    def test_a_refused_start_never_ends_the_run_before_it(self) -> None:
        """The end of that Run was not seen, so it is open until its own stop."""
        self.core().kill_member(self.sid, "impl-1")
        self.start(30)
        self.end(40, "interrupted")
        self.check("killed", (None, None))
        self.stop(400, 20)
        self.check("killed", ("completed", 400))

    def test_the_late_stop_leaves_each_run_its_own_reason(self) -> None:
        def error(reason: str) -> None:
            payload = api_request_error_payload(session_id="build", task_id="impl", reason=reason)
            self.ctx.fire("api_request_error", **payload)

        error("auth")
        self.end(20, "failed")
        self.start(30)
        error("rate_limit")
        self.stop(100, 20, "failed")
        self.end(150, "failed")
        self.stop(150, 120, "failed")
        kinds = [detail["failure"] for _, detail in self.ends_in_history()]
        self.assertEqual(kinds, ["auth", "limit"])

    def test_a_late_stop_of_a_continued_run_still_wins(self) -> None:
        """A busy host sends it more than ten seconds after the end. The length of the Run says whose."""
        self.end(20)
        self.stop(20, 20)
        self.start(30)
        self.end(90)
        self.stop(150, 60, "failed")
        self.check("stopped", ("completed", 20), ("failed", 90))
        self.assertEqual(self.waiting(), [])

    def test_a_short_continue_ends_although_its_stop_fits_both_runs(self) -> None:
        self.end(5)
        self.start(9)
        self.end(12)
        self.stop(12, 2.6)
        self.check("stopped", ("completed", 5), ("completed", 12))
        self.stop(32, 5)
        self.check("stopped", ("completed", 5), ("completed", 12))
        self.assertEqual(self.waiting(), [])

    def test_a_stop_that_fits_both_goes_to_the_run_with_its_outcome(self) -> None:
        for first, second in (("completed", "failed"), ("failed", "completed")):
            with self.subTest(first=first):
                self.tearDown()
                self.setUp()
                self.end(5, "failed")
                self.start(9)
                self.end(12)
                self.stop(12, 2.6, first)
                self.check("stopped", ("failed", 5), ("completed", 12))
                self.stop(13, 3, second)
                self.check("stopped", ("failed", 5), ("completed", 12))
                self.assertEqual(self.waiting(), [])

    def test_a_stop_that_fits_both_and_agrees_with_neither_changes_no_result(self) -> None:
        self.end(5, "failed")
        self.start(9)
        self.end(12)
        self.stop(12, 2.6, "timeout")
        self.check("stopped", ("failed", 5), ("completed", 12))


class TestWhatTheLeadReads(EndCase):
    """The host takes a continue once the child is cleaned up. The stop is the first event that proves it."""

    def lead(self, text: str) -> None:
        posted = self.ctx.call_as_lead(
            "swarm_post", {"text": text}, session_id=LEAD, conversation_id=LEAD_CONV
        )
        self.assertTrue(posted["ok"], posted)

    def told(self) -> bool:
        """Whether the summary of a new Lead turn or either status tells the Lead to continue impl-1."""
        call = 'delegate_task(action="continue", subagent_id="impl"'
        said = [json.dumps(self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD)))]
        said += [json.dumps(self.status(detail)) for detail in ("short", "full")]
        quoted = json.dumps(call)[1:-1]
        in_summary, in_short, in_full = (quoted in text.replace("\\\\", "\\") for text in said)
        self.assertEqual(in_summary, in_short)
        self.assertLessEqual(in_full, in_short)  # it has only the calls after a failure
        return in_short

    def status(self, detail: str = "short") -> dict[str, Any]:
        args = {"action": "status", "detail": detail}
        return dict(self.ctx.call_as_lead("swarm_admin", args, session_id=LEAD, conversation_id=LEAD_CONV))

    def row(self) -> dict[str, Any]:
        (row,) = [row for row in self.status()["roster"] if row["name"] == "impl-1"]
        return dict(row)

    def overview(self) -> dict[str, Any]:
        """The row that the pane shows."""
        context = ApiContext(db_path=self.db_path, clock=self.ctx.clock)
        body = dispatch(context, "GET", f"/swarms/{self.sid}", {}).body
        (row,) = [row for row in body["overview"]["members"] if row["name"] == "impl-1"]
        return dict(row)

    def end_with_a_call(self) -> None:
        self.at(10)
        self.lead("@impl-1 Look at this.")
        self.end(20)

    def end_failed(self) -> None:
        payload = api_request_error_payload(session_id="build", task_id="impl", reason="auth")
        self.ctx.fire("api_request_error", **payload)
        self.end(20, "failed", failure_class="auth")

    def end_and_be_called_after_the_delivery(self) -> None:
        self.at(10)
        self.post("@coordinator [done] The parser is ready.", "impl", "build")
        self.end(20)
        self.lead("@impl-1 One more test, please.")

    def test_the_call_to_continue_waits_for_the_stop(self) -> None:
        for end in (self.end_with_a_call, self.end_failed, self.end_and_be_called_after_the_delivery):
            with self.subTest(end=end.__name__):
                self.tearDown()
                self.setUp()
                end()
                self.assertEqual(self.overview()["run_state"], "stopped")
                self.assertFalse(self.told())
                self.assertEqual((self.row()["run_state"], self.row()["subagent_id"]), ("stopped", "impl"))
                self.stop(400, 20, "failed" if end == self.end_failed else "completed")
                self.assertTrue(self.told())

    def test_the_warning_of_a_post_waits_for_the_stop_too(self) -> None:
        def warnings() -> list[str]:
            keys = {"session_id": LEAD, "conversation_id": LEAD_CONV}
            return list(
                self.ctx.call_as_lead("swarm_post", {"text": "@impl-1 One more."}, **keys)["warnings"]
            )

        self.end(20)
        self.assertEqual(warnings(), [])
        self.at(20 + 900)
        self.assertIn("delegate_task(action='continue')", " ".join(warnings()))
        self.at(21)
        self.stop(400, 20)
        self.assertIn("delegate_task(action='continue')", " ".join(warnings()))

    def test_the_operator_sees_the_reason_of_a_failure_before_the_stop(self) -> None:
        self.end_failed()
        self.assertEqual(self.overview()["failure_kind"], "auth")
        self.assertNotIn("failed_members", self.status("full"))
        self.stop(400, 20, "failed")
        self.assertEqual(self.status("full")["failed_members"][0]["kind"], "auth")

    def test_a_stop_that_never_comes_holds_the_call_back_no_longer_than_a_silent_run(self) -> None:
        self.end_with_a_call()
        self.at(600)
        self.post("[checkpoint] Still checking.", "rev", "review")
        self.at(20 + 899)
        self.assertFalse(self.told())
        self.at(20 + 900)
        self.assertTrue(self.told())

    def test_a_held_request_is_not_taken_as_told(self) -> None:
        """The summary names a request after a delivery once. One that it held back was not named."""
        self.end_and_be_called_after_the_delivery()
        self.post("@coordinator [done] Checked.", "rev", "review")
        self.stop(30, 30, session="review")
        self.lead("@rev-1 Check it again, please.")
        summary = json.dumps(self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD)))
        self.assertIn("@rev-1", summary)
        self.assertNotIn("@impl-1", summary)
        self.stop(400, 20)
        summary = json.dumps(self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD)))
        self.assertIn("@impl-1", summary)

    def test_a_start_of_hermes_after_the_end_frees_the_call(self) -> None:
        self.end_with_a_call()
        self.at(60)
        write_lock(self.root, self.zero + 50)
        self.assertTrue(self.told())

    def test_a_stall_frees_the_call(self) -> None:
        """Nobody works and nothing came for the whole threshold, so the stop is lost."""
        self.end_with_a_call()
        self.stop(20, 20, session="review")
        self.at(20 + 599)
        self.assertFalse(self.told())
        self.at(20 + 600)
        self.assertTrue(self.told())

    def test_a_member_that_waits_for_its_siblings_is_not_stuck(self) -> None:
        self.end(20)
        self.at(2000)
        self.post("[checkpoint] Still checking.", "rev", "review")
        self.assertEqual(self.overview()["state_reason"], "stopped_without_done")
        self.assertFalse(self.status()["stalled"])

    def test_the_seat_of_a_member_with_an_accepted_delivery_is_free_to_take(self) -> None:
        self.at(10)
        self.post("@coordinator [done] The parser is ready.", "impl", "build")
        self.end(20)
        self.lead("ACCEPT @impl-1")
        board = self.core()
        swarm = board.get_swarm(self.sid)
        assert swarm is not None
        names = finished_members(board, swarm, SwarmSettings(), int(self.ctx.clock()))
        self.assertEqual(names, ["impl-1"])


class TestLateCheckin(EndCase):
    """The store missed the start of impl-1, so its Run began with the Check-in. The host counts from 0."""

    def start(self, second: float) -> None:
        with mock.patch.object(SwarmBoard, "bind_member_run", side_effect=BusyTimeoutError("busy")):
            super().start(second)

    def sign_in(self, second: float) -> None:
        self.at(second)
        self.assertTrue(self.checkin("impl-1", "impl", "build", swarm_id=self.sid)["ok"])

    def check_one_timeout(self, end: int = 35) -> None:
        self.check("stopped", ("stale", end))
        ((at, detail),) = self.ends_in_history()
        self.assertEqual((at, detail["end_status"], detail["failure"]), (end, "stale", "timeout"))
        self.assertEqual(self.waiting(), [])

    def test_the_outcome_of_the_host_wins_however_late_the_checkin_was(self) -> None:
        for second in (1, 4, 15, 34):
            for stop in (36, 100):
                with self.subTest(checkin=second, stop=stop):
                    self.again()
                    self.sign_in(second)
                    self.end(35, "interrupted")
                    self.stop(stop, 35, "timeout")
                    self.check_one_timeout()

    def test_a_child_that_waited_for_a_place(self) -> None:
        """The host fires the start when it makes the child, and counts from when the child has a thread."""
        self.sign_in(15)
        self.end(35, "interrupted")
        self.stop(100, 22, "timeout")
        self.check_one_timeout()

    def test_a_continue_whose_start_was_missed(self) -> None:
        self.sign_in(1)
        self.end(20)
        self.stop(20, 20)
        self.start(100)
        self.sign_in(115)
        self.end(135, "interrupted")
        with self.subTest("the Lead continues it again before its stop"):
            super().start(140)
            self.stop(141, 35, "timeout")
            self.check("running", ("completed", 20), ("stale", 135), (None, None))

    def test_the_stop_of_an_earlier_dispatch_relabels_nothing(self) -> None:
        self.start(40)
        self.sign_in(45)
        self.end(60, "interrupted")
        for seconds in (5, 35):  # shorter than the Run, and longer than the time since its start
            self.stop(100, seconds, "failed")
            self.check("stopped", ("interrupted", 60))
        self.stop(101, 21, "timeout")
        self.check_one_timeout(60)

    def test_the_stop_of_a_refused_start_relabels_nothing(self) -> None:
        for refuse in ("busy", "kill", "close"):
            for seconds in (5, 20, 35, 60):
                with self.subTest(refuse=refuse, seconds=seconds):
                    self.again()
                    self.sign_in(15)
                    self.end(35, "interrupted")
                    self.refused_start(refuse, 40)
                    self.stop(40 + seconds, seconds, "failed")
                    state = "killed" if refuse == "kill" else "stopped"
                    self.check(state, ("interrupted", 35))
                    self.stop(130, 35, "timeout")
                    self.check(state, ("stale", 35))

    def test_the_facts_for_the_stop_are_in_no_view(self) -> None:
        self.sign_in(15)
        with closing(sqlite3.connect(self.db_path)) as conn:
            (row,) = conn.execute("SELECT detail_redacted_json FROM audit_events WHERE action = 'checkin'")
        stored = json.loads(row[0])
        self.assertEqual(len(stored.pop("process")), 16)
        shown = {"subagent_id": "impl", "child_session_id": "build"}
        self.assertEqual(stored, {**shown, "run_id": 2, "host_start": self.zero})

        self.end(35)
        detail, activity = f"/swarms/{self.sid}", "/activity"
        views: tuple[tuple[str, dict[str, str], str], ...] = (
            (activity, {}, "events"),
            (activity, {"swarm_id": self.sid}, "events"),
            (f"{detail}/raw", {}, "audit_events"),
        )
        context = ApiContext(db_path=self.db_path, clock=self.ctx.clock)
        for path, query, key in views:
            with self.subTest(path=path, **query):
                events = dispatch(context, "GET", path, query).body[key]
                self.assertEqual([e["detail"] for e in events if e["action"] == "checkin"], [shown])
        bodies = [dispatch(context, "GET", path, query).body for path, query, _ in views]
        bodies += [dispatch(context, "GET", path, {"parts": ""}).body for path in ("/swarms", detail)]
        bodies.append(
            self.ctx.call_as_lead(
                "swarm_admin",
                {"action": "status", "detail": "full"},
                session_id=LEAD,
                conversation_id=LEAD_CONV,
            )
        )
        for body in bodies:
            self.assertNotIn('host_start"', json.dumps(body))
            self.assertNotIn("awaits_stop", json.dumps(body))


class TestRefusedStart(EndCase):
    """A `continue` that the Board refused still has a stop. No Run is its own."""

    def test_it_relabels_no_run_that_ended(self) -> None:
        for refuse in ("busy", "kill", "close"):
            for seconds in (0, 5, 20, 35, 60):
                for outcome in ("failed", "completed"):
                    with self.subTest(refuse=refuse, seconds=seconds, outcome=outcome):
                        self.again()
                        self.end(35)
                        self.refused_start(refuse, 40)
                        self.stop(40 + seconds, seconds, outcome)
                        state = "killed" if refuse == "kill" else "stopped"
                        self.check(state, ("completed", 35))
                        self.assertEqual(self.waiting(), [1])
                        self.stop(130, 35, "timeout")
                        self.check(state, ("stale", 35))

    def test_two_refused_starts_in_a_row(self) -> None:
        self.end(35)
        self.refused_start("kill", 40)
        self.start(60)
        self.stop(60.5, 20, "failed")
        self.stop(70, 10, "failed")
        self.check("killed", ("completed", 35))
        self.stop(130, 35, "timeout")
        self.check("killed", ("stale", 35))

    def test_it_supplies_no_result_to_a_superseded_run(self) -> None:
        self.start(30)
        self.core().kill_member(self.sid, "impl-1")
        self.end(50)
        self.start(60)
        self.stop(70, 10, "failed")
        self.check("killed", ("unknown", 30), ("completed", 50))

    def test_it_still_closes_the_open_run_of_a_closed_swarm(self) -> None:
        self.core().close_swarm(self.sid)
        self.start(60)
        self.stop(70, 10, "failed")
        self.check("stopped", ("failed", 70))


class TestLateCheckinInRealProcesses(StopCase):
    def missed_start_and_checkin(self) -> HermesProcess:
        """No marker in the goal, so the start binds nothing. The Lead's dispatch says whose slot it is."""
        hermes = HermesProcess(self)
        payload = {"parent_session_id": LEAD, "child_subagent_id": "impl", "child_session_id": "build"}
        hermes.send("subagent_start", 0, subagent_start_payload(**payload, child_goal="Build."))
        self.core().record_member_dispatches(self.sid, (MemberDispatch("impl-1", "impl"),))
        return hermes

    def sign_in_and_end(self, hermes: HermesProcess) -> None:
        args = {"action": "checkin", "swarm_id": self.sid, "member": "impl-1"}
        caller = {"session_id": "build", "conversation_id": LEAD_CONV, "task_id": "impl"}
        hermes.send("checkin", 15, {"args": args, **caller})
        end = on_session_end_payload(session_id="build", task_id="impl", failed=False)
        hermes.send("on_session_end", 35, {**end, "interrupted": True, "completed": False})
        self.check("stopped", ("interrupted", 35))

    def test_a_reload_of_the_plugin_between_the_start_and_the_checkin(self) -> None:
        hermes = self.missed_start_and_checkin()
        hermes.reload_plugin()
        self.sign_in_and_end(hermes)
        hermes.reload_plugin()
        hermes.stop(36, 35_000, "timeout")
        self.check("stopped", ("stale", 35))

    def test_the_stop_of_another_process_relabels_nothing(self) -> None:
        hermes, other = self.missed_start_and_checkin(), HermesProcess(self)
        self.sign_in_and_end(hermes)
        for ms in (0, 20_000, 35_000):
            other.stop(36, ms, "failed")
            self.check("stopped", ("interrupted", 35))
        hermes.stop(100, 35_000, "timeout")
        self.check("stopped", ("stale", 35))


class TestCrashAndReload(StopCase):
    def end(self, hermes: HermesProcess, second: float) -> None:
        payload = on_session_end_payload(session_id="build", task_id="impl", failed=False)
        hermes.send("on_session_end", second, payload)

    def test_a_crash_between_the_two_reports(self) -> None:
        first = HermesProcess(self)
        first.start(0)
        self.end(first, 20)
        first.crash()
        self.check("stopped", ("completed", 20))
        second = HermesProcess(self)
        second.start(30)
        self.check("running", ("completed", 20), (None, None))
        second.stop(32, 1_200, "failed")
        self.check("stopped", ("completed", 20), ("failed", 32))

    def test_a_crash_during_the_turn_that_took_the_mark_back(self) -> None:
        first = HermesProcess(self)
        first.start(0)
        self.end(first, 20)
        first.send("pre_llm_call", 21, turn_payload("build", "impl"))
        first.crash()
        second = HermesProcess(self)
        second.start(30)
        self.end(second, 32)
        second.stop(32, 1_200, "completed")
        self.check("stopped", ("unknown", 30), ("completed", 32))

    def test_a_reload_of_the_plugin_before_and_after_the_end(self) -> None:
        hermes = HermesProcess(self)
        hermes.start(0)
        hermes.reload_plugin()
        tool = post_tool_call_payload(
            session_id="build", task_id="impl", tool_name="terminal", args={}, result=""
        )
        hermes.send("post_tool_call", 19, tool)
        self.end(hermes, 20)
        self.check("stopped", ("completed", 20))
        hermes.reload_plugin()
        hermes.stop(400, 20_000, "failed")
        self.check("stopped", ("failed", 20))


class TestStoredRow(EndCase):
    def test_the_mark_leaves_the_row_with_the_stop_and_no_export_has_it(self) -> None:
        def stored() -> list[Any]:
            with closing(sqlite3.connect(self.db_path)) as conn:
                return [
                    row[0] for row in conn.execute("SELECT summary_redacted FROM member_runs ORDER BY id")
                ]

        self.end(20)
        self.assertEqual(stored(), ["awaits_stop", None])
        shown = json.dumps(self.api(f"/swarms/{self.sid}")) + json.dumps(self.api(f"/swarms/{self.sid}/raw"))
        self.assertNotIn("awaits_stop", shown)
        self.stop(400, 20)
        self.assertEqual(stored(), [None, None])

    def api(self, path: str) -> dict[str, Any]:
        context = ApiContext(db_path=self.db_path, clock=self.ctx.clock)
        return dict(dispatch(context, "GET", path, {}).body)
