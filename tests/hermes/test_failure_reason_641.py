"""A failed Member says why, and the Lead gets the way back."""

from __future__ import annotations

import json
import os
import re
import sqlite3
import time
import unittest
from collections.abc import Sequence
from contextlib import closing
from dataclasses import replace
from typing import Any, get_args
from unittest.mock import patch

from swarm_board import register
from swarm_board.core import MemberDispatch
from swarm_board.core.db import SwarmDB
from swarm_board.core.failures import FailureKind, RunFailure
from swarm_board.core.projection import FailedMember, SwarmSnapshot, read_snapshot
from swarm_board.hermes import config, hooks
from tests.hermes.fake_ctx import (
    FakePluginContext,
    api_request_error_payload,
    on_session_end_payload,
    post_api_request_payload,
    pre_llm_call_payload,
    subagent_stop_payload,
)
from tests.hermes.test_hooks import LEAD, LEAD_CONV, HookTestCase

PRIVATE = "sk-secret-9f"
LIST_CALL = 'delegate_task(action="list")'
STATUS_CALL = 'swarm_admin(action="status")'


class FailureCase(HookTestCase):
    """A Swarm of scouts, each with a public brief: @dev-1 has #1, @dev-2 has #2 and so on."""

    def setUp(self) -> None:
        super().setUp()
        for store in (hooks._ACTIVITY, hooks._ACTIVITY_RETRY_AT):
            cleaner = patch.dict(store, clear=True)
            cleaner.start()
            self.addCleanup(cleaner.stop)

    def start_team(self, count: int = 1) -> str:
        members = [{"name": f"dev-{i}", "role": "scout", "brief": f"Slice {i}"} for i in range(1, count + 1)]
        self.sid = str(self.admin("start", title="Failures", members=members)["swarm_id"])
        for i in range(1, count + 1):
            self.run_member(i)
        return self.sid

    def admin(self, action: str, **args: Any) -> dict[str, Any]:
        result = self.ctx.call_as_lead(
            "swarm_admin", {"action": action, **args}, session_id=LEAD, conversation_id=LEAD_CONV
        )
        self.assertTrue(result["ok"], result)
        return result

    def run_member(self, i: int = 1) -> None:
        self.spawn(f"sa-{i}", f"child-{i}", goal=f"[swarm:{self.sid} member:dev-{i}] Work.")

    def api_error(self, reason: Any, i: int = 1, **changes: Any) -> None:
        payload = api_request_error_payload(session_id=f"child-{i}", task_id=f"sa-{i}", reason=reason)
        self.assertFalse(any(self.ctx.fire("api_request_error", **{**payload, **changes})))

    def api_success(self, i: int = 1, **changes: Any) -> None:
        payload = post_api_request_payload(session_id=f"child-{i}", task_id=f"sa-{i}")
        self.assertFalse(any(self.ctx.fire("post_api_request", **{**payload, **changes})))

    def turn_end(self, i: int = 1, **fields: Any) -> None:
        payload = on_session_end_payload(session_id=f"child-{i}", task_id=f"sa-{i}", **fields)
        self.assertFalse(any(self.ctx.fire("on_session_end", **payload)))

    def stop(self, i: int = 1, status: str = "failed", ms: int = 0) -> None:
        payload = subagent_stop_payload(
            parent_session_id=LEAD, child_session_id=f"child-{i}", child_status=status, child_summary=PRIVATE
        )
        self.assertFalse(any(self.ctx.fire("subagent_stop", **{**payload, "duration_ms": ms})))

    def end_failed(self, reason: Any = None, i: int = 1, resets_at: Any = None) -> None:
        """The order of the installed Hermes: the failed attempt, the end of the turn, the stop."""
        if reason is not None:
            self.api_error(reason, i)
        self.turn_end(i, failure_class=reason, failure_resets_at=resets_at)
        self.stop(i)

    def stops(self) -> list[dict[str, Any]]:
        """What the History keeps of each stop, oldest first."""
        with closing(sqlite3.connect(self.db_path)) as conn:
            rows = conn.execute(
                "SELECT detail_redacted_json FROM audit_events WHERE action = 'run_stop' ORDER BY id"
            )
            return [json.loads(row[0]) for row in rows]

    def kinds(self) -> list[str | None]:
        return [stop.get("failure") for stop in self.stops()]

    def summary(self) -> str:
        (result,) = self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD))
        text: str = result["context"] if result else ""
        self.assertLessEqual(len(text), hooks.LEAD_SUMMARY_MAX_CHARS)
        return text

    def use_utc(self) -> None:
        self.addCleanup(time.tzset)
        zone = patch.dict(os.environ, {"TZ": "UTC"})
        zone.start()
        self.addCleanup(zone.stop)
        time.tzset()

    def failed_lines(self) -> list[str]:
        return [line for line in self.summary().splitlines() if " failed: " in line]

    def failed_status(self) -> list[dict[str, Any]]:
        return list(self.admin("status", detail="full").get("failed_members", []))


