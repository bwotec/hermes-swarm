"""The model asked for, the one the host reports and the name in the answer, for the exact Run."""

from __future__ import annotations

import json
import sqlite3
import unittest
from collections.abc import Iterator
from contextlib import closing, contextmanager
from typing import Any
from unittest.mock import patch

from swarm_board.api.handlers import ApiContext, dispatch
from swarm_board.core import SwarmBoard, SwarmDB
from swarm_board.hermes import hooks
from tests.hermes.fake_ctx import (
    api_request_error_payload,
    post_api_request_payload,
    post_tool_call_payload,
    pre_api_request_payload,
    subagent_stop_payload,
)
from tests.hermes.test_hooks import LEAD, LEAD_CONV, HookTestCase

ASKED = "claude-opus-5-5[1m]"
FALLBACK = "gpt-6.3-astra"


class ModelCase(HookTestCase):
    """One Swarm with a running Member, @dev-1."""

    def setUp(self) -> None:
        super().setUp()
        for store in (hooks._ACTIVITY, hooks._ACTIVITY_RETRY_AT):
            cleaner = patch.dict(store, clear=True)
            cleaner.start()
            self.addCleanup(cleaner.stop)
        members = [{"name": name, "role": "worker", "option": "code"} for name in ("dev-1", "dev-2")]
        self.sid = str(self.admin("start", title="Models", members=members)["swarm_id"])
        self.run_member()

    def admin(self, action: str, **args: Any) -> dict[str, Any]:
        result = self.ctx.call_as_lead(
            "swarm_admin", {"action": action, **args}, session_id=LEAD, conversation_id=LEAD_CONV
        )
        self.assertTrue(result["ok"], result)
        return result

    def run_member(self, i: int = 1) -> None:
        self.ctx.clock.advance(5)
        self.spawn(f"sa-{i}", f"child-{i}", goal=f"[swarm:{self.sid} member:dev-{i}] Work.")

    def ask(self, model: str = ASKED, i: int = 1) -> None:
        payload = pre_api_request_payload(session_id=f"child-{i}", task_id=f"sa-{i}", model=model)
        self.assertFalse(any(self.ctx.fire("pre_api_request", **payload)))

    def answer(self, host: Any = ASKED, provider: Any = None, i: int = 1, **changes: Any) -> None:
        self.ctx.clock.advance(5)
        payload = post_api_request_payload(session_id=f"child-{i}", task_id=f"sa-{i}")
        payload |= {"model": host, "response_model": provider, "started_at": self.ctx.clock() - 1}
        self.assertFalse(any(self.ctx.fire("post_api_request", **{**payload, **changes})))

    def stop(self, i: int = 1) -> None:
        payload = subagent_stop_payload(parent_session_id=LEAD, child_session_id=f"child-{i}")
        self.ctx.fire("subagent_stop", **payload)

    def check_in(self, session: str = "child-1") -> None:
        self.ctx.clock.advance(5)
        result = self.checkin("dev-1", "sa-1", session, swarm_id=self.sid)
        self.assertTrue(result["ok"], result)

    def restore(self) -> None:
        """What the first tool call after a restart does."""
        hooks._ACTIVITY.clear()
        hooks._ACTIVITY_RETRY_AT.clear()
        self.ctx.fire("post_tool_call", session_id="child-1", task_id="sa-1", tool_name="terminal")

    def models(self, i: int = 1) -> dict[str, str] | None:
        rows = {row["name"]: row for row in self.admin("status")["roster"]}
        found: dict[str, str] | None = rows[f"dev-{i}"].get("models")
        return found

    def api_runs(self) -> list[dict[str, Any]]:
        context = ApiContext(db_path=self.db_path, clock=self.ctx.clock)
        runs: list[dict[str, Any]] = dispatch(context, "GET", f"/swarms/{self.sid}", {}).body["runs"]
        return runs

    def kept(self) -> list[dict[str, Any]]:
        with closing(sqlite3.connect(self.db_path)) as conn:
            rows = conn.execute(
                "SELECT detail_redacted_json FROM audit_events WHERE action = 'run_model_names' ORDER BY id"
            )
            return [json.loads(row[0]) for row in rows]


