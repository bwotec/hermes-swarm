"""The model of a Run from its start: planned at the dispatch, chosen at the first turn, then requested."""

from __future__ import annotations

import copy
import json
import sqlite3
import unittest
from collections.abc import Callable, Iterator, Mapping
from contextlib import closing, contextmanager
from pathlib import Path
from typing import Any
from unittest import mock

from swarm_board import register
from swarm_board.api.handlers import ApiContext, dispatch
from swarm_board.core import SwarmDB
from swarm_board.core.redact import DEFAULT_AUDIT_JSON_MAX_BYTES
from swarm_board.hermes import hooks
from tests.hermes.fake_ctx import (
    FakePluginContext,
    post_api_request_payload,
    post_tool_call_payload,
    pre_api_request_payload,
    pre_llm_call_payload,
    subagent_stop_payload,
)
from tests.hermes.test_hooks import HookTestCase, _background

LEAD = "lead-711"
FAST = "claude-opus-5-6[1m]"
DEEP = "gpt-6.3-astra"
GENERAL = "example/general-1"
FALLBACK = "example/fallback-9"


def _option(name: str, model: str) -> dict[str, Any]:
    return {"name": name, "model": model, "description": f"{name} work", "provider": "example"}


def _routes(*options: dict[str, Any], default: str | None = "general") -> dict[str, Any]:
    settings = {"options": list(options), **({"default": default} if default else {})}
    return {"backend": "model_map", "backends": {"model_map": settings}}


TABLE = _routes(_option("general", GENERAL), _option("fast", FAST), _option("deep", DEEP))