class TestTheKindIsKept(FailureCase):
    def test_each_cause_is_one_word_of_a_closed_list(self) -> None:
        causes = {
            "auth": "auth",
            "auth_permanent": "auth",
            "rate_limit": "limit",
            "upstream_rate_limit": "limit",
            "billing": "billing",
            "overloaded": "overload",
            "timeout": "timeout",
            "server_error": "provider",
            "model_not_found": "provider",
            "content_policy_blocked": "refusal",
            "provider_policy_blocked": "refusal",
            "unknown": "unknown",
            f"new reason {PRIVATE}": "unknown",
        }
        self.start_team()
        for reason, kind in causes.items():
            with self.subTest(reason=reason):
                self.run_member()
                self.end_failed(reason)
                self.assertEqual(self.kinds()[-1], kind)
        self.assertNotIn(PRIVATE, "\n".join(self.dump()))

    def test_the_result_of_the_member_wins_over_the_last_attempt(self) -> None:
        self.start_team()
        self.api_error("overloaded")
        self.turn_end(failure_class="billing")
        self.stop()
        self.assertEqual(self.kinds(), ["billing"])

    def test_without_a_reason_on_the_result_the_last_attempt_counts(self) -> None:
        self.start_team()
        self.api_error("rate_limit")
        self.api_error("auth")
        self.turn_end()
        self.stop()
        self.assertEqual(self.kinds(), ["auth"])

    def test_hermes_1_0_0_sends_no_reason_with_the_result(self) -> None:
        self.start_team(2)
        self.api_error("auth")
        self.turn_end(hermes_1_0_0=True)
        self.stop()
        self.turn_end(2, hermes_1_0_0=True)
        self.stop(2)
        self.assertEqual(self.kinds(), ["auth", None])
        self.assertIn("- @dev-1 failed: the login was refused.", self.summary())
        self.assertIn("- @dev-2 failed: no known cause.", self.summary())

    def test_a_time_limit_of_the_host_needs_no_provider_error(self) -> None:
        self.start_team()
        self.stop(status="timeout")
        self.assertEqual(self.kinds(), ["timeout"])
        self.assertIn("- @dev-1 failed: a time limit was reached.", self.summary())

    def test_a_recovered_run_shows_no_failure(self) -> None:
        self.start_team()
        self.api_error("rate_limit")
        self.api_success()
        self.turn_end(failed=False)
        self.stop(status="completed")
        self.assertEqual((self.kinds(), self.failed_lines(), self.failed_status()), ([None], [], []))

    def test_a_later_success_clears_an_old_attempt(self) -> None:
        self.start_team()
        self.api_error("auth")
        self.api_success()
        self.end_failed()
        self.assertEqual(self.kinds(), [None])
        self.assertIn("- @dev-1 failed: no known cause.", self.summary())

    def test_a_run_stopped_on_purpose_shows_no_reason(self) -> None:
        self.start_team()
        self.api_error("auth")
        self.stop(status="interrupted")
        self.assertEqual((self.kinds(), self.failed_lines(), self.failed_status()), ([None], [], []))

    def test_a_late_stop_never_takes_the_kind_of_the_next_run(self) -> None:
        """The first Run fails and is continued before its Wave joins: each Run keeps its own kind."""
        self.start_team()
        started = self.ctx.clock.now
        self.api_error("auth")
        self.ctx.clock.now = started + 20
        self.turn_end(failure_class="auth")
        self.ctx.clock.now = started + 30
        self.run_member()
        self.api_error("rate_limit")
        self.ctx.clock.now = started + 100
        self.stop(ms=20_000)
        self.assertEqual([(s["run_id"], s.get("failure")) for s in self.stops()], [(1, "auth")])
        self.ctx.clock.now = started + 200
        self.stop(ms=170_000)
        self.assertEqual(self.kinds(), ["auth", "limit"])

    def test_a_check_in_without_a_marked_start_counts_too(self) -> None:
        self.start_team()
        self.ctx.fire("subagent_stop", **subagent_stop_payload(parent_session_id=LEAD, child_session_id="x"))
        self.assertTrue(self.checkin("dev-1", "sa-1", "child-1", swarm_id=self.sid)["ok"])
        self.end_failed("auth")
        self.assertEqual(self.kinds(), ["auth"])

    def test_text_of_the_error_is_never_stored(self) -> None:
        self.start_team()
        self.api_error("auth", message=PRIVATE, base_url=f"https://{PRIVATE}.example.invalid")
        self.turn_end(failure_class="auth", failure_resets_at=PRIVATE)
        self.stop()
        self.assertEqual(self.kinds(), ["auth"])
        self.assertNotIn(PRIVATE, "\n".join(self.dump()))
        self.assertNotIn("example.invalid", "\n".join(self.dump()))


