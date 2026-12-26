"""CLI seam tests: ``hermes swarm-board`` driven through ``register(FakePluginContext)``.

Each test builds the argparse tree the way Hermes does (``setup_fn(parser)``), parses argv,
calls the registered handler, and checks stdout/stderr/exit code against real SQLite WAL files
under ``/var/tmp``.
"""

from __future__ import annotations

import argparse
import ast
import copy
import gc
import io
import json
import os
import re
import sqlite3
import subprocess
import sys
import tempfile
import time
import types
import unittest
import warnings
from contextlib import redirect_stderr, redirect_stdout
from dataclasses import dataclass
from pathlib import Path
from typing import Any, cast
from unittest import mock

from swarm_board import register
from swarm_board.api.handlers import ApiContext, dispatch
from swarm_board.core import MemberSpec, MessageDraft, RunBinding, SwarmBoard, SwarmSpec
from swarm_board.core.db import _SCHEMA_V1_STATEMENTS, SwarmDB
from swarm_board.hermes import cli as hermes_cli
from tests.hermes.fake_ctx import FakePluginContext

REPO_ROOT = Path(__file__).resolve().parents[2]
T0 = 1_700_000_000  # 2023-11-14 22:13:20 UTC
T0_TEXT = "2023-11-14 22:13:20+00:00"


def collect_leaked_connections() -> None:
    """Collect sqlite connections other code leaked (SwarmDB._connect on a corrupt file, some core
    tests) so their ResourceWarning never lands in the stderr a CLI test captures."""
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", ResourceWarning)
        gc.collect()


def columns(line: str) -> list[str]:
    """Split one table row on runs of two or more spaces."""
    return re.split(r"\s{2,}", line.strip())


@dataclass(frozen=True)
class CliResult:
    rc: int | str | None
    out: str
    err: str


class CliCase(unittest.TestCase):
    def setUp(self) -> None:
        collect_leaked_connections()
        self._tmpdir = tempfile.TemporaryDirectory(prefix="swarm-board-cli-", dir="/var/tmp")
        self.root = Path(self._tmpdir.name)
        self.db_path = self.root / "plugin-data" / "swarm-board" / "swarm.db"
        self.ctx = FakePluginContext(db_path=self.db_path, config={"timezone": "UTC"})
        self.ctx.clock.now = float(T0)
        register(self.ctx)
        self._board: SwarmBoard | None = None

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    # --- driving the CLI ------------------------------------------------------------------

    def parser(self) -> argparse.ArgumentParser:
        setup_fn, _ = self.ctx.cli_commands["swarm-board"]
        parser = argparse.ArgumentParser(prog="hermes swarm-board")
        setup_fn(parser)
        return parser

    def cli(self, *argv: str) -> CliResult:
        _, handler = self.ctx.cli_commands["swarm-board"]
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            try:
                args = self.parser().parse_args(list(argv))
            except SystemExit as exc:
                return CliResult(exc.code, out.getvalue(), err.getvalue())
            rc = handler(args)
        return CliResult(rc, out.getvalue(), err.getvalue())

    def cli_json(self, *argv: str) -> Any:
        result = self.cli(*argv, "--json")
        self.assertEqual(result.rc, 0, result)
        return json.loads(result.out)

    def api(self, path: str, **query: str) -> Any:
        ctx = ApiContext(db_path=self.db_path, config_reader=lambda: self.ctx.config, clock=self.ctx.clock)
        response = dispatch(ctx, "GET", path, query)
        self.assertEqual(response.status, 200, response.body)
        return response.body

    # --- seeding --------------------------------------------------------------------------

    def board(self) -> SwarmBoard:
        if self._board is None:
            self._board = SwarmBoard(self.db_path, clock=self.ctx.clock)
        return self._board

    def seed_swarm(
        self, title: str = "Build the CLI", members: tuple[str, ...] = ("impl-1", "impl-2")
    ) -> str:
        swarm = self.board().create_swarm(
            SwarmSpec(
                title=title,
                lead_session_id=f"lead-{title}",
                lead_conversation_id=f"conv-{title}",
                profile="default",
                goal="Ship the operator CLI",
                plan={"tasks": {"impl-1": "list and show"}, "threads": ["cli"]},
                members=tuple(MemberSpec(name=n) for n in members),
            )
        )
        return swarm.id

    def start(self, swarm_id: str, name: str) -> None:
        self.board().bind_member_run(
            swarm_id, name, RunBinding(subagent_id=f"sa-{swarm_id}-{name}", child_session_id=f"cs-{name}")
        )

    def post(self, swarm_id: str, author: str, text: str) -> int:
        return self.board().post_message(swarm_id, MessageDraft(author=author, text=text)).message.seq


class TestRegistration(CliCase):
    def test_registers_one_group(self) -> None:
        self.assertEqual(set(self.ctx.cli_commands), {"swarm-board"})

    def test_missing_subcommand_is_an_argument_error(self) -> None:
        result = self.cli()
        self.assertEqual(result.rc, 2)
        self.assertIn("required", result.err)


class TestList(CliCase):
    def test_lists_title_state_members_head_and_last_activity(self) -> None:
        swarm_id = self.seed_swarm()
        self.post(swarm_id, "coordinator", "kick-off")
        result = self.cli("list")
        self.assertEqual(result.rc, 0, result)
        row = next(line for line in result.out.splitlines() if swarm_id in line)
        self.assertEqual(columns(row), [swarm_id, "active", "2", "#1", T0_TEXT, "Build the CLI"])
        header = columns(result.out.splitlines()[0])
        self.assertEqual(header, ["ID", "STATE", "MEMBERS", "HEAD", "LAST ACTIVITY", "TITLE"])
        self.assertEqual(result.err, "")

    def test_json_is_the_http_list_dto(self) -> None:
        swarm_id = self.seed_swarm()
        self.board().close_swarm(swarm_id)
        self.seed_swarm(title="Still running")
        for state in ("all", "active", "closed"):
            self.assertEqual(self.cli_json("list", "--state", state), self.api("/swarms", state=state))
        closed = self.cli_json("list", "--state", "closed")
        self.assertEqual([s["id"] for s in closed["swarms"]], [swarm_id])

    def test_state_filter_hides_other_states_in_text(self) -> None:
        closed_id = self.seed_swarm(title="Old one")
        self.board().close_swarm(closed_id)
        active_id = self.seed_swarm(title="New one")
        result = self.cli("list", "--state", "active")
        self.assertIn(active_id, result.out)
        self.assertNotIn(closed_id, result.out)

    def test_invalid_state_is_rejected(self) -> None:
        result = self.cli("list", "--state", "sleeping")
        self.assertEqual(result.rc, 2)
        self.assertIn("invalid choice", result.err)

    def test_missing_database_says_so_and_is_not_created(self) -> None:
        result = self.cli("list")
        self.assertEqual(result.rc, 0, result)
        self.assertIn("No Swarm Board database", result.out)
        self.assertFalse(self.db_path.exists())


class TestShow(CliCase):
    def seed_mixed(self) -> str:
        """impl-1 posted [done]; impl-2 is running: one done, one working."""
        swarm_id = self.seed_swarm()
        self.start(swarm_id, "impl-1")
        self.start(swarm_id, "impl-2")
        self.post(swarm_id, "impl-1", "[done] list renders #1")
        return swarm_id

    def test_json_is_the_http_detail_dto(self) -> None:
        swarm_id = self.seed_mixed()
        self.ctx.clock.advance(30)
        self.assertEqual(self.cli_json("show", swarm_id), self.api(f"/swarms/{swarm_id}"))

    def test_json_carries_the_derived_overview_and_stall(self) -> None:
        swarm_id = self.seed_mixed()
        body = self.cli_json("show", swarm_id)
        statuses = {m["name"]: (m["status"], m["rule"]) for m in body["overview"]["members"]}
        self.assertEqual(statuses["impl-1"], ("done", "latest_post_done"))
        self.assertEqual(statuses["impl-2"], ("working", "run_active"))
        self.assertEqual(body["overview"]["counts"]["done"], 1)
        self.assertFalse(body["stall"]["stalled"])

    def test_text_renders_overview_roster_stall_plan_and_recent_posts(self) -> None:
        swarm_id = self.seed_mixed()
        result = self.cli("show", swarm_id)
        self.assertEqual(result.rc, 0, result)
        lines = result.out.splitlines()
        self.assertIn(f"Swarm {swarm_id}: Build the CLI", lines[0])
        self.assertIn("Goal: Ship the operator CLI", result.out)
        self.assertIn("Stall: not stalled (idle 0s, threshold 600s)", result.out)
        self.assertIn(
            "Overview: done 1, review 0, working 1, needs_attention 0, idle 0, queued 0", result.out
        )
        impl1 = next(columns(line) for line in lines if line.startswith("impl-1"))
        self.assertEqual(impl1, ["impl-1", "worker", "running", "done", "latest_post_done", "0", "#1"])
        impl2 = next(columns(line) for line in lines if line.startswith("impl-2"))
        self.assertEqual(impl2, ["impl-2", "worker", "running", "working", "run_active", "0", "-"])
        self.assertIn('"impl-1": "list and show"', result.out)
        self.assertIn(f"#1 {T0_TEXT} @impl-1: [done] list renders #1", result.out)

    def test_text_lists_a_member_that_ran_and_stopped_as_idle(self) -> None:
        swarm_id = self.seed_swarm()
        self.start(swarm_id, "impl-1")
        self.board().finish_member_run("cs-impl-1")
        result = self.cli("show", swarm_id)
        self.assertEqual(result.rc, 0, result)
        self.assertIn(
            "Overview: done 0, review 0, working 0, needs_attention 0, idle 1, queued 1", result.out
        )
        lines = result.out.splitlines()
        impl1 = next(columns(line) for line in lines if line.startswith("impl-1"))
        self.assertEqual(impl1, ["impl-1", "worker", "stopped", "idle", "run_ended", "0", "-"])
        impl2 = next(columns(line) for line in lines if line.startswith("impl-2"))
        self.assertEqual(impl2[3:5], ["queued", "awaiting_start"])

    def test_closed_swarm_shows_the_lead_idle_in_json_and_text(self) -> None:
        swarm = self.board().create_swarm(
            SwarmSpec(
                title="Closed",
                lead_session_id="lead-closed",
                lead_conversation_id="conv-closed",
                profile="default",
                members=(
                    MemberSpec(name="impl-1", brief="Build the parser."),
                    MemberSpec(name="impl-2", brief="Test the parser."),
                ),
            )
        )
        swarm_id = swarm.id
        for name in ("impl-1", "impl-2"):
            self.start(swarm_id, name)
            self.post(swarm_id, name, f"[done] {name} finished")
            self.board().finish_member_run(f"cs-{name}")
        self.board().close_swarm(swarm_id)
        body = self.cli_json("show", swarm_id)
        self.assertEqual(body, self.api(f"/swarms/{swarm_id}"))
        lead = next(m for m in body["overview"]["members"] if m["name"] == "coordinator")
        self.assertEqual(
            (lead["run_state"], lead["status"], lead["rule"]), ("running", "idle", "swarm_closed")
        )
        result = self.cli("show", swarm_id)
        self.assertEqual(result.rc, 0, result)
        self.assertIn(
            "Overview: done 2, review 0, working 0, needs_attention 0, idle 0, queued 0", result.out
        )
        lead_line = next(columns(line) for line in result.out.splitlines() if line.startswith("coordinator"))
        self.assertEqual(
            lead_line, ["coordinator", "coordinator", "running", "idle", "swarm_closed", "0", "#2"]
        )

    def test_text_reports_an_active_stall_from_the_projection(self) -> None:
        swarm_id = self.seed_swarm()
        self.post(swarm_id, "coordinator", "@impl-1 start please")
        self.ctx.clock.advance(601)
        body = self.cli_json("show", swarm_id)
        self.assertEqual(body["stall"]["stalled"], True)
        self.assertEqual(body["stall"]["reason"], "no_activity")
        result = self.cli("show", swarm_id)
        self.assertIn("Stall: STALLED (no_activity): idle 601s, threshold 600s", result.out)

    def test_stall_threshold_follows_the_stall_minutes_setting(self) -> None:
        swarm_id = self.seed_swarm()
        self.ctx.set_setting("stall_minutes", 30)
        self.ctx.clock.advance(601)
        self.assertFalse(self.cli_json("show", swarm_id)["stall"]["stalled"])
        self.assertIn("threshold 1800s", self.cli("show", swarm_id).out)

    def test_unknown_swarm_exits_1_with_one_line(self) -> None:
        self.seed_swarm()
        result = self.cli("show", "sw_nope")
        self.assertEqual(result.rc, 1)
        self.assertEqual(result.out, "")
        self.assertEqual(result.err, "swarm-board: Swarm 'sw_nope' not found\n")

    def test_missing_database_says_so_and_is_not_created(self) -> None:
        result = self.cli("show", "sw_nope")
        self.assertEqual(result.rc, 0, result)
        self.assertIn("No Swarm Board database", result.out)
        self.assertFalse(self.db_path.exists())

    def test_show_moves_no_cursor_and_no_rev(self) -> None:
        swarm_id = self.seed_mixed()
        before = (self.board().get_swarm(swarm_id), self.board().list_cursors(swarm_id))
        self.cli("show", swarm_id)
        self.cli("show", swarm_id, "--json")
        self.assertEqual((self.board().get_swarm(swarm_id), self.board().list_cursors(swarm_id)), before)