class StartCase(HookTestCase):
    """One Swarm with @dev-1 on `fast`, @dev-2 on `deep` and @dev-3 without a route. Nobody was dispatched."""

    def setUp(self) -> None:
        super().setUp()
        for store in (hooks._ACTIVITY, hooks._ACTIVITY_RETRY_AT):
            cleaner = mock.patch.dict(store, clear=True)
            cleaner.start()
            self.addCleanup(cleaner.stop)
        self.sid = self.open_swarm()

    def open_swarm(self, lead: str = LEAD, ctx: FakePluginContext | None = None) -> str:
        used = ctx or self.ctx
        self.configure(TABLE, ctx=used)
        members = [
            {"name": "dev-1", "role": "worker", "option": "fast"},
            {"name": "dev-2", "role": "worker", "option": "deep"},
            {"name": "dev-3", "role": "worker"},
        ]
        args = {"action": "start", "title": "Models", "members": members}
        started = used.call_as_lead("swarm_admin", args, session_id=lead)
        self.assertTrue(started["ok"], started)
        return str(started["swarm_id"])

    def configure(
        self, delegation: dict[str, Any], mode: str = "routes", ctx: FakePluginContext | None = None
    ) -> None:
        used = ctx or self.ctx
        used.config = {"model": {"default": "lead-m"}, "delegation": copy.deepcopy(delegation)}
        used.set_setting("member_models", mode)

    def task(self, member: str, option: str | None = None, sid: str | None = None) -> dict[str, Any]:
        goal = f"[swarm:{sid or self.sid} member:{member}] Work."
        return {"goal": goal, **({"option": option} if option else {})}

    def send(
        self, *tasks: dict[str, Any], lead: str = LEAD, ctx: FakePluginContext | None = None
    ) -> dict[str, Any]:
        """The Lead calls `delegate_task`: the arguments that Hermes gets."""
        args, _ = (ctx or self.ctx).apply_tool_request(
            "delegate_task", {"tasks": list(tasks)}, session_id=lead, conversation_id=lead, task_id="turn"
        )
        assert isinstance(args, dict)
        return args

    def begin(self, i: int, member: str, lead: str = LEAD, sid: str | None = None, ctx: Any = None) -> None:
        self.ctx.clock.advance(5)
        goal = self.task(member, sid=sid)["goal"]
        self.assertFalse(any(self.spawn(f"sa-{i}", f"cs-{i}", parent=lead, goal=goal, ctx=ctx)))

    def start(self, i: int = 1, member: str = "dev-1") -> None:
        self.send(self.task(member))
        self.begin(i, member)

    def turn(self, model: Any = FAST, i: int = 1, ctx: Any = None, **changes: Any) -> None:
        payload = pre_llm_call_payload(session_id=f"cs-{i}", platform="subagent", task_id=f"sa-{i}")
        payload |= {"parent_session_id": LEAD, "model": model}
        self.assertFalse(any((ctx or self.ctx).fire("pre_llm_call", **{**payload, **changes})))

    def ask(self, model: Any = FAST, i: int = 1, ctx: Any = None, **changes: Any) -> None:
        payload = pre_api_request_payload(
            session_id=f"cs-{i}", task_id=f"sa-{i}", model=model, body={"reasoning_effort": "high"}
        )
        self.assertFalse(any((ctx or self.ctx).fire("pre_api_request", **{**payload, **changes})))

    def answer(self, model: Any = FAST, i: int = 1) -> None:
        self.ctx.clock.advance(5)
        payload = post_api_request_payload(session_id=f"cs-{i}", task_id=f"sa-{i}")
        payload |= {"model": model, "response_model": None, "started_at": self.ctx.clock() - 1}
        self.assertFalse(any(self.ctx.fire("post_api_request", **payload)))

    def use_tool(self, i: int = 1) -> None:
        payload = post_tool_call_payload(
            session_id=f"cs-{i}", task_id=f"sa-{i}", tool_name="terminal", args={}, result="{}"
        )
        self.assertFalse(any(self.ctx.fire("post_tool_call", **payload)))

    def stop(self, i: int = 1) -> None:
        payload = subagent_stop_payload(parent_session_id=LEAD, child_session_id=f"cs-{i}")
        self.ctx.fire("subagent_stop", **payload)

    def runs(self, sid: str | None = None, db_path: Path | None = None) -> list[dict[str, Any]]:
        context = ApiContext(db_path=db_path or self.db_path, clock=self.ctx.clock)
        found: list[dict[str, Any]] = dispatch(context, "GET", f"/swarms/{sid or self.sid}", {}).body["runs"]
        return found

    def shown(self, sid: str | None = None, db_path: Path | None = None) -> list[dict[str, str] | None]:
        """Who named which model of every Run, as the API gives it to the pane."""
        return [run.get("models") for run in self.runs(sid, db_path)]

    def events(self, action: str) -> list[dict[str, Any]]:
        with closing(sqlite3.connect(self.db_path)) as conn:
            sql = "SELECT detail_redacted_json FROM audit_events WHERE action = ? ORDER BY id"
            return [json.loads(row[0]) for row in conn.execute(sql, (action,))]

    @contextmanager
    def busy(self) -> Iterator[None]:
        with closing(sqlite3.connect(self.db_path, isolation_level=None)) as other:
            other.execute("BEGIN IMMEDIATE")
            yield
            other.execute("ROLLBACK")

    @contextmanager
    def waits(self) -> Iterator[list[int]]:
        """The longest wait in ms of each connection that a hook opens to write a fact it can do without."""
        seen: list[int] = []
        real = SwarmDB.__init__

        def init(db: SwarmDB, *args: Any, **kwargs: Any) -> None:
            if "busy_timeout_ms" in kwargs:
                seen.append(kwargs["busy_timeout_ms"])
            real(db, *args, **kwargs)

        with mock.patch.object(SwarmDB, "__init__", init):
            yield seen