class TestOnlyThisSessionAndProfile(FailureCase):
    def test_other_sessions_and_tasks_leave_the_member_alone(self) -> None:
        self.start_team()
        before = self.dump()
        self.api_error("auth", session_id="other")
        self.api_error("auth", session_id=LEAD, task_id="lead-turn")
        self.api_error("auth", task_id="another-task")
        self.assertEqual(self.dump(), before)
        self.stop()
        self.assertEqual(self.kinds(), [None])

    def test_the_same_session_id_in_another_profile_is_another_run(self) -> None:
        self.start_team()
        here, other = self.ctx, FakePluginContext(db_path=self.root / "other" / "swarm.db")
        register(other)
        self.ctx = other
        self.api_error("auth")
        self.assertFalse(other.db_path.exists())
        self.ctx = here
        self.stop()
        self.assertEqual(self.kinds(), [None])

    def test_a_session_that_is_not_a_member_opens_no_store_and_reads_no_config(self) -> None:
        self.start_team()
        opened: list[str] = []
        real_connect, real_reader = sqlite3.connect, config._read_config

        def connect(*args: Any, **kwargs: Any) -> Any:
            opened.append("connect")
            return real_connect(*args, **kwargs)

        def boards(name: str) -> Any:
            real = getattr(SwarmDB, name)

            def called(db: SwarmDB, *args: Any, **kwargs: Any) -> Any:
                opened.append(name)
                return real(db, *args, **kwargs)

            return patch.object(SwarmDB, name, called)

        def reader(ctx: Any) -> Any:
            opened.append("config")
            return real_reader(ctx)

        with (
            patch.object(sqlite3, "connect", connect),
            patch.object(config, "_read_config", reader),
            boards("__init__"),
            boards("exists"),
            boards("read"),
            boards("write_transaction"),
        ):
            for session in ("other", LEAD, ""):
                self.api_error("rate_limit", session_id=session)
                self.api_success(session_id=session)
                self.ctx.fire(
                    "on_session_end", **on_session_end_payload(session_id=session, failure_class="rate_limit")
                )
            self.assertEqual(opened, [])
            self.stop()
        self.assertIn("read", opened, "the watch sees a hook that does use the store")

    def test_memory_holds_one_word_and_one_time_until_the_run_ends(self) -> None:
        self.start_team()
        self.api_error("auth", message=PRIVATE)
        self.turn_end(failure_class="rate_limit", failure_resets_at=1_700_010_000)
        self.api_error(f"new reason {PRIVATE}")
        ((_, entry),) = hooks._ACTIVITY.items()
        self.assertEqual(entry.failure, ("unknown", None))
        self.run_member()
        ((_, entry),) = hooks._ACTIVITY.items()
        self.assertIsNone(entry.failure, "a new Run starts without it")
        self.stop()
        self.assertEqual(len(hooks._ACTIVITY), 0)

    def test_after_a_restart_the_failure_is_shown_as_unknown(self) -> None:
        self.start_team()
        self.api_error("auth")
        hooks._ACTIVITY.clear()
        self.stop()
        self.assertEqual(self.kinds(), [None])
        self.assertIn("- @dev-1 failed: no known cause.", self.summary())