WRITER = """
import sys
import time

sys.path.insert(0, sys.argv[1])
from swarm_board.core import MessageDraft, SwarmBoard

board = SwarmBoard(sys.argv[2])
for i in range(int(sys.argv[4])):
    board.post_message(sys.argv[3], MessageDraft(author="coordinator", text=f"from writer {i}"))
    time.sleep(0.005)
"""


def post_seqs(out: str) -> list[int]:
    return [int(m.group(1)) for m in re.finditer(r"^#(\d+) ", out, re.MULTILINE)]


class TestTail(CliCase):
    def seed_posts(self, count: int) -> str:
        swarm_id = self.seed_swarm()
        for i in range(count):
            self.post(swarm_id, "coordinator", f"post {i + 1}")
        return swarm_id

    def test_prints_the_last_20_posts_oldest_first_by_default(self) -> None:
        swarm_id = self.seed_posts(25)
        result = self.cli("tail", swarm_id)
        self.assertEqual(result.rc, 0, result)
        self.assertEqual(post_seqs(result.out), list(range(6, 26)))
        self.assertIn(f"#25 {T0_TEXT} @coordinator: post 25", result.out)

    def test_tail_sets_the_window(self) -> None:
        swarm_id = self.seed_posts(5)
        self.assertEqual(post_seqs(self.cli("tail", swarm_id, "--tail", "3").out), [3, 4, 5])
        self.assertEqual(post_seqs(self.cli("tail", swarm_id, "--tail", "0").out), [])

    def test_out_of_range_tail_and_interval_are_rejected(self) -> None:
        swarm_id = self.seed_posts(1)
        for argv in (
            ("--tail", "-1"),
            ("--tail", "101"),
            ("--tail", "x"),
            ("--interval", "0"),
            ("--interval", "-2"),
            ("--interval", "nan"),
            ("--interval", "soon"),
        ):
            result = self.cli("tail", swarm_id, *argv)
            self.assertEqual(result.rc, 2, argv)
            self.assertIn("error:", result.err)

    def test_follow_prints_each_new_post_once_in_seq_order(self) -> None:
        swarm_id = self.seed_posts(2)
        intervals: list[float] = []

        def sleep(seconds: float) -> None:
            intervals.append(seconds)
            self.post(swarm_id, "coordinator", f"live {len(intervals)}")
            if len(intervals) == 2:
                self.post(swarm_id, "coordinator", "burst")

        self.ctx.sleep, self.ctx.max_polls = sleep, 4
        result = self.cli("tail", swarm_id, "--follow", "--interval", "0.25")
        self.assertEqual(result.rc, 0, result)
        self.assertEqual(post_seqs(result.out), [1, 2, 3, 4, 5, 6, 7])
        self.assertEqual(intervals, [0.25] * 4)
        self.assertIn("#5 ", result.out.splitlines()[4])
        self.assertIn("burst", result.out.splitlines()[4])

    def test_follow_drains_more_than_one_page_without_sleeping(self) -> None:
        swarm_id = self.seed_posts(1)
        calls: list[float] = []

        def sleep(seconds: float) -> None:
            calls.append(seconds)
            if len(calls) == 1:
                for i in range(150):
                    self.post(swarm_id, "coordinator", f"flood {i}")

        self.ctx.sleep, self.ctx.max_polls = sleep, 3
        result = self.cli("tail", swarm_id, "--follow", "--tail", "0")
        self.assertEqual(post_seqs(result.out), list(range(2, 152)))
        self.assertEqual(calls, [1.5, 1.5])

    def test_ctrl_c_stops_follow_cleanly(self) -> None:
        swarm_id = self.seed_posts(1)

        def sleep(seconds: float) -> None:
            raise KeyboardInterrupt

        self.ctx.sleep, self.ctx.max_polls = sleep, None
        result = self.cli("tail", swarm_id, "--follow")
        self.assertEqual((result.rc, result.err), (0, ""))
        self.assertEqual(post_seqs(result.out), [1])

    def test_follow_sees_posts_from_a_second_process_once_and_in_order(self) -> None:
        swarm_id = self.seed_posts(1)
        total = 40
        writer: list[subprocess.Popen[bytes]] = []
        deadline = time.monotonic() + 60
        tail_polls: list[int] = []

        def sleep(seconds: float) -> None:
            if not writer:
                writer.append(
                    subprocess.Popen(
                        [
                            sys.executable,
                            "-I",
                            "-B",
                            "-c",
                            WRITER,
                            str(REPO_ROOT),
                            str(self.db_path),
                            swarm_id,
                            str(total),
                        ]
                    )
                )
            elif writer[0].poll() is not None:
                tail_polls.append(1)
                if len(tail_polls) > 1:  # one more poll after the writer exited, then Ctrl-C
                    raise KeyboardInterrupt
            if time.monotonic() > deadline:
                raise KeyboardInterrupt
            time.sleep(0.01)

        self.ctx.sleep, self.ctx.max_polls = sleep, None
        try:
            result = self.cli("tail", swarm_id, "--follow", "--tail", "0")
        finally:
            for proc in writer:
                proc.wait(timeout=30)
        self.assertEqual(writer[0].returncode, 0)
        self.assertEqual(result.rc, 0, result)
        self.assertEqual(post_seqs(result.out), list(range(2, total + 2)))
        texts = re.findall(r"from writer (\d+)$", result.out, re.MULTILINE)
        self.assertEqual(texts, [str(i) for i in range(total)])

    def test_tail_moves_no_cursor_and_no_rev(self) -> None:
        swarm_id = self.seed_posts(3)
        before = (self.board().get_swarm(swarm_id), self.board().list_cursors(swarm_id))
        self.cli("tail", swarm_id, "--follow")
        self.assertEqual((self.board().get_swarm(swarm_id), self.board().list_cursors(swarm_id)), before)

    def test_unknown_swarm_and_missing_database(self) -> None:
        result = self.cli("tail", "sw_nope", "--follow")
        self.assertEqual(result.rc, 0, result)
        self.assertIn("No Swarm Board database", result.out)
        self.assertFalse(self.db_path.exists())
        self.seed_swarm()
        result = self.cli("tail", "sw_nope")
        self.assertEqual((result.rc, result.err), (1, "swarm-board: Swarm 'sw_nope' not found\n"))


class TestHistory(CliCase):
    def test_json_is_the_http_activity_dto_for_one_swarm_and_the_profile(self) -> None:
        first = self.seed_swarm()
        self.board().close_swarm(first)
        second = self.seed_swarm(title="Second")
        self.assertEqual(self.cli_json("history", first), self.api("/activity", swarm_id=first, limit="50"))
        self.assertEqual(self.cli_json("history"), self.api("/activity", limit="50"))
        self.assertEqual(self.cli_json("history", "--limit", "2"), self.api("/activity", limit="2"))
        swarms = {e["swarm_id"] for e in self.cli_json("history", second)["events"]}
        self.assertEqual(swarms, {second})

    def test_text_lists_sanitized_events_newest_first(self) -> None:
        swarm_id = self.seed_swarm()
        self.ctx.clock.advance(60)
        self.board().close_swarm(swarm_id, summary="shipped")
        result = self.cli("history", swarm_id)
        self.assertEqual(result.rc, 0, result)
        lines = result.out.splitlines()
        close = columns(lines[1])
        self.assertEqual(close[1:5], ["2023-11-14 22:14:20+00:00", swarm_id, "coordinator", "close"])
        self.assertEqual(json.loads(close[5]), {"head_seq": 1, "has_summary": True})
        self.assertNotIn("shipped", result.out)
        self.assertEqual(columns(lines[-1])[4], "swarm_start")
        self.assertEqual(columns(lines[0]), ["#", "AT", "SWARM", "ACTOR", "ACTION", "DETAIL"])

    def test_limit_is_bounded(self) -> None:
        for bad in ("0", "201", "many"):
            result = self.cli("history", "--limit", bad)
            self.assertEqual(result.rc, 2, bad)
            self.assertIn("argument --limit", result.err)

    def test_unknown_swarm_and_missing_database(self) -> None:
        for argv in (("history",), ("history", "sw_nope")):
            result = self.cli(*argv)
            self.assertEqual(result.rc, 0, result)
            self.assertIn("No Swarm Board database", result.out)
        self.assertFalse(self.db_path.exists())
        self.seed_swarm()
        result = self.cli("history", "sw_nope")
        self.assertEqual((result.rc, result.err), (1, "swarm-board: Swarm 'sw_nope' not found\n"))