class TestPlannedModel(StartCase):
    def test_a_started_run_has_the_model_of_its_route_before_any_turn_or_request(self) -> None:
        self.start()
        self.assertEqual(self.shown(), [{"planned": FAST}])
        (run,) = self.runs()
        rest = (run["model"], run["provider"], run["reasoning_effort"])
        self.assertEqual(rest, (None, None, None), "these belong to a request or a report")
        (started,) = self.events("run_start")
        self.assertEqual((started["run_id"], started["planned_model"]), (run["id"], FAST))
        self.assertEqual(self.events("run_request_model"), [], "nothing was asked yet")

    def test_the_start_and_its_model_are_one_write(self) -> None:
        self.send(self.task("dev-1"))
        commits: list[str] = []
        real = SwarmDB.write_transaction

        def write(db: SwarmDB, fn: Any, **kw: Any) -> Any:
            commits.append("write")
            return real(db, fn, **kw)

        with mock.patch.object(SwarmDB, "write_transaction", write):
            self.begin(1, "dev-1")
        self.assertEqual(len(commits), 2, "the child of the Lead, and the Run")
        self.assertEqual(self.shown(), [{"planned": FAST}])

    def test_a_table_that_changes_after_the_dispatch_changes_no_run(self) -> None:
        self.send(self.task("dev-1"))
        self.configure(_routes(_option("fast", DEEP)))
        self.begin(1, "dev-1")
        self.assertEqual(self.shown(), [{"planned": FAST}])
        self.configure(_routes(_option("general", DEEP)))
        self.assertEqual(self.shown(), [{"planned": FAST}])

    def test_a_task_without_an_option_has_the_model_of_the_default_route(self) -> None:
        self.start(3, "dev-3")
        self.assertEqual(self.shown(), [{"planned": GENERAL}])
        self.configure(TABLE, mode="subagents")
        self.start(1, "dev-1")
        self.assertEqual(self.shown()[1], {"planned": GENERAL}, "this mode removes the option")

    def test_what_the_plugin_cannot_know_is_not_guessed(self) -> None:
        twice = _routes(_option("fast", FAST), _option("fast", DEEP), default=None)
        cases: Mapping[str, dict[str, Any]] = {
            "no default route": _routes(_option("deep", DEEP), default=None),
            "a default route that is not configured": _routes(_option("deep", DEEP), default="gone"),
            "another backend": {**TABLE, "backend": "elsewhere"},
            "Hermes' own backend": {"model": DEEP},
            "a name with two models": twice,
            "an address in place of a name": _routes(_option("fast", "https://user:pw@host/m")),
        }
        for i, (title, delegation) in enumerate(cases.items(), start=1):
            with self.subTest(title):
                self.configure(delegation)
                self.start(1, "dev-1")
                self.assertEqual(self.shown()[-1], None)
                self.assertNotIn("planned_model", self.events("run_start")[-1])
                self.stop(1)
                with closing(sqlite3.connect(self.db_path)) as conn, conn:
                    conn.execute("UPDATE member_runs SET subagent_id = ?", (f"old-{i}",))

    def test_a_start_that_the_dispatch_did_not_prepare_has_no_model(self) -> None:
        self.begin(1, "dev-1")
        self.assertEqual(self.shown(), [None])

    def test_two_tasks_for_one_member_give_it_no_model(self) -> None:
        self.send(self.task("dev-1", "fast"), self.task("dev-1", "deep"))
        self.begin(1, "dev-1")
        self.assertEqual(self.shown(), [None])

    def acknowledge(self, option: str | None, i: int = 1) -> None:
        args = {"tasks": [self.task("dev-1", option)]}
        payload = post_tool_call_payload(
            session_id=LEAD, tool_name="delegate_task", args=args, result=_background("d-1", [f"sa-{i}"])
        )
        self.ctx.fire("post_tool_call", **payload)

    def test_the_answer_of_the_dispatch_keeps_the_model_of_the_same_route(self) -> None:
        self.start()
        self.acknowledge("fast")
        self.assertEqual(self.shown(), [{"planned": FAST}])

    def test_a_route_that_another_plugin_changed_takes_the_planned_model_with_it(self) -> None:
        for option in ("deep", None):
            with self.subTest(option=option):
                self.start()
                self.acknowledge(option)
                (run,) = self.runs()[-1:]
                self.assertEqual((run["requested_option"], run["model"]), (option, None))
                self.assertNotIn("models", run)
                self.assertTrue(run["route_settled"])
                self.ctx.call_as_lead("swarm_admin", {"action": "close", "summary": "."}, session_id=LEAD)
                self.sid = self.open_swarm()

    def test_an_option_that_only_the_answer_has_takes_the_default_model_away(self) -> None:
        self.start(3, "dev-3")
        args = {"tasks": [self.task("dev-3", "deep")]}
        payload = post_tool_call_payload(
            session_id=LEAD, tool_name="delegate_task", args=args, result=_background("d-1", ["sa-3"])
        )
        self.ctx.fire("post_tool_call", **payload)
        self.assertEqual(self.shown(), [None])

    def test_a_start_without_room_for_the_model_keeps_its_other_facts(self) -> None:
        self.send(self.task("dev-1"))
        rest = {"run_id": 1, "subagent_id": "", "child_session_id": "cs-1", "delegation_id": None}
        size = len(json.dumps({**rest, "route_settled": True}, separators=(",", ":")))
        long_id = "s" * (DEFAULT_AUDIT_JSON_MAX_BYTES - size)  # full without the model
        goal = self.task("dev-1")["goal"]
        self.spawn(long_id, "cs-1", parent=LEAD, goal=goal)
        (run,) = self.runs()
        self.assertEqual((run["subagent_id"], run["requested_option"]), (long_id, "fast"))
        (started,) = self.events("run_start")
        self.assertEqual(started, {**rest, "subagent_id": long_id, "route_settled": True})

    def test_the_model_gives_way_to_the_process_that_announced_the_start(self) -> None:
        self.send(self.task("dev-1"))
        self.spawn(
            "s" * (DEFAULT_AUDIT_JSON_MAX_BYTES - 150), "cs-1", parent=LEAD, goal=self.task("dev-1")["goal"]
        )
        (started,) = self.events("run_start")
        self.assertEqual((started["run_id"], len(started["process"])), (1, 16))
        self.assertNotIn("planned_model", started)

    def test_the_status_of_the_lead_has_it(self) -> None:
        self.start()
        status = self.ctx.call_as_lead("swarm_admin", {"action": "status"}, session_id=LEAD)
        rows = {row["name"]: row.get("models") for row in status["roster"]}
        self.assertEqual((rows["dev-1"], rows["dev-2"]), ({"planned": FAST}, None))