class TestTheSummary(FailureCase):
    def call(self, i: int = 1) -> str:
        return (
            f'delegate_task(action="continue", subagent_id="sa-{i}", '
            f'message="swarm_read(seqs=[{i}]); check your partial work, then finish.")'
        )

    def test_a_failed_member_is_named_with_nothing_unread_and_no_stall(self) -> None:
        self.start_team()
        self.assertEqual(self.summary(), "")
        self.end_failed("auth")
        self.assertEqual(
            self.summary().splitlines(),
            [
                f"[swarm-board] Swarm {self.sid} needs you:",
                "- @dev-1 failed: the login was refused. Repair the login first, then check the partial work "
                f"and continue the same Member: {self.call()}.",
                "- Only if one must use another route: secure its work, retire it, enlist a new name and "
                "cite the same posts in its brief; the conversation is not copied.",
            ],
        )

    def test_two_members_with_one_cause_are_one_line_with_both_calls(self) -> None:
        """The two failures of 2026-12-23: one Wave, both logins refused, nothing else to say."""
        self.start_team(3)
        self.end_failed("auth", 1)
        self.end_failed("auth", 2)
        self.assertEqual(
            self.failed_lines(),
            [
                "- @dev-1, @dev-2 failed: the login was refused. Repair the login first, then check the "
                f"partial work and continue the same Member: {self.call(1)}; {self.call(2)}."
            ],
        )

    def test_different_causes_are_different_lines(self) -> None:
        self.start_team(2)
        self.end_failed("auth", 1)
        self.end_failed("overloaded", 2)
        self.assertEqual(len(self.failed_lines()), 2)

    def test_the_guidance_fits_the_kind(self) -> None:
        advice = {
            "rate_limit": "a usage limit was reached. Wait until the limit ends, then",
            "billing": "the provider asks for payment or credit. Settle the account first, then",
            "overloaded": "the provider was overloaded. Wait a few minutes, then",
            "timeout": "a time limit was reached. Plan smaller steps, then",
            "server_error": "the provider could not serve the request. Read the error in its delegate_task "
            "result and repair the cause, then",
            "unknown": "no known cause. Read its delegate_task result, then",
        }
        self.start_team()
        for reason, text in advice.items():
            with self.subTest(reason=reason):
                self.run_member()
                self.end_failed(reason)
                self.assertIn(f"- @dev-1 failed: {text} check the partial work", self.summary())

    def test_a_refusal_is_never_sent_another_way(self) -> None:
        self.start_team()
        self.end_failed("content_policy_blocked")
        (line,) = self.failed_lines()
        self.assertIn("the request was refused. Never send it by another route, model or Member", line)
        self.assertIn("tell the operator", line)
        self.assertIn("Leave out the refused request.", line)
        self.assertNotIn("another route: secure", self.summary())
        (entry,) = self.failed_status()
        self.assertNotIn("another_route", entry)

    def test_the_end_of_a_limit_is_shown_only_when_the_host_gives_one(self) -> None:
        self.use_utc()
        self.start_team()
        self.end_failed("rate_limit", resets_at=1_700_010_000.7)
        self.assertEqual(self.stops()[-1]["failure_resets_at"], 1_700_010_000)
        self.assertIn(
            "- @dev-1 (until 2023-11-15 01:00+00:00) failed: a usage limit was reached. "
            "Wait until the limit ends, then",
            self.summary(),
        )
        for bad in (True, "soon", float("nan"), float("inf"), -1, 0, 10**15, None):
            with self.subTest(bad=bad):
                self.run_member()
                self.end_failed("rate_limit", resets_at=bad)
                self.assertNotIn("failure_resets_at", self.stops()[-1])
                self.assertIn("Wait until the limit ends, then", self.summary())

    def assert_each_end_is_beside_its_member(self) -> None:
        self.use_utc()
        self.start_team(3)
        for i, ends in ((1, 1_900_000_000), (2, None), (3, 1_900_007_200)):
            self.end_failed("rate_limit", i, resets_at=ends)
        (line,) = self.failed_lines()
        self.assertTrue(
            line.startswith(
                "- @dev-1 (until 2030-03-17 17:46+00:00), @dev-2, @dev-3 (until 2030-03-17 19:46+00:00) "
                "failed: a usage limit was reached. "
            ),
            line,
        )
        self.assertEqual(line.count("2030-"), 2)
        (entry,) = self.failed_status()
        self.assertEqual(entry["resets_at"], {"dev-1": 1_900_000_000, "dev-3": 1_900_007_200})
        self.assertNotIn("2030-", entry["next"], "a time without its Member")

    def test_each_end_of_a_limit_is_beside_the_member_that_got_it(self) -> None:
        self.assert_each_end_is_beside_its_member()

    def test_each_end_is_beside_its_member_when_the_host_tries_again(self) -> None:
        self.ctx.set_delegation(auto_resume=True)
        self.assert_each_end_is_beside_its_member()

    def test_it_comes_after_decisions_and_before_unread_posts(self) -> None:
        self.start_team(2)
        self.post("@coordinator look at this", "sa-2", "child-2")
        self.end_failed("auth")
        with patch.object(hooks, "_decision_lines", return_value=["- a Decision waits"]):
            lines = self.summary().splitlines()
        self.assertEqual(lines[1], "- a Decision waits")
        self.assertIn("- @dev-1 failed: ", lines[2])
        self.assertEqual(lines[-1], "- 1 unread @coordinator mention(s); read them with swarm_read.")

    def test_an_unread_post_is_part_of_the_same_call_and_not_a_second_line(self) -> None:
        self.start_team()
        note = self.ctx.call_as_lead(
            "swarm_post", {"text": "@dev-1 also nulls"}, session_id=LEAD, conversation_id=LEAD_CONV
        )
        self.end_failed("auth")
        self.assertIn(f"swarm_read(seqs=[1, {note['seq']}])", self.summary())
        self.assertNotIn("Stopped with unread mentions", self.summary())

    def test_a_stall_points_at_the_failure(self) -> None:
        self.start_team()
        self.end_failed("auth")
        self.ctx.clock.advance(3600)
        text = self.summary()
        self.assertIn("- Why: unknown; next: follow the failure line above.", text.splitlines())
        self.assertNotIn("cause not proven", text)

    def test_many_failures_stay_inside_the_limit_and_are_counted(self) -> None:
        self.ctx.set_setting("max_live_members", 40)
        self.start_team(30)
        for i in range(1, 31):
            self.end_failed("auth", i)
        (line,) = self.failed_lines()
        self.assertTrue(
            line.startswith("- @dev-1, @dev-10, @dev-11, @dev-12, @dev-13 (+25 more) failed: "), line
        )
        self.assertIn(f"; the other calls are in {STATUS_CALL}.", line)
        (entry,) = self.failed_status()
        self.assertEqual(len(entry["continue"]), 30)

    def test_the_notice_ends_with_a_new_run_a_retirement_or_the_close(self) -> None:
        self.start_team(3)
        for i in (1, 2, 3):
            self.end_failed("auth", i)
        self.assertEqual(self.failed_status()[0]["members"], ["dev-1", "dev-2", "dev-3"])
        self.run_member(1)
        self.assertEqual(self.failed_status()[0]["members"], ["dev-2", "dev-3"])
        self.stop(1, "completed")
        self.assertEqual(self.failed_status()[0]["members"], ["dev-2", "dev-3"])
        self.admin("kill", member="dev-2")
        self.assertEqual(self.failed_status()[0]["members"], ["dev-3"])
        self.assertNotIn("@dev-2", self.summary())
        self.admin("close")
        self.assertEqual(self.summary(), "")