class TestDoctor(CliCase):
    def test_missing_database_is_reported_and_never_created(self) -> None:
        config_before = copy.deepcopy(self.ctx.config)
        result = self.cli("doctor")
        self.assertEqual(result.rc, 0, result)
        self.assertIn(f"Database: {self.db_path}", result.out)
        self.assertIn("exists: no", result.out)
        self.assertFalse(self.db_path.exists())
        self.assertFalse(self.db_path.parent.exists())
        body = self.cli_json("doctor")
        self.assertEqual(body["db"]["exists"], False)
        self.assertFalse(self.db_path.exists())
        self.assertEqual(self.ctx.config, config_before)

    def test_json_is_the_http_health_dto_plus_the_local_path(self) -> None:
        self.seed_swarm()
        self.ctx.set_delegation(independent_completions=True)
        expected = self.api("/health")
        expected["db"]["path"] = str(self.db_path)
        expected["legacy_compression"] = False
        self.assertEqual(self.cli_json("doctor"), expected)

    def test_text_reports_wal_schema_counts_and_read_only_flags(self) -> None:
        closed = self.seed_swarm(title="Done")
        self.board().close_swarm(closed)
        self.seed_swarm(title="Live")
        self.ctx.set_delegation(independent_completions=True, worktree_isolation=False)
        self.ctx.config["plugins"] = {"entries": {"swarm-board": {"allow_gateway_injection": True}}}
        config_before = copy.deepcopy(self.ctx.config)
        result = self.cli("doctor")
        self.assertEqual(result.rc, 0, result)
        for line in (
            "exists: yes",
            "journal_mode: wal",
            "user_version: 10",
            "Swarms: 1 active of 2",
            "delegation.independent_completions: true",
            "delegation.worktree_isolation: false",
            "plugins.entries.swarm-board.allow_gateway_injection: true",
            "stall_minutes: 10",
        ):
            self.assertIn(line, [x.strip() for x in result.out.splitlines()])
        self.assertEqual(self.ctx.config, config_before)

    def test_text_says_whether_a_blocked_post_wakes_the_lead(self) -> None:
        name = "  plugins.entries.swarm-board.allow_gateway_injection: "
        off = "    a [blocked] post does not wake an idle Lead (docs/operations.md: Waking the Lead)"
        on = "    a [blocked] post wakes an idle Lead, which costs one turn"

        def said(value: object, **plugins: str) -> list[str]:
            entry = {"allow_gateway_injection": value}
            self.ctx.config["plugins"] = {**plugins, "entries": {"swarm-board": entry}}
            lines = self.cli("doctor").out.splitlines()
            at = next(i for i, line in enumerate(lines) if line.startswith(name))
            return [lines[at].removeprefix(name), lines[at + 1]]

        self.assertEqual(said(True), ["true", off], "this Hermes has no way to send")
        host: Any = self.ctx
        host.inject_message = lambda *_, **__: True
        self.assertEqual(said(False), ["false", off])
        self.assertEqual(said(True), ["true", on])
        self.assertEqual(said("yes"), ["true", off], "Hermes takes only a real true")
        self.assertEqual(said(True, isolation="host"), ["true", off], "it cannot know the chat")
        host.sessions = object()
        self.assertEqual(said(True, isolation="host"), ["true", on])

    def test_unreadable_config_reports_unknown_flags(self) -> None:
        self.ctx.config = cast(dict[str, Any], None)
        result = self.cli("doctor")
        self.assertEqual(result.rc, 0, result)
        self.assertIn("delegation.independent_completions: unknown", result.out)

    def doctor_lines_after_completions(self) -> list[str]:
        """The doctor text line holding ``delegation.independent_completions`` and the next one."""
        result = self.cli("doctor")
        self.assertEqual(result.rc, 0, result)
        lines = result.out.splitlines()
        idx = next(i for i, x in enumerate(lines) if x.startswith("  delegation.independent_completions: "))
        return lines[idx : idx + 2]

    def test_text_recommends_independent_completions_under_a_false_value(self) -> None:
        self.ctx.set_delegation(independent_completions=False)
        self.assertEqual(
            self.doctor_lines_after_completions(),
            [
                "  delegation.independent_completions: false",
                "    recommended: true (each Member's result reaches the Lead as it finishes; "
                "Swarm Board never changes this setting, so set it in your Hermes configuration)",
            ],
        )

    def test_text_adds_no_recommendation_when_true_or_unknown(self) -> None:
        self.ctx.set_delegation(independent_completions=True, worktree_isolation=False)
        self.assertEqual(
            self.doctor_lines_after_completions(),
            ["  delegation.independent_completions: true", "  delegation.worktree_isolation: false"],
        )
        self.ctx.config = cast(dict[str, Any], None)
        self.assertEqual(
            self.doctor_lines_after_completions(),
            ["  delegation.independent_completions: unknown", "  delegation.worktree_isolation: unknown"],
        )

    def test_doctor_leaves_the_configuration_byte_identical_when_completions_are_off(self) -> None:
        self.ctx.set_delegation(independent_completions=False)
        self.ctx.set_setting("language", "pt-BR")
        before = json.dumps(self.ctx.config).encode()
        self.assertIn("    recommended: true", self.cli("doctor").out)
        self.cli_json("doctor")
        self.assertEqual(json.dumps(self.ctx.config).encode(), before)

    def test_text_reports_plugin_language_and_display_language(self) -> None:
        self.ctx.set_setting("language", "pt-BR")
        self.ctx.config["display"] = {"language": "pt"}
        config_before = copy.deepcopy(self.ctx.config)
        result = self.cli("doctor")
        self.assertEqual(result.rc, 0, result)
        lines = result.out.splitlines()
        self.assertIn("  language: pt-BR", lines)
        idx = lines.index("  language: pt-BR")
        self.assertEqual(lines[idx : idx + 2], ["  language: pt-BR", "  display.language: pt"])
        self.assertEqual(self.ctx.config, config_before)

    def test_text_reports_display_language_not_set_when_missing(self) -> None:
        result = self.cli("doctor")
        self.assertEqual(result.rc, 0, result)
        lines = result.out.splitlines()
        self.assertIn("  language: auto", lines)
        idx = lines.index("  language: auto")
        self.assertEqual(lines[idx : idx + 2], ["  language: auto", "  display.language: not set"])

    def test_json_carries_config_hermes_language(self) -> None:
        default_config = self.cli_json("doctor")["config"]
        self.assertIn("hermes_language", default_config)
        self.assertIsNone(default_config["hermes_language"])

        self.ctx.config["display"] = {"language": " pt-BR "}
        configured = self.cli_json("doctor")["config"]
        self.assertEqual(configured["hermes_language"], "pt-BR")

    def test_text_reports_member_models_main_on_m1(self) -> None:
        self.ctx.set_setting("member_models", "main")
        self.ctx.config["model"] = {"default": "lead-m"}
        self.ctx.config["delegation"] = {
            "backend": "model_map",
            "backends": {
                "model_map": {
                    "default": "general",
                    "options": [
                        {
                            "name": "general",
                            "model": "lead-m",
                            "description": "General",
                            "provider": "openrouter",
                            "reasoning_effort": "high",
                        },
                        {
                            "name": "fast",
                            "model": "cheap-m",
                            "description": "Fast",
                            "provider": "openrouter",
                        },
                    ],
                }
            },
        }
        result = self.cli("doctor")
        self.assertEqual(result.rc, 0, result)
        lines = result.out.splitlines()
        idx = lines.index("  member_models: main")
        self.assertEqual(
            lines[idx : idx + 4],
            [
                "  member_models: main",
                "  member_models_available: true (main_route)",
                "  default route: general",
                "  note: Members run on route 'general' (lead-m, effort high); "
                "the effort comes from the route, not the main model.",
            ],
        )

    def test_text_reports_member_models_routes_on_d0(self) -> None:
        self.ctx.set_setting("member_models", "routes")
        self.ctx.config["delegation"] = {}
        result = self.cli("doctor")
        self.assertEqual(result.rc, 0, result)
        lines = result.out.splitlines()
        idx = lines.index("  member_models: routes")
        self.assertEqual(
            lines[idx : idx + 4],
            [
                "  member_models: routes",
                "  member_models_available: false (routes_backend)",
                "  default route: n/a (model routes off)",
                "  note: Member models is 'routes', but delegation.backend is 'default'. "
                "Members run on the subagent model. Turn on model routes "
                "(hermes delegation config) and start a new session.",
            ],
        )

    def test_text_reports_member_models_unreadable_config(self) -> None:
        self.ctx.config = cast(dict[str, Any], None)
        result = self.cli("doctor")
        self.assertEqual(result.rc, 0, result)
        lines = result.out.splitlines()
        idx = lines.index("  member_models: auto (unknown)")
        self.assertEqual(
            lines[idx : idx + 3],
            [
                "  member_models: auto (unknown)",
                "  member_models_available: unknown (unknown)",
                "  default route: unknown",
            ],
        )
        self.assertFalse(any(line.startswith("  note:") for line in lines))

    def test_text_reports_member_models_routes_on_m5_without_default(self) -> None:
        self.ctx.set_setting("member_models", "routes")
        self.ctx.config["delegation"] = {
            "backend": "model_map",
            "backends": {
                "model_map": {
                    "options": [
                        {
                            "name": "fast",
                            "model": "cheap-m",
                            "description": "Fast",
                            "provider": "openrouter",
                        }
                    ]
                }
            },
        }
        result = self.cli("doctor")
        self.assertEqual(result.rc, 0, result)
        lines = result.out.splitlines()
        idx = lines.index("  member_models: routes")
        self.assertEqual(
            lines[idx : idx + 3],
            [
                "  member_models: routes",
                "  member_models_available: true (routes)",
                "  default route: none (the Lead's model)",
            ],
        )
        self.assertFalse(any(line.startswith("  note:") for line in lines))

    def test_text_reports_member_models_default_route_across_modes_and_backends(self) -> None:
        d0: dict[str, Any] = {}
        m1: dict[str, Any] = {
            "backend": "model_map",
            "backends": {
                "model_map": {
                    "default": "general",
                    "options": [
                        {
                            "name": "general",
                            "model": "lead-m",
                            "description": "General",
                            "provider": "openrouter",
                            "reasoning_effort": "high",
                        },
                        {
                            "name": "fast",
                            "model": "cheap-m",
                            "description": "Fast",
                            "provider": "openrouter",
                        },
                    ],
                }
            },
        }
        m5: dict[str, Any] = {
            "backend": "model_map",
            "backends": {
                "model_map": {
                    "options": [
                        {
                            "name": "fast",
                            "model": "cheap-m",
                            "description": "Fast",
                            "provider": "openrouter",
                        }
                    ]
                }
            },
        }
        p_cfg: dict[str, Any] = {"backend": "profile_routes"}

        cases: tuple[tuple[str, str, dict[str, Any], str], ...] = (
            ("subagents/M5", "subagents", m5, "  default route: none (the Lead's model)"),
            ("main/M5", "main", m5, "  default route: none (the Lead's model)"),
            ("routes/M5", "routes", m5, "  default route: none (the Lead's model)"),
            ("subagents/D0", "subagents", d0, "  default route: n/a (model routes off)"),
            ("main/D0", "main", d0, "  default route: n/a (model routes off)"),
            ("routes/D0", "routes", d0, "  default route: n/a (model routes off)"),
            ("subagents/M1", "subagents", m1, "  default route: general"),
            ("main/M1", "main", m1, "  default route: general"),
            ("routes/M1", "routes", m1, "  default route: general"),
            ("subagents/P", "subagents", p_cfg, "  default route: n/a (model routes off)"),
            ("main/P", "main", p_cfg, "  default route: n/a (model routes off)"),
            ("routes/P", "routes", p_cfg, "  default route: n/a (model routes off)"),
        )
        for label, mode, delegation, expected_default_route in cases:
            with self.subTest(case=label):
                self.ctx.config = {"model": {"default": "lead-m"}, "delegation": delegation}
                self.ctx.set_setting("member_models", mode)
                result = self.cli("doctor")
                self.assertEqual(result.rc, 0, result)
                lines = result.out.splitlines()
                idx = lines.index(f"  member_models: {mode}")
                self.assertEqual(lines[idx + 2], expected_default_route)

    def test_text_reports_member_models_auto_across_backends_and_unreadable(self) -> None:
        m1: dict[str, Any] = {
            "backend": "model_map",
            "backends": {
                "model_map": {
                    "default": "general",
                    "options": [
                        {
                            "name": "general",
                            "model": "lead-m",
                            "description": "General",
                            "provider": "openrouter",
                            "reasoning_effort": "high",
                        },
                        {
                            "name": "fast",
                            "model": "cheap-m",
                            "description": "Fast",
                            "provider": "openrouter",
                        },
                    ],
                }
            },
        }
        m5: dict[str, Any] = {
            "backend": "model_map",
            "backends": {
                "model_map": {
                    "options": [
                        {
                            "name": "fast",
                            "model": "cheap-m",
                            "description": "Fast",
                            "provider": "openrouter",
                        }
                    ]
                }
            },
        }
        cases: tuple[tuple[str, str | None, dict[str, Any] | None, list[str]], ...] = (
            (
                "auto/M1",
                "auto",
                m1,
                [
                    "  member_models: auto (routes)",
                    "  member_models_available: true (routes)",
                    "  default route: general",
                ],
            ),
            (
                "unset/M1",
                None,
                m1,
                [
                    "  member_models: auto (routes)",
                    "  member_models_available: true (routes)",
                    "  default route: general",
                ],
            ),
            (
                "auto/M5",
                "auto",
                m5,
                [
                    "  member_models: auto (routes)",
                    "  member_models_available: true (routes)",
                    "  default route: none (the Lead's model)",
                ],
            ),
            (
                "auto/default",
                "auto",
                {"backend": "default"},
                [
                    "  member_models: auto (subagents)",
                    "  member_models_available: true (subagents)",
                    "  default route: n/a (model routes off)",
                ],
            ),
            (
                "auto/absent",
                "auto",
                {},
                [
                    "  member_models: auto (subagents)",
                    "  member_models_available: true (subagents)",
                    "  default route: n/a (model routes off)",
                ],
            ),
            (
                "unset/absent-section",
                None,
                None,
                [
                    "  member_models: auto (subagents)",
                    "  member_models_available: true (subagents)",
                    "  default route: n/a (model routes off)",
                ],
            ),
            (
                "auto/profile_routes",
                "auto",
                {"backend": "profile_routes"},
                [
                    "  member_models: auto (subagents)",
                    "  member_models_available: true (subagents)",
                    "  default route: n/a (model routes off)",
                ],
            ),
        )
        for label, configured, delegation, expected_block in cases:
            with self.subTest(case=label):
                cfg: dict[str, Any] = {"timezone": "UTC", "model": {"default": "lead-m"}}
                if delegation is not None:
                    cfg["delegation"] = delegation
                self.ctx.config = cfg
                if configured is not None:
                    self.ctx.set_setting("member_models", configured)
                result = self.cli("doctor")
                self.assertEqual(result.rc, 0, result)
                lines = result.out.splitlines()
                idx = lines.index(expected_block[0])
                self.assertEqual(lines[idx : idx + 3], expected_block)
                self.assertFalse(any(line.startswith("  note:") for line in lines))

        with self.subTest(case="unreadable-error"):
            self.ctx.config_error = OSError("config.yaml unreadable")
            try:
                result = self.cli("doctor")
                self.assertEqual(result.rc, 0, result)
                lines = result.out.splitlines()
                idx = lines.index("  member_models: auto (unknown)")
                self.assertEqual(
                    lines[idx : idx + 3],
                    [
                        "  member_models: auto (unknown)",
                        "  member_models_available: unknown (unknown)",
                        "  default route: unknown",
                    ],
                )
            finally:
                self.ctx.config_error = None

        with self.subTest(case="auto-enforcement-missing-line-preserved"):
            self.ctx.config = {"timezone": "UTC", "model": {"default": "lead-m"}, "delegation": m1}
            with mock.patch.object(hermes_cli, "dispatch_enforcement_missing", return_value=True):
                result = self.cli("doctor")
            self.assertEqual(result.rc, 0, result)
            lines = result.out.splitlines()
            idx = lines.index("  member_models: auto (routes)")
            self.assertEqual(
                lines[idx : idx + 4],
                [
                    "  member_models: auto (routes)",
                    "  member_models_available: true (routes)",
                    "  member_models_enforced: no "
                    "(this Hermes has no plugin middleware; the mode is an instruction to the Lead only)",
                    "  default route: general",
                ],
            )

        for bad_eff in (None, "", "   ", 123, ["routes"]):
            with self.subTest(bad_effective=bad_eff):
                body = self.cli_json("doctor")
                body["config"]["member_models"] = "auto"
                body["member_models_effective"] = bad_eff
                rendered = hermes_cli._render_doctor(body, swarm_skill_line="Swarm skill (/swarm): missing")
                self.assertIn("  member_models: auto (unknown)", rendered.splitlines())

    def test_doctor_text_json_health_and_status_agree_on_member_models(self) -> None:
        m1: dict[str, Any] = {
            "backend": "model_map",
            "backends": {
                "model_map": {
                    "default": "general",
                    "options": [
                        {
                            "name": "general",
                            "model": "lead-m",
                            "description": "General",
                            "provider": "openrouter",
                        }
                    ],
                }
            },
        }
        self.ctx.call_as_lead(
            "swarm_admin",
            {"action": "start", "title": "Agreement check", "members": [{"name": "impl-1"}]},
            session_id="lead-agree",
            conversation_id="conv-agree",
        )
        cases: tuple[tuple[str, str | None, dict[str, Any], str, str], ...] = (
            ("auto/M1", "auto", m1, "auto", "  member_models: auto (routes)"),
            ("unset/M1", None, m1, "auto", "  member_models: auto (routes)"),
            ("auto/default", "auto", {"backend": "default"}, "auto", "  member_models: auto (subagents)"),
            ("auto/P", "auto", {"backend": "profile_routes"}, "auto", "  member_models: auto (subagents)"),
            ("explicit/subagents", "subagents", m1, "subagents", "  member_models: subagents"),
            ("explicit/main", "main", m1, "main", "  member_models: main"),
            ("explicit/routes", "routes", m1, "routes", "  member_models: routes"),
        )
        for label, configured, delegation, expected_mode, expected_line in cases:
            with self.subTest(case=label):
                self.ctx.config = {
                    "timezone": "UTC",
                    "model": {"default": "lead-m"},
                    "delegation": delegation,
                }
                if configured is not None:
                    self.ctx.set_setting("member_models", configured)
                text = self.cli("doctor")
                self.assertEqual(text.rc, 0, text)
                self.assertIn(expected_line, text.out.splitlines())
                health = self.api("/health")
                doc_json = self.cli_json("doctor")
                status = self.ctx.call_as_lead(
                    "swarm_admin",
                    {"action": "status", "detail": "full"},
                    session_id="lead-agree",
                    conversation_id="conv-agree",
                )
                self.assertEqual(health["config"]["member_models"], expected_mode)
                self.assertEqual(doc_json["config"]["member_models"], expected_mode)
                self.assertEqual(status["config"]["member_models"], expected_mode)
                self.assertEqual(doc_json["member_models_effective"], health["member_models_effective"])

    def test_json_matches_health_with_member_models_configured(self) -> None:
        m1: dict[str, Any] = {
            "backend": "model_map",
            "backends": {
                "model_map": {
                    "default": "general",
                    "options": [
                        {
                            "name": "general",
                            "model": "lead-m",
                            "description": "General",
                            "provider": "openrouter",
                            "reasoning_effort": "high",
                        }
                    ],
                }
            },
        }
        m5: dict[str, Any] = {
            "backend": "model_map",
            "backends": {
                "model_map": {
                    "options": [
                        {
                            "name": "fast",
                            "model": "cheap-m",
                            "description": "Fast",
                            "provider": "openrouter",
                        }
                    ]
                }
            },
        }
        json_cases: tuple[
            tuple[str, str | None, dict[str, Any] | None, bool | None, str | None, str | None], ...
        ] = (
            ("main/M1", "main", m1, True, "general", "main"),
            ("subagents/M5", "subagents", m5, True, None, "subagents"),
            ("subagents/D0", "subagents", {}, False, None, "subagents"),
            ("routes/P", "routes", {"backend": "profile_routes"}, False, None, "routes"),
            ("auto/M1", "auto", m1, True, "general", "routes"),
            ("auto/M5", "auto", m5, True, None, "routes"),
            ("auto/D0", "auto", {}, False, None, "subagents"),
            ("auto/P", "auto", {"backend": "profile_routes"}, False, None, "subagents"),
            ("unset/M1", None, m1, True, "general", "routes"),
            ("unreadable", None, None, None, None, None),
        )
        for (
            label,
            mode,
            delegation,
            expected_model_routes,
            expected_default_route,
            expected_effective,
        ) in json_cases:
            with self.subTest(case=label):
                if delegation is None:
                    self.ctx.config = cast(dict[str, Any], None)
                else:
                    self.ctx.config = {"model": {"default": "lead-m"}, "delegation": delegation}
                    if mode is not None:
                        self.ctx.set_setting("member_models", mode)
                expected = self.api("/health")
                expected["db"]["path"] = str(self.db_path)
                expected["legacy_compression"] = False
                actual = self.cli_json("doctor")
                self.assertEqual(actual, expected)
                self.assertNotIn("backend", actual)
                self.assertIs(actual["model_routes"], expected_model_routes)
                self.assertEqual(actual["default_route"], expected_default_route)
                self.assertEqual(actual["member_models_effective"], expected_effective)
                self.assertEqual(actual["config"]["member_models"], mode or "auto")

    def test_doctor_reports_migrated_user_version_on_first_call(self) -> None:
        def seed_active_v1(path: Path) -> None:
            path.parent.mkdir(parents=True, exist_ok=True)
            conn = sqlite3.connect(str(path), isolation_level=None)
            try:
                conn.execute("PRAGMA foreign_keys = ON")
                for stmt in _SCHEMA_V1_STATEMENTS:
                    conn.execute(stmt)
                conn.execute(
                    "INSERT INTO swarms (id, title, goal, plan_json, state, lead_session_id, "
                    "lead_conversation_id, surface, profile, head_seq, rev, created_at, updated_at, "
                    "closed_at) VALUES ('sw_v1', 'V1 Swarm', 'goal', '{}', 'active', 'lead-1', "
                    "'conv-1', 'cli', 'default', 0, 1, 100, 101, NULL)"
                )
                conn.execute(
                    "INSERT INTO members (swarm_id, name, role, option_hint, workspace_policy, "
                    "owned_paths_json, brief_seq, run_state, subagent_id, child_session_id, "
                    "killed_at, created_at, updated_at) VALUES "
                    "('sw_v1', 'coordinator', 'coordinator', NULL, 'inherit', '[]', NULL, 'running', "
                    "NULL, NULL, NULL, 100, 100), "
                    "('sw_v1', 'impl-1', 'worker', 'fast', 'inherit', '[]', NULL, 'stopped', "
                    "'sa-1', 'cs-1', NULL, 100, 101)"
                )
                conn.execute(
                    "INSERT INTO member_runs (swarm_id, member, subagent_id, child_session_id, "
                    "delegation_id, started_at, ended_at, end_status, ended_with_unread, "
                    "summary_redacted) VALUES ('sw_v1', 'impl-1', 'sa-1', 'cs-1', 'del-1', 100, 101, "
                    "'completed', 0, NULL)"
                )
                conn.execute("PRAGMA user_version = 1")
            finally:
                conn.close()

        seed_active_v1(self.db_path)
        self.assertEqual(SwarmDB(self.db_path).inspect_health().user_version, 1)

        result = self.cli("doctor")
        self.assertEqual(result.rc, 0, result)
        lines = result.out.splitlines()
        self.assertIn("  user_version: 10", lines)
        self.assertNotIn("  user_version: 1", lines)

        second_v1 = self.root / "plugin-data" / "swarm-board" / "swarm-v1-json.db"
        seed_active_v1(second_v1)
        self.assertEqual(SwarmDB(second_v1).inspect_health().user_version, 1)
        self.ctx.db_path = second_v1
        self.assertEqual(self.cli_json("doctor")["db"]["user_version"], 10)

    def _swarm_skill_lines(self, result: CliResult) -> list[str]:
        self.assertEqual((result.rc, result.err), (0, ""), result)
        return [line for line in result.out.splitlines() if line.startswith("Swarm skill (/swarm): ")]

    def _stub_skill_check(self, find_all: Any, locate: Any = None) -> None:
        ctx_any = cast(Any, self.ctx)
        ctx_any.swarm_board_find_all_skills = find_all if callable(find_all) else (lambda: find_all)
        if locate is None:
            ctx_any.__dict__.pop("swarm_board_locate_skill", None)
        else:
            ctx_any.swarm_board_locate_skill = locate if callable(locate) else (lambda _name: locate)

    def test_doctor_reports_installed_swarm_skill_with_active_folder(self) -> None:
        with self.subTest(case="standard-profile-path"):
            locate_calls: list[str] = []

            def locate_profile(name: str) -> tuple[None, Path, Path]:
                locate_calls.append(name)
                return (None, Path("/profile/skills/swarm"), Path("/profile/skills/swarm/SKILL.md"))

            self._stub_skill_check(
                [
                    {"name": "other", "description": "Other.", "category": None},
                    {"name": "swarm", "description": "Start a Swarm.", "category": None},
                ],
                locate_profile,
            )
            self.assertEqual(
                self._swarm_skill_lines(self.cli("doctor")),
                ["Swarm skill (/swarm): installed (/profile/skills/swarm)"],
            )
            self.assertEqual(locate_calls, ["swarm"])

        with self.subTest(case="project-shadow-wins-precedence"):
            locate_calls = []

            def locate_project(name: str) -> tuple[None, Path, Path]:
                locate_calls.append(name)
                return (
                    None,
                    Path("/repo/.agents/skills/swarm"),
                    Path("/repo/.agents/skills/swarm/SKILL.md"),
                )

            self._stub_skill_check(
                [{"name": "swarm", "description": "Project override.", "category": None}],
                locate_project,
            )
            self.assertEqual(
                self._swarm_skill_lines(self.cli("doctor")),
                ["Swarm skill (/swarm): installed (/repo/.agents/skills/swarm)"],
            )
            self.assertEqual(locate_calls, ["swarm"])

        with self.subTest(case="control-chars-in-folder-stay-safe-and-one-line"):
            self._stub_skill_check(
                [{"name": "swarm", "description": "Start a Swarm.", "category": None}],
                (None, f"/profile/{EVIL}\nnext", "/profile/SKILL.md"),
            )
            skill_lines = self._swarm_skill_lines(self.cli("doctor"))
            self.assertEqual(len(skill_lines), 1)
            self.assertTrue(skill_lines[0].startswith("Swarm skill (/swarm): installed (/profile/"))
            self.assertIsNone(RAW_CONTROL.search(skill_lines[0]))
            self.assertIn(r"\nnext", skill_lines[0])

    def test_doctor_reports_swarm_skill_missing_with_install_command(self) -> None:
        expected = (
            "Swarm skill (/swarm): missing (run: hermes skills install bwotec/hermes-swarm/skills/swarm)"
        )
        cases: tuple[tuple[str, list[dict[str, Any]]], ...] = (
            ("empty-catalog-never-calls-locate", []),
            (
                "other-skills-only-never-calls-locate",
                [
                    {"name": "other", "description": "Other.", "category": None},
                    {"name": "swarm-board:coordinator", "description": "Lead.", "category": None},
                ],
            ),
        )
        for label, catalog in cases:
            with self.subTest(case=label):
                locate_calls: list[str] = []

                def spy_locate(name: str, calls: list[str] = locate_calls) -> tuple[None, Path, Path]:
                    calls.append(name)
                    return (None, Path("/profile/skills/swarm"), Path("/profile/skills/swarm/SKILL.md"))

                self._stub_skill_check(catalog, spy_locate)
                self.assertEqual(self._swarm_skill_lines(self.cli("doctor")), [expected])
                self.assertEqual(locate_calls, [])

        with self.subTest(case="doctor-json-never-queries-skills"):
            find_calls: list[int] = []
            locate_calls = []

            def spy_find() -> list[dict[str, Any]]:
                find_calls.append(1)
                return [{"name": "swarm"}]

            def spy_locate_json(name: str) -> tuple[None, Path, Path]:
                locate_calls.append(name)
                return (None, Path("/profile/skills/swarm"), Path("/profile/skills/swarm/SKILL.md"))

            self._stub_skill_check(spy_find, spy_locate_json)
            body = self.cli_json("doctor")
            self.assertIn("db", body)
            self.assertEqual(find_calls, [])
            self.assertEqual(locate_calls, [])

    def test_doctor_reports_swarm_skill_unavailable_when_hermes_not_importable(self) -> None:
        expected = "Swarm skill (/swarm): unavailable (requires Hermes runtime)"
        with self.subTest(case="no-private-hermes-skill-imports"):
            tree = ast.parse((REPO_ROOT / "swarm_board" / "hermes" / "cli.py").read_text(encoding="utf-8"))
            bare_imports = [
                alias.name
                for node in ast.walk(tree)
                if isinstance(node, ast.Import)
                for alias in node.names
                if alias.name.split(".")[0] in {"agent", "tools"}
            ]
            self.assertEqual(bare_imports, [])
            hermes_imports = {
                (node.module, alias.name)
                for node in ast.walk(tree)
                if isinstance(node, ast.ImportFrom) and node.level == 0 and node.module
                for alias in node.names
                if node.module.split(".")[0] in {"agent", "tools"}
            }
            self.assertEqual(
                hermes_imports,
                {
                    ("tools.skills_tool", "find_all_skills"),
                    ("tools.skills_tool", "locate_skill"),
                    ("tools.skills_tool", "skill_search_dirs"),
                },
            )

        with self.subTest(case="lazy-import-module-not-found"):
            self._stub_skill_check(hermes_cli._hermes_find_all_skills, hermes_cli._hermes_locate_skill)
            with mock.patch.dict(sys.modules, {"tools": None, "tools.skills_tool": None}):
                self.assertEqual(self._swarm_skill_lines(self.cli("doctor")), [expected])

        with self.subTest(case="find-stub-raises-import-error"):

            def missing_runtime() -> list[dict[str, Any]]:
                raise ImportError("hermes runtime unavailable")

            self._stub_skill_check(missing_runtime)
            self.assertEqual(self._swarm_skill_lines(self.cli("doctor")), [expected])

        with self.subTest(case="locate-stub-raises-import-error"):

            def missing_locate(_name: str) -> tuple[Any, Any, Any]:
                raise ImportError("hermes runtime unavailable")

            self._stub_skill_check([{"name": "swarm"}], missing_locate)
            self.assertEqual(self._swarm_skill_lines(self.cli("doctor")), [expected])

        with self.subTest(case="lazy-import-uses-published-skills-tool-api"):
            project_root = Path("/repo/.agents/skills")
            profile_root = Path("/profile/skills")
            roots = [(0, project_root), (1, profile_root)]
            locate_calls: list[tuple[str, Any, Any]] = []

            def fake_locate(
                name: str, local_category_name: Any, search_roots: Any
            ) -> tuple[None, Path, Path]:
                locate_calls.append((name, local_category_name, search_roots))
                winning_root: Path = search_roots[0][1]
                return (None, winning_root / name, winning_root / name / "SKILL.md")

            fake_skills_tool = types.ModuleType("tools.skills_tool")
            cast(Any, fake_skills_tool).find_all_skills = lambda: [
                {"name": "swarm", "description": "Project swarm.", "category": None}
            ]
            cast(Any, fake_skills_tool).skill_search_dirs = lambda: (roots, profile_root)
            cast(Any, fake_skills_tool).locate_skill = fake_locate
            fake_tools = types.ModuleType("tools")
            cast(Any, fake_tools).skills_tool = fake_skills_tool

            self._stub_skill_check(hermes_cli._hermes_find_all_skills, hermes_cli._hermes_locate_skill)
            with mock.patch.dict(
                sys.modules,
                {
                    "agent": None,
                    "agent.skill_commands": None,
                    "tools": fake_tools,
                    "tools.skills_tool": fake_skills_tool,
                    "tools.skills_hub": None,
                },
            ):
                self.assertEqual(
                    self._swarm_skill_lines(self.cli("doctor")),
                    ["Swarm skill (/swarm): installed (/repo/.agents/skills/swarm)"],
                )
            self.assertEqual(locate_calls, [("swarm", None, roots)])

    def test_doctor_survives_swarm_skill_lookup_exception_and_bad_shapes(self) -> None:
        expected = "Swarm skill (/swarm): unavailable (lookup failed)"

        def find_boom() -> list[dict[str, Any]]:
            raise RuntimeError("secret /private/path\nwith details")

        def find_denied() -> list[dict[str, Any]]:
            raise PermissionError("permission denied")

        find_cases: tuple[tuple[str, Any], ...] = (
            ("find-runtime-error", find_boom),
            ("find-permission-error", find_denied),
            ("find-non-sequence-dict", lambda: {"/swarm": {"name": "swarm"}}),
            ("find-non-sequence-str", lambda: "swarm"),
            ("find-non-mapping-item", lambda: ["swarm"]),
            ("find-none", lambda: None),
        )
        for label, stub in find_cases:
            with self.subTest(case=label):
                self._stub_skill_check(stub)
                result = self.cli("doctor")
                self.assertEqual(self._swarm_skill_lines(result), [expected])
                self.assertNotIn("secret", result.out)
                self.assertNotIn("Traceback", result.out)

        def locate_boom(_name: str) -> tuple[Any, Any, Any]:
            raise RuntimeError("secret /locate/path\nwith details")

        locate_cases: tuple[tuple[str, Any], ...] = (
            ("locate-runtime-error", locate_boom),
            ("locate-error-string", lambda _name: ('{"error": "ambiguous"}', None, None)),
            ("locate-missing-dir", lambda _name: (None, None, Path("/profile/skills/swarm.md"))),
            ("locate-blank-dir", lambda _name: (None, "   ", Path("/profile/skills/swarm/SKILL.md"))),
            ("locate-short-tuple", lambda _name: (None, Path("/profile/skills/swarm"))),
            ("locate-str-return", lambda _name: "abc"),
        )
        for label, locate_stub in locate_cases:
            with self.subTest(case=label):
                self._stub_skill_check([{"name": "swarm"}], locate_stub)
                result = self.cli("doctor")
                self.assertEqual(self._swarm_skill_lines(result), [expected])
                self.assertNotIn("secret", result.out)
                self.assertNotIn("Traceback", result.out)

    def test_doctor_ignores_ambient_hermes_home_under_test_context(self) -> None:
        tmp = tempfile.TemporaryDirectory(prefix="swarm-board-agy309-", dir="/var/tmp")
        self.addCleanup(tmp.cleanup)
        ambient = Path(tmp.name)
        skill_md = ambient / "skills" / "swarm" / "SKILL.md"
        skill_md.parent.mkdir(parents=True, exist_ok=True)
        skill_md.write_text("---\nname: swarm\ndescription: Start a Swarm.\n---\nBody\n", encoding="utf-8")

        with mock.patch.dict(os.environ, {"HERMES_HOME": str(ambient)}):
            with self.subTest(case="no-stub-never-calls-real-hermes"):
                find_calls: list[int] = []
                locate_calls: list[str] = []

                def record_find() -> list[dict[str, Any]]:
                    find_calls.append(1)
                    return [{"name": "swarm"}]

                def record_locate(name: str) -> tuple[None, Path, Path]:
                    locate_calls.append(name)
                    return (None, skill_md.parent, skill_md)

                with (
                    mock.patch.object(hermes_cli, "_hermes_find_all_skills", side_effect=record_find),
                    mock.patch.object(hermes_cli, "_hermes_locate_skill", side_effect=record_locate),
                ):
                    self.assertEqual(
                        self._swarm_skill_lines(self.cli("doctor")),
                        ["Swarm skill (/swarm): unavailable (requires Hermes runtime)"],
                    )
                self.assertEqual(find_calls, [])
                self.assertEqual(locate_calls, [])
                self.assertEqual(self.ctx.unmodelled_attributes, [])

            with self.subTest(case="stub-decides-over-ambient-home"):
                self._stub_skill_check([])
                self.assertEqual(
                    self._swarm_skill_lines(self.cli("doctor")),
                    [
                        "Swarm skill (/swarm): missing "
                        "(run: hermes skills install bwotec/hermes-swarm/skills/swarm)"
                    ],
                )

            with self.subTest(case="find-stub-without-locate-stub-never-calls-real-hermes-locate"):
                locate_calls = []

                def record_locate_fallback(name: str) -> tuple[None, Path, Path]:
                    locate_calls.append(name)
                    return (None, skill_md.parent, skill_md)

                self._stub_skill_check([{"name": "swarm"}])
                with mock.patch.object(
                    hermes_cli, "_hermes_locate_skill", side_effect=record_locate_fallback
                ):
                    self.assertEqual(
                        self._swarm_skill_lines(self.cli("doctor")),
                        ["Swarm skill (/swarm): unavailable (requires Hermes runtime)"],
                    )
                self.assertEqual(locate_calls, [])
                self.assertEqual(self.ctx.unmodelled_attributes, [])

    def _config_section_lines(self, out: str) -> list[str]:
        lines = out.splitlines()
        start = lines.index("Config (read-only):")
        end = next(i for i, line in enumerate(lines) if line.startswith("Swarm skill (/swarm): "))
        return lines[start + 1 : end]

    def test_text_warns_when_compression_in_place_is_false(self) -> None:
        cases: tuple[tuple[str, bool, str], ...] = (
            ("without-note", False, "  default route: "),
            ("with-member-models-note", True, "  note: "),
        )
        for label, with_note, prev_prefix in cases:
            with self.subTest(case=label):
                self.ctx.config = {"timezone": "UTC", "compression": {"in_place": False}}
                if with_note:
                    self.ctx.set_setting("member_models", "routes")
                    self.ctx.config["delegation"] = {}
                config_before = copy.deepcopy(self.ctx.config)
                result = self.cli("doctor")
                self.assertEqual((result.rc, result.err), (0, ""), result)
                self.assertEqual(self.ctx.config, config_before)
                self.assertFalse(self.db_path.exists())
                self.assertFalse(self.db_path.parent.exists())
                config_lines = self._config_section_lines(result.out)
                warnings_found = [line for line in result.out.splitlines() if line.startswith("  warning:")]
                self.assertEqual(len(warnings_found), 1, result.out)
                warning = warnings_found[0]
                self.assertEqual(config_lines[-1], warning)
                self.assertTrue(config_lines[-2].startswith(prev_prefix), config_lines)
                self.assertTrue(warning.startswith("  warning: "), warning)
                self.assertIn("compression.in_place", warning)
                self.assertIn("Lead loses its Swarm", warning)
                self.assertIn("hermes swarm-board close <id> --yes", warning)

    def test_text_is_unchanged_without_legacy_compression_and_adds_one_line_when_false(self) -> None:
        baseline = self.cli("doctor")
        self.assertEqual((baseline.rc, baseline.err), (0, ""), baseline)
        self.assertNotIn("compression.in_place", baseline.out)
        self.assertFalse(
            any(line.startswith("  warning:") for line in baseline.out.splitlines()),
            baseline.out,
        )
        no_warning_cases: tuple[tuple[str, dict[str, Any]], ...] = (
            ("empty-compression", {}),
            ("in-place-true", {"in_place": True}),
        )
        for label, compression in no_warning_cases:
            with self.subTest(case=label):
                self.ctx.config = {"timezone": "UTC", "compression": compression}
                result = self.cli("doctor")
                self.assertEqual((result.rc, result.err), (0, ""), result)
                self.assertEqual(result.out, baseline.out)
                self.assertNotIn("compression.in_place", result.out)

        self.ctx.config = {"timezone": "UTC", "compression": {"in_place": False}}
        legacy = self.cli("doctor")
        self.assertEqual((legacy.rc, legacy.err), (0, ""), legacy)
        base_lines = baseline.out.splitlines()
        legacy_lines = legacy.out.splitlines()
        self.assertEqual(len(legacy_lines), len(base_lines) + 1)
        skill_idx = next(i for i, line in enumerate(base_lines) if line.startswith("Swarm skill (/swarm): "))
        self.assertEqual(legacy_lines[:skill_idx], base_lines[:skill_idx])
        self.assertEqual(legacy_lines[skill_idx + 1 :], base_lines[skill_idx:])
        self.assertTrue(legacy_lines[skill_idx].startswith("  warning: "), legacy_lines[skill_idx])
        self.assertIn("compression.in_place", legacy_lines[skill_idx])

    def test_json_reports_strict_bool_legacy_compression_alongside_health_dto(self) -> None:
        self.seed_swarm()
        cases: tuple[tuple[str, dict[str, Any], bool], ...] = (
            ("absent", {"timezone": "UTC"}, False),
            ("empty-compression", {"timezone": "UTC", "compression": {}}, False),
            ("in-place-true", {"timezone": "UTC", "compression": {"in_place": True}}, False),
            ("in-place-false", {"timezone": "UTC", "compression": {"in_place": False}}, True),
        )
        for label, config, expected_legacy in cases:
            with self.subTest(case=label):
                self.ctx.config = config
                health = self.api("/health")
                self.assertNotIn("legacy_compression", health)
                expected = copy.deepcopy(health)
                expected["db"]["path"] = str(self.db_path)
                expected["legacy_compression"] = expected_legacy
                raw = self.cli("doctor", "--json")
                self.assertEqual((raw.rc, raw.err), (0, ""), raw)
                actual = json.loads(raw.out)
                self.assertEqual(actual, expected)
                self.assertIs(actual["legacy_compression"], expected_legacy)

    def test_doctor_ignores_unreadable_and_malformed_compression_config(self) -> None:
        cases: tuple[tuple[str, Any, Exception | None], ...] = (
            ("config-none", None, None),
            ("config-reader-raises", {"compression": {"in_place": False}}, OSError("unreadable config")),
            ("compression-none", {"timezone": "UTC", "compression": None}, None),
            ("compression-false", {"timezone": "UTC", "compression": False}, None),
            ("compression-str", {"timezone": "UTC", "compression": "off"}, None),
            ("compression-list", {"timezone": "UTC", "compression": ["in_place"]}, None),
            ("compression-int", {"timezone": "UTC", "compression": 0}, None),
            ("in-place-zero", {"timezone": "UTC", "compression": {"in_place": 0}}, None),
            ("in-place-one", {"timezone": "UTC", "compression": {"in_place": 1}}, None),
            ("in-place-str-false", {"timezone": "UTC", "compression": {"in_place": "false"}}, None),
            ("in-place-str-no", {"timezone": "UTC", "compression": {"in_place": "no"}}, None),
            ("in-place-none", {"timezone": "UTC", "compression": {"in_place": None}}, None),
            ("in-place-list", {"timezone": "UTC", "compression": {"in_place": []}}, None),
        )
        for label, config, error in cases:
            with self.subTest(case=label):
                self.ctx.config = cast(dict[str, Any], config)
                self.ctx.config_error = error
                try:
                    text = self.cli("doctor")
                    self.assertEqual((text.rc, text.err), (0, ""), text)
                    self.assertNotIn("compression.in_place", text.out)
                    self.assertFalse(
                        any(line.startswith("  warning:") for line in text.out.splitlines()),
                        text.out,
                    )

                    raw_json = self.cli("doctor", "--json")
                    self.assertEqual((raw_json.rc, raw_json.err), (0, ""), raw_json)
                    body = json.loads(raw_json.out)
                    self.assertIn("legacy_compression", body)
                    self.assertIs(body["legacy_compression"], False)
                finally:
                    self.ctx.config_error = None

    def test_readme_limits_documents_legacy_compression_and_recovery(self) -> None:
        lines = (REPO_ROOT / "README.md").read_text(encoding="utf-8").splitlines()
        start = lines.index("- **Limits:**")
        bullets: list[str] = []
        for line in lines[start + 1 :]:
            if line and not line.startswith("  "):
                break
            if line.startswith("  - "):
                bullets.append(line[4:].strip())
            elif bullets and line.startswith("  "):
                bullets[-1] = f"{bullets[-1]} {line.strip()}"
        matches = [bullet for bullet in bullets if "compression.in_place: false" in bullet]
        self.assertEqual(len(matches), 1, bullets)
        bullet = matches[0]
        self.assertRegex(bullet, r"\bLead\b.*\blos(?:e|es|ing)\b.*\bSwarm\b")
        default_unaffected = re.compile(
            r"\bdefault\b.*\b(?:not affected|unaffected)\b"
            r"|\b(?:not|doesn't|does not)\s+affect\b.*\bdefault\b",
            re.IGNORECASE,
        )
        self.assertRegex(bullet, default_unaffected)
        self.assertIn("hermes swarm-board close <id> --yes", bullet)