class TestFirstTurn(StartCase):
    def test_the_first_turn_records_what_the_host_chose_before_any_request(self) -> None:
        self.begin(1, "dev-1")
        self.turn(DEEP)
        self.assertEqual(self.shown(), [{"chosen_by_host": DEEP}])
        self.assertEqual(self.events("run_request_model"), [])
        self.assertEqual(self.events("run_model_names"), [], "it did not come with an answer")

    def test_what_the_host_chose_wins_over_the_plan_and_the_request_over_both(self) -> None:
        self.start()
        self.turn(DEEP)
        self.assertEqual(self.shown(), [{"chosen_by_host": DEEP}])
        self.ask(GENERAL)
        self.assertEqual(self.shown(), [{"requested": GENERAL}])
        self.answer(FALLBACK)
        self.assertEqual(self.shown(), [{"requested": GENERAL, "reported_by_host": FALLBACK}])

    def test_only_the_first_turn_counts_so_a_fallback_is_never_what_was_asked_for(self) -> None:
        self.start()
        self.turn(FAST)
        self.turn(FALLBACK)
        self.assertEqual(self.shown(), [{"chosen_by_host": FAST}])
        self.ask(FAST)
        self.turn(FALLBACK)
        self.assertEqual(self.shown(), [{"requested": FAST}])
        self.assertNotIn(FALLBACK, "".join(self.dump()))

    def test_a_turn_after_the_first_request_is_not_the_first(self) -> None:
        self.start()
        self.ask("not a name")
        self.turn(FALLBACK)
        self.assertEqual(self.shown(), [{"planned": FAST}])

    def test_a_malformed_name_leaves_what_is_known(self) -> None:
        self.start()
        self.turn("https://user:pw@host/m")
        self.assertEqual(self.shown(), [{"planned": FAST}])
        self.assertEqual(self.events("run_turn_model"), [])

    def test_another_task_or_session_records_nothing(self) -> None:
        self.start()
        before = self.dump()
        self.turn(DEEP, task_id="sa-9")
        self.turn(DEEP, session_id="cs-9")
        self.assertEqual(self.dump(), before)

    def test_a_continued_run_takes_nothing_from_the_one_before(self) -> None:
        self.start()
        self.ask(FAST)
        self.answer(FAST)
        self.stop()
        self.send(self.task("dev-1"))
        self.begin(1, "dev-1")
        (_, second) = self.runs()
        self.assertEqual((second["model"], second["reasoning_effort"]), (None, None))
        self.assertNotIn("models", second)
        self.turn(DEEP)
        self.assertEqual(self.shown()[1], {"chosen_by_host": DEEP})
        self.assertIsNone(self.runs()[1]["reasoning_effort"])

    def test_a_replaced_member_and_the_new_one_keep_their_own_model(self) -> None:
        self.start()
        self.turn(FAST)
        self.stop()
        with closing(sqlite3.connect(self.db_path)) as conn, conn:
            conn.execute("UPDATE members SET run_state = 'planned', subagent_id = NULL WHERE name = 'dev-1'")
            conn.execute("DELETE FROM audit_events WHERE action = 'member_dispatch'")
        self.send(self.task("dev-1", "deep"))
        self.begin(2, "dev-1")
        self.assertEqual(self.shown(), [{"chosen_by_host": FAST}, {"planned": DEEP}])
        self.turn(FALLBACK, i=1)
        self.assertEqual(self.shown()[1], {"planned": DEEP})