CAUSES: dict[FailureKind, str] = {
    "auth": "the login was refused",
    "billing": "the provider asks for payment or credit",
    "limit": "a usage limit was reached",
    "overload": "the provider was overloaded",
    "timeout": "a time limit was reached",
    "provider": "the provider could not serve the request",
    "refusal": "the request was refused",
    "unknown": "no known cause",
}
# Every kind, and again those that the host can continue by itself.
CASES = [(kind, False) for kind in get_args(FailureKind)] + [
    (kind, True) for kind in get_args(FailureKind) if kind not in ("auth", "refusal", "unknown")
]


class FullSummaryCase(FailureCase):
    """A Swarm in which every list of the summary has more than it can say."""

    def snapshot(self) -> SwarmSnapshot:
        snapshot = read_snapshot(self.core().db, self.sid)
        assert snapshot is not None
        return snapshot

    def quiet(self) -> SwarmSnapshot:
        self.start_team()
        return self.snapshot()

    def busy(self) -> SwarmSnapshot:
        """An unread post, a Stall, ten Members not dispatched and ten stopped with a handoff."""
        self.ctx.set_setting("max_live_members", 40)
        self.start_team()
        lost, idle = ([f"{word}-with-a-long-name-{i:02d}" for i in range(10)] for word in ("lost", "idle"))
        self.admin("enlist", members=[{"name": name, "role": "scout"} for name in (*lost, *idle)])
        self.core().record_member_dispatches(self.sid, tuple(MemberDispatch(name, None) for name in lost))
        for i, name in enumerate(idle, 10):
            self.spawn(f"sa-{i}-0123abcd", f"child-{i}", goal=f"[swarm:{self.sid} member:{name}] Work.")
            self.stop(i, "completed")
        self.post("@coordinator look at this", "sa-1", "child-1")
        self.ctx.call_as_lead(
            "swarm_post", {"text": "@all regroup"}, session_id=LEAD, conversation_id=LEAD_CONV
        )
        self.stop(1, "completed")
        self.ctx.clock.advance(3600)
        return self.snapshot()

    def crowded(self) -> SwarmSnapshot:
        """The same with every kind of news about Decisions, fifty of each."""
        many = tuple(range(1001, 1051))
        return replace(
            self.busy(),
            unread_answers=many,
            unread_discards=many,
            unread_questions=many,
            unread_requests=many,
            unread_option_requests=many,
            unread_checks=many,
        )

    def failed(self, cases: Sequence[tuple[FailureKind, bool]], count: int, name: str) -> list[FailedMember]:
        return [
            FailedMember(
                name=f"{name}{i:03d}",
                subagent_id=f"sa-{i}-0123abcd",
                failure=RunFailure(
                    kind, 1_900_000_000 if kind in ("limit", "billing") and i % 2 else None, retry
                ),
                assignment_seqs=(i, 1000 + i),
                handover_seqs=(i, 1000 + i),
            )
            for i, (kind, retry) in ((i, cases[i % len(cases)]) for i in range(count))
        ]

    def text_of(self, snapshot: SwarmSnapshot, failed: Sequence[FailedMember]) -> str:
        with self.assertNoLogs(hooks.logger, "WARNING"):
            text = hooks.lead_summary(
                replace(snapshot, failed_members=tuple(failed)), now=int(self.ctx.clock()), stall_minutes=10
            )
        assert text is not None
        self.assertLessEqual(len(text), hooks.LEAD_SUMMARY_MAX_CHARS)
        heading, *lines = text.splitlines()
        self.assertTrue(heading.endswith(":"), text)
        for line in lines:
            ends = (")", ".") if line.startswith("- Stopped with unread mentions; ") else (".",)
            self.assertTrue(
                line.startswith("- ") and line.endswith(ends), f"a line was cut: {line!r}\n{text}"
            )
        return text

    def assert_says_it_all(self, text: str, failed: Sequence[FailedMember]) -> None:
        about = "\n".join(line for line in text.splitlines() if "ailed" in line)
        kinds = {item.failure.kind for item in failed}
        for kind in kinds:
            self.assertTrue(
                CAUSES[kind] in about or re.search(rf"[ ,;]{kind}[,;.]", about), f"{kind}\n{text}"
            )
        rule = re.search(r"Never send (it|a refused request) by another route", text)
        self.assertEqual(rule is not None, "refusal" in kinds, text)
        # What goes first when room is short: the calls, then the other route, then the names.
        route, call = "Only if one must use another route" in text, "swarm_read(seqs=" in about
        one_kind_only = kinds == {"refusal"}
        self.assertTrue(route or one_kind_only or not call, text)
        self.assertFalse(route and "failed_members in swarm_admin" in text, text)