class TestJournalPolicy(CliCase):
    def test_a_read_initialises_an_existing_empty_file_through_the_tools_journal_policy(self) -> None:
        calls: list[Path] = []
        # Like plugin_db on a host where Hermes refuses WAL: it opens the file and sets no mode.
        self.ctx.journal_policy = calls.append
        self.db_path.parent.mkdir(parents=True)
        self.db_path.touch(mode=0o600)  # exists but was never initialised
        self.assertEqual(self.cli_json("list")["swarms"], [])
        self.assertEqual(calls, [self.db_path])
        conn = sqlite3.connect(self.db_path)
        try:
            self.assertEqual(conn.execute("PRAGMA journal_mode").fetchone()[0], "delete")
        finally:
            conn.close()


DAY = 86_400
APPLY_REFUSAL = (
    "swarm-board: deleting needs an explicit threshold: pass --older-than <N>d --apply "
    "(the retention_days setting and the 30-day default only drive the dry run)\n"
)


class TestPrune(CliCase):
    def closed_at(self, title: str, at: int, state: str = "closed") -> str:
        """A Swarm created and closed (or abandoned) at epoch ``at``."""
        self.ctx.clock.now = float(at)
        swarm_id = self.seed_swarm(title=title)
        self.board().close_swarm(swarm_id, state=cast(Any, state))
        return swarm_id

    def seed_ages(self) -> dict[str, str]:
        """Swarms of every kind, then the clock moved to T0 + 40 days."""
        ids = {
            "old": self.closed_at("Old closed", T0),
            "young": self.closed_at("Young closed", T0 + 20 * DAY),
            "abandoned": self.closed_at("Old abandoned", T0, state="abandoned"),
        }
        self.ctx.clock.now = float(T0)
        ids["active"] = self.seed_swarm(title="Old active")
        self.ctx.clock.now = float(T0 + 40 * DAY)
        return ids

    def remaining(self) -> set[str]:
        return {s.id for s in self.board().list_swarms()}

    def prune_events(self) -> list[dict[str, Any]]:
        return [e for e in self.api("/activity", limit="200")["events"] if e["action"] == "prune"]

    def listed_ids(self, out: str) -> list[str]:
        return [columns(line)[0] for line in out.splitlines() if line.startswith("sw_")]

    def test_dry_run_by_default_lists_candidates_and_deletes_nothing(self) -> None:
        ids = self.seed_ages()
        before = self.remaining()
        result = self.cli("prune")
        self.assertEqual(result.rc, 0, result)
        self.assertEqual(self.listed_ids(result.out), [ids["old"]])
        row = next(columns(line) for line in result.out.splitlines() if line.startswith(ids["old"]))
        self.assertEqual(row, [ids["old"], T0_TEXT, "Old closed"])
        self.assertIn("Dry run", result.out)
        self.assertIn("--apply", result.out)
        self.assertEqual(self.remaining(), before)
        self.assertEqual(self.prune_events(), [])

    def test_apply_deletes_only_closed_swarms_older_than_the_threshold(self) -> None:
        ids = self.seed_ages()
        result = self.cli("prune", "--older-than", "30d", "--apply")
        self.assertEqual(result.rc, 0, result)
        self.assertEqual(self.listed_ids(result.out), [ids["old"]])
        self.assertIn("Deleted 1 closed Swarm older than 30 days", result.out)
        self.assertEqual(self.remaining(), {ids["young"], ids["abandoned"], ids["active"]})
        self.assertEqual(self.api(f"/swarms/{ids['active']}")["swarm"]["state"], "active")
        [event] = self.prune_events()
        self.assertIsNone(event["swarm_id"])
        self.assertEqual(
            event["detail"], {"deleted_count": 1, "retention_days": 30, "cutoff_ts": T0 + 10 * DAY}
        )

    def test_apply_never_touches_an_active_swarm_however_old(self) -> None:
        self.ctx.clock.now = float(T0)
        active = self.seed_swarm(title="Ancient active")
        self.ctx.clock.now = float(T0 + 3650 * DAY)
        result = self.cli("prune", "--apply", "--older-than", "1d")
        self.assertEqual(result.rc, 0, result)
        self.assertIn("No closed Swarms older than 1 day", result.out)
        self.assertEqual(self.remaining(), {active})
        self.assertEqual(self.prune_events(), [])

    def test_boundary_exactly_at_the_threshold_is_kept(self) -> None:
        now = T0 + 100 * DAY
        at_threshold = self.closed_at("At threshold", now - 30 * DAY)
        one_second_older = self.closed_at("One second older", now - 30 * DAY - 1)
        self.ctx.clock.now = float(now)
        self.assertEqual(self.listed_ids(self.cli("prune", "--older-than", "30d").out), [one_second_older])
        self.cli("prune", "--older-than", "30d", "--apply")
        self.assertEqual(self.remaining(), {at_threshold})

    def test_threshold_defaults_to_retention_days_and_the_flag_overrides_it(self) -> None:
        fifteen = self.closed_at("Fifteen days", T0)
        five = self.closed_at("Five days", T0 + 10 * DAY)
        self.ctx.clock.now = float(T0 + 15 * DAY)
        self.ctx.set_setting("retention_days", 10)
        self.assertEqual(self.listed_ids(self.cli("prune").out), [fifteen])
        self.assertEqual(self.listed_ids(self.cli("prune", "--older-than", "20d").out), [])
        self.assertEqual(self.listed_ids(self.cli("prune", "--older-than", "3d").out), [fifteen, five])
        self.cli("prune", "--older-than", "10d", "--apply")
        self.assertEqual(self.remaining(), {five})

    def test_malformed_or_non_positive_older_than_is_rejected_and_deletes_nothing(self) -> None:
        self.seed_ages()
        before = self.remaining()
        for bad in ("30", "0d", "-5d", "d", "30h", "1.5d", "thirty", "", "36501d", "99999999999999999999d"):
            result = self.cli("prune", "--apply", "--older-than", bad)
            self.assertEqual(result.rc, 2, bad)
            self.assertIn("argument --older-than", result.err)
            self.assertEqual(result.out, "")
        self.assertEqual(self.remaining(), before)
        self.assertEqual(self.prune_events(), [])

    def test_abbreviated_flags_are_rejected_and_delete_nothing(self) -> None:
        old = self.closed_at("Old closed", T0)
        self.ctx.clock.now = float(T0 + 40 * DAY)
        before = self.all_rows()
        cases = (
            ("prune", "--older", "30d"),
            ("prune", "--older-than", "1d", "--app"),
            ("prune", "--app", "--older-than", "1d"),
            ("prune", "--appl", "--older-th", "1d"),
        )
        for argv in cases:
            with self.subTest(argv=argv):
                result = self.cli(*argv)
                self.assertEqual((result.rc, result.out), (2, ""), (argv, result))
                self.assertIn("unrecognized arguments", result.err, (argv, result))
                self.assertEqual(self.remaining(), {old}, argv)
                self.assertEqual(self.prune_events(), [], argv)
                self.assertEqual(self.all_rows(), before, argv)
        self.assertEqual(self.remaining(), {old})

    def seed_aged(self) -> dict[int, str]:
        """Closed Swarms aged 31, 40, 45 and 100 days at T0 + 200 days."""
        now = T0 + 200 * DAY
        ids = {age: self.closed_at(f"Closed {age} days ago", now - age * DAY) for age in (31, 40, 45, 100)}
        self.ctx.clock.now = float(now)
        return ids

    def all_rows(self) -> dict[str, list[tuple[Any, ...]]]:
        conn = sqlite3.connect(f"file:{self.db_path}?mode=ro", uri=True)
        try:
            tables = [r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")]
            return {t: conn.execute(f'SELECT * FROM "{t}" ORDER BY rowid').fetchall() for t in tables}
        finally:
            conn.close()

    def test_an_unusable_retention_days_setting_refuses_and_deletes_nothing(self) -> None:
        self.seed_aged()
        before = self.all_rows()
        for value in ("90", 0, -5, "30days", True, None):
            self.ctx.set_setting("retention_days", value)
            result = self.cli("prune")
            self.assertEqual(result.rc, 2, (value, result))
            self.assertEqual(result.out, "", value)
            self.assertEqual(len(result.err.splitlines()), 1, result.err)
            for part in ("retention_days", repr(value), "--older-than"):
                self.assertIn(part, result.err, value)
            self.assertEqual(self.all_rows(), before, value)

    def test_an_unusable_legacy_retention_days_value_is_refused_too(self) -> None:
        self.seed_aged()
        before = self.all_rows()
        self.ctx.config["plugins"] = {"entries": {"swarm-board": {"config": {"retention_days": "90"}}}}
        result = self.cli("prune")
        self.assertEqual(result.rc, 2, result)
        self.assertIn("retention_days", result.err)
        self.assertEqual(self.all_rows(), before)

    def test_an_unreadable_config_refuses_without_older_than(self) -> None:
        self.seed_aged()
        before = self.all_rows()
        self.ctx.config = cast(dict[str, Any], None)
        result = self.cli("prune")
        self.assertEqual(result.rc, 2, result)
        self.assertIn("--older-than", result.err)
        self.assertEqual(self.all_rows(), before)

    def test_absent_setting_uses_the_30_day_default_and_says_so(self) -> None:
        ids = self.seed_aged()
        dry = self.cli("prune")
        self.assertIn("older than 30 days (from the built-in default,", dry.out)
        self.assertEqual(self.listed_ids(dry.out), [ids[100], ids[45], ids[40], ids[31]])
        self.assertEqual(len(self.remaining()), 4)

    def test_a_valid_setting_is_used_and_named_as_the_source(self) -> None:
        ids = self.seed_aged()
        self.ctx.set_setting("retention_days", 90)
        dry = self.cli("prune")
        self.assertIn("older than 90 days (from the retention_days setting,", dry.out)
        self.assertEqual(self.listed_ids(dry.out), [ids[100]])
        self.assertEqual(len(self.remaining()), 4)

    def test_older_than_wins_over_an_invalid_setting(self) -> None:
        ids = self.seed_aged()
        self.ctx.set_setting("retention_days", "90")
        dry = self.cli("prune", "--older-than", "35d")
        self.assertEqual(dry.rc, 0, dry)
        self.assertIn("older than 35 days (from the --older-than flag,", dry.out)
        applied = self.cli("prune", "--older-than", "35d", "--apply")
        self.assertEqual(applied.rc, 0, applied)
        self.assertIn("(from the --older-than flag,", applied.out)
        self.assertEqual(self.remaining(), {ids[31]})

    def assert_apply_refused(self, case: str) -> None:
        before = self.all_rows()
        result = self.cli("prune", "--apply")
        self.assertEqual(result.rc, 2, (case, result))
        self.assertEqual(result.out, "", case)
        self.assertEqual(result.err, APPLY_REFUSAL, case)
        self.assertEqual(self.all_rows(), before, case)

    def test_apply_without_older_than_refuses_when_the_setting_is_absent(self) -> None:
        self.seed_aged()
        self.assert_apply_refused("absent")

    def test_apply_without_older_than_refuses_even_with_a_valid_setting(self) -> None:
        self.seed_aged()
        self.ctx.set_setting("retention_days", 90)
        self.assert_apply_refused("90")

    def test_apply_without_older_than_refuses_with_an_unusable_setting(self) -> None:
        self.seed_aged()
        for value in ("90", 0, None):
            self.ctx.set_setting("retention_days", value)
            self.assert_apply_refused(repr(value))

    def test_apply_without_older_than_refuses_when_config_is_unreadable_or_has_no_entry(self) -> None:
        self.seed_aged()
        self.ctx.config_error = OSError("config.yaml does not parse")
        self.assert_apply_refused("reader raises")
        self.ctx.config_error = None
        self.ctx.config = {"timezone": "UTC", "plugins": {"entries": {"other-plugin": {}}}}
        self.assert_apply_refused("no entry")

    def test_older_than_with_apply_deletes_as_before(self) -> None:
        ids = self.seed_aged()
        self.ctx.set_setting("retention_days", 90)
        result = self.cli("prune", "--older-than", "35d", "--apply")
        self.assertEqual(result.rc, 0, result)
        self.assertEqual(sorted(self.listed_ids(result.out)), sorted([ids[40], ids[45], ids[100]]))
        self.assertEqual(self.remaining(), {ids[31]})

    def test_dry_run_ends_with_the_arguments_to_repeat_not_a_command_line(self) -> None:
        """A printed ``hermes ...`` line drops the profile the preview ran under (``-p``/HERMES_HOME),
        so pasting it could delete from another profile: only the arguments are named."""
        ids = self.seed_aged()
        self.ctx.set_setting("retention_days", 90)
        before = self.all_rows()
        dry = self.cli("prune")
        self.assertEqual(self.listed_ids(dry.out), [ids[100]])
        self.assertIn("prune --older-than 90d --apply", dry.out.splitlines()[-1])
        self.assertNotIn("hermes swarm-board", dry.out)
        self.assertEqual(self.all_rows(), before)
        self.ctx.config["plugins"] = {}
        default = self.cli("prune").out
        self.assertIn("prune --older-than 30d --apply", default.splitlines()[-1])
        self.assertNotIn("hermes swarm-board", default)
        flagged = self.cli("prune", "--older-than", "35d").out
        self.assertIn("prune --older-than 35d --apply", flagged.splitlines()[-1])
        self.assertNotIn("hermes swarm-board", flagged)
        nothing = self.cli("prune", "--older-than", "200d")
        self.assertEqual(nothing.rc, 0, nothing)
        self.assertNotIn("--apply", nothing.out)
        refused = self.cli("prune", "--apply")
        self.assertEqual(refused.rc, 2, refused)
        self.assertNotIn("hermes swarm-board", refused.err)
        help_text = self.cli("prune", "--help")
        self.assertEqual(help_text.rc, 0, help_text)
        self.assertIn("--older-than", help_text.out)
        self.assertNotIn("hermes swarm-board prune --", help_text.out)

    def test_missing_database_is_reported_and_not_created(self) -> None:
        for argv in (("prune",), ("prune", "--older-than", "30d", "--apply")):
            result = self.cli(*argv)
            self.assertEqual(result.rc, 0, result)
            self.assertIn("No Swarm Board database", result.out)
        self.assertFalse(self.db_path.exists())


EVIL = "\x1b]0;x\x07|\r|\x9d|\x1b[2K"
# C0 controls except newline and tab, DEL, and C1 controls.
RAW_CONTROL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f-\x9f]")
PORTUGUESE = "Revisão concluída: ação já está pronta ✅ 🚀 — 日本語"


