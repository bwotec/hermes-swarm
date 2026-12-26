"""The kind of the last action, from the registered hook through SQLite to the detail and Raw routes."""

from __future__ import annotations

import json
import sqlite3
from contextlib import closing
from pathlib import Path
from typing import Any
from unittest.mock import patch

from swarm_board import register
from swarm_board.api.handlers import ApiContext, dispatch
from swarm_board.hermes import hooks
from tests.core.test_run_lookup_index import _traced_statements
from tests.hermes.fake_ctx import FakePluginContext, post_tool_call_payload, subagent_stop_payload
from tests.hermes.test_hooks import LEAD, HookTestCase

SETTING = "show_last_action"
TASK = "sa-0-impl"
MARK = "MARKER-7f3a"


class LastActionCase(HookTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.sid = self.start_swarm()
        self.goal = f"[swarm:{self.sid} member:impl-1] Work"
        self.spawn(TASK, "child", goal=self.goal)

    def turn(self, value: Any) -> None:
        self.ctx.set_setting(SETTING, value)

    def tool(self, name: Any = "terminal", **changes: Any) -> None:
        payload = post_tool_call_payload(session_id="child", tool_name=name, args={}, result="", task_id=TASK)
        self.assertEqual(self.ctx.fire("post_tool_call", **{**payload, **changes}), [None])

    def later(self, name: Any = "terminal", seconds: int = 60) -> int:
        self.ctx.clock.advance(seconds)
        self.tool(name)
        return int(self.ctx.clock())

    def get(self, path: str = "", **query: str) -> dict[str, Any]:
        ctx = ApiContext(db_path=self.db_path, clock=self.ctx.clock, config_reader=lambda: self.ctx.config)
        response = dispatch(ctx, "GET", f"/swarms/{self.sid}{path}", query)
        self.assertEqual(response.status, 200, response.body)
        return dict(response.body)

    def row(self, name: str = "impl-1", **query: str) -> dict[str, Any]:
        rows = self.get(**query)["overview"]["members"]
        return next(dict(row) for row in rows if row["name"] == name)

    def stored(self) -> list[Any]:
        with closing(sqlite3.connect(self.db_path)) as conn:
            return [row[0] for row in conn.execute("SELECT summary_redacted FROM member_runs ORDER BY id")]

    def stop(self) -> None:
        self.ctx.fire(
            "subagent_stop", **subagent_stop_payload(parent_session_id=LEAD, child_session_id="child")
        )


class TestTheKindOfAWorkingMember(LastActionCase):
    def test_it_is_sent_with_the_time_of_the_action(self) -> None:
        self.turn(True)
        self.assertEqual(self.row()["last_action"], {"kind": None, "at": None}, "before the first step")
        for tool, kind in (("patch", "edit"), ("swarm_post", "board"), ("mcp__files__read_file", "other")):
            with self.subTest(tool=tool):
                at = self.later(tool)
                self.ctx.clock.advance(10)
                self.assertEqual(self.row()["last_action"], {"kind": kind, "at": at})
        self.assertIs(self.get()["overview"]["actions"], True)

    def test_an_unchanged_answer_carries_it_too(self) -> None:
        self.turn(True)
        at = self.later("read_file")
        detail = self.get()
        again = self.get(rev=str(detail["rev"]), since=str(detail["head_seq"]))
        self.assertTrue(again["unchanged"])
        self.assertEqual(again["overview"], detail["overview"])
        self.assertEqual(self.row()["last_action"], {"kind": "read", "at": at})

    def test_only_a_working_row_has_the_field(self) -> None:
        self.turn(True)
        self.later()
        self.assertNotIn("last_action", self.row("coordinator"))
        self.assertNotIn("last_action", self.row("rev-1"), "never dispatched")

    def test_it_survives_a_restart(self) -> None:
        self.turn(True)
        at = self.later("search_files")
        self.ctx.clock.advance(20)
        restarted = FakePluginContext(db_path=self.db_path, config=self.ctx.config, clock=self.ctx.clock)
        register(restarted)
        self.ctx = restarted
        with (
            patch.dict(hooks._ACTIVITY, clear=True),
            patch.dict(hooks._ACTIVITY_RETRY_AT, clear=True),
        ):
            self.assertEqual(self.row()["last_action"], {"kind": "search", "at": at})
            self.assertEqual(self.later("patch"), int(self.ctx.clock()))
            self.assertEqual(self.row()["last_action"], {"kind": "edit", "at": int(self.ctx.clock())})


class TestTheSetting(LastActionCase):
    def calls(self) -> list[str]:
        """One script of calls and stops, with every answer of the API, as JSON text."""
        answers = []
        for name in ("read_file", "patch", "mcp__files__read_file", "swarm_read"):
            self.later(name, 45)
            answers += [json.dumps(self.get(path)) for path in ("", "/raw")]
        self.stop()
        return [*answers, json.dumps(self.get())]

    def test_off_differs_from_on_only_in_that_one_column(self) -> None:
        """The same Swarm, copied before the calls, goes through them with the setting on and off."""
        seed = Path(self.db_path).read_bytes()
        started = self.ctx.clock.now
        seen: dict[str, tuple[list[str], list[str]]] = {}
        for label, value in (("missing", None), ("off", False), ("on", True)):
            for side in self.db_path.parent.glob("swarm.db*"):
                side.unlink()
            self.db_path.write_bytes(seed)
            self.ctx.clock.now = started
            self.ctx.config.clear()
            if value is not None:
                self.turn(value)
            with (
                patch.dict(hooks._ACTIVITY, clear=True),
                patch.dict(hooks._ACTIVITY_RETRY_AT, clear=True),
            ):
                self.tool("patch")
                open_run = self.dump()
                seen[label] = (open_run, self.calls() + self.dump())
        self.assertEqual(seen["on"], seen["missing"])
        changed = [pair for pair in zip(seen["off"][0], seen["on"][0], strict=True) if pair[0] != pair[1]]
        self.assertEqual(len(changed), 1, changed)
        off, on = changed[0]
        self.assertTrue(on.startswith('INSERT INTO "member_runs"'), on)
        self.assertEqual(on.replace("'edit'", "NULL"), off)
        answers = "".join(seen["off"][1])
        for field in ('"last_action', '"actions"'):
            self.assertIs(field in answers, False, field)

    def test_without_a_stored_value_it_is_on(self) -> None:
        at = self.later("patch")
        self.assertEqual(self.stored(), ["edit"])
        self.assertEqual(self.row()["last_action"], {"kind": "edit", "at": at})
        self.assertIs(self.get()["overview"]["actions"], True)

    def test_the_hook_and_the_api_read_each_value_alike(self) -> None:
        off: tuple[Any, ...] = (False, 0, "false", " Off ", "NO", "0")
        on: tuple[Any, ...] = (True, None, 1, "", "true", "yes", [], {})
        for value, shown in [*((v, False) for v in off), *((v, True) for v in on)]:
            with self.subTest(value=value):
                self.turn(not shown)
                self.later("read_file")
                self.turn(value)
                at = self.later("patch")
                if not shown:
                    self.assertEqual(self.stored(), [None])
                    self.assertNotIn("last_action", self.row())
                    self.assertNotIn("actions", self.get()["overview"])
                else:
                    self.assertEqual(self.stored(), ["edit"])
                    self.assertEqual(self.row()["last_action"], {"kind": "edit", "at": at})

    def test_an_unreadable_configuration_is_on_in_the_hook_and_in_the_api(self) -> None:
        with patch.object(FakePluginContext, "get_config", side_effect=RuntimeError("config")):
            at = self.later("patch")
        self.assertEqual(self.stored(), ["edit"])

        def unreadable() -> dict[str, Any]:
            raise OSError("config.yaml unreadable")

        for reader in (unreadable, dict):
            with self.subTest(reader=reader):
                ctx = ApiContext(db_path=self.db_path, clock=self.ctx.clock, config_reader=reader)
                body = dict(dispatch(ctx, "GET", f"/swarms/{self.sid}", {}).body)
                rows = {row["name"]: row for row in body["overview"]["members"]}
                self.assertEqual(rows["impl-1"]["last_action"], {"kind": "edit", "at": at})

    def test_turning_it_off_hides_the_kind_and_the_next_write_erases_it(self) -> None:
        self.turn(True)
        self.later("patch")
        rev = str(self.get()["rev"])
        self.turn(False)
        self.assertNotIn("last_action", self.row(rev=rev), "the next poll, before any write")
        self.assertEqual(self.stored(), ["edit"])
        self.later("patch")
        self.assertEqual(self.stored(), [None])

    def test_turning_it_on_waits_for_the_next_write(self) -> None:
        self.turn(False)
        at = self.later("patch")
        self.turn(True)
        self.assertEqual(self.row()["last_action"], {"kind": None, "at": at})

    def test_a_hundred_calls_in_a_minute_make_one_write(self) -> None:
        for value in (True, False):
            with self.subTest(value=value), _traced_statements() as statements:
                self.turn(value)
                self.ctx.clock.advance(60)
                for _ in range(100):
                    self.tool("patch")
                    self.ctx.clock.advance(0.5)
                self.assertEqual(statements.count("BEGIN IMMEDIATE"), 1)
                self.assertEqual(sum(s.startswith("UPDATE member_runs") for s in statements), 1)
                self.ctx.clock.advance(60)

    def test_the_setting_is_not_read_for_other_sessions(self) -> None:
        self.turn(True)
        self.later("patch")
        with patch.object(FakePluginContext, "get_config", side_effect=AssertionError) as read:
            self.tool("patch", session_id="foreign", task_id="sa-9")
            read.assert_not_called()


class TestNothingElseIsKept(LastActionCase):
    def test_no_name_argument_result_or_error_reaches_the_store_or_the_api(self) -> None:
        self.turn(True)
        self.ctx.clock.advance(60)
        self.tool(
            f"mcp__{MARK}__read_file",
            args={"path": f"/{MARK}", "nested": [{MARK: MARK}]},
            result=json.dumps({"error": MARK}),
            error_type=MARK,
            error_message=MARK,
            status=MARK,
        )
        self.assertEqual(self.stored(), ["other"])
        for path in ("", "/raw"):
            self.assertNotIn(MARK, json.dumps(self.get(path)))
        self.assertNotIn(MARK, "\n".join(self.dump()))
        for file in self.root.rglob("*"):
            if file.is_file():
                self.assertNotIn(MARK.encode(), file.read_bytes(), file.name)

    def test_the_old_column_reads_null_and_runs_keep_their_fields(self) -> None:
        self.later("patch")
        fields = {path: set(self.get(path)["runs"][0]) for path in ("", "/raw")}
        self.turn(True)
        self.later("patch")
        self.assertEqual(self.stored(), ["edit"])
        for path, names in fields.items():
            with self.subTest(path=path):
                (run,) = self.get(path)["runs"]
                self.assertEqual(set(run), names)
                self.assertNotIn("last_action_kind", names)
                self.assertIsNone(run["summary_redacted"])
        with closing(sqlite3.connect(self.db_path)) as conn:
            self.assertEqual(conn.execute("PRAGMA user_version").fetchone(), (10,))

    def test_text_that_is_no_kind_is_never_sent(self) -> None:
        self.turn(True)
        at = self.later("patch")
        with closing(sqlite3.connect(self.db_path)) as conn, conn:
            conn.execute("UPDATE member_runs SET summary_redacted = ?", (MARK,))
        self.assertEqual(self.row()["last_action"], {"kind": None, "at": at})
        for path in ("", "/raw"):
            self.assertNotIn(MARK, json.dumps(self.get(path)))

    def test_a_strange_tool_name_never_raises(self) -> None:
        self.turn(True)
        for name in (None, 7, ["patch"], {"name": "patch"}):
            with self.subTest(name=name):
                self.later(name)
                self.assertEqual(self.stored(), ["other"])


class TestWhenTheKindGoes(LastActionCase):
    def setUp(self) -> None:
        super().setUp()
        self.turn(True)
        self.later("patch")
        self.assertEqual(self.row()["last_action"]["kind"], "edit")

    def assert_gone(self, state: str) -> None:
        row = self.row()
        self.assertEqual(row["state"], state)
        self.assertNotIn("last_action", row)

    def test_a_stop(self) -> None:
        self.stop()
        self.assert_gone("must_act")
        self.assertEqual(self.stored(), [None])
        self.later("patch")
        self.assertEqual(self.stored(), [None], "a late tool call brings nothing back")

    def test_a_retired_member(self) -> None:
        self.core().kill_member(self.sid, "impl-1")
        self.assert_gone("retired")

    def test_a_delivery_while_the_run_is_open(self) -> None:
        self.assertTrue(self.post("[done] Built.", TASK, "child")["ok"])
        self.assert_gone("awaiting_verdict")

    def test_silence_past_the_cutoff(self) -> None:
        self.ctx.clock.advance(900)
        self.assertEqual(self.row()["last_action"]["kind"], "edit", "at the cutoff it still works")
        self.ctx.clock.advance(1)
        self.assert_gone("must_act")
        at = self.later("read_file")
        self.assertEqual(self.row()["last_action"], {"kind": "read", "at": at})

    def test_a_continued_run_starts_without_one(self) -> None:
        self.stop()
        self.ctx.clock.advance(30)
        self.spawn(TASK, "child", goal=self.goal)
        self.assertEqual(self.row()["last_action"], {"kind": None, "at": None})
        at = self.later("read_file", 1)
        self.assertEqual(self.row()["last_action"], {"kind": "read", "at": at})
        self.assertEqual(self.stored(), [None, "read"])

    def test_a_late_stop_touches_only_the_earlier_run(self) -> None:
        self.ctx.clock.advance(30)
        self.spawn(TASK, "child", goal=self.goal)  # the first Run is superseded: its stop comes later
        self.assertEqual(self.stored(), [None, None])
        self.later("read_file", 1)
        self.ctx.fire(
            "subagent_stop",
            **{
                **subagent_stop_payload(parent_session_id=LEAD, child_session_id="child"),
                "duration_ms": 80_000,
            },
        )
        runs = self.core().list_member_runs(self.sid, member="impl-1")
        self.assertEqual([run.ended_at is None for run in runs], [False, True], "the stop was a late one")
        self.assertEqual(self.stored(), [None, "read"])
        self.assertEqual(self.row()["last_action"]["kind"], "read")