class TestTheSize(FullSummaryCase):
    """Whole lines only: what does not fit is said in fewer words, never cut."""

    def test_six_causes_keep_every_repair(self) -> None:
        self.start_team(6)
        reasons = ("auth", "billing", "rate_limit", "timeout", "overloaded", "content_policy_blocked")
        for i, reason in enumerate(reasons, 1):
            self.end_failed(reason, i)
        with self.assertNoLogs(hooks.logger, "WARNING"):
            lines = self.summary().splitlines()
        self.assertEqual(
            lines[1:],
            [
                f"- Before any continue, first call {LIST_CALL}: if it shows the Member as "
                "waiting_to_resume, wait and send nothing; otherwise check the partial work and use the call "
                f"in {STATUS_CALL}.",
                "- @dev-1 failed: the login was refused. Repair the login first.",
                "- @dev-2 failed: the provider asks for payment or credit. Settle the account first.",
                "- @dev-3 failed: a usage limit was reached. Wait until the limit ends.",
                "- @dev-4 failed: a time limit was reached. Plan smaller steps.",
                "- @dev-5 failed: the provider was overloaded. Wait a few minutes.",
                "- @dev-6 failed: the request was refused. Never send it by another route, model or Member; "
                "tell the operator.",
            ],
        )

    def test_six_causes_with_automatic_resume_say_which_ones_to_wait_for(self) -> None:
        self.ctx.set_delegation(auto_resume=True)
        self.start_team(6)
        reasons = ("auth", "billing", "rate_limit", "timeout", "overloaded", "content_policy_blocked")
        for i, reason in enumerate(reasons, 1):
            self.end_failed(reason, i)
        text = self.summary()
        for cause in ("a usage limit was reached", "a time limit was reached", "the provider was overloaded"):
            self.assertIn(f" failed: {cause}. Hermes continues it by itself.", text)
        self.assertEqual(text.count(LIST_CALL), 1)
        self.assertIn("Repair the login first.", text)

    def test_causes_that_need_no_check_do_not_ask_for_one(self) -> None:
        self.start_team()
        kinds: tuple[FailureKind, ...] = ("auth", "limit", "overload", "timeout", "provider", "refusal")
        text = self.text_of(self.snapshot(), self.failed([(kind, False) for kind in kinds], 6, "d-"))
        self.assertNotIn(LIST_CALL, text)
        self.assertEqual(
            text.splitlines()[-1],
            f"- Then check the partial work and continue with the call in {STATUS_CALL}.",
        )

    def assert_fits(self, snapshot: SwarmSnapshot, *, alone: bool = False) -> None:
        plans = [CASES[:n] for n in range(1, len(CASES) + 1)] + [[case] for case in CASES[1:]]
        for name in ("d-", "a-name-of-24-letters-"):
            for cases in plans:
                for count in sorted({len(cases), len(cases) + 1, 3 * len(cases), 200}):
                    failed = self.failed(cases, count, name)
                    text = self.text_of(snapshot, failed)
                    self.assert_says_it_all(text, failed)
                    if alone:
                        asks = any(
                            i.failure.host_retry or i.failure.kind in ("billing", "unknown") for i in failed
                        )
                        self.assertEqual(LIST_CALL in text, asks, text)

    def test_every_number_of_causes_and_members_fits_alone(self) -> None:
        self.assert_fits(self.quiet(), alone=True)

    def test_it_fits_beside_unread_posts_and_a_stall(self) -> None:
        self.assert_fits(self.busy())

    def test_it_fits_beside_everything_the_operator_can_ask(self) -> None:
        snapshot = self.crowded()
        self.assert_fits(snapshot)
        lines = self.text_of(snapshot, self.failed(CASES, 200, "a-name-of-24-letters-")).splitlines()
        order = [
            next(i for i, line in enumerate(lines) if word in line)
            for word in (
                "answer(s) from the operator",
                "for more context on",
                "still hold",
                "refused request",
                "unread @coordinator",
                "Not dispatched",
                "Stall",
                "Stopped with unread",
            )
        ]
        self.assertEqual(order, sorted(order))

    def test_without_a_failure_nothing_is_cut_either(self) -> None:
        self.text_of(self.crowded(), ())