class TestApart(StartCase):
    def test_two_swarms_of_one_store_keep_their_models_apart(self) -> None:
        other = self.open_swarm(lead="lead-2")
        self.send(self.task("dev-1", "fast"))
        self.send(self.task("dev-1", "deep", sid=other), lead="lead-2")
        self.begin(2, "dev-1", lead="lead-2", sid=other)
        self.begin(1, "dev-1")
        self.assertEqual(self.shown(), [{"planned": FAST}])
        self.assertEqual(self.shown(other), [{"planned": DEEP}])
        self.turn(GENERAL, i=2)
        self.assertEqual(self.shown(), [{"planned": FAST}])
        self.assertEqual(self.shown(other), [{"chosen_by_host": GENERAL}])

    def test_two_profiles_with_the_same_ids_keep_their_models_apart(self) -> None:
        path = self.root / "other" / "swarm.db"
        path.parent.mkdir()
        ctx = FakePluginContext(db_path=path, profile_name="other", clock=self.ctx.clock)
        register(ctx)
        with closing(sqlite3.connect(self.db_path)) as src, closing(sqlite3.connect(path)) as dst:
            src.backup(dst)
        self.configure(_routes(_option("fast", DEEP)), ctx=ctx)
        self.send(self.task("dev-1"))
        self.send(self.task("dev-1"), ctx=ctx)
        self.begin(1, "dev-1", ctx=ctx)
        self.begin(1, "dev-1")
        self.assertEqual(self.shown(), [{"planned": FAST}])
        self.assertEqual(self.shown(db_path=path), [{"planned": DEEP}])
        with self.busy():
            self.ask("example/a")
        self.ask("example/b", ctx=ctx)
        self.use_tool()
        self.assertEqual(self.shown(), [{"requested": "example/a"}])
        self.assertEqual(self.shown(db_path=path), [{"requested": "example/b"}])