class TestTerminalSafety(CliCase):
    def seed_evil(self) -> str:
        swarm = self.board().create_swarm(
            SwarmSpec(
                title=f"Title {EVIL}",
                lead_session_id="lead-evil",
                lead_conversation_id="conv-evil",
                profile="default",
                goal=f"Goal {EVIL}",
                plan={"tasks": {"impl-1": f"task {EVIL}"}, "threads": [f"thread {EVIL}"]},
                surface=f"cli{EVIL}",
                members=(MemberSpec(name="impl-1"),),
            )
        )
        self.post(swarm.id, "impl-1", f"post {EVIL}")
        self.post(swarm.id, "impl-1", PORTUGUESE)
        return swarm.id

    def assert_no_raw_control(self, out: str, argv: tuple[str, ...]) -> None:
        self.assertIsNone(RAW_CONTROL.search(out.rstrip("\n").replace("\n", "")), (argv, out))
        for char in ("\x1b", "\x07", "\r", "\x9d"):
            self.assertNotIn(char, out, argv)

    def test_text_output_shows_control_characters_escaped(self) -> None:
        swarm_id = self.seed_evil()
        visible = r"\x1b]0;x\x07|\x0d|\x9d|\x1b[2K"
        as_json = r"\u001b]0;x\u0007|\r|\u009d|\u001b[2K"  # History details are JSON
        for argv, shown in (
            (("list",), visible),
            (("show", swarm_id), visible),
            (("tail", swarm_id), visible),
            (("history",), as_json),
            (("history", swarm_id), as_json),
        ):
            result = self.cli(*argv)
            self.assertEqual(result.rc, 0, (argv, result))
            self.assert_no_raw_control(result.out, argv)
            self.assertIn(shown, result.out, argv)

    def test_json_output_has_no_raw_control_characters_and_parses_to_the_api_body(self) -> None:
        swarm_id = self.seed_evil()
        for argv, path, query in (
            (("show", swarm_id, "--json"), f"/swarms/{swarm_id}", {}),
            (("history", "--json"), "/activity", {"limit": "50"}),
            (("history", swarm_id, "--json"), "/activity", {"swarm_id": swarm_id, "limit": "50"}),
            (("list", "--json"), "/swarms", {"state": "all"}),
        ):
            result = self.cli(*argv)
            self.assertEqual(result.rc, 0, (argv, result))
            self.assert_no_raw_control(result.out, argv)
            self.assertTrue(result.out.endswith("}\n"), argv)
            self.assertEqual(json.loads(result.out), self.api(path, **query), argv)

    def test_ordinary_non_ascii_text_is_printed_unchanged(self) -> None:
        swarm_id = self.seed_evil()
        expected = PORTUGUESE.encode("utf-8")
        for argv in (("tail", swarm_id), ("show", swarm_id), ("show", swarm_id, "--json")):
            result = self.cli(*argv)
            self.assertIn(expected, result.out.encode("utf-8"), argv)

    def test_a_post_newline_keeps_its_indentation_and_a_carriage_return_is_escaped(self) -> None:
        swarm_id = self.seed_swarm()
        self.post(swarm_id, "coordinator", "line one\r\nline two\tdone")
        out = self.cli("tail", swarm_id).out
        self.assertIn("@coordinator: line one\\x0d\n    line two\tdone", out)

    def test_all_text_output_goes_through_one_print_site(self) -> None:
        tree = ast.parse((REPO_ROOT / "swarm_board" / "hermes" / "cli.py").read_text(encoding="utf-8"))
        prints = [
            node
            for node in ast.walk(tree)
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "print"
        ]
        self.assertEqual(len(prints), 1, [p.lineno for p in prints])