class TestTheHostTriesAgain(FailureCase):
    def test_with_automatic_resume_the_lead_waits(self) -> None:
        for value in (True, "yes"):
            for reason in ("rate_limit", "overloaded", "timeout", "server_error"):
                with self.subTest(value=value, reason=reason):
                    self.ctx.config["delegation"] = {"auto_resume": value}
                    self.sid = self.start_team()
                    self.end_failed(reason)
                    (line,) = self.failed_lines()
                    self.assertIn(
                        "Hermes continues it by itself: wait, and do not send a second one. Only if "
                        f"{LIST_CALL} does not show it as waiting_to_resume, use the call in {STATUS_CALL}.",
                        line,
                    )
                    self.assertNotIn('action="continue"', line)
                    self.assertIn(f"Swarm {self.sid} needs attention:", self.summary())
                    (entry,) = self.failed_status()
                    self.assertIs(entry["host_retries"], True)
                    self.assertIn("do not send a second one", entry["next"])
                    self.admin("close")

    def test_what_the_host_does_not_retry_is_for_the_lead(self) -> None:
        self.ctx.set_delegation(auto_resume=True)
        self.start_team(2)
        self.end_failed("auth", 1)
        self.end_failed("billing", 2)
        self.assertNotIn("by itself", self.summary())
        self.run_member(2)
        self.end_failed("billing", 2, resets_at=1_700_010_000)
        self.assertIn("by itself", self.summary())

    def test_where_the_events_cannot_tell_the_lead_asks_first(self) -> None:
        """`session_busy` and a shutdown come without a word, and Hermes 1.0.0 gives billing no end."""
        ask = (
            "- With {}, first call "
            + LIST_CALL
            + ": if it shows the Member as waiting_to_resume, wait and send "
            "nothing; otherwise continue with the call."
        )
        self.ctx.set_delegation(auto_resume=True)
        self.start_team(4)
        self.end_failed("auth", 1)
        self.assertNotIn(LIST_CALL, self.summary())
        self.end_failed(None, 2)
        _, first, *rest = self.summary().splitlines()
        self.assertEqual(first, ask.format("no known cause"))
        self.assertIn("- @dev-2 failed: no known cause. Read its delegate_task result, then", "\n".join(rest))
        self.end_failed("billing", 3)
        text = self.summary()
        self.assertIn(ask.format("no known cause or a payment problem"), text.splitlines())
        self.assertEqual(text.count("wait and send nothing"), 1, "written once for both causes")
        self.end_failed("billing", 4, resets_at=1_900_000_000)
        entries = {tuple(entry["members"]): entry for entry in self.failed_status()}
        for name, retries in (("dev-1", False), ("dev-2", None), ("dev-3", None), ("dev-4", True)):
            with self.subTest(name=name):
                entry = entries[(name,)]
                self.assertIs(entry["host_retries"], retries)
                self.assertEqual("First call " + LIST_CALL in entry["next"], retries is None)

    def test_without_automatic_resume_the_lead_continues(self) -> None:
        for value in (False, None, "off"):
            with self.subTest(value=value):
                self.ctx.config["delegation"] = {"auto_resume": value}
                self.start_team()
                self.end_failed("rate_limit")
                self.assertNotIn("by itself", self.summary())
                self.admin("close")