class TestThreeFacts(ModelCase):
    def test_the_status_says_who_named_each_model(self) -> None:
        self.ask()
        self.answer(ASKED, "claude-opus-5-5-20261001")
        self.assertEqual(
            self.models(),
            {
                "requested": ASKED,
                "reported_by_host": ASKED,
                "named_by_provider": "claude-opus-5-5-20261001",
            },
        )

    def test_a_fallback_is_visible_with_the_first_and_the_latest_name(self) -> None:
        self.ask()
        self.answer(ASKED, "example/one")
        self.answer(FALLBACK, "example/two")
        self.answer("example/third", "example/three")
        seen = {
            "requested": ASKED,
            "reported_by_host": "example/third",
            "reported_by_host_first": ASKED,
            "named_by_provider": "example/three",
            "named_by_provider_first": "example/one",
        }
        self.assertEqual(self.models(), seen)
        self.assertEqual(len(self.kept()), 1, "the name in the middle is not kept")
        self.assertNotIn(FALLBACK, json.dumps(self.kept()))
        self.answer(ASKED, "example/one")
        self.assertEqual(
            self.models(), {"requested": ASKED, "reported_by_host": ASKED, "named_by_provider": "example/one"}
        )

    def test_a_blank_or_malformed_name_is_ignored(self) -> None:
        self.answer(ASKED, "example/one")
        before = self.dump()
        for bad in (None, "", "  ", 7, ["x"], "https://user:pw@host/m", "a b", "a\nb", "x" * 201):
            with self.subTest(bad=bad):
                self.answer(bad, bad)
        self.assertEqual(self.dump(), before)
        self.assertEqual(self.models(), {"reported_by_host": ASKED, "named_by_provider": "example/one"})

    def test_a_name_that_the_host_wrote_itself_is_not_given_to_the_provider(self) -> None:
        self.answer(ASKED, "example/one", api_mode="anthropic_messages")
        self.assertIn("named_by_provider", self.models() or {})
        routes: tuple[dict[str, Any], ...] = (
            {"api_mode": "codex_responses"},
            {"api_mode": "bedrock_converse"},
            {"api_mode": ""},
            {"base_url": "acp://copilot"},
            {"base_url": "process://local-agent"},
        )
        for i, route in enumerate(routes):
            with self.subTest(route=route):
                self.run_member()
                self.answer(f"example/host-{i}", f"example/host-{i}", **route)
                self.assertEqual(self.models(), {"reported_by_host": f"example/host-{i}"})