class TestBusyStore(StartCase):
    def test_a_request_that_found_the_store_busy_is_kept_until_the_next_event(self) -> None:
        events: Mapping[str, Callable[[], None]] = {
            "a tool call": self.use_tool,
            "an answer": lambda: self.answer(FALLBACK),
            "another request": lambda: self.ask(FALLBACK, request={"_truncated": True}),
            "another turn": lambda: self.turn(FALLBACK),
        }
        for i, (title, later) in enumerate(events.items()):
            with self.subTest(title):
                self.begin(1, "dev-1")
                with self.busy():
                    self.ask(FAST, provider="example")
                self.assertEqual(self.shown()[i], None)
                later()
                run = self.runs()[i]
                self.assertEqual(
                    (run["model"], run["provider"], run["reasoning_effort"]), (FAST, "example", "high")
                )
                self.assertEqual(run["models"]["requested"], FAST)
                self.stop()

    def test_it_is_tried_at_every_event_until_it_is_stored_and_then_no_more(self) -> None:
        self.begin(1, "dev-1")
        skipped = hooks.optional_writes_skipped()
        with self.busy():
            self.ask(FAST)
            for _ in range(5):
                self.ask(FAST)
        self.assertEqual(hooks.optional_writes_skipped(), skipped + 6)
        self.ask(FAST)
        self.assertEqual(self.shown(), [{"requested": FAST}])
        before = self.dump()
        with self.waits() as seen:
            self.ask(FALLBACK)
            self.turn(FALLBACK, task_id="sa-other")
        self.assertEqual(seen, [], "the store is not even opened")
        self.assertEqual(self.dump(), before)

    def test_only_the_write_of_the_first_request_waits(self) -> None:
        self.begin(1, "dev-1")
        with self.busy(), self.waits() as first_turn:
            self.turn(FAST)
        self.assertEqual([wait for wait in first_turn if wait], [50], "the read of its open requests")
        self.assertEqual(first_turn.count(0), 1)
        with self.busy(), self.waits() as request:
            self.ask(FAST)
        self.assertEqual(request, [50])
        with self.busy(), self.waits() as later:
            self.ask(FAST)
        self.assertEqual(later, [0])
        with self.busy(), self.waits() as answered:
            self.answer(FAST)
        self.assertEqual(sorted(answered), [0, 50], "the names of the answer wait as before")

    def test_the_name_of_a_busy_first_turn_is_kept_too(self) -> None:
        self.begin(1, "dev-1")
        with self.busy():
            self.turn(FAST)
        self.assertEqual(self.shown(), [None])
        self.turn(FALLBACK)
        self.assertEqual(self.shown(), [{"chosen_by_host": FAST}])

    def test_a_malformed_first_request_keeps_the_name_of_the_turn(self) -> None:
        self.begin(1, "dev-1")
        with self.busy():
            self.turn(FAST)
        self.ask(None)
        self.assertEqual(self.shown(), [{"chosen_by_host": FAST}])
        self.ask(FALLBACK)
        self.assertEqual(self.shown(), [{"chosen_by_host": FAST}], "it is not the first request")

    def test_a_truncated_body_gives_the_model_without_an_effort(self) -> None:
        self.begin(1, "dev-1")
        self.ask(FAST, request={"_truncated": True})
        (run,) = self.runs()
        self.assertEqual((run["model"], run["reasoning_effort"]), (FAST, None))

    def test_after_the_end_nothing_is_tried_again(self) -> None:
        self.begin(1, "dev-1")
        with self.busy():
            self.ask(FAST)
        self.stop()
        before = self.dump()
        self.use_tool()
        self.answer(DEEP)
        self.assertEqual(self.dump(), before)

    def test_the_next_run_never_gets_the_name_that_waited_for_the_one_before(self) -> None:
        self.begin(1, "dev-1")
        with self.busy():
            self.ask(FAST)
        self.begin(1, "dev-1")
        self.use_tool()
        self.assertEqual(self.shown(), [None, None])
        self.ask(DEEP)
        self.assertEqual(self.shown(), [None, {"requested": DEEP}])

    def test_a_closed_swarm_ends_it_without_an_error(self) -> None:
        self.begin(1, "dev-1")
        with self.busy():
            self.ask(FAST)
        self.ctx.call_as_lead("swarm_admin", {"action": "close", "summary": "."}, session_id=LEAD)
        before = self.dump()
        with self.assertNoLogs(hooks.logger, "DEBUG"):
            self.use_tool()
        self.assertEqual(self.dump(), before)

    def test_only_an_answer_is_shown_as_an_answer(self) -> None:
        self.begin(1, "dev-1")
        with self.busy():
            self.ask("not a name")
        self.answer(FALLBACK)
        self.assertEqual(self.shown(), [{"reported_by_host": FALLBACK}])

    def test_a_run_that_was_already_open_when_the_plugin_loaded_records_no_first_name(self) -> None:
        self.start()
        hooks._ACTIVITY.clear()
        hooks._ACTIVITY_RETRY_AT.clear()
        self.use_tool()
        self.turn(FALLBACK)
        self.ask(FALLBACK)
        self.assertEqual(self.shown(), [{"planned": FAST}])


if __name__ == "__main__":
    unittest.main()