class TestTheStatus(FailureCase):
    def test_status_has_the_repair_the_call_and_the_other_way(self) -> None:
        self.start_team()
        report = self.post("[checkpoint] half done", "sa-1", "child-1")
        self.end_failed("auth")
        (entry,) = self.failed_status()
        self.assertEqual(
            entry,
            {
                "members": ["dev-1"],
                "kind": "auth",
                "host_retries": False,
                "next": "The login was refused. Repair the login first, then check the partial work and "
                "continue the same Member.",
                "continue": {
                    "dev-1": 'delegate_task(action="continue", subagent_id="sa-1", '
                    'message="swarm_read(seqs=[1]); check your partial work, then finish.")'
                },
                "another_route": {
                    "steps": "Only if it must use another route: secure its work, stop a pending retry, "
                    'retire it with swarm_admin(action="kill"), then enlist a new name and cite these posts '
                    "in its brief. The conversation is not copied.",
                    "posts": {"dev-1": [1, report["seq"]]},
                },
            },
        )

    def test_a_member_does_not_get_the_instructions_of_the_lead(self) -> None:
        self.start_team(2)
        self.end_failed("auth", 1)
        read = self.ctx.call_as_child(
            "swarm_read", {"status": True}, session_id="child-2", conversation_id=LEAD_CONV, task_id="sa-2"
        )
        self.assertIn("status", read)
        self.assertNotIn("failed_members", read["status"])


class TestTheHooksFailOpen(FailureCase):
    def test_malformed_payloads_change_nothing(self) -> None:
        self.start_team()
        for i, reason in enumerate((None, "", 7, ["auth"], {"auth": 1})):
            self.api_error(reason)
            self.turn_end(failure_class=reason)
            if i == 0:
                before = self.dump()  # the end of the turn ended the Run
        for hook in ("api_request_error", "post_api_request", "on_session_end"):
            for payload in ({}, {"session_id": None}, {"session_id": ["child-1"], "failed": True}):
                self.assertFalse(any(self.ctx.fire(hook, **payload)))
        self.assertEqual(self.dump(), before)
        self.stop()
        self.assertEqual(self.kinds(), [None])


if __name__ == "__main__":
    unittest.main()