class TestTheExactRun(ModelCase):
    def test_a_new_run_starts_without_the_names_of_the_one_before(self) -> None:
        self.answer(ASKED)
        self.stop()
        self.run_member()
        self.assertIsNone(self.models())
        self.answer(FALLBACK)
        self.assertEqual([detail["reported_by_host"] for detail in self.kept()], [ASKED, FALLBACK])
        self.assertEqual(len({detail["run_id"] for detail in self.kept()}), 2)

    def test_a_late_answer_of_an_earlier_run_changes_nothing(self) -> None:
        began = self.ctx.clock()
        self.run_member()
        before = self.dump()
        self.answer(FALLBACK, started_at=began)
        self.assertEqual(self.dump(), before)
        self.answer(ASKED)
        self.assertEqual(self.models(), {"reported_by_host": ASKED})

    def assert_only_newer_requests_count(self, began: float) -> None:
        """``began`` is the start of a request of the ended Run. The open one has no name yet."""
        empty = self.dump()
        self.answer(ASKED, "example/one", started_at=began)
        self.assertEqual(self.dump(), empty, "before the first name of the open Run")
        self.answer(FALLBACK, "example/two")
        before = self.dump()
        self.answer(ASKED, "example/one", started_at=began)
        self.assertEqual(self.dump(), before, "after it")
        self.answer(FALLBACK, "example/two")
        self.assertEqual(self.dump(), before)
        self.assertEqual(self.models(), {"reported_by_host": FALLBACK, "named_by_provider": "example/two"})

    def test_a_late_answer_changes_nothing_after_a_check_in(self) -> None:
        began = self.ctx.clock()
        self.stop()
        self.check_in()
        self.assert_only_newer_requests_count(began)

    def test_a_late_answer_changes_nothing_after_the_activity_was_restored(self) -> None:
        began = self.ctx.clock()
        self.run_member()
        self.restore()
        self.assert_only_newer_requests_count(began)

    def test_an_answer_without_a_start_time_still_counts_for_the_open_run(self) -> None:
        for name, recover in (("a", self.check_in), ("b", self.restore)):
            with self.subTest(recover=recover.__name__):
                self.stop()
                self.run_member()
                hooks._ACTIVITY.clear()
                recover()
                self.answer(f"example/{name}", started_at=None)
                self.assertEqual(self.models(), {"reported_by_host": f"example/{name}"})

    def test_a_check_in_opens_the_next_run_when_the_end_was_seen_elsewhere(self) -> None:
        self.answer(ASKED)
        self.core().finish_member_run("child-1")
        self.check_in()
        self.answer(FALLBACK)
        self.assertEqual(self.models(), {"reported_by_host": FALLBACK})
        self.assertEqual([detail["reported_by_host"] for detail in self.kept()], [ASKED, FALLBACK])

    def test_a_repeated_check_in_keeps_the_run_and_its_names(self) -> None:
        self.answer(ASKED)
        self.check_in()
        before = self.dump()
        with patch.object(hooks, "_run_optional_write") as write:
            self.answer(ASKED)
        self.assertEqual(write.call_count, 0)
        self.assertEqual(self.dump(), before)

    def test_a_session_without_a_run_of_its_own_records_no_name(self) -> None:
        self.check_in("child-9")
        before = self.dump()
        with patch.object(hooks, "_run_optional_write") as write:
            self.answer(FALLBACK, session_id="child-9")
        self.assertEqual(write.call_count, 0)
        self.assertEqual(self.dump(), before)

    def test_a_check_in_whose_run_cannot_be_read_still_succeeds_and_records_no_name(self) -> None:
        self.stop()
        with patch.object(SwarmBoard, "open_activity_runs", side_effect=RuntimeError("broken")):
            self.check_in()
        before = self.dump()
        self.answer(FALLBACK)
        self.assertEqual(self.dump(), before)

    def test_a_run_that_starts_during_a_check_in_keeps_its_place(self) -> None:
        self.stop()
        real = SwarmBoard.open_activity_runs

        def then_continued(board: SwarmBoard, session: str | None = None) -> Any:
            runs = real(board, session)
            self.run_member()
            return runs

        with patch.object(SwarmBoard, "open_activity_runs", then_continued):
            self.check_in()
        self.answer(FALLBACK)
        self.assertEqual(self.models(), {"reported_by_host": FALLBACK})

    def test_a_late_answer_does_not_clear_why_the_open_run_fails(self) -> None:
        began = self.ctx.clock()
        self.run_member()
        error = api_request_error_payload(session_id="child-1", task_id="sa-1", reason="billing")
        self.ctx.fire("api_request_error", **error)
        ((_, entry),) = hooks._ACTIVITY.items()
        seen = entry.failure
        self.assertIsNotNone(seen)
        self.answer(FALLBACK, started_at=began)
        self.assertEqual(entry.failure, seen)
        self.answer(ASKED)
        self.assertIsNone(entry.failure)

    def test_a_run_that_starts_during_the_write_does_not_get_the_name(self) -> None:
        real = hooks._run_optional_write

        def continued_first(ctx: Any, fn: Any) -> None:
            self.run_member()
            real(ctx, fn)

        with patch.object(hooks, "_run_optional_write", continued_first):
            self.answer(FALLBACK)
        self.assertEqual(self.kept(), [])

    def test_other_sessions_tasks_and_ended_runs_change_nothing(self) -> None:
        self.run_member(2)
        before = self.dump()
        self.answer(FALLBACK, session_id="other")
        self.answer(FALLBACK, session_id=LEAD)
        self.answer(FALLBACK, task_id="sa-2")
        self.stop()
        ended = self.dump()
        self.answer(FALLBACK)
        self.assertEqual(self.dump(), ended)
        self.assertNotEqual(before, ended)
        self.assertEqual(self.kept(), [])

    def test_after_a_restart_the_stored_names_go_on(self) -> None:
        self.answer(ASKED)
        self.restore()
        before = self.dump()
        self.answer(ASKED)
        self.assertEqual(self.dump(), before)
        self.answer(FALLBACK)
        self.assertEqual(self.models(), {"reported_by_host": FALLBACK, "reported_by_host_first": ASKED})