class TestSafety(CliCase):
    def test_the_group_has_exactly_the_eight_subcommands(self) -> None:
        sub = next(a for a in self.parser()._actions if isinstance(a, argparse._SubParsersAction))
        self.assertEqual(
            set(sub.choices),
            {"list", "show", "tail", "history", "doctor", "prune", "close", "unfinished"},
        )

    def test_no_option_takes_a_secret_a_path_or_another_profile(self) -> None:
        sub = next(a for a in self.parser()._actions if isinstance(a, argparse._SubParsersAction))
        banned = re.compile(r"token|secret|key|password|passwd|auth|path|file|db|database|home|profile|dir")
        for name, subparser in sub.choices.items():
            options = {opt for action in subparser._actions for opt in action.option_strings}
            dests = {action.dest for action in subparser._actions}
            for word in options | dests:
                self.assertIsNone(banned.search(word), f"{name}: {word}")

    def test_a_swarm_id_cannot_reach_another_api_route(self) -> None:
        swarm_id = self.seed_swarm()
        for argv in (
            ("show", f"{swarm_id}/raw"),
            ("show", f"{swarm_id}/messages", "--json"),
            ("tail", f"../{swarm_id}"),
            ("history", f"{swarm_id}/x"),
            ("show", ""),
        ):
            result = self.cli(*argv)
            self.assertEqual(result.rc, 2, (argv, result))
            self.assertIn("argument <id>", result.err)
            self.assertEqual(result.out, "")

    def test_read_commands_never_create_the_database(self) -> None:
        for argv in (
            ("list",),
            ("list", "--json"),
            ("show", "sw_x"),
            ("show", "sw_x", "--json"),
            ("tail", "sw_x", "--follow"),
            ("history",),
            ("history", "--json"),
            ("history", "sw_x"),
            ("doctor",),
            ("doctor", "--json"),
        ):
            result = self.cli(*argv)
            self.assertEqual(result.rc, 0, (argv, result))
            self.assertEqual(result.err, "", argv)
            self.assertFalse(self.db_path.exists(), argv)

    def test_database_errors_exit_1_with_one_line_and_no_traceback(self) -> None:
        self.addCleanup(collect_leaked_connections)
        self.db_path.parent.mkdir(parents=True)
        self.db_path.write_bytes(b"this is not a sqlite database" * 100)
        for argv in (("show", "sw_x"), ("tail", "sw_x"), ("prune",)):
            result = self.cli(*argv)
            collect_leaked_connections()
            self.assertEqual(result.rc, 1, (argv, result))
            self.assertEqual(len(result.err.splitlines()), 1, result.err)
            self.assertTrue(result.err.startswith("swarm-board: "), result.err)
            self.assertNotIn("Traceback", result.err)


if __name__ == "__main__":
    unittest.main()