class TestTheHotPath(ModelCase):
    @contextmanager
    def statements(self) -> Iterator[list[str]]:
        seen: list[str] = []
        real = sqlite3.connect

        def connect(*args: Any, **kwargs: Any) -> sqlite3.Connection:
            conn: sqlite3.Connection = real(*args, **kwargs)
            conn.set_trace_callback(seen.append)
            return conn

        with patch.object(sqlite3, "connect", connect):
            yield seen

    def test_fifty_answers_with_the_same_names_write_once(self) -> None:
        with self.statements() as first:
            self.answer(ASKED, "example/one")
        writes = [s for s in first if s.startswith(("INSERT", "UPDATE", "DELETE"))]
        self.assertEqual(
            [s.split("(")[0].split(" SET ")[0] for s in writes],
            ["INSERT INTO audit_events ", "UPDATE swarms"],
        )
        with self.statements() as later:
            for _ in range(49):
                self.answer(ASKED, "example/one")
        self.assertEqual(later, [], "not one statement, not even a read")
        with self.statements() as changed:
            self.answer(FALLBACK, "example/one")
        writes = [s for s in changed if s.startswith(("INSERT", "UPDATE", "DELETE"))]
        self.assertEqual([s.split(" SET ")[0] for s in writes], ["UPDATE audit_events", "UPDATE swarms"])

    def test_a_busy_store_does_not_hold_the_turn_and_the_next_answer_tries_again(self) -> None:
        skipped = hooks.optional_writes_skipped()
        timeouts: list[int] = []
        real = SwarmDB.__init__

        def init(db: SwarmDB, *args: Any, **kwargs: Any) -> None:
            timeouts.append(kwargs["busy_timeout_ms"])
            real(db, *args, **kwargs)

        with closing(sqlite3.connect(self.db_path, isolation_level=None)) as other:
            other.execute("BEGIN IMMEDIATE")
            with patch.object(SwarmDB, "__init__", init):
                self.answer(ASKED)
            other.execute("ROLLBACK")
        self.assertEqual(timeouts, [50])
        self.assertEqual(hooks.optional_writes_skipped(), skipped + 1)
        self.assertEqual(self.kept(), [])
        self.answer(ASKED)
        self.assertEqual(self.models(), {"reported_by_host": ASKED})

    def test_no_payload_and_no_broken_store_raises(self) -> None:
        for payload in (
            {},
            {"session_id": "child-1", "task_id": "sa-1"},
            {"session_id": 3, "model": object()},
        ):
            self.assertEqual(self.ctx.fire("post_api_request", **payload), [None])
        with patch.object(hooks, "_optional_board", side_effect=RuntimeError("broken")):
            self.answer(ASKED)
        self.answer(ASKED, started_at="yesterday", base_url=9, api_mode=None)
        self.assertEqual(self.models(), {"reported_by_host": ASKED})

    def test_a_name_does_not_count_as_activity_on_the_board(self) -> None:
        before = self.core().get_swarm(self.sid)
        self.answer(ASKED)
        after = self.core().get_swarm(self.sid)
        assert before is not None and after is not None
        self.assertEqual((after.updated_at, after.rev), (before.updated_at, before.rev + 1))


class TestWhatOlderStoresAndHostsHave(ModelCase):
    def report(self, model: str) -> None:
        self.ctx.fire(
            "post_tool_call",
            **post_tool_call_payload(
                session_id=LEAD,
                conversation_id=LEAD_CONV,
                tool_name="delegate_task",
                args={"action": "list"},
                result=json.dumps({"action": "list", "subagents": [{"subagent_id": "sa-1", "model": model}]}),
            ),
        )

    def test_each_run_shows_only_what_it_has(self) -> None:
        self.assertIsNone(self.models(), "no name yet")
        self.ask()
        self.assertEqual(self.models(), {"requested": ASKED})
        self.report("example/listed")
        self.assertEqual(self.models(), {"requested": ASKED, "reported_by_host": "example/listed"})
        self.answer(FALLBACK)
        self.assertEqual(self.models(), {"requested": ASKED, "reported_by_host": FALLBACK})

    def test_the_api_adds_the_names_and_keeps_the_fields_it_had(self) -> None:
        (run,) = self.api_runs()
        self.assertNotIn("models", run)
        self.ask()
        (asked,) = self.api_runs()
        self.assertEqual(asked.pop("models"), {"requested": ASKED})
        self.answer(FALLBACK, "example/two")
        (answered,) = self.api_runs()
        self.assertEqual(
            answered.pop("models"),
            {"requested": ASKED, "reported_by_host": FALLBACK, "named_by_provider": "example/two"},
        )
        self.assertEqual(answered, asked)
        self.assertEqual(answered["model"], ASKED)


if __name__ == "__main__":
    unittest.main()
